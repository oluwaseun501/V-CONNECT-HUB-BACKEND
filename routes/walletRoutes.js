const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { pinMiddleware } = require('../middleware/pinMiddleware');
// const { verifiedMiddleware } = require('../middleware/verifiedMiddleware');
const {
    transferFunds, initiateFunding, verifyFunding, paystackWebhook, getTransactionHistory,
    initiateKorapayFunding, verifyKorapayFunding, korapayWebhook,
    initiateBachsFunding, verifyBachsFunding, bachsWebhook,
    lookupUser
} = require('../controllers/walletController');

// Webhooks (public, protected by signature checks)
router.post('/webhook/paystack', paystackWebhook);
router.post('/webhook/korapay', korapayWebhook);
router.post('/webhook/bachs', bachsWebhook);

// Protected
router.use(protect);
router.get('/verify/:reference', verifyFunding);
router.get('/transactions', getTransactionHistory);
router.post('/fund/korapay', initiateKorapayFunding);
router.post('/fund/bachs', initiateBachsFunding);
router.get('/lookup-user', lookupUser);
router.get('/verify/korapay/:reference', verifyKorapayFunding);
router.get('/verify/bachs/:reference', verifyBachsFunding);

// Fund wallet (Paystack)
router.post('/fund', initiateFunding);

// Transfer — requires PIN
router.post('/transfer', pinMiddleware, transferFunds);

module.exports = router;