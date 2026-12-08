/* Trip operations: room allotment, captain view and check-in (/api/ops/*), and the customer's self check-in
   (/api/public/me/checkin/:ref). */
const Ops = require('../services/OpsService');
const { repos } = require('../repositories/RecordRepository');
const { can } = require('../services/policy');
const { forbidden, unauthorized } = require('../utils/errors');

const privateFile = (res, file) => { res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }); res.sendFile(file); };
const needCustomer = req => { if (!req.customer) throw unauthorized('Please log in.'); return req.customer; };

module.exports = {
  /* dashboard */
  trips: async (req, res) => res.json(await Ops.trips(req.staff, { past: req.query.past === '1' })),
  trip: async (req, res) => res.json(await Ops.trip(req.staff, req.params.dep)),
  saveRoom: async (req, res) => res.json(await Ops.saveRoom(req.staff, req.params.dep, req.body || {})),
  removeRoom: async (req, res) => res.json(await Ops.removeRoom(req.staff, req.params.id)),
  auto: async (req, res) => res.json(await Ops.autoAllot(req.staff, req.params.dep)),
  propose: async (req, res) => res.json(await Ops.propose(req.staff, req.params.dep, req.body || {})),
  decide: async (req, res) => res.json(await Ops.decide(req.staff, req.params.id, req.body || {})),
  checkin: async (req, res) => res.json(await Ops.checkin(req.staff, req.params.ref, req.body || {}, { staff: true })),
  undoCheckin: async (req, res) => res.json(await Ops.undoCheckin(req.staff, req.params.ref)),
  idDoc: async (req, res) => privateFile(res, await Ops.idDocument(req.staff, req.params.dep, req.params.profile)),
  attendance: async (req, res) => res.json(await Ops.attendance(req.staff, req.params.dep, req.body || {})),
  noShows: async (req, res) => res.json(await Ops.noShows(req.staff)),
  /* Trip Captains to choose from on a departure (anyone who may edit departures) */
  async captains(req, res) {
    if (!can(req.staff, 'departures', 'w')) throw forbidden();
    const all = await repos.staff.list();
    res.json(all.filter(s => s.role === 'captain' && s.active).map(s => ({ id: s.id, name: s.name, phone: s.phone || '' })));
  },

  /* website: self check-in */
  checkinInfo: async (req, res) => res.json(await Ops.checkinInfo(needCustomer(req), req.params.ref)),
  selfCheckin: async (req, res) => res.json(await Ops.checkin(needCustomer(req), req.params.ref, req.body || {})),
};
