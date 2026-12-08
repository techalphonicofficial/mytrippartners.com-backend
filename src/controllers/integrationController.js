/* Admin → Payment & email setup: Razorpay, SMTP email, WhatsApp keys and test mode (admin only). */
const Integrations = require('../services/IntegrationService');
const Activity = require('../services/ActivityService');
const { forbidden } = require('../utils/errors');

const adminOnly = req => { if (!req.staff || req.staff.role !== 'admin') throw forbidden('Only an admin can see or change payment and email keys.'); };
const webhookUrl = req => `${req.protocol}://${req.get('host')}/api/public/razorpay/webhook`;

module.exports = {
  async get(req, res) { adminOnly(req); res.json({ ...Integrations.view(), webhookUrl: webhookUrl(req) }); },
  async save(req, res) {
    adminOnly(req);
    const r = await Integrations.save(req.staff, req.body);
    if (r.changed.length) await Activity.log(req.staff, 'changed payment & email setup', 'settings', 'integrations', r.changed.join(', ').slice(0, 300));
    res.json({ ...Integrations.view(), webhookUrl: webhookUrl(req), changed: r.changed });
  },
  async check(req, res) {
    adminOnly(req);
    const what = req.params.what;
    const r = what === 'email' ? await Integrations.testEmail((req.body || {}).to)
      : what === 'razorpay' ? await Integrations.checkRazorpay()
        : what === 'whatsapp' ? await Integrations.checkWhatsApp() : null;
    if (!r) throw forbidden();
    await Activity.log(req.staff, `checked ${what} setup`, 'settings', 'integrations', r.message.slice(0, 200));
    res.json(r);
  },
};
