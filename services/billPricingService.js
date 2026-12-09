const BillPricing = require('../models/BillPricing');

// Load the single pricing document (creates it with defaults the first time)
const getPricing = async () => {
    let doc = await BillPricing.findOne({ key: 'main' });
    if (!doc) {
        try {
            doc = await BillPricing.create({ key: 'main' });
        } catch (err) {
            // Two requests created it at once: just read the winner
            doc = await BillPricing.findOne({ key: 'main' });
        }
    }
    // Never continue with a missing document, or every price below would crash
    if (!doc) throw new Error('Bill pricing settings could not be loaded');
    return doc;
};

const markupFor = (pricing, providerCode) => {
    const m = pricing.networkMarkups?.get(providerCode);
    return Number.isFinite(m) ? m : (pricing.defaultMarkup || 0);
};

const findOverride = (pricing, providerCode, packageCode) =>
    pricing.planOverrides.find(
        (o) => o.providerCode === providerCode && o.packageCode === packageCode
    );

// The price the USER pays. It can never go below the provider's cost,
// so a typo or a bad setting cannot make you sell at a loss.
const sellPrice = (pricing, providerCode, packageCode, cost) => {
    const costNum = Number(cost);

    // If the provider's cost is missing or zero (for example after an API change),
    // refuse to price it. Otherwise a plan could be sold for free.
    if (!Number.isFinite(costNum) || costNum <= 0) {
        throw new Error('Invalid provider cost');
    }

    const override = findOverride(pricing, providerCode, packageCode);
    const overridePrice = override ? Number(override.price) : NaN;

    let price = Number.isFinite(overridePrice)
        ? overridePrice
        : costNum + markupFor(pricing, providerCode);

    // A corrupted value must not turn into NaN, because Math.max(NaN, x) is NaN
    if (!Number.isFinite(price)) price = costNum;

    price = Math.max(price, costNum);
    return Math.round(price * 100) / 100;
};

const isProviderHidden = (pricing, providerCode) =>
    pricing.hiddenProviders.includes(providerCode);

const isPackageHidden = (pricing, providerCode, packageCode) =>
    isProviderHidden(pricing, providerCode) ||
    pricing.hiddenPackages.some(
        (h) => h.providerCode === providerCode && h.packageCode === packageCode
    );

module.exports = {
    getPricing,
    markupFor,
    findOverride,
    sellPrice,
    isProviderHidden,
    isPackageHidden
};