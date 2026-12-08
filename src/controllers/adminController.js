/* Dashboard endpoints: generic collections, files, payment-proof decisions, CSV export, SEO. */
const RecordService = require('../services/RecordService');
const BookingService = require('../services/BookingService');
const SeoService = require('../services/SeoService');
const Activity = require('../services/ActivityService');
const NotifyService = require('../services/NotifyService');
const TP = require('../services/TripPartnerService');
const { can } = require('../services/policy');
const { forbidden, notFound } = require('../utils/errors');

const privateFile = (res, file) => { res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }); res.sendFile(file); };

module.exports = {
  list: async (req, res) => res.json(await RecordService.list(req.staff, req.params.col, { limit: req.query.limit })),
  get: async (req, res) => res.json(await RecordService.get(req.staff, req.params.col, req.params.id)),
  create: async (req, res) => res.json(await RecordService.create(req.staff, req.params.col, req.body)),
  update: async (req, res) => res.json(await RecordService.update(req.staff, req.params.col, req.params.id, req.body)),
  remove: async (req, res) => res.json(await RecordService.remove(req.staff, req.params.col, req.params.id)),

  async exportCsv(req, res) {
    const r = await RecordService.exportCsv(req.staff, req.params.col);
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${r.filename}"` });
    res.send(r.body);
  },
  async paymentProof(req, res) {
    if (!can(req.staff, 'bookings', 'r')) throw forbidden();
    const r = await BookingService.proofFile(req.params.ref, req.params.file);
    await Activity.log(req.staff, 'viewed payment proof', 'bookings', r.booking.id, r.proof.id);
    privateFile(res, r.path);
  },
  async decideProof(req, res) {
    if (!can(req.staff, 'bookings', 'w')) throw forbidden();
    res.json(await BookingService.decideProof(req.staff, req.params.ref, req.params.pid, req.body || {}));
  },
  /* notifications outbox: channel status + counts, and Retry (admin / operations) */
  async notifyPreview(req, res) {
    if (!can(req.staff, 'notifications', 'r')) throw forbidden();
    const html = await NotifyService.preview(req.params.id); if (!html) throw notFound('No email layout for this message.');
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'" }); res.send(html);
  },
  async notifyStatus(req, res) { if (!can(req.staff, 'notifications', 'r')) throw forbidden(); res.json(await NotifyService.status()); },
  async notifyRetry(req, res) {
    if (!['admin', 'ops'].includes(req.staff.role)) throw forbidden('Only admin or operations can resend messages.');
    const n = await NotifyService.retry(req.staff, req.params.id); if (!n) throw notFound();
    await Activity.log(req.staff, 'retried notification', 'notifications', n.id, `${n.channel} · ${n.kind} · ${n.status}`);
    res.json(n);
  },
  /* Trip Partner: pool, requests, matches, profiles (read: anyone with Travel Partner access; changes: admin / operations) */
  async tpData(req, res) { if (!can(req.staff, 'partners', 'r')) throw forbidden(); res.json(await TP.adminData()); },
  async tpDecide(req, res) { if (!can(req.staff, 'partners', 'w')) throw forbidden(); res.json(await TP.decideProfile(req.staff, req.params.id, req.body || {})); },
  async tpRemove(req, res) { if (!can(req.staff, 'partners', 'w')) throw forbidden(); res.json(await TP.removeFromPool(req.staff, req.params.id, (req.body || {}).reason)); },
  async tpChat(req, res) { if (!can(req.staff, 'partners', 'r')) throw forbidden(); res.json(await TP.adminChat(req.staff, req.params.id)); },
  async tpIdDoc(req, res) { if (!['admin', 'ops'].includes(req.staff.role)) throw forbidden('Only admin or operations can view identity documents.'); privateFile(res, await TP.idDocument(req.staff, req.params.id)); },
  async tpEndMatch(req, res) { if (!['admin', 'ops'].includes(req.staff.role)) throw forbidden('Only admin or operations can end a match.'); res.json(await TP.endMatch(req.staff, req.params.id, req.body || {})); },
  async tpVerify(req, res) { if (!['admin', 'ops'].includes(req.staff.role)) throw forbidden('Only admin or operations can verify IDs.'); res.json(await TP.verifyProfile(req.staff, req.params.id, !!(req.body || {}).on)); },
  async tpResolve(req, res) { if (!can(req.staff, 'partners', 'w')) throw forbidden(); res.json(await TP.resolveReport(req.staff, req.params.id, req.body || {})); },
  /* sold-out waitlist (departures: read to see it, write to message / remove) */
  async waitlist(req, res) { if (!can(req.staff, 'departures', 'r')) throw forbidden(); res.json(await require('../services/WaitlistService').list(req.params.dep)); },
  async waitlistNotify(req, res) { if (!can(req.staff, 'departures', 'w')) throw forbidden(); res.json(await require('../services/WaitlistService').notify(req.staff, req.params.dep, !!(req.body || {}).again)); },
  async waitlistRemove(req, res) { if (!can(req.staff, 'departures', 'w')) throw forbidden(); res.json(await require('../services/WaitlistService').remove(req.staff, req.params.id)); },
  async tpPhoto(req, res) { if (!can(req.staff, 'partners', 'r')) throw forbidden(); privateFile(res, await TP.staffPhoto(req.params.id)); },
  seoData: async (req, res) => res.json(await SeoService.data(req.staff)),
  seoPublish: async (req, res) => res.json(await SeoService.publish(req.staff)),
};
