const mongoose = require('mongoose');

// One row per pricing change: who changed what, the old value and the new value
const billPricingLogSchema = new mongoose.Schema({
    admin: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    adminEmail: { type: String, default: null },
    action: { type: String, required: true },
    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after: { type: mongoose.Schema.Types.Mixed, default: null }
}, { timestamps: true });

billPricingLogSchema.index({ createdAt: -1 });

module.exports = mongoose.model('BillPricingLog', billPricingLogSchema);