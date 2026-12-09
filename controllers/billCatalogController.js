const aida = require('../services/aidapayService');
const {
    getPricing,
    markupFor,
    findOverride,
    sellPrice,
    isProviderHidden,
    isPackageHidden
} = require('../services/billPricingService');

/**
 * Admin-only catalog for the Bills Pricing page.
 * Every route using this must sit behind protect + admin (see adminRoutes.js).
 *
 * Unlike the user-facing lists, hidden networks and plans ARE included here
 * (with hidden: true), so you can see them and unhide them.
 */

const SLUGS = { airtime: 'airtime-topup', data: 'data-bundle-sme' };
const CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const round2 = (n) => Math.round(n * 100) / 100;

const fail = (res, err, label) => {
    console.error(`[bill catalog] ${label}:`, err.response?.data || err.message);
    return res.status(500).json({ message: 'Could not load the catalog. Please try again.' });
};

// GET /api/admin/bill-catalog/providers/:type     type = airtime | data
const listCatalogProviders = async (req, res) => {
    try {
        const slug = SLUGS[req.params.type];
        if (!slug) return res.status(400).json({ message: 'Unknown type' });

        const [providers, pricing] = await Promise.all([aida.getProviders(slug), getPricing()]);

        res.json(
            providers.map((p) => ({
                name: p.provider_name,
                code: p.provider_code,
                min: p.min_amount,
                max: p.max_amount,
                hidden: isProviderHidden(pricing, p.provider_code),
                networkMarkup: pricing.networkMarkups.get(p.provider_code) ?? null
            }))
        );
    } catch (err) {
        fail(res, err, 'providers');
    }
};

// GET /api/admin/bill-catalog/packages/:providerCode
const listCatalogPackages = async (req, res) => {
    try {
        const { providerCode } = req.params;
        if (!CODE_RE.test(providerCode || '')) {
            return res.status(400).json({ message: 'Invalid network code' });
        }

        const [packages, pricing] = await Promise.all([aida.getPackages(providerCode), getPricing()]);

        const list = packages.map((p) => {
            const cost = Number(p.package_amount);
            const override = findOverride(pricing, providerCode, p.package_api_code);

            let price = null;
            let problem = null;
            try {
                price = sellPrice(pricing, providerCode, p.package_api_code, cost);
            } catch (err) {
                problem = 'Provider cost is missing or zero, this plan will not be sold';
            }

            return {
                name: p.package_name,
                code: p.package_api_code,
                cost: Number.isFinite(cost) ? cost : null,
                price,
                profit: price !== null ? round2(price - cost) : null,
                overridden: Boolean(override),
                overridePrice: override ? override.price : null,
                // True when the override is below cost and was raised to cost automatically
                overrideBelowCost: Boolean(override) && price !== null && Number(override.price) < cost,
                hidden: isPackageHidden(pricing, providerCode, p.package_api_code),
                problem
            };
        });

        res.json({
            providerCode,
            providerHidden: isProviderHidden(pricing, providerCode),
            defaultMarkup: pricing.defaultMarkup,
            networkMarkup: pricing.networkMarkups.get(providerCode) ?? null,
            appliedMarkup: markupFor(pricing, providerCode),
            packages: list
        });
    } catch (err) {
        fail(res, err, 'packages');
    }
};

module.exports = { listCatalogProviders, listCatalogPackages };