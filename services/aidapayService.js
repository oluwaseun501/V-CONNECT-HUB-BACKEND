const axios = require('axios');
const crypto = require('crypto');

/**
 * aidapayService.js
 * -----------------
 * Everything that talks to AidaPay lives here.
 * Docs: https://aidapay.ng/api
 *
 * Render env needed:
 *   AIDAPAY_TOKEN=...   (API token from AidaPay, Settings -> API Settings)
 *   AIDAPAY_PIN=....    (your 4-digit AidaPay account PIN)
 */

const BASE_URL = 'https://aidapay.ng/api/v1';

const headers = () => ({
    Authorization: `Bearer ${process.env.AIDAPAY_TOKEN}`,
    'Content-Type': 'application/json',
    Accept: 'application/json'
});

const getProviders = async (slug) => {
    const res = await axios.get(`${BASE_URL}/service/${encodeURIComponent(slug)}`, {
        headers: headers(),
        timeout: 15000
    });
    return res.data?.data || [];
};

const getPackages = async (providerCode) => {
    const res = await axios.get(`${BASE_URL}/packages/${encodeURIComponent(providerCode)}`, {
        headers: headers(),
        timeout: 15000
    });
    return res.data?.data || [];
};

// Returns one of:
//  { outcome: 'accepted', transaction }  provider took the order
//  { outcome: 'rejected', message }      provider clearly refused it, safe to refund
//  { outcome: 'unknown' }                timeout / server error: it MAY have gone through, do NOT refund
const buy = async (body) => {
    let res;
    try {
        res = await axios.post(
            `${BASE_URL}/buy`,
            { ...body, account_pin: process.env.AIDAPAY_PIN },
            { headers: headers(), timeout: 30000, validateStatus: () => true }
        );
    } catch (err) {
        return { outcome: 'unknown', message: err.message };
    }

    const d = res.data;
    if (res.status >= 500 || !d || typeof d !== 'object') return { outcome: 'unknown' };

    const txn = d.data?.transaction_data;
    if (d.success === true && d.data?.success !== false && txn) {
        return { outcome: 'accepted', transaction: txn };
    }
    if (res.status >= 400 || d.success === false) {
        return { outcome: 'rejected', message: d.message || d.data?.message || 'Rejected' };
    }
    return { outcome: 'unknown' };
};

// Ask AidaPay for one order's status.
// LIMIT: 3 requests per 5 minutes, so use sparingly (the reconcile job makes 1 per 2 minutes)
const getTransaction = async (ref) => {
    let res;
    try {
        res = await axios.get(`${BASE_URL}/transaction/${encodeURIComponent(ref)}`, {
            headers: headers(),
            timeout: 15000,
            validateStatus: () => true
        });
    } catch (err) {
        return { ok: false, reason: 'network' };
    }
    if (res.status === 429) return { ok: false, reason: 'rate_limited' };

    const d = res.data?.data;
    if (res.status === 200 && res.data?.success && d?.status) {
        return { ok: true, transaction: d };
    }
    return { ok: false, reason: 'error', status: res.status };
};

// AidaPay signs the RAW body with HMAC-SHA256 (hex), using your token as the key,
// and sends it in the "Signature" header. Fails closed (returns false).
const verifyWebhook = (rawBody, reqHeaders) => {
    const token = process.env.AIDAPAY_TOKEN;
    const sig = reqHeaders['signature'];
    if (!token || !sig || !Buffer.isBuffer(rawBody)) return false;

    const expected = crypto.createHmac('sha256', token).update(rawBody).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(sig).trim());
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

module.exports = { getProviders, getPackages, buy, getTransaction, verifyWebhook };