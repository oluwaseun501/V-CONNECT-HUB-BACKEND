const crypto = require('crypto');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const generateReference = require('../utils/generateReference');
const { debitWallet, creditWallet } = require('../services/walletService');
const { settleFunding } = require('../services/fundingService');
const { initializePaystackTransaction, verifyPaystackTransaction, verifyPaystackWebhook } = require('../services/paystackService');
const { initializeKorapayTransaction, verifyKorapayTransaction } = require('../services/korapayService');
const {
    createBachsCheckout,
    getBachsPayment,
    verifyBachsWebhook,
    extractBachsReference
} = require('../services/bachsService');

const MIN_FUNDING = 100;
const BACHS_CURRENCY = process.env.BACHS_CURRENCY || 'NGN';

// ============================================================
// TRANSFER (unchanged)
// ============================================================
const transferFunds = async (req, res) => {
    try {
        const { recipientEmail: email, amount } = req.body;

        if (!email || !amount) {
            return res.status(400).json({ message: 'Please provide email and amount' });
        }

        const receiver = await User.findOne({ email: new RegExp(`^${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });

        if (!receiver) {
            return res.status(404).json({ message: 'Receiver not found' });
        }

        if (receiver._id.toString() === req.user._id.toString()) {
            return res.status(400).json({ message: 'You cannot transfer to yourself' });
        }

        await debitWallet(req.user._id, Number(amount), `Transfer to ${receiver.email}`);
        await creditWallet(receiver._id, Number(amount), `Transfer from ${req.user.email}`);

        // Mark both transactions as transfer type so they show correctly in admin
        await Transaction.updateOne(
            { user: req.user._id, description: `Transfer to ${receiver.email}`, status: 'successful' },
            { $set: { type: 'transfer' } }
        );
        await Transaction.updateOne(
            { user: receiver._id, description: `Transfer from ${req.user.email}`, status: 'successful' },
            { $set: { type: 'transfer' } }
        );

        return res.status(200).json({ message: 'Transfer successful' });

    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// ============================================================
// SHARED: reply for the "verify" endpoints
// ============================================================
const sendVerifyResult = async (res, userId, out) => {
    if (!out.ok && out.reason === 'pending') {
        return res.status(202).json({ pending: true, message: 'Payment not completed yet' });
    }
    if (!out.ok && out.reason === 'not_successful') {
        return res.status(400).json({ message: 'Payment not successful' });
    }
    if (!out.ok) {
        return res.status(202).json({ message: 'Payment received and is being reviewed' });
    }
    const user = await User.findById(userId).select('balance');
    return res.status(200).json({
        message: out.already ? 'Already credited' : 'Wallet funded successfully',
        balance: user.balance
    });
};

// ============================================================
// PAYSTACK (kept, now using the safe settleFunding)
// ============================================================
const initiateFunding = async (req, res) => {
    try {
        const { amount } = req.body;

        if (!amount || Number(amount) < MIN_FUNDING) {
            return res.status(400).json({ message: `Minimum amount is ₦${MIN_FUNDING}` });
        }

        const user = await User.findById(req.user._id);
        const reference = generateReference();

        const { authorizationUrl } = await initializePaystackTransaction({
            email: user.email,
            amount: Number(amount),
            reference,
            callbackUrl: `${process.env.FRONTEND_URL}/wallet/verify?reference=${reference}`
        });

        await Transaction.create({
            user: user._id,
            reference,
            type: 'credit',
            amount: Number(amount),
            description: 'Wallet Funding via Paystack',
            provider: 'paystack',
            status: 'pending'
        });

        res.status(200).json({
            message: 'Click the payment link to complete your funding',
            reference,
            amount: Number(amount),
            authorizationUrl
        });

    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const verifyFunding = async (req, res) => {
    try {
        const { reference } = req.params;

        const tx = await Transaction.findOne({ reference, user: req.user._id });
        if (!tx) return res.status(404).json({ message: 'Transaction not found' });

        const result = await verifyPaystackTransaction(reference);
        const out = await settleFunding({
            reference,
            providerStatus: result.status,
            providerAmount: result.amount,
            provider: 'paystack'
        });

        return sendVerifyResult(res, req.user._id, out);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const paystackWebhook = async (req, res) => {
    try {
        const signature = req.headers['x-paystack-signature'];
        const rawBody = req.body;

        if (!verifyPaystackWebhook(signature, rawBody)) {
            return res.status(400).json({ message: 'Invalid signature' });
        }

        const payload = JSON.parse(rawBody.toString());
        const { event, data } = payload;

        if (event !== 'charge.success') {
            return res.status(200).json({ message: 'Ignored' });
        }

        // Never trust the webhook body for money: re-verify with Paystack
        const verified = await verifyPaystackTransaction(data.reference);
        const out = await settleFunding({
            reference: data.reference,
            providerStatus: verified.status,
            providerAmount: verified.amount,
            provider: 'paystack'
        });

        console.log('[paystack webhook]', data.reference, JSON.stringify(out));
        return res.status(200).json({ message: 'OK' });
    } catch (error) {
        console.error('[paystack webhook] error:', error.message);
        return res.status(500).json({ message: 'Processing error' });
    }
};

// ============================================================
// KORAPAY
// ============================================================
const initiateKorapayFunding = async (req, res) => {
    try {
        const { amount } = req.body;
        if (!amount || Number(amount) < MIN_FUNDING) {
            return res.status(400).json({ message: `Minimum amount is ₦${MIN_FUNDING}` });
        }

        const user = await User.findById(req.user._id);
        const reference = generateReference();

        const { checkoutUrl } = await initializeKorapayTransaction({
            email: user.email,
            amount: Number(amount),
            reference,
            callbackUrl: `${process.env.FRONTEND_URL}/wallet/verify?reference=${reference}&provider=korapay`
        });

        await Transaction.create({
            user: user._id,
            reference,
            type: 'credit',
            amount: Number(amount),
            description: 'Wallet Funding via Korapay',
            provider: 'korapay',
            status: 'pending'
        });

        res.status(200).json({
            message: 'Click the payment link to complete your funding',
            reference,
            amount: Number(amount),
            checkoutUrl
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const verifyKorapayFunding = async (req, res) => {
    try {
        const { reference } = req.params;

        // The reference must belong to the logged-in user
        const tx = await Transaction.findOne({ reference, user: req.user._id });
        if (!tx) return res.status(404).json({ message: 'Transaction not found' });

        const result = await verifyKorapayTransaction(reference);
        const out = await settleFunding({
            reference,
            providerStatus: result.status,
            providerAmount: result.amount,
            provider: 'korapay'
        });

        return sendVerifyResult(res, req.user._id, out);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const korapayWebhook = async (req, res) => {
    try {
        const signature = req.headers['x-korapay-signature'] || '';
        const payload = JSON.parse(req.body.toString());

        // Korapay signs ONLY the data object, with HMAC-SHA256 and your SECRET key
        const expected = crypto
            .createHmac('sha256', process.env.KORAPAY_SECRET_KEY)
            .update(JSON.stringify(payload.data))
            .digest('hex');

        const a = Buffer.from(expected);
        const b = Buffer.from(signature);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            console.warn('[korapay webhook] invalid signature');
            return res.status(400).json({ message: 'Invalid signature' });
        }

        if (payload.event !== 'charge.success') {
            return res.status(200).json({ message: 'Ignored' });
        }

        // Never trust the webhook body for money: re-verify with Korapay
        const reference = payload.data.reference;
        const verified = await verifyKorapayTransaction(reference);
        const out = await settleFunding({
            reference,
            providerStatus: verified.status,
            providerAmount: verified.amount,
            provider: 'korapay'
        });

        console.log('[korapay webhook]', reference, JSON.stringify(out));
        return res.status(200).json({ message: 'OK' });
    } catch (error) {
        console.error('[korapay webhook] error:', error.message);
        // 500 so Korapay retries instead of thinking it was delivered
        return res.status(500).json({ message: 'Processing error' });
    }
};

// ============================================================
// BACHS
// ============================================================

// Verify a Bachs payment with Bachs itself, then credit once.
const settleBachsTransaction = async (tx) => {
    if (!tx.externalId) {
        return { ok: false, reason: 'missing_checkout_id' };
    }

    const payment = await getBachsPayment(tx.externalId);

    // Currency must match what we created the checkout in
    if (payment.status === 'success' && payment.currency && payment.currency !== BACHS_CURRENCY) {
        await Transaction.updateOne(
            { _id: tx._id, status: 'pending' },
            { $set: { status: 'review', note: `Currency mismatch. Bachs reported ${payment.currency}` } }
        );
        return { ok: false, reason: 'currency_mismatch' };
    }

    return settleFunding({
        reference: tx.reference,
        providerStatus: payment.status,
        // If Bachs does not return an amount, the session was created with a fixed price, so use it
        providerAmount: payment.amount ?? tx.amount,
        provider: 'bachs'
    });
};

const initiateBachsFunding = async (req, res) => {
    let pendingTx = null;
    try {
        const { amount } = req.body;
        if (!amount || Number(amount) < MIN_FUNDING) {
            return res.status(400).json({ message: `Minimum amount is ₦${MIN_FUNDING}` });
        }

        const user = await User.findById(req.user._id);
        const reference = generateReference();

        // Record the pending payment FIRST, so a webhook can never arrive for an unknown reference
        pendingTx = await Transaction.create({
            user: user._id,
            reference,
            type: 'credit',
            amount: Number(amount),
            description: 'Wallet Funding via Bachs',
            provider: 'bachs',
            status: 'pending'
        });

        const { checkoutUrl, checkoutId } = await createBachsCheckout({
            email: user.email,
            name: user.name,
            amount: Number(amount),
            reference,
            // Bachs appends ?checkout_id=... to this URL, so keep a harmless last param (done=1)
            // BACHS_RETURN_URL lets you use a public address just for Bachs while testing on localhost
            successUrl: `${process.env.BACHS_RETURN_URL || process.env.FRONTEND_URL}/wallet/verify?reference=${reference}&provider=bachs&done=1`,
            cancelUrl: `${process.env.BACHS_RETURN_URL || process.env.FRONTEND_URL}/wallet`
        });

        await Transaction.updateOne({ _id: pendingTx._id }, { $set: { externalId: checkoutId } });

        res.status(200).json({
            message: 'Click the payment link to complete your funding',
            reference,
            amount: Number(amount),
            checkoutUrl
        });
    } catch (error) {
        // Bachs call failed: remove the pending record so it doesn't sit there forever
        if (pendingTx) {
            await Transaction.deleteOne({ _id: pendingTx._id, status: 'pending' }).catch(() => {});
        }
        console.error('[bachs initiate] error:', error.response?.data || error.message);
        res.status(500).json({ message: 'Could not start Bachs payment. Please try again.' });
    }
};

const verifyBachsFunding = async (req, res) => {
    try {
        const { reference } = req.params;

        const tx = await Transaction.findOne({ reference, user: req.user._id, provider: 'bachs' });
        if (!tx) return res.status(404).json({ message: 'Transaction not found' });

        const out = await settleBachsTransaction(tx);
        return sendVerifyResult(res, req.user._id, out);
    } catch (error) {
        console.error('[bachs verify] error:', error.response?.data || error.message);
        res.status(500).json({ message: 'Could not verify payment. Please try again.' });
    }
};

const bachsWebhook = async (req, res) => {
    try {
        if (!verifyBachsWebhook(req.body, req.headers)) {
            console.warn('[bachs webhook] invalid signature');
            return res.status(400).json({ message: 'Invalid signature' });
        }

        const payload = JSON.parse(req.body.toString());
        const eventType = payload.type || payload.event;

        // Either event only triggers a re-check with Bachs; nothing is credited from the body itself
        if (!['collection.succeeded', 'checkout.completed'].includes(eventType)) {
            return res.status(200).json({ message: 'Ignored' });
        }

        const { reference, checkoutId } = extractBachsReference(payload);
        const lookup = [];
        if (reference) lookup.push({ reference });
        if (checkoutId) lookup.push({ externalId: checkoutId });

        const tx = lookup.length
            ? await Transaction.findOne({ provider: 'bachs', $or: lookup })
            : null;

        if (!tx) {
            console.warn('[bachs webhook] no matching transaction', JSON.stringify({ reference, checkoutId }));
            // 200: retrying will not help, the reconciliation job handles real payments
            return res.status(200).json({ message: 'No matching transaction' });
        }

        // Never trust the webhook body for money: re-verify with Bachs
        const out = await settleBachsTransaction(tx);
        console.log('[bachs webhook]', tx.reference, JSON.stringify(out));
        return res.status(200).json({ message: 'OK' });
    } catch (error) {
        console.error('[bachs webhook] error:', error.response?.data || error.message);
        return res.status(500).json({ message: 'Processing error' });
    }
};

// ============================================================
// HISTORY + LOOKUP (unchanged)
// ============================================================
const getTransactionHistory = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const skip = (page - 1) * limit;

        const transactions = await Transaction.find({ user: req.user._id })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit);

        const total = await Transaction.countDocuments({ user: req.user._id });

        res.status(200).json({ transactions, total, page, pages: Math.ceil(total / limit) });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const lookupUser = async (req, res) => {
    try {
        const email = (req.query.email || '').trim();
        if (!email) return res.status(400).json({ message: 'Email is required' });

        const user = await User.findOne({
            email: new RegExp(`^${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
        });

        if (!user) return res.status(404).json({ message: 'No account found with this email.' });

        // Don't expose sensitive fields — return only what the sender needs to see
        res.json({ name: user.name, email: user.email });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

module.exports = {
    transferFunds, initiateFunding, verifyFunding, paystackWebhook, getTransactionHistory,
    initiateKorapayFunding, verifyKorapayFunding, korapayWebhook,
    initiateBachsFunding, verifyBachsFunding, bachsWebhook,
    lookupUser
};