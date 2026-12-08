/* =====================================================================
   Provider keys: Razorpay, SMTP email, WhatsApp Cloud API, and test mode.

   An admin sets them in the dashboard (Admin → Payment & email setup); a value left blank there falls back to
   the server .env (RAZORPAY_*, SMTP_*, WHATSAPP_*, PAYMENT_MODE). Kept in the `integrations` table (one row).
   Secret values (key secret, webhook secret, SMTP password, WhatsApp token) are encrypted with AES-256-GCM:
   the key is SECRETS_KEY from the .env, or else a random key file in DATA_DIR created on first save — so a
   database backup alone does not reveal them. The API never returns a secret, only whether it is set.

   The values are cached in memory (load() at start-up and after every save) so payment / email code can read
   them without a database call: current(), testMode().
   ===================================================================== */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const { getPool } = require('../db/pool');
const { isoToDb, dbToIso, S } = require('../utils/common');
const { badRequest } = require('../utils/errors');
const logger = require('../utils/logger');

/* field → [group, key, secret?] ; the group/key is the shape config uses */
const FIELDS = {
  razorpay: { keyId: false, keySecret: true, webhookSecret: true },
  smtp: { host: false, port: false, user: false, pass: true, from: false },
  whatsapp: { token: true, phoneId: false },
};
const ENV = {
  razorpay: config.razorpay,
  smtp: { host: config.smtp.host, port: config.smtp.host ? String(config.smtp.port) : '', user: config.smtp.user, pass: config.smtp.pass, from: config.smtp.from },
  whatsapp: config.whatsapp,
};

/* ---------- encryption ---------- */
let KEY = null;
function key(create) {
  if (KEY) return KEY;
  if (process.env.SECRETS_KEY) return (KEY = crypto.createHash('sha256').update(process.env.SECRETS_KEY).digest());
  const file = path.join(config.dataDir, '.integrations.key');
  try { KEY = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex'); if (KEY.length === 32) return KEY; KEY = null; } catch (e) { /* not created yet */ }
  if (!create) return null;
  fs.mkdirSync(config.dataDir, { recursive: true });
  KEY = crypto.randomBytes(32);
  fs.writeFileSync(file, KEY.toString('hex'), { mode: 0o600 });
  return KEY;
}
function seal(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(true), iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
function open(sealed) {
  if (!sealed) return '';
  try {
    const k = key(false); if (!k) return '';
    const raw = Buffer.from(String(sealed).replace(/^v1:/, ''), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', k, raw.subarray(0, 12)); d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch (e) { logger.warn('could not read a saved secret (encryption key changed?) — enter it again in the dashboard'); return ''; }
}

/* ---------- cache ---------- */
let saved = { razorpay: {}, smtp: {}, whatsapp: {} }, meta = { by: '', at: '' };
const val = (g, k) => { const v = saved[g] && saved[g][k]; return v == null || v === '' ? '' : FIELDS[g][k] ? open(v) : String(v); };
const pick = (g, k) => val(g, k) || String(ENV[g][k] || '');

function current() {
  const port = +pick('smtp', 'port') || 587;
  return {
    testMode: typeof saved.testMode === 'boolean' ? saved.testMode : config.testMode,
    razorpay: { keyId: pick('razorpay', 'keyId'), keySecret: pick('razorpay', 'keySecret'), webhookSecret: pick('razorpay', 'webhookSecret'), api: config.razorpay.api },
    smtp: { host: pick('smtp', 'host'), port, secure: port === 465 || (!val('smtp', 'port') && config.smtp.secure), user: pick('smtp', 'user'), pass: pick('smtp', 'pass'), from: pick('smtp', 'from') || pick('smtp', 'user') },
    whatsapp: { token: pick('whatsapp', 'token'), phoneId: pick('whatsapp', 'phoneId'), api: config.whatsapp.api },
  };
}
const listeners = [];

const IntegrationService = {
  current,
  testMode: () => current().testMode,
  /* called with no arguments after every save (e.g. the mailer drops its cached connection) */
  onChange(fn) { listeners.push(fn); },

  async load() {
    try {
      const [rows] = await getPool().query("SELECT data, updated_by, updated_at FROM integrations WHERE id='main'");
      const d = rows[0] ? (typeof rows[0].data === 'string' ? JSON.parse(rows[0].data) : rows[0].data) : {};
      saved = { razorpay: {}, smtp: {}, whatsapp: {}, ...d };
      meta = rows[0] ? { by: rows[0].updated_by, at: dbToIso(rows[0].updated_at) } : { by: '', at: '' };
    } catch (e) { logger.warn('integrations not loaded', { error: e.message }); }
    listeners.forEach(fn => { try { fn(); } catch (e) { /* ignore */ } });
  },

  /* for the dashboard: plain values, secrets only as "set" + where the value comes from */
  view() {
    const out = { testMode: current().testMode, testModeFrom: typeof saved.testMode === 'boolean' ? 'dashboard' : 'server', envTestMode: config.testMode, updatedBy: meta.by, updatedAt: meta.at };
    for (const [g, ks] of Object.entries(FIELDS)) {
      out[g] = {};
      for (const [k, secret] of Object.entries(ks)) {
        const mine = val(g, k), env = String(ENV[g][k] || ''), v = mine || env;
        out[g][k] = secret
          ? { set: !!v, hint: v ? '••••' + v.slice(-4) : '', from: mine ? 'dashboard' : env ? 'server' : '' }
          : { value: mine, server: env, from: mine ? 'dashboard' : env ? 'server' : '' };
      }
    }
    const c = current();
    out.status = {
      razorpay: c.testMode ? 'test' : c.razorpay.keyId && c.razorpay.keySecret ? (c.razorpay.webhookSecret ? 'live' : 'live-no-webhook') : 'off',
      email: c.smtp.host ? 'on' : 'off',
      whatsapp: c.whatsapp.token && c.whatsapp.phoneId ? 'on' : 'off',
    };
    return out;
  },

  /* body: { testMode, razorpay: { keyId, keySecret, … }, smtp: {…}, whatsapp: {…}, clear: ['razorpay.keySecret', …] }
     A secret left blank keeps the saved one; list it in `clear` to remove it. A plain value left blank removes it. */
  async save(staff, body) {
    const b = body || {}, next = JSON.parse(JSON.stringify(saved)), clear = new Set(Array.isArray(b.clear) ? b.clear : []);
    if ('testMode' in b) { if (b.testMode === null || b.testMode === '') delete next.testMode; else next.testMode = !!b.testMode; }
    const changed = [];
    if ('testMode' in b) changed.push('testMode');
    for (const [g, ks] of Object.entries(FIELDS)) {
      const src = b[g] || {}; next[g] = next[g] || {};
      for (const [k, secret] of Object.entries(ks)) {
        if (clear.has(`${g}.${k}`)) { if (next[g][k]) changed.push(`${g}.${k} removed`); delete next[g][k]; continue; }
        if (!(k in src)) continue;
        const v = S(src[k], 500);
        if (secret) { if (v) { next[g][k] = seal(v); changed.push(`${g}.${k}`); } continue; }
        if ((next[g][k] || '') !== v) changed.push(`${g}.${k}`);
        if (v) next[g][k] = v; else delete next[g][k];
      }
    }
    const n = next;
    if (n.razorpay.keyId && !/^rzp_(test|live)_\w+$/.test(n.razorpay.keyId)) throw badRequest('Razorpay Key ID looks wrong — it starts with rzp_test_ or rzp_live_.');
    if (n.smtp.port && !(+n.smtp.port >= 1 && +n.smtp.port <= 65535)) throw badRequest('SMTP port must be a number such as 587 or 465.');
    if (n.smtp.host && !/^[\w.-]+$/.test(n.smtp.host)) throw badRequest('SMTP server looks wrong — e.g. smtp.gmail.com');
    if (n.smtp.from && !/\S+@\S+\.\S+/.test(n.smtp.from)) throw badRequest('“From” must contain an email address, e.g. TripPartner <bookings@yourdomain.com>');
    if (n.whatsapp.phoneId && !/^\d{6,25}$/.test(n.whatsapp.phoneId)) throw badRequest('WhatsApp Phone number ID is a long number from the Meta dashboard.');
    await getPool().query(
      "INSERT INTO integrations (id, data, updated_by, updated_at) VALUES ('main', ?, ?, ?) ON DUPLICATE KEY UPDATE data=VALUES(data), updated_by=VALUES(updated_by), updated_at=VALUES(updated_at)",
      [JSON.stringify(next), String((staff && staff.name) || '').slice(0, 120), isoToDb()]);
    await this.load();
    return { changed };
  },

  /* ---------- "Check" buttons: try the saved settings against the provider ---------- */
  async testEmail(to) {
    if (!/^\S+@\S+\.\S+$/.test(String(to || ''))) throw badRequest('Enter the email address to send the test to.');
    const s = current().smtp; if (!s.host) throw badRequest('Save the SMTP server first.');
    let nm; try { nm = require('nodemailer'); } catch (e) { throw badRequest('Email library missing on the server: run npm i nodemailer in the backend folder.'); }
    const tr = nm.createTransport({ host: s.host, port: s.port, secure: s.secure, auth: s.user ? { user: s.user, pass: s.pass } : undefined, connectionTimeout: 15000 });
    try {
      const sample = await require('./NotifyService').sampleEmail();
      await tr.sendMail({ from: s.from, to, subject: 'TripPartner: test email', text: 'This is a test email from your TripPartner dashboard. Email sending works.', ...sample });
    } catch (e) { throw badRequest('Email failed: ' + String(e.message || e).slice(0, 250)); }
    return { ok: true, message: `Test email sent to ${to}. Check the inbox (and spam).` };
  },
  async checkRazorpay() {
    const r = current().razorpay; if (!r.keyId || !r.keySecret) throw badRequest('Save the Razorpay Key ID and Key secret first.');
    const res = await fetch(r.api + '/orders?count=1', { headers: { Authorization: 'Basic ' + Buffer.from(`${r.keyId}:${r.keySecret}`).toString('base64') }, signal: AbortSignal.timeout(15000) }).catch(e => ({ ok: false, status: 0, err: e.message }));
    if (!res.ok) { const d = res.json ? await res.json().catch(() => ({})) : {}; throw badRequest('Razorpay did not accept the keys: ' + ((d.error && d.error.description) || res.err || 'HTTP ' + res.status)); }
    return { ok: true, message: `Razorpay keys work (${/^rzp_live_/.test(r.keyId) ? 'LIVE — real money' : 'Razorpay test mode — no real money'}).` };
  },
  async checkWhatsApp() {
    const w = current().whatsapp; if (!w.token || !w.phoneId) throw badRequest('Save the WhatsApp token and Phone number ID first.');
    const res = await fetch(`${w.api}/${encodeURIComponent(w.phoneId)}?fields=display_phone_number,verified_name`, { headers: { Authorization: 'Bearer ' + w.token }, signal: AbortSignal.timeout(15000) }).catch(e => ({ ok: false, status: 0, err: e.message }));
    const d = res.json ? await res.json().catch(() => ({})) : {};
    if (!res.ok) throw badRequest('WhatsApp did not accept the keys: ' + ((d.error && d.error.message) || res.err || 'HTTP ' + res.status));
    return { ok: true, message: `WhatsApp connected: ${d.verified_name || ''} ${d.display_phone_number || ''}`.trim() };
  },
};

module.exports = IntegrationService;
