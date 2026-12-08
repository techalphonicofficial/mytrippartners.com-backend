/* =====================================================================
   Website customers: login with a one-time code (OTP) sent to a mobile number or email, sessions, and
   "My Trips" from the server.

   - The verified mobile number / email is the identity; the first successful login creates the customer.
   - Codes: 6 digits, valid 5 minutes, 5 wrong tries, a new code after 30 s, at most 5 codes an hour per
     number / email. Only a hash of the code is stored.
   - Delivery goes through the notifications outbox: email for an email address; WhatsApp (when set up and
     turned on) and SMS for a mobile number. In test mode (PAYMENT_MODE=test) nothing is sent and the code
     is returned so the website can show it.
   - A customer's trips are the bookings and enquiries made with the same mobile number or email.
   ===================================================================== */
const crypto = require('crypto');
const config = require('../config');
const { getPool } = require('../db/pool');
const { repos } = require('../repositories/RecordRepository');
const { S, now, isoToDb, digits10, phoneOk } = require('../utils/common');
const { AppError, badRequest, unauthorized, tooMany, forbidden } = require('../utils/errors');
const Activity = require('./ActivityService');
const Notify = require('./NotifyService');
const { publicBooking } = require('./BookingService');

const CODE_MS = 5 * 60e3, RESEND_MS = 30e3, MAX_TRIES = 5, MAX_PER_HOUR = 5;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/* "98765 43210" / "+91…" / "a@b.com" → { type, target } */
function identify(v) {
  const s = S(v, 160);
  if (EMAIL_RE.test(s)) return { type: 'email', target: s.toLowerCase() };
  const d = s.replace(/\D/g, '');
  if (phoneOk(s) && /^[\d\s()+-]+$/.test(s) && (d.length === 10 || (d.length === 11 && d[0] === '0') || (d.length === 12 && d.startsWith('91')))) return { type: 'phone', target: digits10(s) };
  throw badRequest('Enter a valid 10-digit mobile number or an email address.');
}
const hash = (target, code) => crypto.createHash('sha256').update(`${target}:${code}`).digest('hex');
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const mask = id => (id.type === 'email' ? id.target.replace(/^(.{2}).*(@.*)$/, '$1•••$2') : '••••••' + id.target.slice(-4));

/* what the website may know about the signed-in customer */
const publicCustomer = c => c && { id: c.id, name: c.name, phone: c.phone, email: c.email, since: c.created };

async function findCustomer(id) {
  return id.type === 'email' ? repos.customers.findBy('email', id.target) : repos.customers.findBy('phone', id.target);
}

const CustomerService = {
  publicCustomer, identify,

  async requestOtp(raw, ip) {
    const id = identify(raw), pool = getPool(), t = Date.now();
    const [rows] = await pool.query('SELECT created_at FROM customer_otps WHERE target=? AND created_at > ? ORDER BY created_at DESC', [id.target, t - 3600e3]);
    if (rows.length && t - Number(rows[0].created_at) < RESEND_MS) throw tooMany(`Please wait ${Math.ceil((RESEND_MS - (t - Number(rows[0].created_at))) / 1000)} seconds before asking for a new code.`);
    if (rows.length >= MAX_PER_HOUR) throw tooMany('Too many codes asked for this number or email. Please try again in an hour.');
    const c = await findCustomer(id);
    if (c && !c.active) throw forbidden('This account is blocked. Please contact TripPartner support.');

    const code = String(crypto.randomInt(100000, 1000000));
    const sent = await Notify.send('otp', { code, id: '' }, id.type === 'email' ? { email: id.target, ref: 'login' } : { phone: id.target, sms: true, ref: 'login' });
    const ok = sent.some(n => n.status === 'Queued' || n.status === 'Sent' || n.status === 'Test');
    if (!ok) throw new AppError(503, id.type === 'phone' ? 'We cannot send login codes by SMS / WhatsApp yet. Please log in with your email address.' : 'We cannot send emails right now. Please try again later or contact support.');
    /* only codes that actually went out (or were captured in test mode) can be used */
    await pool.query('UPDATE customer_otps SET used=1 WHERE target=? AND used=0', [id.target]);
    await pool.query('INSERT INTO customer_otps (target,code_hash,expires_at,ip,created_at) VALUES (?,?,?,?,?)', [id.target, hash(id.target, code), t + CODE_MS, S(ip, 45), t]);
    return { ok: true, type: id.type, to: mask(id), resendIn: RESEND_MS / 1000, newUser: !c, ...(require('./IntegrationService').testMode() ? { test: true, code } : {}) };
  },

  async verify(raw, code, name) {
    const id = identify(raw), pool = getPool(), t = Date.now(), k = String(code || '').replace(/\D/g, '');
    const [rows] = await pool.query('SELECT * FROM customer_otps WHERE target=? AND used=0 ORDER BY created_at DESC LIMIT 1', [id.target]);
    const o = rows[0];
    if (!o || Number(o.expires_at) < t) throw badRequest('This code has expired. Please ask for a new one.');
    if (o.attempts >= MAX_TRIES) throw badRequest('Too many wrong tries. Please ask for a new code.');
    if (k.length !== 6 || !sameHash(hash(id.target, k), o.code_hash)) {
      await pool.query('UPDATE customer_otps SET attempts=attempts+1 WHERE id=?', [o.id]);
      const left = MAX_TRIES - o.attempts - 1;
      throw badRequest(left > 0 ? `Wrong code. ${left} tr${left === 1 ? 'y' : 'ies'} left.` : 'Too many wrong tries. Please ask for a new code.');
    }
    await pool.query('UPDATE customer_otps SET used=1 WHERE id=?', [o.id]);

    let c = await findCustomer(id);
    if (c && !c.active) throw forbidden('This account is blocked. Please contact TripPartner support.');
    const first = !c;
    if (!c) {
      /* a name from a booking made with this number / email, unless the customer typed one */
      const [b] = await pool.query(`SELECT name FROM bookings WHERE ${id.type === 'email' ? 'LOWER(email)=?' : 'phone_digits=?'} ORDER BY created_at DESC LIMIT 1`, [id.target]);
      c = await repos.customers.create({ name: S(name, 80) || (b[0] && b[0].name) || '', phone: id.type === 'phone' ? id.target : '', email: id.type === 'email' ? id.target : '', active: true, logins: 0 });
    }
    c = await repos.customers.update(c.id, { logins: (c.logins || 0) + 1, lastLogin: now(), ...(S(name, 80) && !c.name ? { name: S(name, 80) } : {}) });
    const token = crypto.randomBytes(32).toString('hex');
    await pool.query('INSERT INTO customer_sessions (token,customer_id,expires_at,created_at) VALUES (?,?,?,?)', [token, c.id, t + config.customer.ttlMs, isoToDb()]);
    await Activity.log(null, first ? 'customer signed up' : 'customer logged in', 'customers', c.id, `${c.name || ''} · ${mask(id)}`.replace(/^ · /, ''));
    return { token, customer: publicCustomer(c), first };
  },

  /* session token → active customer, or null */
  async fromToken(token) {
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    const [rows] = await getPool().query('SELECT customer_id, expires_at FROM customer_sessions WHERE token=?', [token]);
    if (!rows.length || Number(rows[0].expires_at) < Date.now()) return null;
    const c = await repos.customers.get(rows[0].customer_id);
    return c && c.active ? c : null;
  },

  async logout(token) { if (token) await getPool().query('DELETE FROM customer_sessions WHERE token=?', [token]); },

  /* the customer can set their name; the login number / email stays as verified */
  async updateProfile(c, x) {
    if (!c) throw unauthorized('Please log in.');
    const name = S(x.name, 80); if (!name) throw badRequest('Please enter your name.');
    return publicCustomer(await repos.customers.update(c.id, { name }));
  },

  /* bookings and enquiries made with the customer's mobile number or email (newest first) */
  async trips(c) {
    if (!c) throw unauthorized('Please log in.');
    const pool = getPool(), ph = digits10(c.phone), em = String(c.email || '').toLowerCase();
    const where = [], args = [];
    if (ph) { where.push('phone_digits=?'); args.push(ph); }
    if (em) { where.push('LOWER(email)=?'); args.push(em); }
    if (!where.length) return { bookings: [], leads: [] };
    const [b] = await pool.query(`SELECT id FROM bookings WHERE ${where.join(' OR ')} ORDER BY created_at DESC LIMIT 50`, args);
    const [l] = await pool.query(`SELECT id FROM leads WHERE ${where.join(' OR ')} ORDER BY created_at DESC LIMIT 50`, args);
    const bookings = (await Promise.all(b.map(r => repos.bookings.get(r.id)))).filter(Boolean)
      .map(x => ({ ...publicBooking(x), phone: x.phone, email: x.email, names: x.names, at: x.created }));
    const TP = require('./TripPartnerService');
    for (const x of bookings) x.partner = await TP.tripState(await repos.bookings.get(x.ref));
    const leads = (await Promise.all(l.map(r => repos.leads.get(r.id)))).filter(Boolean)
      .map(x => ({ id: x.id, subject: x.subject, status: x.status, month: x.month, pax: x.pax, at: x.created }));
    return { bookings, leads };
  },

  async purgeExpired() {
    const pool = getPool(), t = Date.now();
    await pool.query('DELETE FROM customer_sessions WHERE expires_at < ?', [t]);
    await pool.query('DELETE FROM customer_otps WHERE created_at < ?', [t - 864e5]);
  },
};

module.exports = CustomerService;
