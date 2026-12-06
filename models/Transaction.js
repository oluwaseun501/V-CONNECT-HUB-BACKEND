const mongoose = require('mongoose');

const transactionSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    reference: { type: String, unique: true, required: true },
    type: { type: String, enum: ['credit', 'debit', 'transfer'], required: true },
    amount: { type: Number, required: true },
    description: { type: String, required: true },
    status: {
        type: String,
        // 'review' = payment needs an admin to look at it (amount/currency mismatch)
        enum: ['pending', 'successful', 'failed', 'review'],
        default: 'pending'
    },

    // Funding payments
    provider: { type: String, default: null },     // 'korapay' | 'bachs' | 'paystack'
    externalId: { type: String, default: null },   // provider's own id (e.g. Bachs checkout id)
    paidAt: { type: Date, default: null },
    note: { type: String, default: null },

    meta: { type: mongoose.Schema.Types.Mixed, default: {} }
}, { timestamps: true });

// Used by the reconciliation job
transactionSchema.index({ status: 1, type: 1, createdAt: 1 });
// Used by webhooks that identify a payment by the provider's id
transactionSchema.index({ externalId: 1 }, { sparse: true });

module.exports = mongoose.model('Transaction', transactionSchema);