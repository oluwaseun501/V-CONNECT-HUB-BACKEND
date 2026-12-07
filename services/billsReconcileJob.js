const BillOrder = require('../models/BillOrder');
const aida = require('./aidapayService');
const { applyStatus } = require('../controllers/billsController');

// Safety net for missed webhooks.
// AidaPay allows only 3 status requests per 5 minutes, so this makes 1 call per 2 minutes.
const INTERVAL_MS = 2 * 60 * 1000;
const MIN_AGE_MS = 3 * 60 * 1000;          // give the webhook a head start
const REVIEW_AFTER_MS = 60 * 60 * 1000;    // stop requerying after 1 hour

let running = false;
let backoffUntil = 0;

const tick = async () => {
    if (running || Date.now() < backoffUntil) return;
    running = true;

    try {
        // Too old: stop asking AidaPay and flag it for you.
        // NEVER refunded automatically. A late webhook can still settle it.
        await BillOrder.updateMany(
            {
                status: { $in: ['pending', 'processing'] },
                createdAt: { $lt: new Date(Date.now() - REVIEW_AFTER_MS) }
            },
            {
                $set: {
                    status: 'review',
                    note: 'Unresolved after 1 hour. Check the AidaPay dashboard, refund manually only if it failed.'
                }
            }
        );

        // The order checked longest ago goes first, so every order gets a turn
        const order = await BillOrder.findOne({
            status: { $in: ['pending', 'processing'] },
            createdAt: { $lt: new Date(Date.now() - MIN_AGE_MS) }
        }).sort({ lastCheckedAt: 1, createdAt: 1 });

        if (!order) return;

        await BillOrder.updateOne({ _id: order._id }, { $set: { lastCheckedAt: new Date() } });

        const r = await aida.getTransaction(order.ref);
        if (r.ok) {
            await applyStatus(order, r.transaction.status, r.transaction);
            console.log('[bills reconcile]', order.ref, r.transaction.status);
        } else if (r.reason === 'rate_limited') {
            backoffUntil = Date.now() + 5 * 60 * 1000;
            console.warn('[bills reconcile] rate limited, pausing 5 minutes');
        } else {
            console.warn('[bills reconcile] could not check', order.ref, r.reason, r.status || '');
        }
    } catch (err) {
        console.error('[bills reconcile] error:', err.message);
    } finally {
        running = false;
    }
};

const startBillsReconcileJob = () => {
    setInterval(tick, INTERVAL_MS);
    console.log('[bills reconcile] started');
};

module.exports = { startBillsReconcileJob };