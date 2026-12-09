const jwt = require('jsonwebtoken');
const User = require('../models/User');

const protect = async (req, res, next) => {
    const header = req.headers.authorization;

    if (!header || !header.startsWith('Bearer ')) {
        return res.status(401).json({ message: 'No token provided' });
    }

    try {
        const decoded = jwt.verify(header.split(' ')[1], process.env.JWT_SECRET);
        const user = await User.findById(decoded.id).select('-password');

        // A valid token for a user that no longer exists must not get through
        if (!user) {
            return res.status(401).json({ message: 'Not authorized' });
        }

        req.user = user;
    } catch (error) {
        return res.status(401).json({ message: 'Not authorized' });
    }

    // next() is called outside the try, so an error in a later handler
    // can never be mistaken for a bad token
    next();
};

const admin = (req, res, next) => {
    if (req.user && req.user.isAdmin) {
        next();
    } else {
        res.status(403).json({ message: 'Admin access only' });
    }
};

module.exports = { protect, admin };