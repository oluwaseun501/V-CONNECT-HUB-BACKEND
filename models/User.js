const mongoose = require('mongoose');

const userSchema = mongoose.Schema({
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    password: { type: String, default: null },
    googleId: { type: String, default: null },
    avatar: { type: String, default: null },
    balance: { type: Number, default: 0 },

    // Money held in escrow for this user (earned but not yet released). Not withdrawable.
    pendingBalance: { type: Number, default: 0 },

    // Paid the one-time activation fee (unlocks freelance, earn, ads)
    isActivated: { type: Boolean, default: false },
    activatedAt: { type: Date, default: null },

    isAdmin: { type: Boolean, default: false },
    passwordResetToken: { type: String, default: null },
    passwordResetExpires: { type: Date, default: null },
    isEmailVerified: { type: Boolean, default: false },
    emailVerificationToken: { type: String, default: null },
    transactionPin: { type: String, default: null },

    // PIN brute-force protection (see middleware/pinMiddleware.js)
    pinFailedAttempts: { type: Number, default: 0 },
    pinLockedUntil: { type: Date, default: null }
}, { timestamps: true });

module.exports = mongoose.model('User', userSchema);