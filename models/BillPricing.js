const mongoose = require('mongoose');

const planOverrideSchema = new mongoose.Schema({
    providerCode: { type: String, required: true },
    packageCode:  { type: String, required: true },
    packageName:  { type: String, default: '', maxlength: 100 },
    price:        { type: Number, required: true, min: 0 }
}, { _id: false });

const hiddenPackageSchema = new mongoose.Schema({
    providerCode: { type: String, required: true },
    packageCode:  { type: String, required: true }
}, { _id: false });

const billPricingSchema = new mongoose.Schema({
    // Single-document collection: always key = 'main'.
    // unique makes the "two requests created it at once" catch in getPricing work.
    key: { type: String, required: true, unique: true, default: 'main' },

    // Flat naira amount added to the provider's cost when there is no plan override
    defaultMarkup: { type: Number, default: 0, min: 0 },

    // Per-provider markup, e.g. { mtn: 20, airtel: 15 }.
    // Must be a Map: billPricingService calls networkMarkups.get(providerCode)
    networkMarkups: { type: Map, of: Number, default: () => new Map() },

    // Fixed selling price for one specific plan (beats the markups)
    planOverrides: { type: [planOverrideSchema], default: [] },

    hiddenProviders: { type: [String], default: [] },
    hiddenPackages:  { type: [hiddenPackageSchema], default: [] },

    // Fraction of profit paid back as cashback (0.3 = 30%).
    // null = fall back to BILLS_CASHBACK_SHARE from .env
    cashbackShare: { type: Number, default: null, min: 0, max: 1 }
}, { timestamps: true });

module.exports = mongoose.model('BillPricing', billPricingSchema);