const mongoose = require('mongoose');

const billOrderSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['airtime', 'data'], required: true },
    description: { type: String, required: true },
    recipient: { type: String, required: true },
    providerCode: { type: String, required: true },
    packageCode: { type: String, default: null },
    amount: { type: Number, required: true },        // what the user paid us
    expectedCost: { type: Number, required: true },  // what AidaPay should charge us
    ref: { type: String, unique: true, required: true },
    providerHash: { type: String, default: null },
    status: {
        type: String,
        enum: ['pending', 'processing', 'successful', 'failed', 'review'],
        default: 'pending'
    },
    refunded: { type: Boolean, default: false },
    commission: { type: Number, default: null },
    cashback: { type: Number, default: 0 },
    cashbackPaid: { type: Boolean, default: false },
    note: { type: String, default: null },
    paidAt: { type: Date, default: null },
    lastCheckedAt: { type: Date, default: null }
}, { timestamps: true });

billOrderSchema.index({ user: 1, createdAt: -1 });
billOrderSchema.index({ status: 1, createdAt: 1 });

module.exports = mongoose.model('BillOrder', billOrderSchema);