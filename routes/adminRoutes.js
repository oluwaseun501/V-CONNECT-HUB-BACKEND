const express = require('express');
const router = express.Router();
const { protect, admin } = require('../middleware/authMiddleware');
const {
    getDashboardStats,
    getAllUsers,
    getUserById,
    updateUser,
    deleteUser,
    fundUserWallet,
    debitUserWallet,
    getAllTransactions,
    getAllOrders,
    markOrderComplete,       // ← NEW
    getSettings,
    updateSettings,
    approveTransaction,
    rejectTransaction,
} = require('../controllers/adminController');

const { getAllProviders, addProvider, updateProvider, setActiveProvider, deleteProvider } = require('../controllers/providerController');

const { getOverrides, upsertOverride, deleteOverride } = require('../controllers/priceOverrideController');

const {
    getBillPricing,
    setDefaultMarkup,
    setNetworkMarkup,
    removeNetworkMarkup,
    setPlanOverride,
    removePlanOverride,
    setProviderHidden,
    setPackageHidden,
    setCashbackShare,
    getPricingLogs
} = require('../controllers/billPricingController');
const { listCatalogProviders, listCatalogPackages } = require('../controllers/billCatalogController');

// Public — no admin middleware
router.get('/public/maintenance', async (req, res) => {
    const SiteConfig = require('../models/SiteConfig');
    try {
        const config = await SiteConfig.findOne().lean();
        res.json({ maintenanceMode: config?.maintenanceMode ?? false, maintenanceMessage: config?.maintenanceMessage ?? '' });
    } catch { res.json({ maintenanceMode: false }); }
});

router.use(protect, admin);  // ← everything below requires auth

router.get('/settings', getSettings);
router.put('/settings', updateSettings);

router.get('/stats', getDashboardStats);
router.get('/users', getAllUsers);
router.get('/users/:id', getUserById);
router.put('/users/:id', updateUser);
router.delete('/users/:id', deleteUser);
router.post('/users/:id/fund', fundUserWallet);
router.post('/users/:id/debit', debitUserWallet);

router.get('/transactions', getAllTransactions);
router.put('/transactions/:id/approve', approveTransaction);
router.put('/transactions/:id/reject', rejectTransaction);

router.get('/orders', getAllOrders);
router.put('/orders/:id/complete', markOrderComplete);   // ← NEW

router.get('/providers',                getAllProviders);
router.post('/providers',               addProvider);
router.put('/providers/:id',            updateProvider);
router.patch('/providers/:id/activate', setActiveProvider);
router.delete('/providers/:id',         deleteProvider);

// Price overrides
router.get('/price-overrides',      getOverrides);
router.post('/price-overrides',     upsertOverride);
router.delete('/price-overrides/:id', deleteOverride);

// Bill pricing (airtime & data)
router.get('/bill-pricing',                               getBillPricing);
router.put('/bill-pricing/default-markup',                setDefaultMarkup);
router.put('/bill-pricing/network-markup',                setNetworkMarkup);
router.delete('/bill-pricing/network-markup/:providerCode', removeNetworkMarkup);
router.put('/bill-pricing/plan-override',                 setPlanOverride);
router.delete('/bill-pricing/plan-override',              removePlanOverride);
router.put('/bill-pricing/hidden-providers',              setProviderHidden);
router.put('/bill-pricing/hidden-packages',               setPackageHidden);
router.put('/bill-pricing/cashback-share',                setCashbackShare);
router.get('/bill-catalog/providers/:type',      listCatalogProviders);
router.get('/bill-catalog/packages/:providerCode', listCatalogPackages);
router.get('/bill-pricing/logs', getPricingLogs);

module.exports = router;