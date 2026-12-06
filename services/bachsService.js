const axios = require('axios');
const crypto = require('crypto');

/**
 * bachsService.js
 * ---------------
 * Everything that talks to Bachs lives here.
 *
 * Confirmed from the official docs (docs.bachs.io):
 *   - POST /v1/checkout-sessions, with `pricing: { currency, amount }` for a raw amount
 *   - Response: checkout_id, checkout_url, status, reference
 *   - Money is always a decimal string, e.g. "1000.00"
 *   - Webhooks are signed: HMAC SHA-256 over `${timestamp}.${rawBody}`,
 *     headers X-Bachs-Timestamp and X-Bachs-Signature, 5 minute tolerance
 *
 * Still to confirm from a real sandbox response (turn on BACHS_DEBUG=true to see it):
 *   - the exact fields returned by GET /v1/checkout-sessions/{id}
 *   - the exact shape of the collection.succeeded webhook body
 *
 * .env needed:
 *   BACHS_SECRET_KEY=sk_sandbox_...               (never commit, never share)
 *   BACHS_BASE_URL=https://sandbox-api.bachs.io   (live: https://api.bachs.io)
 *   BACHS_WEBHOOK_SECRET=whsec_...
 *   BACHS_CURRENCY=NGN
 * Optional:
 *   BACHS_PAYMENT_METHODS=NGN_CARD,NGN_BANK_TRANSFER
 *   BACHS_DEBUG=true                               (logs raw Bachs responses)
 */

const BASE_URL = process.env.BACHS_BASE_URL;
if (!BASE_URL) throw new Error('BACHS_BASE_URL is not set');
const CURRENCY = process.env.BACHS_CURRENCY || 'NGN';
const DEBUG = process.env.BACHS_DEBUG === 'true';

// Which payment methods to offer. Naira only keeps amounts simple (no FX conversion).
const PAYMENT_METHODS = (process.env.BACHS_PAYMENT_METHODS || 'NGN_CARD,NGN_BANK_TRANSFER')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const getHeaders = (extra = {}) => ({
    Authorization: `Bearer ${process.env.BACHS_SECRET_KEY}`,
    'Content-Type': 'application/json',
    ...extra
});

// Bachs wants money as a decimal string, e.g. "5000.00"
const toMoney = (n) => Number(n).toFixed(2);

const firstNumber = (...values) => {
    for (const v of values) {
        if (v === null || v === undefined || v === '') continue;
        const n = Number(v);
        if (Number.isFinite(n)) return n;
    }
    return null;
};

// ------------------------------------------------------------------
// 1) Create a hosted checkout for a raw naira amount
// ------------------------------------------------------------------
const createBachsCheckout = async ({ email, name, amount, reference, successUrl, cancelUrl }) => {
    const body = {
        customer: { email, ...(name ? { name } : {}) },
        pricing: { currency: CURRENCY, amount: toMoney(amount) },
        success_url: successUrl,
        reference,
        metadata: { reference },
        expires_in_minutes: 60
    };

    if (cancelUrl) body.cancel_url = cancelUrl;
    if (PAYMENT_METHODS.length) body.payment_method_types = PAYMENT_METHODS;

    const res = await axios.post(`${BASE_URL}/v1/checkout-sessions`, body, {
        // Idempotency-Key makes a retried request safe (no duplicate checkout)
        headers: getHeaders({ 'Idempotency-Key': reference }),
        timeout: 15000
    });

    const data = res.data?.data || res.data;
    if (DEBUG) console.log('[bachs] create response:', JSON.stringify(data));

    const checkoutUrl = data?.checkout_url;
    const checkoutId = data?.checkout_id;

    if (!checkoutUrl || !checkoutId) {
        throw new Error('Failed to create Bachs checkout');
    }
    return { checkoutUrl, checkoutId };
};

// ------------------------------------------------------------------
// 2) Look up a checkout and report whether it was paid
//    Returns { status: 'success' | 'pending' | 'failed', amount, currency }
//    amount is null when Bachs does not return one (the caller then relies on
//    the fixed price we created the checkout with)
// ------------------------------------------------------------------
const getBachsPayment = async (checkoutId) => {
    const res = await axios.get(
        `${BASE_URL}/v1/checkout-sessions/${encodeURIComponent(checkoutId)}`,
        { headers: getHeaders(), timeout: 15000 }
    );
    const data = res.data?.data || res.data;
    if (!data) throw new Error('Failed to verify Bachs payment');

    if (DEBUG) console.log('[bachs] checkout session:', JSON.stringify(data));

    // Documented session states: open | completed | expired | cancelled
    const raw = String(data.status || '').toLowerCase();
    let status = 'pending';
    if (raw === 'completed') status = 'success';
    if (raw === 'expired' || raw === 'cancelled') status = 'failed';

    return {
        status,
        amount: firstNumber(data.amount_paid, data.amount, data.pricing?.amount, data.amount_total),
        currency: data.currency || data.pricing?.currency || undefined
    };
};

// ------------------------------------------------------------------
// 3) Verify the webhook signature. Fails closed (returns false).
// ------------------------------------------------------------------
const safeEqual = (a, b) => {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
};

const verifyBachsWebhook = (rawBody, headers) => {
    const secret = process.env.BACHS_WEBHOOK_SECRET;
    if (!secret) return false;

    const timestamp = headers['x-bachs-timestamp'];
    const signature = headers['x-bachs-signature'];
    if (!timestamp || !signature) return false;

    // Reject old timestamps (replay protection), tolerance 5 minutes
    let ts = Number(timestamp);
    if (!Number.isFinite(ts)) return false;
    if (ts > 1e12) ts = ts / 1000; // tolerate milliseconds
    if (Math.abs(Date.now() / 1000 - ts) > 300) return false;

    // Documented rule: HMAC SHA-256 of `${timestamp}.${rawBody}`.
    // We accept a hex or base64 encoding of the digest.
    const signedPayload = `${timestamp}.${rawBody.toString()}`;
    const hex = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
    const b64 = crypto.createHmac('sha256', secret).update(signedPayload).digest('base64');

    const provided = String(signature).trim().replace(/^(sha256=|v1[=,])/i, '');
    return safeEqual(provided, hex) || safeEqual(provided, b64);
};

// ------------------------------------------------------------------
// 4) Pull OUR reference / the checkout id out of a webhook event
//    (searches the event, so it still works if Bachs nests fields differently)
// ------------------------------------------------------------------
const walk = (node, visit) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
        visit(key, value);
        walk(value, visit);
    }
};

const extractBachsReference = (payload) => {
    let reference = null;
    let checkoutId = null;

    walk(payload?.data ?? payload, (key, value) => {
        if (typeof value !== 'string') return;
        if (!reference && key === 'reference') reference = value;
        if (!checkoutId && /^chk_/.test(value)) checkoutId = value;
    });

    return { reference, checkoutId };
};

module.exports = {
    createBachsCheckout,
    getBachsPayment,
    verifyBachsWebhook,
    extractBachsReference
};