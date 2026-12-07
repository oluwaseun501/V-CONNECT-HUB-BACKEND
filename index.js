const dotenv = require('dotenv');
dotenv.config();
process.on('uncaughtException', (err) => {
    console.error('[FATAL] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason) => {
    console.error('[FATAL] Unhandled Rejection:', reason);
});

const express = require('express');
const cors = require('cors');
const connectDB = require('./config/db');
const { startOrderCron } = require('./utils/orderCron');
const { startPaymentReconcileJob } = require('./services/paymentReconcileJob');
const { startBillsReconcileJob } = require('./services/billsReconcileJob');

const authRoutes           = require('./routes/authRoutes');
const walletRoutes         = require('./routes/walletRoutes');
const billsRoutes          = require('./routes/billsRoutes');
const transactionRoutes    = require('./routes/transactionRoutes');
const adminRoutes          = require('./routes/adminRoutes');
const virtualNumberRoutes  = require('./routes/virtualNumberRoutes');
const providerRoutes       = require('./routes/providerRoutes');
const helmet               = require('helmet');
const rateLimit            = require('express-rate-limit');
const smmProviderRoutes    = require('./routes/smmProviderRoutes');
const boostingRoutes       = require('./routes/boostingRoutes');
const { startAutoRefundJob } = require('./services/autoRefundJob');
const adminBoostOrderRoutes = require('./routes/adminBoostOrderRoutes');
const { startSMMStatusJob } = require('./services/smmStatusJob');


// Connect DB and start background jobs
connectDB().then(() => {
    startOrderCron();
    startAutoRefundJob();
    startSMMStatusJob();
    startPaymentReconcileJob();
    startBillsReconcileJob();
}).catch((err) => {
    console.error('DB connection failed:', err.message);
    process.exit(1);
});



const app = express();

// Cloudflare + Render = two proxies in front of the app.
// Do this together with turning OFF the Render Subdomain toggle.
app.set('trust proxy', 2);

app.use(cors({
    origin: [
        'https://vconnecthub.com',
        'https://www.vconnecthub.com',
        'http://localhost:5173'
    ]
}));
app.use(helmet());

// Higher limit for SMS polling — frontend checks every 10s per active order
app.use('/api/numbers/check', rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    message: { message: 'Too many requests, please try again later' }
}));

app.use('/api/users/login', rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: { message: 'Too many login attempts, please try again later' }
}));

// Global rate limiter
app.use(rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 500,
    skip: (req) =>
        req.path.startsWith('/api/wallet/webhook/') ||
        req.path.startsWith('/api/bills/webhook/') ||
        req.path.startsWith('/api/numbers/check'),
    message: { message: 'Too many requests, please try again later' }
}));


// Webhooks need the RAW body for signature checks. These MUST come before express.json()
app.use('/api/wallet/webhook/paystack', express.raw({ type: 'application/json' }));
app.use('/api/wallet/webhook/korapay', express.raw({ type: 'application/json' }));
app.use('/api/wallet/webhook/bachs', express.raw({ type: 'application/json' }));
app.use('/api/bills/webhook/aidapay', express.raw({ type: 'application/json' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use('/api/admin/smm-providers', smmProviderRoutes);
app.use('/boost', boostingRoutes);
app.use('/api/admin/boost-orders', adminBoostOrderRoutes);

app.use('/api/users', authRoutes);
app.use('/api/wallet', walletRoutes);
app.use('/api/bills', billsRoutes);
app.use('/api/transactions', transactionRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/numbers', virtualNumberRoutes);
app.use('/api/admin/providers', providerRoutes);

app.get('/api/healthz', (req, res) => res.json({ status: 'ok' }));
app.get('/', (req, res) => res.send('VirtualNums backend is running'));
app.use((req, res) => res.status(404).json({ message: 'Route not found' }));

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));