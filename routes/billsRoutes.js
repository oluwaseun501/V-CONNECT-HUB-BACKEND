const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { pinMiddleware } = require('../middleware/pinMiddleware');
const {
    listProviders,
    listPackages,
    buyAirtime,
    buyData,
    getMyBillOrders,
    getBillOrderStatus,
    aidapayWebhook
} = require('../controllers/billsController');

// Public, protected by signature check
router.post('/webhook/aidapay', aidapayWebhook);

// Everything below needs a logged-in user
router.use(protect);

// Limit purchases per user (not per IP)
const buyLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    keyGenerator: (req) => req.user._id.toString(),
    message: { message: 'Too many purchases, please wait a minute' }
});

router.get('/providers/:type', listProviders);
router.get('/packages/:providerCode', listPackages);
router.get('/orders', getMyBillOrders);
router.get('/orders/:ref', getBillOrderStatus);

// Buying requires the user's PIN
router.post('/airtime', buyLimiter, pinMiddleware, buyAirtime);
router.post('/data', buyLimiter, pinMiddleware, buyData);

module.exports = router;