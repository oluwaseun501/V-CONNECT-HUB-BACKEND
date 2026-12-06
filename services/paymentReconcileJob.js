const Transaction = require('../models/Transaction');
const { settleFunding } = require('./fundingService');
const { verifyKorapayTransaction } = require('./korapayService');
const { verifyPaystackTransaction } = require('./paystackService');
const { getBachsPayment } = require('./bachsService');

/**
 * paymentReconcileJob
 * -------------------
 * Safety net for missed webhooks. Every few minutes it looks at funding payments that are
 * still "pending", asks the provider whether they were really paid, and credits the wallet.
 *
 * It uses settleFunding(), so it can never double-credit, even if a webhook or the
 * /wallet/verify page handles the same payment at the same moment, or if two servers run it.
 *
 * Old pending records (older than the window) are deliberately left alone, so nothing that
 * might be a real payment gets marked failed. Review those by hand once.
 */

const INTERVAL_MS = 3 * 60 * 1000;          // run every 3 minutes
const MIN_AGE_MS = 2 * 60 * 1000;           // give webhooks/return page 2 minutes first
const MAX_AGE_MS = 48 * 60 * 60 * 1000;     // only look back 48 hours
const BATCH_SIZE = 50;
const BACHS_CURRENCY = process.env.BACHS_CURRENCY || 'NGN';

let running = false;

const detectProvider = (tx) => {
    if (tx.provider) return tx.provider;
    const d = (tx.description || '').toLowerCase();
    if (d.includes('korapay')) return 'korapay';
    if (d.includes('paystack')) return 'paystack';
    if (d.includes('bachs')) return 'bachs';
    return null;
};

// Ask the provider about one payment. Returns { status, amount, currency? } or null.
const checkWithProvider = async (tx, provider) => {
    if (provider === 'korapay') {
        const r = await verifyKorapayTransaction(tx.reference);
        return { status: r.status, amount: r.amount };
    }
    if (provider === 'paystack') {
        const r = await verifyPaystackTransaction(tx.reference);
        return { status: r.status, amount: r.amount };
    }
    if (provider === 'bachs') {
        if (!tx.externalId) return null; // checkout was never created
        const r = await getBachsPayment(tx.externalId);
        // If Bachs returns no amount, rely on the fixed price the checkout was created with
        return { status: r.status, amount: r.amount ?? tx.amount, currency: r.currency };
    }
    return null;
};

const reconcileOne = async (tx) => {
    const provider = detectProvider(tx);
    if (!provider) return null;

    let result;
    try {
        result = await checkWithProvider(tx, provider);
    } catch (err) {
        // 400/404 = the provider has no such payment (user never completed checkout). Normal.
        const code = err.response?.status;
        if (code === 400 || code === 404) return null;
        console.error(`[reconcile] ${provider} ${tx.reference}:`, err.message);
        return null;
    }
    if (!result) return null;

    if (result.status === 'failed') {
        await Transaction.updateOne(
            { _id: tx._id, status: 'pending' },
            { $set: { status: 'failed', note: `Provider reported ${provider} payment failed` } }
        );
        return 'failed';
    }

    if (result.status !== 'success') return null; // still pending, check again next run

    if (provider === 'bachs' && result.currency && result.currency !== BACHS_CURRENCY) {
        await Transaction.updateOne(
            { _id: tx._id, status: 'pending' },
            { $set: { status: 'review', note: `Currency mismatch. Bachs reported ${result.currency}` } }
        );
        return 'review';
    }

    const out = await settleFunding({
        reference: tx.reference,
        providerStatus: result.status,
        providerAmount: result.amount,
        provider
    });

    if (out.credited) return 'credited';
    if (out.reason === 'amount_mismatch') return 'review';
    return null;
};

const runReconcile = async () => {
    if (running) return; // never overlap with a previous run
    running = true;

    try {
        const now = Date.now();
        const pending = await Transaction.find({
            type: 'credit',
            status: 'pending',
            description: /^Wallet Funding/,
            createdAt: {
                $gte: new Date(now - MAX_AGE_MS),
                $lte: new Date(now - MIN_AGE_MS)
            }
        })
            .sort({ createdAt: 1 })
            .limit(BATCH_SIZE);

        if (!pending.length) return;

        const counts = { credited: 0, failed: 0, review: 0 };
        for (const tx of pending) {
            const outcome = await reconcileOne(tx);
            if (outcome) counts[outcome] += 1;
        }

        if (counts.credited || counts.failed || counts.review) {
            console.log('[reconcile]', JSON.stringify(counts));
        }
    } catch (err) {
        console.error('[reconcile] job error:', err.message);
    } finally {
        running = false;
    }
};

const startPaymentReconcileJob = () => {
    console.log('[reconcile] payment reconciliation job started');
    setInterval(runReconcile, INTERVAL_MS);
};

module.exports = { startPaymentReconcileJob, runReconcile };