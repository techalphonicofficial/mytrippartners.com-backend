/* Website customer accounts (/api/public/auth/*, /api/public/me*): OTP login, session cookie, My Trips. */
const config = require('../config');
const CustomerService = require('../services/CustomerService');

/* HttpOnly session cookie for the whole site (Lax: survives arriving from a link in an email) */
const cookie = (req, token, maxAge) => `${config.customer.cookie}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.round(maxAge)}${req.secure ? '; Secure' : ''}`;
const noStore = res => res.set('Cache-Control', 'no-store');

module.exports = {
  requestOtp: async (req, res) => { noStore(res); res.json(await CustomerService.requestOtp((req.body || {}).id, req.ip)); },
  async verify(req, res) {
    noStore(res);
    const { id, code, name } = req.body || {};
    const r = await CustomerService.verify(id, code, name);
    res.set('Set-Cookie', cookie(req, r.token, config.customer.ttlMs / 1000));
    res.json({ customer: r.customer, first: r.first });
  },
  async logout(req, res) {
    await CustomerService.logout(req.customerToken);
    res.set('Set-Cookie', cookie(req, '', 0));
    res.json({ ok: true });
  },
  /* never 401: the website asks on every page whether someone is logged in */
  async me(req, res) {
    noStore(res);
    res.json({ customer: CustomerService.publicCustomer(req.customer), testMode: config.testMode });
  },
  updateMe: async (req, res) => { noStore(res); res.json({ customer: await CustomerService.updateProfile(req.customer, req.body || {}) }); },
  trips: async (req, res) => { noStore(res); res.json(await CustomerService.trips(req.customer)); },
};
