const User = require('../models/User');
const bcrypt = require('bcryptjs');

/**
 * Transaction PIN check with brute-force protection.
 *
 * - 5 wrong attempts lock the PIN for 15 minutes
 * - An attempt is counted BEFORE the PIN is compared (atomic $inc), so someone
 *   firing many guesses at the same moment cannot get more than 5 tries
 * - A correct PIN resets the counter
 *
 * Needs two fields on the User model: pinFailedAttempts (Number) and pinLockedUntil (Date)
 */

const MAX_ATTEMPTS = 5;
const LOCK_MS = 15 * 60 * 1000;

const lockMessage = (until) => {
    const minutes = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60000));
    return `Too many wrong PIN attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
};

const pinMiddleware = async (req, res, next) => {
    try {
        const transactionPin = req.headers['x-transaction-pin'];

        if (!transactionPin) {
            return res.status(400).json({ message: 'Transaction PIN is required' });
        }

        // Only a 4-digit PIN is valid, so do not spend time hashing anything else
        if (!/^\d{4}$/.test(String(transactionPin))) {
            return res.status(400).json({ message: 'Incorrect transaction PIN' });
        }

        const user = await User.findById(req.user._id).select('transactionPin pinFailedAttempts pinLockedUntil');
        if (!user) {
            return res.status(401).json({ message: 'Not authorized' });
        }

        if (!user.transactionPin) {
            return res.status(400).json({ message: 'Please set a transaction PIN before making purchases' });
        }

        // Still locked?
        if (user.pinLockedUntil && user.pinLockedUntil.getTime() > Date.now()) {
            return res.status(429).json({ message: lockMessage(user.pinLockedUntil) });
        }

        // Reserve this attempt first (atomic), then compare
        const reserved = await User.findByIdAndUpdate(
            user._id,
            { $inc: { pinFailedAttempts: 1 } },
            { returnDocument: 'after' }
        ).select('pinFailedAttempts');

        const attempts = reserved?.pinFailedAttempts || 0;

        // Parallel guesses beyond the limit are refused without even checking the PIN
        if (attempts > MAX_ATTEMPTS) {
            const until = new Date(Date.now() + LOCK_MS);
            await User.updateOne({ _id: user._id }, { $set: { pinLockedUntil: until, pinFailedAttempts: 0 } });
            return res.status(429).json({ message: lockMessage(until) });
        }

        const isMatch = await bcrypt.compare(String(transactionPin), user.transactionPin);

        if (!isMatch) {
            if (attempts >= MAX_ATTEMPTS) {
                const until = new Date(Date.now() + LOCK_MS);
                await User.updateOne({ _id: user._id }, { $set: { pinLockedUntil: until, pinFailedAttempts: 0 } });
                return res.status(429).json({ message: lockMessage(until) });
            }
            const left = MAX_ATTEMPTS - attempts;
            return res.status(400).json({
                message: `Incorrect transaction PIN. ${left} attempt${left === 1 ? '' : 's'} left.`
            });
        }

        // Correct PIN: clear the counter
        await User.updateOne({ _id: user._id }, { $set: { pinFailedAttempts: 0, pinLockedUntil: null } });

        next();
    } catch (error) {
        console.error('[pin] error:', error.message);
        res.status(500).json({ message: 'Could not verify your PIN. Please try again.' });
    }
};

module.exports = { pinMiddleware };