/* Route table: URL → middleware → controller. */
const express = require('express');
const { asyncHandler: h, rateLimit, authenticate, customer: withCustomer } = require('../middleware');
const auth = require('../controllers/authController');
const pub = require('../controllers/publicController');
const admin = require('../controllers/adminController');
const content = require('../controllers/contentController');
const customer = require('../controllers/customerController');
const pay = require('../controllers/paymentController');
const ops = require('../controllers/opsController');
const integ = require('../controllers/integrationController');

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
  r.post('/auth/otp', rateLimit(30, 10 * 60e3, 'otp:'), h(customer.requestOtp)); /* per network; each number / email also has its own limit (CustomerService) */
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
  r.post('/me/partner/report', rateLimit(10, 10 * 60e3, 'preport:'), withCustomer, h(customer.partnerReport));
  /* after the trip: rate the trip (and the travel partner) */
  r.get('/me/review/:ref', rateLimit(60, 60e3, 'rvi:'), withCustomer, h(customer.reviewInfo));
  r.post('/me/review/:ref', rateLimit(10, 10 * 60e3, 'rvp:'), withCustomer, h(customer.reviewSave));
  /* sold-out date: join the waitlist (login optional) */
  r.post('/waitlist', rateLimit(10, 10 * 60e3, 'wait:'), withCustomer, h(customer.waitlistJoin));
  r.post('/me/partner/requests/:id/respond', rateLimit(30, 60e3, 'presp:'), withCustomer, h(customer.partnerRespond));
  r.post('/me/partner/requests/:id/withdraw', rateLimit(30, 60e3, 'pwd:'), withCustomer, h(customer.partnerWithdraw));
  r.get('/me/partner/:ref', rateLimit(120, 60e3, 'pov:'), withCustomer, h(customer.partner));
  r.get('/me/partner/:ref/quote/:pool', rateLimit(60, 60e3, 'pq:'), withCustomer, h(customer.partnerQuote));
  r.post('/me/partner/:ref/join', rateLimit(20, 60e3, 'pjoin:'), withCustomer, h(customer.partnerJoin));
  r.post('/me/partner/:ref/leave', rateLimit(20, 60e3, 'pleave:'), withCustomer, h(customer.partnerLeave));
  r.post('/me/partner/:ref/request', rateLimit(30, 60e3, 'preq:'), withCustomer, h(customer.partnerRequest));
  r.post('/me/partner/:ref/shift', rateLimit(10, 60e3, 'pshift:'), withCustomer, h(customer.partnerShift));
  /* online payments (Razorpay or the test gateway) */
  r.get('/pay/:ref/options', rateLimit(60, 60e3, 'payo:'), withCustomer, h(pay.options));
  r.post('/pay/order', rateLimit(20, 10 * 60e3, 'payord:'), withCustomer, h(pay.order));
  r.post('/pay/verify', rateLimit(30, 10 * 60e3, 'payv:'), h(pay.verify));
  r.post('/pay/test', rateLimit(30, 10 * 60e3, 'payt:'), h(pay.test));
  r.post('/razorpay/webhook', h(pay.webhook));
  /* self check-in (fully paid bookings) */
  r.get('/me/checkin/:ref', rateLimit(60, 60e3, 'cki:'), withCustomer, h(ops.checkinInfo));
  r.post('/me/checkin/:ref', rateLimit(20, 60e3, 'ckp:'), withCustomer, h(ops.selfCheckin));
  r.use(rateLimit(30, 60e3));
  r.post('/leads', h(pub.createLead));
  r.post('/bookings', h(pub.createBooking));
  r.get('/booking/:ref', h(pub.bookingStatus));
  r.post('/bookings/:ref/proof', rateLimit(12, 10 * 60e3, 'proof:'), h(pub.submitProof));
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
  r.get('/payment-proofs/:ref/:file', h(admin.paymentProof));
  r.post('/bookings/:ref/proofs/:pid/decision', h(admin.decideProof));

  /* Trip Partner (dashboard) */
  r.get('/trip-partner', h(admin.tpData));
  r.post('/trip-partner/profiles/:id/decision', h(admin.tpDecide));
  r.get('/trip-partner/profiles/:id/id-doc', h(admin.tpIdDoc));
  r.get('/trip-partner/profiles/:id/photo', h(admin.tpPhoto));
  r.post('/trip-partner/pool/:id/remove', h(admin.tpRemove));
  r.get('/trip-partner/matches/:id/chat', h(admin.tpChat));
  r.post('/trip-partner/matches/:id/end', h(admin.tpEndMatch));
  r.post('/trip-partner/profiles/:id/verify', h(admin.tpVerify));
  r.post('/trip-partner/reports/:id/resolve', h(admin.tpResolve));
  /* sold-out waitlist of a departure */
  r.get('/waitlist/:dep', h(admin.waitlist));
  r.post('/waitlist/:dep/notify', h(admin.waitlistNotify));
  r.delete('/waitlist/entry/:id', h(admin.waitlistRemove));

  /* online payments: Sales call list, refunds, balance timeline */
  r.get('/payments/unpaid', h(pay.unpaid));
  r.post('/payments/run-timeline', h(pay.runTimeline));
  r.get('/payments/booking/:ref', h(pay.bookingInfo));
  r.post('/payments/booking/:ref/refund', h(pay.refund));

  /* trip operations: room allotment, captain view, check-in */
  r.get('/ops/trips', h(ops.trips));
  r.get('/ops/captains', h(ops.captains));
  r.get('/ops/trips/:dep', h(ops.trip));
  r.post('/ops/trips/:dep/attendance', h(ops.attendance));
  r.get('/ops/no-shows', h(ops.noShows));
  r.post('/ops/trips/:dep/rooms', h(ops.saveRoom));
  r.post('/ops/trips/:dep/auto', h(ops.auto));
  r.post('/ops/trips/:dep/propose', h(ops.propose));
  r.get('/ops/trips/:dep/id/:profile', h(ops.idDoc));
  r.delete('/ops/rooms/:id', h(ops.removeRoom));
  r.post('/ops/rooms/:id/decide', h(ops.decide));
  r.post('/ops/checkin/:ref', h(ops.checkin));
  r.post('/ops/checkin/:ref/undo', h(ops.undoCheckin));

  /* Razorpay / SMTP / WhatsApp keys and test mode (admin only) */
  r.get('/integrations', h(integ.get));
  r.post('/integrations', h(integ.save));
  r.post('/integrations/check/:what', rateLimit(10, 60e3, 'integ:'), h(integ.check));

  /* notifications outbox */
  r.get('/notify/status', h(admin.notifyStatus));
  r.post('/notifications/:id/retry', h(admin.notifyRetry));
  r.get('/notifications/:id/preview', h(admin.notifyPreview));

  /* generic collections */
  r.get('/:col', h(admin.list));
  r.get('/:col/:id', h(admin.get));
  r.post('/:col', h(admin.create));
  r.patch('/:col/:id', h(admin.update));
  r.delete('/:col/:id', h(admin.remove));
  return r;
}

module.exports = { apiRoutes };
