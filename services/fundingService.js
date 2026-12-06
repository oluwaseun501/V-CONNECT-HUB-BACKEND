const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const User = require('../models/User');

const settleFunding = async ({ reference, providerStatus, providerAmount, provider }) => {
   if (providerStatus === 'pending') return { ok: false, reason: 'pending' };
if (providerStatus !== 'success') return { ok: false, reason: 'not_successful' };

    const session = await mongoose.startSession();
    try {
        let result;
        await session.withTransaction(async () => {
            // Claim: only one caller can flip pending -> successful
            const tx = await Transaction.findOneAndUpdate(
                { reference, type: 'credit', status: 'pending' },
                { $set: { status: 'successful', provider, paidAt: new Date() } },
                { new: true, session }
            );

         if (!tx) {
    const existing = await Transaction.findOne({ reference })
        .select('status')
        .session(session);

    if (!existing) result = { ok: false, reason: 'unknown_reference' };
    else if (existing.status === 'successful') result = { ok: true, already: true };
    else if (existing.status === 'review') result = { ok: false, reason: 'review' };
    else result = { ok: false, reason: 'not_successful' };
    return;
}

            // Never credit if the provider amount differs from what we expected
            if (Number(providerAmount) !== Number(tx.amount)) {
                const err = new Error('AMOUNT_MISMATCH');
                err.code = 'AMOUNT_MISMATCH';
                throw err; // rolls back the claim
            }

            const user = await User.findByIdAndUpdate(
                tx.user,
                { $inc: { balance: tx.amount } },
                { new: true, session }
            );
            if (!user) throw new Error('USER_NOT_FOUND');

            result = { ok: true, credited: true, balance: user.balance };
        });
        return result;
    } catch (err) {
        if (err.code === 'AMOUNT_MISMATCH') {
            await Transaction.updateOne(
                { reference, status: 'pending' },
                { $set: { status: 'review', note: `Amount mismatch. Provider reported ${providerAmount}` } }
            );
            return { ok: false, reason: 'amount_mismatch' };
        }
        throw err;
    } finally {
        session.endSession();
    }
};

module.exports = { settleFunding };