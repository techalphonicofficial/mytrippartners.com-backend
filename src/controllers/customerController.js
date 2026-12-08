/* Website customer accounts (/api/public/auth/*, /api/public/me*): OTP login, session cookie, My Trips. */
const config = require('../config');
const CustomerService = require('../services/CustomerService');
const TP = require('../services/TripPartnerService');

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
    res.json({ customer: CustomerService.publicCustomer(req.customer), testMode: require('../services/IntegrationService').testMode() });
  },
  updateMe: async (req, res) => { noStore(res); res.json({ customer: await CustomerService.updateProfile(req.customer, req.body || {}) }); },
  trips: async (req, res) => { noStore(res); res.json(await CustomerService.trips(req.customer)); },

  /* ---------- Trip Partner ---------- */
  partner: async (req, res) => { noStore(res); res.json(await TP.overview(req.customer, req.params.ref)); },
  partnerProfile: async (req, res) => { noStore(res); res.json({ profile: await TP.saveProfile(req.customer, req.body || {}) }); },
  partnerJoin: async (req, res) => res.json(await TP.join(req.customer, req.params.ref)),
  partnerLeave: async (req, res) => res.json(await TP.leave(req.customer, req.params.ref)),
  partnerQuote: async (req, res) => { noStore(res); res.json(await TP.quote(req.customer, req.params.ref, req.params.pool)); },
  partnerRequest: async (req, res) => res.json(await TP.sendRequest(req.customer, req.params.ref, req.body || {})),
  partnerRespond: async (req, res) => res.json(await TP.respond(req.customer, req.params.id, req.body || {})),
  partnerWithdraw: async (req, res) => res.json(await TP.withdraw(req.customer, req.params.id)),
  partnerChat: async (req, res) => { noStore(res); res.json(await TP.chat(req.customer, req.params.id, req.query.after)); },
  partnerSay: async (req, res) => res.json(await TP.sendChat(req.customer, req.params.id, (req.body || {}).msg)),
  partnerShift: async (req, res) => res.json(await TP.shiftDate(req.customer, req.params.ref, req.body || {})),
  partnerWatch: async (req, res) => res.json(await TP.watch(req.customer, (req.body || {}).dep, (req.body || {}).on !== false)),
  async partnerPhoto(req, res) { const f = await TP.photoFile(req.customer, req.params.id); res.set('Cache-Control', 'private, max-age=600'); res.sendFile(f); },
  partnerCounts: async (req, res) => { noStore(res); res.json(await TP.counts(req.query.pkg, req.customer)); },
  partnerReport: async (req, res) => res.json(await TP.report(req.customer, req.body || {})),
  /* after the trip */
  reviewInfo: async (req, res) => { noStore(res); res.json(await require('../services/TripReviewService').info(req.customer, req.params.ref)); },
  reviewSave: async (req, res) => res.json(await require('../services/TripReviewService').submit(req.customer, req.params.ref, req.body || {})),
  waitlistJoin: async (req, res) => res.json(await require('../services/WaitlistService').join(req.customer, req.body || {})),
};
