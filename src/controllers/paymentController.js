/* Online payments: website checkout (/api/public/pay/*), the Razorpay webhook, and the dashboard's
   unpaid-balances list, refunds and the balance-timeline run (/api/payments/*). */
const Payments = require('../services/PaymentService');
const { can, inScope } = require('../services/policy');
const { forbidden } = require('../utils/errors');

const staffCan = (req, op) => { if (!can(req.staff, 'bookings', op)) throw forbidden(); };

module.exports = {
  /* website (logged-in customer, or booking ref + the mobile number used for booking) */
  options: async (req, res) => res.json(await Payments.options(req.customer, req.params.ref, req.query.phone)),
  order: async (req, res) => res.json(await Payments.createOrder(req.customer, req.body || {})),
  verify: async (req, res) => res.json(await Payments.verify(req.body || {})),
  test: async (req, res) => res.json(await Payments.testResult(req.body || {})),
  /* Razorpay → us (signature checked against the raw body) */
  webhook: async (req, res) => res.json(await Payments.webhook(req.rawBody || '', req.get('x-razorpay-signature'), req.body || {})),

  /* dashboard */
  async unpaid(req, res) { staffCan(req, 'r'); const r = await Payments.unpaid(); r.rows = r.rows.filter(x => inScope(req.staff, x.pkg)); res.json(r); },
  async bookingInfo(req, res) { staffCan(req, 'r'); res.json({ orders: await Payments.ordersOf(req.params.ref), refund: await Payments.refundInfo(req.params.ref) }); },
  refund: async (req, res) => res.json(await Payments.refund(req.staff, req.params.ref, req.body || {})),
  async runTimeline(req, res) { if (req.staff.role !== 'admin') throw forbidden('Only an admin can run the balance timeline now.'); res.json(await Payments.runTimeline()); },
};
