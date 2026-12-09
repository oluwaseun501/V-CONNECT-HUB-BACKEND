const BillPricing = require('../models/BillPricing');
const BillPricingLog = require('../models/BillPricingLog');
const { getPricing } = require('../services/billPricingService');

/**
 * Admin controller for airtime/data pricing.
 * Every route using this must sit behind protect + admin (see adminRoutes.js).
 *
 * Rules enforced here:
 *  - numbers only, finite, never negative, never above a sane maximum
 *  - provider codes limited to letters, numbers, - and _ (they become Map keys in MongoDB)
 *  - every change is a single atomic update (two admins cannot overwrite each other)
 *  - every change is written to BillPricingLog (who, what, before, after)
 */

const CODE_RE    = /^[A-Za-z0-9_-]{1,64}$/;          // provider codes
const PACKAGE_RE = /^[\w .:+\/-]{1,100}$/;           // package codes (stored as values, not keys)
const MAX_MARKUP = 100000;                           // naira
const MAX_PRICE  = 1000000;                          // naira

const parseMoney = (value, max) => {
    if (value === '' || value === null || value === undefined) return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > max) return null;
    return Math.round(n * 100) / 100;
};

const plain = (doc) => doc.toObject({ flattenMaps: true });

const logChange = (req, action, before, after) =>
    BillPricingLog.create({
        admin: req.user?._id,
        adminEmail: req.user?.email,
        action,
        before,
        after
    }).catch((err) => console.error('[bill pricing] audit log failed:', err.message));

const fail = (res, err, label) => {
    console.error(`[bill pricing] ${label}:`, err.message);
    return res.status(500).json({ message: 'Could not update pricing. Please try again.' });
};

const reload = async () => plain(await getPricing());

// GET /api/admin/bill-pricing
const getBillPricing = async (req, res) => {
    try {
        res.json(await reload());
    } catch (err) {
        fail(res, err, 'get');
    }
};

// PUT /api/admin/bill-pricing/default-markup   { value }
const setDefaultMarkup = async (req, res) => {
    try {
        const value = parseMoney(req.body.value, MAX_MARKUP);
        if (value === null) {
            return res.status(400).json({ message: `Markup must be a number from 0 to ${MAX_MARKUP}` });
        }

        const before = (await getPricing()).defaultMarkup;
        await BillPricing.updateOne({ key: 'main' }, { $set: { defaultMarkup: value } }, { runValidators: true });

        logChange(req, 'default_markup', before, value);
        res.json(await reload());
    } catch (err) {
        fail(res, err, 'default markup');
    }
};

// PUT /api/admin/bill-pricing/network-markup   { providerCode, value }
const setNetworkMarkup = async (req, res) => {
    try {
        const { providerCode } = req.body;
        const value = parseMoney(req.body.value, MAX_MARKUP);

        if (!CODE_RE.test(providerCode || '')) {
            return res.status(400).json({ message: 'Invalid network code' });
        }
        if (value === null) {
            return res.status(400).json({ message: `Markup must be a number from 0 to ${MAX_MARKUP}` });
        }

        const pricing = await getPricing();
        const before = pricing.networkMarkups.get(providerCode) ?? null;

        await BillPricing.updateOne(
            { key: 'main' },
            { $set: { [`networkMarkups.${providerCode}`]: value } }
        );

        logChange(req, 'network_markup', { providerCode, value: before }, { providerCode, value });
        res.json(await reload());
    } catch (err) {
        fail(res, err, 'network markup');
    }
};

// DELETE /api/admin/bill-pricing/network-markup/:providerCode
const removeNetworkMarkup = async (req, res) => {
    try {
        const { providerCode } = req.params;
        if (!CODE_RE.test(providerCode || '')) {
            return res.status(400).json({ message: 'Invalid network code' });
        }

        const pricing = await getPricing();
        const before = pricing.networkMarkups.get(providerCode) ?? null;

        await BillPricing.updateOne({ key: 'main' }, { $unset: { [`networkMarkups.${providerCode}`]: '' } });

        logChange(req, 'network_markup_removed', { providerCode, value: before }, null);
        res.json(await reload());
    } catch (err) {
        fail(res, err, 'remove network markup');
    }
};

// PUT /api/admin/bill-pricing/plan-override   { providerCode, packageCode, packageName?, price }
const setPlanOverride = async (req, res) => {
    try {
        const { providerCode, packageCode } = req.body;
        const packageName = String(req.body.packageName || '').trim().slice(0, 100);
        const price = parseMoney(req.body.price, MAX_PRICE);

        if (!CODE_RE.test(providerCode || '')) {
            return res.status(400).json({ message: 'Invalid network code' });
        }
        if (!PACKAGE_RE.test(packageCode || '')) {
            return res.status(400).json({ message: 'Invalid plan code' });
        }
        if (price === null || price <= 0) {
            return res.status(400).json({ message: `Price must be a number above 0 and up to ${MAX_PRICE}` });
        }

        const pricing = await getPricing();
        const existing = pricing.planOverrides.find(
            (o) => o.providerCode === providerCode && o.packageCode === packageCode
        );
        const before = existing ? existing.price : null;

        // 1) Update the override if it already exists
        const updated = await BillPricing.updateOne(
            { key: 'main', planOverrides: { $elemMatch: { providerCode, packageCode } } },
            { $set: { 'planOverrides.$.price': price, 'planOverrides.$.packageName': packageName } },
            { runValidators: true }
        );

        // 2) Otherwise add it (the condition prevents duplicates if two requests race)
        if (!updated.matchedCount) {
            await BillPricing.updateOne(
                { key: 'main', planOverrides: { $not: { $elemMatch: { providerCode, packageCode } } } },
                { $push: { planOverrides: { providerCode, packageCode, packageName, price } } },
                { runValidators: true }
            );
        }

        logChange(req, 'plan_override', { providerCode, packageCode, price: before }, { providerCode, packageCode, price });
        res.json(await reload());
    } catch (err) {
        fail(res, err, 'plan override');
    }
};

// DELETE /api/admin/bill-pricing/plan-override?providerCode=...&packageCode=...
const removePlanOverride = async (req, res) => {
    try {
        const { providerCode, packageCode } = req.query;
        if (!CODE_RE.test(providerCode || '') || !PACKAGE_RE.test(packageCode || '')) {
            return res.status(400).json({ message: 'Invalid network or plan code' });
        }

        const pricing = await getPricing();
        const existing = pricing.planOverrides.find(
            (o) => o.providerCode === providerCode && o.packageCode === packageCode
        );

        await BillPricing.updateOne({ key: 'main' }, { $pull: { planOverrides: { providerCode, packageCode } } });

        logChange(req, 'plan_override_removed', { providerCode, packageCode, price: existing ? existing.price : null }, null);
        res.json(await reload());
    } catch (err) {
        fail(res, err, 'remove plan override');
    }
};

// PUT /api/admin/bill-pricing/hidden-providers   { providerCode, hidden }
const setProviderHidden = async (req, res) => {
    try {
        const { providerCode, hidden } = req.body;
        if (!CODE_RE.test(providerCode || '')) {
            return res.status(400).json({ message: 'Invalid network code' });
        }
        if (typeof hidden !== 'boolean') {
            return res.status(400).json({ message: 'hidden must be true or false' });
        }

        await getPricing();
        await BillPricing.updateOne(
            { key: 'main' },
            hidden ? { $addToSet: { hiddenProviders: providerCode } } : { $pull: { hiddenProviders: providerCode } }
        );

        logChange(req, 'provider_hidden', { providerCode }, { providerCode, hidden });
        res.json(await reload());
    } catch (err) {
        fail(res, err, 'hide provider');
    }
};

// PUT /api/admin/bill-pricing/hidden-packages   { providerCode, packageCode, hidden }
const setPackageHidden = async (req, res) => {
    try {
        const { providerCode, packageCode, hidden } = req.body;
        if (!CODE_RE.test(providerCode || '') || !PACKAGE_RE.test(packageCode || '')) {
            return res.status(400).json({ message: 'Invalid network or plan code' });
        }
        if (typeof hidden !== 'boolean') {
            return res.status(400).json({ message: 'hidden must be true or false' });
        }

        await getPricing();

        if (hidden) {
            await BillPricing.updateOne(
                { key: 'main', hiddenPackages: { $not: { $elemMatch: { providerCode, packageCode } } } },
                { $push: { hiddenPackages: { providerCode, packageCode } } }
            );
        } else {
            await BillPricing.updateOne({ key: 'main' }, { $pull: { hiddenPackages: { providerCode, packageCode } } });
        }

        logChange(req, 'package_hidden', { providerCode, packageCode }, { providerCode, packageCode, hidden });
        res.json(await reload());
    } catch (err) {
        fail(res, err, 'hide package');
    }
};

// PUT /api/admin/bill-pricing/cashback-share   { value }   (0 to 1, or null for the default)
const setCashbackShare = async (req, res) => {
    try {
        let value = null;
        if (req.body.value !== null && req.body.value !== '' && req.body.value !== undefined) {
            value = Number(req.body.value);
            if (!Number.isFinite(value) || value < 0 || value > 1) {
                return res.status(400).json({ message: 'Cashback share must be a number from 0 to 1, or empty for the default' });
            }
        }

        const before = (await getPricing()).cashbackShare;
        await BillPricing.updateOne({ key: 'main' }, { $set: { cashbackShare: value } }, { runValidators: true });

        logChange(req, 'cashback_share', before, value);
        res.json(await reload());
    } catch (err) {
        fail(res, err, 'cashback share');
    }
};

// GET /api/admin/bill-pricing/logs
const getPricingLogs = async (req, res) => {
    try {
        const logs = await BillPricingLog.find().sort({ createdAt: -1 }).limit(100).lean();
        res.json(logs);
    } catch (err) {
        fail(res, err, 'logs');
    }
};

module.exports = {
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
};