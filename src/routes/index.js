/* Route table: URL → middleware → controller. */
const express = require('express');
const { asyncHandler: h, rateLimit, authenticate, customer: withCustomer } = require('../middleware');
const auth = require('../controllers/authController');
const pub = require('../controllers/publicController');
const admin = require('../controllers/adminController');
const content = require('../controllers/contentController');
const customer = require('../controllers/customerController');

/* /api/public — called by the website (rate-limited, no login) */
function publicRoutes() {
  const r = express.Router();
  r.get('/site', h(pub.site)); /* cached, read-only: not rate-limited (the Next.js server fetches it for every visitor) */
  r.get('/site/version', h(pub.siteVersion)); /* tiny: lets the website keep the full data in memory until it changes */
  r.get('/redirects', h(pub.redirects)); /* read by the website's proxy (cached) */
  r.post('/redirects/hit', h(pub.redirectHit)); /* hit counter for a served redirect */
  r.get('/departures', rateLimit(120, 60e3, 'deps:'), h(pub.departures)); /* live seats, read by package / booking pages */
  /* customer accounts: OTP login (cookie tp_user) and My Trips */
  r.get('/me', rateLimit(120, 60e3, 'me:'), withCustomer, h(customer.me));
  r.post('/auth/otp', rateLimit(8, 10 * 60e3, 'otp:'), h(customer.requestOtp));
  r.post('/auth/verify', rateLimit(20, 10 * 60e3, 'otpv:'), h(customer.verify));
  r.post('/auth/logout', withCustomer, h(customer.logout));
  r.post('/me', rateLimit(20, 60e3, 'mep:'), withCustomer, h(customer.updateMe));
  r.get('/me/trips', rateLimit(60, 60e3, 'trips:'), withCustomer, h(customer.trips));
  /* Trip Partner (customer) */
  r.get('/partner-counts', rateLimit(120, 60e3, 'pcount:'), withCustomer, h(customer.partnerCounts));
  r.get('/me/partner/photo/:id', rateLimit(300, 60e3, 'pphoto:'), withCustomer, h(customer.partnerPhoto));
  r.get('/me/partner/chat/:id', rateLimit(120, 60e3, 'pchat:'), withCustomer, h(customer.partnerChat));
  r.post('/me/partner/chat/:id', rateLimit(30, 60e3, 'psay:'), withCustomer, h(customer.partnerSay));
  r.post('/me/partner/profile', rateLimit(20, 10 * 60e3, 'pprof:'), withCustomer, h(customer.partnerProfile));
  r.post('/me/partner/watch', rateLimit(30, 60e3, 'pwatch:'), withCustomer, h(customer.partnerWatch));
  r.post('/me/partner/requests/:id/respond', rateLimit(30, 60e3, 'presp:'), withCustomer, h(customer.partnerRespond));
  r.post('/me/partner/requests/:id/withdraw', rateLimit(30, 60e3, 'pwd:'), withCustomer, h(customer.partnerWithdraw));
  r.get('/me/partner/:ref', rateLimit(120, 60e3, 'pov:'), withCustomer, h(customer.partner));
  r.get('/me/partner/:ref/quote/:pool', rateLimit(60, 60e3, 'pq:'), withCustomer, h(customer.partnerQuote));
  r.post('/me/partner/:ref/join', rateLimit(20, 60e3, 'pjoin:'), withCustomer, h(customer.partnerJoin));
  r.post('/me/partner/:ref/leave', rateLimit(20, 60e3, 'pleave:'), withCustomer, h(customer.partnerLeave));
  r.post('/me/partner/:ref/request', rateLimit(30, 60e3, 'preq:'), withCustomer, h(customer.partnerRequest));
  r.post('/me/partner/:ref/shift', rateLimit(10, 60e3, 'pshift:'), withCustomer, h(customer.partnerShift));
  r.use(rateLimit(30, 60e3));
  r.post('/leads', h(pub.createLead));
  r.post('/bookings', h(pub.createBooking));
  r.get('/booking/:ref', h(pub.bookingStatus));
  r.post('/bookings/:ref/proof', rateLimit(12, 10 * 60e3, 'proof:'), h(pub.submitProof));
  r.post('/partners', h(pub.createPartner));
  r.post('/partners/:id/docs', h(pub.uploadPartnerDocs));
  r.get('/partners/:id/photo', h(pub.partnerPhoto));
  r.post('/partner-requests', h(pub.createPartnerRequest));
  r.post('/proposals', h(pub.createProposal));
  r.post('/coupon', h(pub.coupon));
  r.get('/catalog', h(pub.catalog));
  return r;
}

/* /api — staff dashboard (login required except /auth/login) */
function apiRoutes() {
  const r = express.Router();
  r.use('/public', publicRoutes());
  r.post('/auth/login', rateLimit(10, 60e3), h(auth.login));
  r.use(authenticate);
  r.post('/auth/logout', h(auth.logout));
  r.get('/auth/me', h(auth.me));
  r.post('/auth/password', h(auth.changePassword));

  /* website content */
  r.get('/content/_types', h(content.types));
  r.get('/content/_catalog', h(content.adminCatalog));
  r.get('/content/:type', h(content.list));
  r.post('/content/:type', h(content.create));
  r.post('/content/:type/_reorder', h(content.reorder));
  r.get('/content/:type/:id', h(content.get));
  r.patch('/content/:type/:id', h(content.update));
  r.delete('/content/:type/:id', h(content.remove));

  /* SEO */
  r.get('/seo/data', h(admin.seoData));
  r.post('/seo/publish', h(admin.seoPublish));

  /* files + payment proofs */
  r.get('/export/:col.csv', h(admin.exportCsv));
  r.get('/partner-docs/:id/:file', h(admin.partnerDoc));
  r.get('/payment-proofs/:ref/:file', h(admin.paymentProof));
  r.post('/bookings/:ref/proofs/:pid/decision', h(admin.decideProof));

  /* Trip Partner (dashboard) */
  r.get('/trip-partner', h(admin.tpData));
  r.post('/trip-partner/profiles/:id/decision', h(admin.tpDecide));
  r.get('/trip-partner/profiles/:id/id-doc', h(admin.tpIdDoc));
  r.get('/trip-partner/profiles/:id/photo', h(admin.tpPhoto));
  r.post('/trip-partner/pool/:id/remove', h(admin.tpRemove));
  r.get('/trip-partner/matches/:id/chat', h(admin.tpChat));

  /* notifications outbox */
  r.get('/notify/status', h(admin.notifyStatus));
  r.post('/notifications/:id/retry', h(admin.notifyRetry));

  /* generic collections */
  r.get('/:col', h(admin.list));
  r.get('/:col/:id', h(admin.get));
  r.post('/:col', h(admin.create));
  r.patch('/:col/:id', h(admin.update));
  r.delete('/:col/:id', h(admin.remove));
  return r;
}

module.exports = { apiRoutes };
