/* =====================================================================
   Payment gateway: Razorpay, or the built-in test gateway.

   Razorpay is used when RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET are set and PAYMENT_MODE is not "test".
   Otherwise every order is a test order: the website shows "Test payment — Success / Fail" and no money moves.
   Amounts are rupees here; Razorpay works in paise.
   ===================================================================== */
const crypto = require('crypto');
const Integrations = require('./IntegrationService');
const { uid } = require('../utils/common');
const { AppError } = require('../utils/errors');

/* keys: Admin → Payment & email setup, else the .env (IntegrationService) */
const R = () => Integrations.current().razorpay;
const live = () => !Integrations.testMode() && !!(R().keyId && R().keySecret);
const mode = () => (live() ? 'razorpay' : 'test');

const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');
const same = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };

async function api(method, path, body) {
  const auth = Buffer.from(`${R().keyId}:${R().keySecret}`).toString('base64');
  const res = await fetch(R().api + path, { method, headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new AppError(502, (data.error && data.error.description) || `Payment gateway error (${res.status}). Please try again.`);
  return data;
}

const PaymentGateway = {
  mode,
  keyId: () => (live() ? R().keyId : ''),

  /* → { id } (the gateway's order id) */
  async createOrder({ amount, receipt, notes }) {
    if (!live()) return { id: 'order_TEST' + uid().slice(0, 12) };
    const o = await api('POST', '/orders', { amount: Math.round(amount * 100), currency: 'INR', receipt: String(receipt).slice(0, 40), notes: notes || {} });
    return { id: o.id };
  },

  /* checkout handler response: razorpay_signature = HMAC(order_id|payment_id, key secret) */
  verifyCheckout(orderId, paymentId, signature) {
    return live() && same(hmac(R().keySecret, `${orderId}|${paymentId}`), signature);
  },

  /* webhook: X-Razorpay-Signature = HMAC(raw body, webhook secret) */
  verifyWebhook(raw, signature) {
    return !!R().webhookSecret && !!raw && same(hmac(R().webhookSecret, raw), signature);
  },

  /* payment details (method, status) — used to confirm a checkout before it counts */
  async payment(paymentId) {
    if (!live()) return { id: paymentId, status: 'captured', method: 'test' };
    return api('GET', `/payments/${encodeURIComponent(paymentId)}`);
  },

  /* refund (part of) one payment → { id, status } */
  async refund(paymentId, amount, notes) {
    if (!live() || /^pay_TEST/.test(paymentId)) return { id: 'rfnd_TEST' + uid().slice(0, 12), status: 'processed' };
    const r = await api('POST', `/payments/${encodeURIComponent(paymentId)}/refund`, { amount: Math.round(amount * 100), notes: notes || {} });
    return { id: r.id, status: r.status };
  },
};

module.exports = PaymentGateway;
