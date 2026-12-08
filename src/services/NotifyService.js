/* =====================================================================
   Notifications outbox: every email / WhatsApp / SMS the system sends is a row in `notifications`.

   send(kind, data, { email, phone }) renders the message for that event and queues one row per channel
   that has an address. A row is
     Queued   → the worker delivers it (retries with back-off: 1 min, 5 min, 30 min, 2 h; then Failed)
     Skipped  → the channel is not set up (no SMTP / WhatsApp keys, SMS provider not added) or turned off
     Test     → PAYMENT_MODE=test: captured in the outbox, nothing is sent
   Staff can open any row in the dashboard (Notifications) and retry it.

   Batching: rows with a batch key (e.g. one chat thread) wait BATCH_MS; later messages with the same key are
   added to the waiting row, so a burst of chat messages becomes one email.
   Never throws to the caller: a notification problem must not break a booking or a login.
   ===================================================================== */
const config = require('../config');
const { getPool } = require('../db/pool');
const { repos } = require('../repositories/RecordRepository');
const { uid, now, digits10, inr } = require('../utils/common');
const logger = require('../utils/logger');

const BACKOFF = [60e3, 5 * 60e3, 30 * 60e3, 2 * 3600e3];
const BATCH_MS = 10 * 60e3;
const CHANNELS = ['email', 'whatsapp', 'sms'];
/* a login code is kept only until it is sent: staff reading the outbox must not be able to log in as a customer */
const hideCode = n => (n.kind === 'otp' ? { subject: String(n.subject).replace(/\d{6}/g, '••••••'), body: String(n.body).replace(/\d{6}/g, '••••••') } : {});

const site = async () => (await repos.settings.get('site')) || {};
const fmtDate = d => (d ? new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const link = path => config.siteUrl + path;
const STAGES = ['', 'Requested', 'Hotels confirmed', 'Advance paid', 'Vouchers sent', 'Trip completed'];
const SHARING = { double: 'Double sharing', triple: 'Triple sharing', quad: 'Quad sharing', solo: 'Solo room' };
const tripLine = b => `${b.pkgTitle || b.pkg} · ${fmtDate(b.date)}${b.sharing ? ' · ' + (SHARING[b.sharing] || b.sharing) : ''} · ${(+b.ad || 0) + (+b.ch || 0)} traveller${(+b.ad || 0) + (+b.ch || 0) === 1 ? '' : 's'}`;

/* event → { subject, text, staff?: true (goes to the staff alert address), urgent?, batchKey? } */
const TEMPLATES = {
  otp: d => ({ subject: `${d.code} is your TripPartner login code`, text: `${d.code} is your TripPartner login code. It is valid for 5 minutes. Never share this code with anyone — TripPartner staff will never ask for it.`, urgent: true }),
  booking_new: b => ({
    subject: `Booking request ${b.id} received — ${b.pkgTitle}`,
    text: `Hi ${String(b.name || '').split(' ')[0] || 'there'},\n\nWe have received your booking request ${b.id}.\n${tripLine(b)}\nTotal ${inr(b.total)} · advance to confirm ${inr(b.adv)}.` +
      (b.holdUntil ? `\nYour seats are held until ${new Date(b.holdUntil).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', day: 'numeric', month: 'short' })}. Pay the advance before then to keep them.` : '') +
      `\n\nPay or upload a payment proof: ${link(`/pay/${b.id}/`)}\nSee all your trips: ${link('/my-trips/')}\n\nTeam TripPartner`,
  }),
  booking_new_staff: b => ({ staff: true, subject: `New booking ${b.id} — ${b.pkgTitle}`, text: `New booking request ${b.id} from ${b.name} (${b.phone}${b.email ? ', ' + b.email : ''}).\n${tripLine(b)}\nTotal ${inr(b.total)} · advance ${inr(b.adv)}.\nSource: ${b.source || 'Website'}` }),
  booking_stage: b => ({ subject: `Booking ${b.id}: ${STAGES[b.status] || 'updated'}`, text: `Hi ${String(b.name || '').split(' ')[0] || 'there'},\n\nYour booking ${b.id} (${tripLine(b)}) is now at the stage: ${STAGES[b.status] || b.status}.\n\nDetails: ${link('/my-trips/')}\n\nTeam TripPartner` }),
  booking_cancelled: b => ({ subject: `Booking ${b.id} cancelled`, text: `Hi ${String(b.name || '').split(' ')[0] || 'there'},\n\nYour booking ${b.id} (${tripLine(b)}) has been cancelled. If you did not expect this, reply to this message or call us.\n\nTeam TripPartner` }),
  proof_new_staff: d => ({ staff: true, subject: `Payment proof for ${d.b.id} — ${inr(d.p.amount)}`, text: `${d.b.name} sent a payment proof for booking ${d.b.id}: ${inr(d.p.amount)} by ${d.p.mode}, paid on ${d.p.paidAt}.\nVerify it in the dashboard → Payment proofs.` }),
  proof_approved: d => ({ subject: `Payment received for ${d.b.id} — receipt ${d.p.receipt}`, text: `Hi ${String(d.b.name || '').split(' ')[0] || 'there'},\n\nWe have verified your payment of ${inr(d.p.approvedAmount || d.p.amount)} for booking ${d.b.id}. Receipt no. ${d.p.receipt}.\nReceipt: ${link(`/receipt/${d.b.id}/${d.p.id}/`)}\n\nTeam TripPartner` }),
  proof_rejected: d => ({ subject: `Payment proof for ${d.b.id} could not be verified`, text: `Hi ${String(d.b.name || '').split(' ')[0] || 'there'},\n\nWe could not verify the payment proof of ${inr(d.p.amount)} you sent for booking ${d.b.id}.\nReason: ${d.p.reason}\n\nPlease check and send it again: ${link(`/pay/${d.b.id}/`)}\n\nTeam TripPartner` }),
  lead_new_staff: l => ({ staff: true, subject: `New enquiry ${l.id} — ${l.subject || 'website'}`, text: `New enquiry ${l.id} from ${l.name} (${l.phone}${l.email ? ', ' + l.email : ''}).\n${l.subject || ''}${l.month ? ' · ' + l.month : ''}${l.pax ? ' · ' + l.pax : ''}\n${l.msg || ''}` }),
  /* ---------- Trip Partner ---------- */
  partner_request: d => ({ subject: `${d.from} wants to be your travel partner`, text: `${d.from} sent you a Trip Partner request for ${d.trip} (${fmtDate(d.date)}).${d.payMode === 'both' ? `\n${d.from} offers to pay your remaining balance as well.` : ''}\n\nSee their profile and answer: ${link(d.link)}\n\nA match is final once accepted. Contact details are never shared.\nTeam TripPartner` }),
  partner_matched: d => ({ subject: `You are matched with ${d.name}!`, text: `You and ${d.name} are now travel partners for ${d.trip} (${fmtDate(d.date)}).${d.pays ? `\nNote: ${d.pays}.` : ''}\n\nSay hello with the trip chat: ${link(d.link)}\n\nTeam TripPartner` }),
  partner_declined: d => ({ subject: 'Your Trip Partner request was declined', text: `${d.name} declined your Trip Partner request. Other travellers on your trip are still open — have a look: ${link('/my-trips/')}\n\nTeam TripPartner` }),
  partner_expired: d => ({ subject: 'A Trip Partner request expired', text: `A Trip Partner request expired. ${d.reason || ''}\nSee your trip: ${link('/my-trips/')}\n\nTeam TripPartner` }),
  partner_chat: d => ({ subject: `New message from ${d.name}`, text: `${d.name}: “${d.text}”\n\nReply in the trip chat: ${link(d.link)}` }),
  partner_profile_approved: d => ({ subject: 'Your Trip Partner profile is live', text: `Hi ${d.name}, your Trip Partner profile is approved. Travellers on your trip can now see it, and you can send requests: ${link('/my-trips/')}\n\nTeam TripPartner` }),
  partner_profile_rejected: d => ({ subject: 'Your Trip Partner profile needs a change', text: `Hi ${d.name}, we could not approve your Trip Partner profile.\nReason: ${d.reason}\n\nEdit it and save again: ${link('/my-trips/')}\n\nTeam TripPartner` }),
  partner_profile_review: d => ({ staff: true, subject: `Trip Partner profile to review — ${d.name}`, text: `${d.name} saved a Trip Partner profile that needs approval.\nDashboard → Trip Partner → Profiles.` }),
  partner_pool_open: d => ({ subject: `A traveller is looking for a partner on ${fmtDate(d.date)}`, text: `Someone just opened for a travel partner on ${d.trip} (${fmtDate(d.date)}), the date you asked about.\n\nSee the date and book your seat: ${link(d.link)}\n\nTeam TripPartner` }),
  partner_cancelled: d => ({ subject: 'Your travel partner cancelled', text: `Your travel partner cancelled their booking. Sorry about that! You are back in the partner pool of your trip and can choose a new partner: ${link(d.link)}\n\nTeam TripPartner` }),
  partner_date_shift: d => ({ subject: `Your trip date is now ${fmtDate(d.date)}`, text: `Your booking ${d.ref} (${d.trip}) moved from ${fmtDate(d.from)} to ${fmtDate(d.date)}.\nNew total ${inr(d.total)}${d.diff > 0 ? ` (${inr(d.diff)} more — added to your balance)` : d.diff < 0 ? ` (${inr(-d.diff)} less)` : ''}.\n\n${link(d.link)}\n\nTeam TripPartner` }),
};

/* is each channel able to send right now? → { email: { ready, why }, whatsapp: …, sms: … } */
async function channels(s) {
  s = s || (await site());
  return {
    email: config.smtp.host ? { ready: true } : { ready: false, why: 'Email (SMTP) is not set up on the server yet' },
    whatsapp: !(config.whatsapp.token && config.whatsapp.phoneId) ? { ready: false, why: 'WhatsApp API keys are not set up on the server yet' } : !s.waEnabled ? { ready: false, why: 'WhatsApp is turned off in Site settings' } : { ready: true },
    sms: { ready: false, why: 'No SMS provider is connected yet' },
  };
}

/* ---------- delivery ---------- */
let mailer = null;
async function sendEmail(n) {
  if (!mailer) {
    let nm; try { nm = require('nodemailer'); } catch (e) { throw new Error('Email library missing on the server: run npm i nodemailer'); }
    mailer = nm.createTransport({ host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure, auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined });
  }
  await mailer.sendMail({ from: config.smtp.from, to: n.to, subject: n.subject, text: n.body });
}
async function sendWhatsApp(n) {
  const r = await fetch(`${config.whatsapp.api}/${config.whatsapp.phoneId}/messages`, {
    method: 'POST', headers: { Authorization: `Bearer ${config.whatsapp.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: '91' + digits10(n.to), type: 'text', text: { body: n.body.slice(0, 4000) } }),
  });
  if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error((d.error && d.error.message) || `WhatsApp API answered ${r.status}`); }
}
const DELIVER = { email: sendEmail, whatsapp: sendWhatsApp, sms: async () => { throw new Error('No SMS provider is connected yet'); } };

async function deliver(id) {
  const pool = getPool();
  /* claim the row so two workers never send it twice */
  const [c] = await pool.query("UPDATE notifications SET status='Sending', updated_at=UTC_TIMESTAMP(3) WHERE id=? AND status='Queued'", [id]);
  if (!c.affectedRows) return;
  const n = await repos.notifications.get(id);
  try {
    const ch = (await channels())[n.channel];
    if (!ch || !ch.ready) { await repos.notifications.update(id, { status: 'Skipped', error: (ch && ch.why) || 'Unknown channel', ...hideCode(n) }); return; }
    await DELIVER[n.channel](n);
    await repos.notifications.update(id, { status: 'Sent', sentAt: now(), attempts: n.attempts + 1, error: '', ...hideCode(n) });
  } catch (e) {
    const attempts = n.attempts + 1, last = attempts > BACKOFF.length;
    await repos.notifications.update(id, { ...(last ? hideCode(n) : {}), status: last ? 'Failed' : 'Queued', attempts, error: String(e.message || e).slice(0, 300), nextTry: last ? 0 : Date.now() + BACKOFF[attempts - 1] });
    logger.warn('notification failed', { id, channel: n.channel, attempts, error: e.message });
  }
}

/* queue one message on one channel (or add it to a waiting batch) */
async function queueOne({ channel, to, kind, subject, text, ref, batchKey, urgent }, ch) {
  const status = config.testMode ? 'Test' : ch.ready ? 'Queued' : 'Skipped';
  if (batchKey && status === 'Queued') {
    const [rows] = await getPool().query("SELECT id FROM notifications WHERE batch_key=? AND channel=? AND to_addr=? AND status='Queued' AND attempts=0 LIMIT 1", [batchKey, channel, to]);
    if (rows.length) {
      const cur = await repos.notifications.get(rows[0].id);
      await repos.notifications.update(cur.id, { body: `${cur.body}\n\n—\n\n${text}`.slice(0, 60000) });
      return cur;
    }
  }
  const n = await repos.notifications.create({
    channel, to, kind, subject: String(subject || '').slice(0, 200), body: text, ...(status === 'Skipped' ? hideCode({ kind, subject, body: text }) : {}), ref: String(ref || '').slice(0, 64), status, attempts: 0,
    error: status === 'Skipped' ? ch.why : status === 'Test' ? 'Test mode: not sent' : '', nextTry: Date.now() + (batchKey ? BATCH_MS : 0), batchKey: batchKey || null,
  }, 'NT' + uid());
  if (status === 'Queued' && (urgent || !batchKey)) setImmediate(() => deliver(n.id).catch(e => logger.warn('notification send failed', { error: e.message })));
  return n;
}

const NotifyService = {
  TEMPLATES, channels,

  /* send(kind, data, to) — to: { email, phone, ref, batchKey, only: ['email'] }. Messages marked staff go to the
     staff alert address from Site settings instead. Returns the queued rows. */
  async send(kind, data, to = {}) {
    try {
      const t = TEMPLATES[kind](data), s = await site(), ch = await channels(s);
      const addr = t.staff ? { email: s.notifyEmail || s.email || '', phone: '' } : { email: to.email || '', phone: to.phone || '' };
      const want = { email: addr.email && /\S+@\S+\.\S+/.test(addr.email) ? addr.email : '', whatsapp: digits10(addr.phone).length === 10 ? digits10(addr.phone) : '', sms: '' };
      if (to.sms) want.sms = want.whatsapp; /* SMS only where asked for (login codes) */
      const out = [];
      for (const c of CHANNELS) {
        if (!want[c] || (to.only && !to.only.includes(c))) continue;
        out.push(await queueOne({ channel: c, to: want[c], kind, subject: t.subject, text: t.text, ref: to.ref || data.id || '', batchKey: to.batchKey, urgent: t.urgent }, ch[c]));
      }
      return out;
    } catch (e) { logger.warn('notification not queued', { kind, error: e.message }); return []; }
  },

  /* staff "Retry": back into the queue (a channel that is still not set up is skipped again, with the reason) */
  async retry(staff, id) {
    const n = await repos.notifications.get(id); if (!n) return null;
    if (n.status === 'Sent' || n.status === 'Sending') return n;
    const ch = (await channels())[n.channel] || { ready: false, why: 'Unknown channel' };
    const status = config.testMode ? 'Test' : ch.ready ? 'Queued' : 'Skipped';
    const d = await repos.notifications.update(id, { status, attempts: 0, nextTry: Date.now(), error: status === 'Skipped' ? ch.why : status === 'Test' ? 'Test mode: not sent' : '' });
    if (status === 'Queued') await deliver(id);
    return repos.notifications.get(id) || d;
  },

  /* worker: due rows every 20 s; rows stuck in Sending (server stopped mid-send) go back to the queue */
  startWorker() {
    const tick = async () => {
      try {
        const pool = getPool();
        await pool.query("UPDATE notifications SET status='Queued' WHERE status='Sending' AND updated_at < UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE");
        const [rows] = await pool.query("SELECT id FROM notifications WHERE status='Queued' AND next_try_at <= ? ORDER BY next_try_at LIMIT 20", [Date.now()]);
        for (const r of rows) await deliver(r.id);
      } catch (e) { logger.warn('notification worker', { error: e.message }); }
    };
    const t = setInterval(tick, 20e3); t.unref(); setTimeout(tick, 3e3).unref();
  },

  /* for the dashboard header of the Notifications page */
  async status() {
    const ch = await channels(), [rows] = await getPool().query('SELECT status, COUNT(*) AS n FROM notifications GROUP BY status');
    return { testMode: config.testMode, channels: ch, counts: Object.fromEntries(rows.map(r => [r.status, Number(r.n)])) };
  },
};

module.exports = NotifyService;
