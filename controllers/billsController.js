const crypto = require('crypto');
const BillOrder = require('../models/BillOrder');
const { debitWallet, creditWallet } = require('../services/walletService');
const aida = require('../services/aidapayService');
const {
    getPricing,
    sellPrice,
    isProviderHidden,
    isPackageHidden
} = require('../services/billPricingService');

const PHONE_RE = /^0[789][01]\d{8}$/;
const newRef = () => `BILL-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
const SLUGS = { airtime: 'airtime-topup', data: 'data-bundle-sme' };

// ============================================================
// Refund exactly once: only one caller can flip the order to failed
// ============================================================
const refundOrder = async (orderId, status, note) => {
    const order = await BillOrder.findOneAndUpdate(
        { _id: orderId, status: { $in: ['pending', 'processing', 'review'] }, refunded: false },
        { $set: { status, refunded: true, note } },
        { new: true }
    );
    if (!order) return null;

    try {
        await creditWallet(order.user, order.amount, `Refund: ${order.description}`);
    } catch (err) {
        console.error('[bills] CRITICAL refund failed for', order.ref, err.message);
        await BillOrder.updateOne(
            { _id: order._id },
            { $set: { status: 'review', refunded: false, note: 'Refund failed, refund manually' } }
        );
    }
    return order;
};

// ============================================================
// CASHBACK (paid out of real profit, never on top of it)
//   Cashback share comes from the admin pricing page (cashbackShare).
//   If it is empty, falls back to BILLS_CASHBACK_SHARE (default 0.3).
//   BILLS_FEE_RATE      estimated wallet-funding fee (default 0.015 = 1.5%)
//   BILLS_CASHBACK_CAP  max cashback per order in naira (default 50)
// ============================================================
const DEFAULT_SHARE = Number(process.env.BILLS_CASHBACK_SHARE ?? 0.3);
const FEE_RATE = Number(process.env.BILLS_FEE_RATE ?? 0.015);
const CASHBACK_CAP = Number(process.env.BILLS_CASHBACK_CAP ?? 50);

const calcCashback = (order, txn, share) => {
    const commission = Number(txn?.commission);
    if (!Number.isFinite(commission) || commission <= 0) return 0;

    const markup = Number(order.amount) - Number(order.expectedCost);   // your data markup (0 for airtime)
    const fee = Number(order.amount) * FEE_RATE;                        // estimated funding fee
    const profit = commission + markup - fee;
    if (!(profit > 0)) return 0;

    const raw = profit * share;
    return Math.min(Math.floor(raw * 100) / 100, CASHBACK_CAP);
};

// Pays cashback ONCE per order (claimed atomically before crediting)
const payCashback = async (order, txn) => {
    try {
        let share = DEFAULT_SHARE;
        try {
            const pricing = await getPricing();
            if (pricing.cashbackShare !== null && pricing.cashbackShare !== undefined) {
                share = Number(pricing.cashbackShare);
            }
        } catch (err) {
            console.error('[bills] could not load cashback share, using default', err.message);
        }
        if (!Number.isFinite(share) || share <= 0) return 0;

        const amount = calcCashback(order, txn, share);
        if (!(amount > 0)) return 0;

        const claimed = await BillOrder.findOneAndUpdate(
            { _id: order._id, status: 'successful', cashbackPaid: false },
            { $set: { cashbackPaid: true, cashback: amount } },
            { new: true }
        );
        if (!claimed) return 0;

        try {
            await creditWallet(order.user, amount, `Cashback: ${order.description}`);
        } catch (err) {
            // Undo the claim so it can be fixed by hand
            await BillOrder.updateOne({ _id: order._id }, { $set: { cashbackPaid: false, cashback: 0 } });
            console.error('[bills] cashback credit failed', order.ref, err.message);
            return 0;
        }
        return amount;
    } catch (err) {
        console.error('[bills] cashback error', order.ref, err.message);
        return 0;
    }
};

// ============================================================
// Mark an order successful (once), and check the price AidaPay charged us
// ============================================================
const markSuccessful = async (order, txn) => {
    const priceOk = !txn || txn.amount == null || Number(txn.amount) === Number(order.expectedCost);
    if (!priceOk) {
        console.error('[bills] PRICE MISMATCH', order.ref, 'expected', order.expectedCost, 'got', txn.amount);
    }

    const updated = await BillOrder.findOneAndUpdate(
        { _id: order._id, status: { $in: ['pending', 'processing', 'review'] }, refunded: false },
        {
            $set: {
                status: 'successful',
                providerHash: txn?.transaction_hash || order.providerHash,
                commission: txn?.commission ?? null,
                paidAt: new Date(),
                note: priceOk
                    ? null
                    : `Price mismatch: expected ${order.expectedCost}, provider charged ${txn.amount}`
            }
        },
        { new: true }
    );

    // Only the caller that actually flipped the order to successful gets a result here.
    // No cashback if the price did not match what we expected.
    if (updated && priceOk) {
        await payCashback(updated, txn);
    }
    return updated;
};

// ============================================================
// Apply a status reported by AidaPay (webhook, buy response or reconcile job)
// ============================================================
const applyStatus = async (order, status, txn) => {
    if (status === 'Completed') return markSuccessful(order, txn);

    if (status === 'Refund' || status === 'Cancelled') {
        return refundOrder(order._id, 'failed', `Provider status: ${status}`);
    }

    // Processing / Pending: just wait for the next update
    const set = { status: 'processing' };
    if (txn?.transaction_hash) set.providerHash = txn.transaction_hash;
    return BillOrder.updateOne({ _id: order._id, status: 'pending' }, { $set: set });
};

// ============================================================
// Run one purchase: record, debit, call AidaPay, settle
// ============================================================
const runPurchase = async ({
    userId, type, description, recipient, providerCode, packageCode, amount, expectedCost, buyBody
}) => {
    const ref = newRef();

    // Record first, so a webhook can never arrive for an unknown ref
    const order = await BillOrder.create({
        user: userId, type, description, recipient, providerCode, packageCode,
        amount, expectedCost, ref, status: 'pending'
    });

    // Take the user's money first (atomic balance check)
    try {
        await debitWallet(userId, amount, description);
    } catch (err) {
        await BillOrder.deleteOne({ _id: order._id });
        throw err;
    }

    const result = await aida.buy({ ...buyBody, ref });

    if (result.outcome === 'accepted') {
        await applyStatus(order, result.transaction.status, result.transaction);
    } else if (result.outcome === 'rejected') {
        // Provider clearly said no, so the user was never served: refund
        console.error('[bills] provider rejected', ref, result.message);
        await refundOrder(order._id, 'failed', `Rejected: ${result.message}`);
    } else {
        // Unknown outcome: the order may have gone through. DO NOT refund.
        console.error('[bills] unknown outcome, waiting for webhook', ref, result.message || '');
        await BillOrder.updateOne(
            { _id: order._id },
            { $set: { note: 'No clear response from provider, waiting for webhook' } }
        );
    }

    return BillOrder.findById(order._id);
};

const sendResult = (res, order) => {
    if (order.status === 'successful') {
        return res.status(200).json({
            message: order.cashback > 0
                ? `Purchase successful. You earned ₦${order.cashback} cashback!`
                : 'Purchase successful',
            status: 'successful',
            reference: order.ref,
            cashback: order.cashback || 0
        });
    }
    if (order.status === 'failed') {
        return res.status(400).json({
            message: 'Purchase could not be completed. You have not been charged.',
            status: 'failed'
        });
    }
    return res.status(202).json({
        message: 'Your order is being processed. Check My Orders shortly.',
        status: order.status,
        reference: order.ref
    });
};

const handleError = (res, err) => {
    if (err.message === 'Insufficient wallet balance') {
        return res.status(400).json({ message: err.message });
    }
    console.error('[bills] error:', err.response?.data || err.message);
    return res.status(500).json({ message: 'Could not process your request. Please try again.' });
};

// ============================================================
// Lists for the frontend (hidden networks and plans are removed here)
// ============================================================
const listProviders = async (req, res) => {
    try {
        const slug = SLUGS[req.params.type];
        if (!slug) return res.status(400).json({ message: 'Unknown type' });

        const [providers, pricing] = await Promise.all([aida.getProviders(slug), getPricing()]);

        res.json(
            providers
                .filter((p) => !isProviderHidden(pricing, p.provider_code))
                .map((p) => ({
                    name: p.provider_name,
                    code: p.provider_code,
                    min: p.min_amount,
                    max: p.max_amount
                }))
        );
    } catch (err) {
        handleError(res, err);
    }
};

const listPackages = async (req, res) => {
    try {
        const { providerCode } = req.params;
        const pricing = await getPricing();

        if (isProviderHidden(pricing, providerCode)) return res.json([]);

        const packages = await aida.getPackages(providerCode);
        const out = [];

        for (const p of packages) {
            if (isPackageHidden(pricing, providerCode, p.package_api_code)) continue;
            try {
                out.push({
                    name: p.package_name,
                    code: p.package_api_code,
                    price: sellPrice(pricing, providerCode, p.package_api_code, p.package_amount)
                });
            } catch (err) {
                // Bad or missing cost from the provider: skip this one plan, keep the rest
                console.error('[bills] skipping plan with invalid cost', providerCode, p.package_api_code);
            }
        }

        res.json(out);
    } catch (err) {
        handleError(res, err);
    }
};

// ============================================================
// Purchases
// ============================================================
const buyAirtime = async (req, res) => {
    try {
        const { providerCode, recipient, amount } = req.body;
        const amt = Number(amount);

        if (!providerCode || !PHONE_RE.test(String(recipient || ''))) {
            return res.status(400).json({ message: 'Enter a valid Nigerian phone number' });
        }
        if (!Number.isInteger(amt)) {
            return res.status(400).json({ message: 'Enter a valid amount' });
        }

        const pricing = await getPricing();
        if (isProviderHidden(pricing, providerCode)) {
            return res.status(400).json({ message: 'This network is not available right now' });
        }

        // Check the provider and limits on the server, never trust the frontend
        const providers = await aida.getProviders('airtime-topup');
        const provider = providers.find((p) => p.provider_code === providerCode);
        if (!provider) return res.status(400).json({ message: 'Invalid network' });

        const min = Math.max(50, Number(provider.min_amount) || 50);
        const max = Number(provider.max_amount) || 50000;
        if (amt < min || amt > max) {
            return res.status(400).json({ message: `Amount must be between ₦${min} and ₦${max}` });
        }

        const order = await runPurchase({
            userId: req.user._id,
            type: 'airtime',
            description: `${provider.provider_name} airtime for ${recipient}`,
            recipient,
            providerCode,
            packageCode: null,
            amount: amt,
            expectedCost: amt,
            buyBody: { recipient, provider_code: providerCode, amount: String(amt) }
        });
        return sendResult(res, order);
    } catch (err) {
        handleError(res, err);
    }
};

const buyData = async (req, res) => {
    try {
        const { providerCode, packageCode, recipient, expectedPrice } = req.body;

        if (!providerCode || !packageCode || !PHONE_RE.test(String(recipient || ''))) {
            return res.status(400).json({ message: 'Enter a valid phone number and choose a plan' });
        }

        const pricing = await getPricing();
        if (isPackageHidden(pricing, providerCode, packageCode)) {
            return res.status(400).json({ message: 'This plan is not available' });
        }

        // The cost comes from AidaPay and the price from YOUR rules. Never from the browser.
        const packages = await aida.getPackages(providerCode);
        const pkg = packages.find((p) => p.package_api_code === packageCode);
        if (!pkg) return res.status(400).json({ message: 'This plan is not available' });

        let cost;
        let price;
        try {
            cost = Number(pkg.package_amount);
            price = sellPrice(pricing, providerCode, packageCode, cost);
        } catch (err) {
            console.error('[bills] invalid plan cost', providerCode, packageCode);
            return res.status(400).json({ message: 'This plan is not available' });
        }

        // If the price changed since the user saw it, ask them to confirm the new one
        if (expectedPrice !== undefined && expectedPrice !== null) {
            if (Math.abs(Number(expectedPrice) - price) > 0.01) {
                return res.status(409).json({
                    message: 'The price of this plan has changed. Please review and try again.',
                    price
                });
            }
        }

        const order = await runPurchase({
            userId: req.user._id,
            type: 'data',
            description: `${pkg.package_name} data for ${recipient}`,
            recipient,
            providerCode,
            packageCode,
            amount: price,
            expectedCost: cost,
            buyBody: { recipient, provider_code: providerCode, package_code: packageCode }
        });
        return sendResult(res, order);
    } catch (err) {
        handleError(res, err);
    }
};

// ============================================================
// Order history + status (the frontend polls this, it reads YOUR database only)
// ============================================================
const getMyBillOrders = async (req, res) => {
    try {
        const orders = await BillOrder.find({ user: req.user._id })
            .sort({ createdAt: -1 })
            .limit(50)
            .select('type description amount status cashback createdAt ref');
        res.json(orders);
    } catch (err) {
        handleError(res, err);
    }
};

const getBillOrderStatus = async (req, res) => {
    try {
        const order = await BillOrder.findOne({ ref: req.params.ref, user: req.user._id })
            .select('status description amount cashback ref');
        if (!order) return res.status(404).json({ message: 'Order not found' });

        res.json({
            status: order.status,
            description: order.description,
            amount: order.amount,
            cashback: order.cashback || 0,
            reference: order.ref
        });
    } catch (err) {
        handleError(res, err);
    }
};

// ============================================================
// Webhook (public route, protected by signature check)
// ============================================================
const aidapayWebhook = async (req, res) => {
    try {
        if (!aida.verifyWebhook(req.body, req.headers)) {
            console.warn('[aidapay webhook] invalid signature');
            return res.status(403).json({ message: 'Invalid signature' });
        }

        const p = JSON.parse(req.body.toString());
        if (p.type !== 'transaction') return res.status(200).json({ message: 'Ignored' });

        const order = await BillOrder.findOne({ ref: p.ref });
        if (!order) return res.status(200).json({ message: 'No matching order' });

        await applyStatus(order, p.status, p);
        console.log('[aidapay webhook]', order.ref, p.status);
        return res.status(200).json({ message: 'OK' });
    } catch (err) {
        console.error('[aidapay webhook] error:', err.message);
        // 500 so AidaPay retries instead of thinking it was delivered
        return res.status(500).json({ message: 'Processing error' });
    }
};

module.exports = {
    listProviders,
    listPackages,
    buyAirtime,
    buyData,
    getMyBillOrders,
    getBillOrderStatus,
    aidapayWebhook,
    applyStatus
};