/* =====================================================================
   Online payments and the balance timeline.

   Checkout:  createOrder → Razorpay checkout (or the test gateway's Success / Fail) → verify / testResult / webhook
              → complete(): the payment is added to every booking the order covers (one order can cover two bookings:
              "I will pay for both"), the stage moves to "Advance paid" once the advance is in, and the seats are kept.
              complete() is idempotent: the checkout callback and the webhook may both arrive.
   Purposes:  advance (what is left of the advance) · full / balance (everything still due) · both (payer's balance +
              the matched partner's balance, only when the payer offered it and only until the fallback day).
   Timeline (hourly, runTimeline): for advance-paid bookings with a balance —
              N days before: pay link (email / WhatsApp / dashboard) → reminders every few days (+ Sales call list)
              → after the due day: cancelled (auto-cancel setting), no refund under the normal rules.
              Pay-for-both: after the fallback day the partner is told to pay their own balance.
   Refunds:   staff (admin / operations) refund through Razorpay against the online payments, or record money
              returned another way; the suggested amount follows the cancellation rules in the settings.
   ===================================================================== */
const { transaction, getPool } = require('../db/pool');
const { repos } = require('../repositories/RecordRepository');
const { S, N, now, uid, inr, samePhone, digits10 } = require('../utils/common');
const { badRequest, notFound, forbidden, unauthorized } = require('../utils/errors');
const R = require('../content/departureRules');
const Gateway = require('./PaymentGateway');
const Departures = require('./DepartureService');
const Activity = require('./ActivityService');
const Notify = require('./NotifyService');
const { paidOf, keepSeats, publicBooking } = require('./BookingService');
const logger = require('../utils/logger');

const SYSTEM = { id: 'system', name: 'System', role: 'admin' };
const PURPOSES = ['advance', 'full', 'balance', 'both'];
const refundedOf = b => (b.refunds || []).filter(r => r.status !== 'Failed').reduce((a, r) => a + (+r.amount || 0), 0);
const balanceOf = b => Math.max(0, (+b.total || 0) - paidOf(b));
const owns = (c, b) => !!(c && b) && ((c.phone && digits10(b.phone) === digits10(c.phone)) || (c.email && String(b.email || '').toLowerCase() === String(c.email).toLowerCase()));
const daysTo = date => Math.round((new Date(date + 'T00:00:00Z') - new Date(R.todayIST() + 'T00:00:00Z')) / 864e5);
const first = n => String(n || '').split(' ')[0] || 'there';
const receiptNo = () => { const t = now(); return 'TPR-' + t.slice(2, 4) + t.slice(5, 7) + '-' + uid().slice(0, 5); };
const pagePay = ref => `/pay/${ref}/`;

/* the key dates of one booking's balance timeline */
function timeline(b, bs) {
  if (!b.date) return null;
  return { link: R.addDays(b.date, -bs.balanceLinkDays), due: R.addDays(b.date, -bs.balanceDueDays), fallback: R.addDays(b.date, -bs.partnerFallbackDays) };
}

/* the pay-for-both match a booking is part of (null when none) */
async function bothMatchOf(bookingId, conn = getPool()) {
  const [[pl]] = await conn.query("SELECT id, customer_id FROM partner_pool WHERE booking_id=? AND status='Matched'", [bookingId]);
  if (!pl) return null;
  const [[m]] = await conn.query("SELECT id FROM trip_partner_matches WHERE (pool_a=? OR pool_b=?) AND pay_mode='both' AND payer<>''", [pl.id, pl.id]);
  if (!m) return null;
  const mt = await repos.tp_matches.get(m.id, conn), otherPool = await repos.partner_pool.get(mt.poolA === pl.id ? mt.poolB : mt.poolA, conn);
  return { match: mt, me: pl.customer_id, other: otherPool, payerIsMe: mt.payer === pl.customer_id };
}

async function orderRow(id, conn = getPool(), lock = false) {
  const [[o]] = await conn.query(`SELECT * FROM payment_orders WHERE id=?${lock ? ' FOR UPDATE' : ''}`, [S(id, 40)]);
  if (!o) return null;
  return { ...o, covers: typeof o.covers === 'string' ? JSON.parse(o.covers) : o.covers };
}

async function bookingFor(c, ref, phone) {
  const b = await repos.bookings.get(S(ref, 16).toUpperCase());
  if (!b || !(owns(c, b) || (phone && samePhone(b.phone, phone)))) throw notFound(c ? 'Booking not found in your account.' : 'Booking not found. Check the booking reference and the mobile number used for booking.');
  return b;
}

const PaymentService = {
  timeline, balanceOf, refundedOf,

  /* what the pay page offers for a booking (amounts, deadlines, pay-for-both) */
  async options(c, ref, phone) {
    const b = await bookingFor(c, ref, phone), bs = await Departures.settings();
    const paid = paidOf(b), bal = balanceOf(b), t = timeline(b, bs), out = {
      booking: publicBooking(b), mode: Gateway.mode(), paid, balance: bal, advanceDue: Math.max(0, (+b.adv || 0) - paid),
      allowFull: bs.allowFull, dates: t, both: null,
    };
    const bm = c && owns(c, b) ? await bothMatchOf(b.id) : null;
    if (bm) {
      const ob = await repos.bookings.get(bm.other.booking), name = (await repos.partner_profiles.findBy('customer', bm.other.customer) || {}).firstName || 'your partner';
      out.both = { payerIsMe: bm.payerIsMe, partner: name, partnerBalance: ob ? balanceOf(ob) : 0, open: !bm.match.fallbackAt && R.todayIST() <= t.fallback, fallback: t.fallback };
    }
    return out;
  },

  /* start a checkout → what the browser needs to open Razorpay (or the test gateway) */
  async createOrder(c, x) {
    const purpose = PURPOSES.includes(x.purpose) ? x.purpose : 'balance';
    let b = await bookingFor(c, x.ref, x.phone);
    if (b.cancelled) throw badRequest('This booking is cancelled. Please contact support before paying.');
    const bs = await Departures.settings(), paid = paidOf(b), bal = balanceOf(b);
    if (bal <= 0) throw badRequest('This booking is fully paid. Nothing is due.');
    let covers;
    if (purpose === 'advance') {
      const due = Math.max(0, (+b.adv || 0) - paid);
      if (!due) throw badRequest('The advance is already paid. Choose “Pay balance”.');
      covers = [{ booking: b.id, amount: due }];
    } else if (purpose === 'both') {
      if (!c || !owns(c, b)) throw unauthorized('Please log in to pay for your partner.');
      const bm = await bothMatchOf(b.id);
      if (!bm || !bm.payerIsMe) throw badRequest('You can pay both balances only when you offered it in your partner request.');
      const t = timeline(b, bs);
      if (bm.match.fallbackAt || R.todayIST() > t.fallback) throw badRequest('The last day to pay for your partner has passed. Each of you now pays your own balance.');
      const ob = await repos.bookings.get(bm.other.booking);
      if (paid < (+b.adv || 0)) throw badRequest('Pay your own advance first.');
      covers = [{ booking: b.id, amount: bal }];
      if (ob && !ob.cancelled && balanceOf(ob) > 0) covers.push({ booking: ob.id, amount: balanceOf(ob) });
    } else {
      if (paid < (+b.adv || 0) && !bs.allowFull) throw badRequest('Pay the advance first.');
      covers = [{ booking: b.id, amount: bal }];
    }
    /* a website seat hold that ran out: take the seats again before the customer pays (409 when sold out) */
    if (b.dep && b.holdUntil != null && b.holdUntil <= Date.now() && !paid) {
      b = await transaction(async conn => {
        const cur = await repos.bookings.get(b.id, conn, { lock: true });
        const { settings } = await Departures.reserve(conn, cur.dep, (+cur.ad || 0) + (+cur.ch || 0), { exceptBooking: cur.id });
        return repos.bookings.update(cur.id, { holdUntil: Date.now() + settings.holdMinutes * 60e3 }, conn);
      });
    }
    const amount = covers.reduce((a, x) => a + x.amount, 0);
    const o = await Gateway.createOrder({ amount, receipt: b.id, notes: { booking: b.id, purpose } });
    const t = new Date();
    await getPool().query('INSERT INTO payment_orders SET ?', [{ id: o.id, booking_id: b.id, purpose, amount, covers: JSON.stringify(covers), customer_id: c ? c.id : '', gateway: Gateway.mode(), status: 'Created', created_at: t, updated_at: t }]);
    await Activity.log(null, 'payment started', 'bookings', b.id, `${purpose} · ${inr(amount)} · ${o.id}`);
    return {
      order: o.id, amount, purpose, mode: Gateway.mode(), key: Gateway.keyId(), covers,
      name: 'TripPartner', description: `${b.pkgTitle} · ${b.id}${covers.length > 1 ? ' + partner' : ''}`,
      prefill: { name: b.name, email: b.email || (c && c.email) || '', contact: digits10(b.phone) },
    };
  },

  /* Razorpay checkout success callback (signature checked, then the payment itself) */
  async verify(x) {
    const o = await orderRow(x.order); if (!o) throw notFound('Payment not found.');
    if (o.status === 'Paid') return { ok: true, status: 'Paid' };
    if (!Gateway.verifyCheckout(o.id, S(x.payment, 40), S(x.signature, 200))) throw badRequest('We could not verify this payment. If money was taken it will be confirmed automatically in a few minutes.');
    const p = await Gateway.payment(S(x.payment, 40));
    if (!['captured', 'authorized'].includes(p.status)) throw badRequest('The payment is not complete yet.');
    return this.complete(o.id, p.id, p.method || 'online');
  },

  /* test gateway: the customer pressed Success or Fail */
  async testResult(x) {
    const o = await orderRow(x.order); if (!o) throw notFound('Payment not found.');
    if (o.gateway !== 'test' || Gateway.mode() !== 'test') throw forbidden('Test payments are turned off.');
    if (x.result === 'success') return this.complete(o.id, 'pay_TEST' + uid().slice(0, 10), 'test');
    await this.fail(o.id, 'Test payment marked as failed.');
    return { ok: false, status: 'Failed' };
  },

  /* Razorpay webhook (payment.captured / order.paid / payment.failed / refund.*) */
  async webhook(raw, signature, body) {
    if (!Gateway.verifyWebhook(raw, signature)) throw unauthorized('Bad signature.');
    const ev = body && body.event, p = body && body.payload && body.payload.payment && body.payload.payment.entity;
    if ((ev === 'payment.captured' || ev === 'order.paid') && p && p.order_id) await this.complete(p.order_id, p.id, p.method || 'online');
    else if (ev === 'payment.failed' && p && p.order_id) await this.fail(p.order_id, (p.error_description || 'Payment failed').slice(0, 300));
    else if (/^refund\./.test(ev || '')) {
      const rf = body.payload.refund && body.payload.refund.entity;
      if (rf) await this.refundStatus(rf.payment_id, rf.id, ev === 'refund.failed' ? 'Failed' : ev === 'refund.processed' ? 'Processed' : 'Pending');
    }
    return { ok: true };
  },

  /* the money is in: add it to every booking of the order (once) */
  async complete(orderId, paymentId, method) {
    const done = await transaction(async conn => {
      const o = await orderRow(orderId, conn, true); if (!o) throw notFound('Payment not found.');
      if (o.status === 'Paid') return null;
      await conn.query("UPDATE payment_orders SET status='Paid', payment_id=?, method=?, error='', updated_at=? WHERE id=?", [paymentId, S(method, 30), new Date(), o.id]);
      const out = [];
      for (const cv of o.covers) {
        const b = await repos.bookings.get(cv.booking, conn, { lock: true }); if (!b) continue;
        const at = now(), receipt = receiptNo(), notes = [...(b.staffNotes || [])];
        const payments = [...(b.payments || []), { at: at.slice(0, 10), amount: cv.amount, mode: o.gateway === 'test' ? 'Test payment' : `Online · ${method}`, ref: paymentId, by: o.gateway === 'test' ? 'Test gateway' : 'Razorpay', receipt, order: o.id }];
        const patch = { payments }, np = paidOf({ payments });
        if (!b.cancelled && (+b.status || 1) < 3 && np >= (+b.adv || 0)) patch.status = 3;
        Object.assign(patch, await keepSeats(conn, b, 'System', notes));
        notes.push({ at, by: 'System', text: `Online payment ${inr(cv.amount)} (${o.purpose}${cv.booking !== o.booking_id ? `, paid by ${o.booking_id}` : ''}) · ${paymentId} · ${receipt}${b.cancelled ? ' ⚠ booking is cancelled — refund or reinstate' : ''}` });
        patch.staffNotes = notes;
        const d = await repos.bookings.update(b.id, patch, conn);
        out.push({ b: d, amount: cv.amount, receipt, forPartner: cv.booking !== o.booking_id, payer: o.booking_id });
      }
      return { o, out };
    });
    if (!done) return { ok: true, status: 'Paid' };
    for (const x of done.out) {
      await Activity.log(null, 'online payment received', 'bookings', x.b.id, `${inr(x.amount)} · ${paymentId}${x.forPartner ? ` · paid by ${x.payer}` : ''}`);
      const bal = balanceOf(x.b);
      await Notify.send(x.forPartner ? 'payment_by_partner' : 'payment_received', { b: x.b, amount: x.amount, receipt: x.receipt, balance: bal, link: pagePay(x.b.id) }, { email: x.b.email, phone: x.b.phone, ref: x.b.id });
    }
    await Notify.send('payment_staff', { o: done.o, paymentId }, { ref: done.o.booking_id });
    return { ok: true, status: 'Paid', bookings: done.out.map(x => publicBooking(x.b)) };
  },

  async fail(orderId, reason) {
    const o = await orderRow(orderId); if (!o || o.status !== 'Created') return;
    await getPool().query("UPDATE payment_orders SET status='Failed', error=?, updated_at=? WHERE id=? AND status='Created'", [S(reason, 300), new Date(), o.id]);
    const b = await repos.bookings.get(o.booking_id);
    await Activity.log(null, 'online payment failed', 'bookings', o.booking_id, `${inr(o.amount)} · ${reason}`);
    if (b) await Notify.send('payment_failed', { b, amount: o.amount, reason, link: pagePay(b.id) }, { email: b.email, phone: b.phone, ref: b.id });
  },

  /* ---------- refunds ---------- */
  refundQuote(b, bs) {
    const paid = paidOf(b), refunded = refundedOf(b), days = b.date ? daysTo(b.date) : null;
    const base = Math.max(0, (bs.advanceRefundable ? paid : paid - (+b.adv || 0)) - refunded);
    const rule = days == null ? null : bs.cancelRules.find(r => days >= r.days);
    const pct = rule ? rule.pct : 0;
    return { paid, refunded, refundable: Math.max(0, paid - refunded), days, pct, rule, suggested: Math.round(base * pct / 100), advanceRefundable: bs.advanceRefundable };
  },

  async refund(staff, ref, x) {
    if (!['admin', 'ops'].includes(staff.role)) throw forbidden('Only admin or operations can refund.');
    const reason = S(x.reason, 300); if (!reason) throw badRequest('Write the reason for the refund.');
    const amount = N(x.amount, 0, 1e8); if (amount < 1) throw badRequest('Enter the amount to refund.');
    const online = x.mode !== 'manual';
    const r = await transaction(async conn => {
      const b = await repos.bookings.get(S(ref, 16).toUpperCase(), conn, { lock: true }); if (!b) throw notFound('Booking not found.');
      const q = this.refundQuote(b, await Departures.settings(conn));
      if (amount > q.refundable) throw badRequest(`At most ${inr(q.refundable)} can be refunded (paid ${inr(q.paid)}, already refunded ${inr(q.refunded)}).`);
      const rows = [], at = now();
      if (online) {
        /* spread over the online payments, newest first, never more than what is left of each */
        const done = {}; for (const rf of b.refunds || []) if (rf.paymentRef && rf.status !== 'Failed') done[rf.paymentRef] = (done[rf.paymentRef] || 0) + (+rf.amount || 0);
        let left = amount;
        for (const p of [...(b.payments || [])].reverse()) {
          if (!left) break;
          if (!/^pay_/.test(p.ref || '')) continue;
          const can = Math.min(left, (+p.amount || 0) - (done[p.ref] || 0)); if (can <= 0) continue;
          const g = await Gateway.refund(p.ref, can, { booking: b.id, reason: reason.slice(0, 200) });
          rows.push({ at, amount: can, mode: /^pay_TEST/.test(p.ref) ? 'Test refund' : 'Razorpay', ref: g.id, paymentRef: p.ref, status: g.status === 'processed' ? 'Processed' : 'Pending', reason, by: staff.name });
          left -= can;
        }
        if (left) throw badRequest(`Only ${inr(amount - left)} was paid online. Record the rest as “returned another way”.`);
      } else rows.push({ at, amount, mode: S(x.how, 30) || 'Bank transfer', ref: S(x.reference, 80), paymentRef: '', status: 'Processed', reason, by: staff.name });
      const notes = [...(b.staffNotes || []), { at, by: staff.name, text: `Refund ${inr(amount)} — ${reason}${rows.map(x => ` · ${x.mode} ${x.ref}`).join('')}` }];
      const patch = { refunds: [...(b.refunds || []), ...rows], staffNotes: notes };
      if (x.cancel && !b.cancelled) Object.assign(patch, { cancelled: true, cancelReason: S(x.cancelReason, 200) || 'Cancelled with refund' });
      const d = await repos.bookings.update(b.id, patch, conn);
      await Activity.log(staff, 'refund', 'bookings', b.id, `${inr(amount)} · ${reason}`, conn);
      return { b: d, before: b };
    });
    await Notify.send('refund_sent', { b: r.b, amount, reason }, { email: r.b.email, phone: r.b.phone, ref: r.b.id });
    if (r.b.cancelled && !r.before.cancelled) await require('./TripPartnerService').onBookingCancelled(r.b).catch(e => logger.warn('partner pool on cancel', { error: e.message }));
    return r.b;
  },

  async refundStatus(paymentRef, refundId, status) {
    const [rows] = await getPool().query('SELECT booking_id FROM booking_refunds WHERE reference=? LIMIT 1', [S(refundId, 80)]);
    if (!rows.length) return;
    await transaction(async conn => {
      const b = await repos.bookings.get(rows[0].booking_id, conn, { lock: true });
      const refunds = (b.refunds || []).map(r => (r.ref === refundId ? { ...r, status } : r));
      await repos.bookings.update(b.id, { refunds }, conn);
    });
  },

  /* ---------- balance timeline (hourly) ---------- */
  async runTimeline() {
    const bs = await Departures.settings(), today = R.todayIST(), out = { links: 0, reminders: 0, cancelled: 0, fallbacks: 0 };
    const [rows] = await getPool().query('SELECT id FROM bookings WHERE cancelled=0 AND departure_date >= ? AND departure_date <= ? ORDER BY departure_date', [today, R.addDays(today, bs.balanceLinkDays)]);
    for (const { id } of rows) {
      try {
        const b = await repos.bookings.get(id); if (!b || b.cancelled) continue;
        const paid = paidOf(b), bal = balanceOf(b), t = timeline(b, bs);
        if (bal <= 0 || paid <= 0) continue; /* fully paid, or no advance (seat holds run out on their own) */
        const bm = await bothMatchOf(b.id);
        /* pay-for-both: the partner learns after the fallback day that they pay their own balance */
        if (bm && !bm.payerIsMe && !bm.match.fallbackAt && today > t.fallback) {
          await repos.tp_matches.update(bm.match.id, { fallbackAt: now() });
          const payerB = await repos.bookings.get(bm.other.booking);
          await Notify.send('partner_pay_own', { b, balance: bal, due: t.due, link: pagePay(b.id) }, { email: b.email, phone: b.phone, ref: b.id });
          if (payerB) await Notify.send('partner_fallback_payer', { b: payerB, due: t.due, link: pagePay(payerB.id) }, { email: payerB.email, phone: payerB.phone, ref: payerB.id });
          await Activity.log(SYSTEM, 'pay-for-both fallback', 'bookings', b.id, `partner pays own balance ${inr(bal)}`);
          out.fallbacks++; bm.match.fallbackAt = now();
        }
        const offered = bm && !bm.payerIsMe && !bm.match.fallbackAt ? (await repos.partner_profiles.findBy('customer', bm.other.customer) || {}).firstName || 'Your partner' : '';
        if (today > t.due) {
          if (bs.autoCancel) { await this.cancelForBalance(b, t); out.cancelled++; }
          continue;
        }
        if (!b.balanceLinkAt) {
          await Notify.send('balance_link', { b, balance: bal, due: t.due, offered, fallback: t.fallback, link: pagePay(b.id) }, { email: b.email, phone: b.phone, ref: b.id });
          await repos.bookings.update(b.id, { balanceLinkAt: now(), reminderAt: now() });
          await Activity.log(SYSTEM, 'balance link sent', 'bookings', b.id, `${inr(bal)} due by ${t.due}`);
          out.links++;
        } else if (!b.reminderAt || Date.now() - new Date(b.reminderAt) >= bs.reminderDays * 864e5 - 3600e3) {
          await Notify.send('balance_reminder', { b, balance: bal, due: t.due, offered, fallback: t.fallback, link: pagePay(b.id) }, { email: b.email, phone: b.phone, ref: b.id });
          await repos.bookings.update(b.id, { reminderAt: now() });
          await Activity.log(SYSTEM, 'balance reminder sent', 'bookings', b.id, `${inr(bal)} due by ${t.due}`);
          out.reminders++;
        }
      } catch (e) { logger.warn('balance timeline', { booking: id, error: e.message }); }
    }
    /* fully paid bookings: invite them to check in (once) */
    try { out.checkins = await require('./OpsService').inviteCheckins(); } catch (e) { logger.warn('check-in invites', { error: e.message }); }
    /* the day before departure: trip reminder; after the trip: "rate your trip" */
    try { out.tripReminders = await require('./OpsService').tripReminders(); } catch (e) { logger.warn('trip reminders', { error: e.message }); }
    try { out.reviews = await require('./TripReviewService').invite(); } catch (e) { logger.warn('review invites', { error: e.message }); }
    if (out.links + out.reminders + out.cancelled + out.fallbacks + (out.checkins || 0) + (out.tripReminders || 0) + (out.reviews || 0)) logger.info('balance timeline', out);
    return out;
  },

  async cancelForBalance(b, t) {
    const reason = `Balance not paid by the due date (${t.due})`;
    const d = await transaction(async conn => {
      const cur = await repos.bookings.get(b.id, conn, { lock: true });
      if (cur.cancelled || balanceOf(cur) <= 0) return null;
      return repos.bookings.update(cur.id, { cancelled: true, cancelReason: reason, staffNotes: [...(cur.staffNotes || []), { at: now(), by: 'System', text: `Auto-cancelled: ${reason}. Balance ${inr(balanceOf(cur))}.` }] }, conn);
    });
    if (!d) return;
    await Activity.log(SYSTEM, 'auto-cancelled (balance missed)', 'bookings', d.id, reason);
    await Notify.send('balance_missed', { b: d, due: t.due }, { email: d.email, phone: d.phone, ref: d.id });
    await require('./TripPartnerService').onBookingCancelled(d).catch(e => logger.warn('partner pool on cancel', { error: e.message }));
  },

  /* Sales call list: upcoming bookings with the advance paid and a balance still due */
  async unpaid() {
    const bs = await Departures.settings(), today = R.todayIST();
    const [rows] = await getPool().query('SELECT id FROM bookings WHERE cancelled=0 AND departure_date >= ? AND departure_date <= ? ORDER BY departure_date', [today, R.addDays(today, 120)]);
    const out = [];
    for (const { id } of rows) {
      const b = await repos.bookings.get(id), paid = paidOf(b), bal = balanceOf(b);
      if (!b || bal <= 0 || paid <= 0) continue;
      const t = timeline(b, bs), bm = await bothMatchOf(b.id);
      out.push({
        id: b.id, name: b.name, phone: b.phone, email: b.email, pkg: b.pkg, pkgTitle: b.pkgTitle, date: b.date, total: b.total, paid, balance: bal,
        days: daysTo(b.date), linkDay: t.link, due: t.due, inWindow: today >= t.link, overdue: today > t.due,
        linkAt: b.balanceLinkAt || '', reminderAt: b.reminderAt || '',
        partner: bm ? { payerIsMe: bm.payerIsMe, fallbackAt: bm.match.fallbackAt || '', fallback: t.fallback } : null,
        calls: (b.staffNotes || []).filter(n => /^📞/.test(n.text)).slice(-3),
      });
    }
    return { settings: { balanceLinkDays: bs.balanceLinkDays, balanceDueDays: bs.balanceDueDays, autoCancel: bs.autoCancel, reminderDays: bs.reminderDays, partnerFallbackDays: bs.partnerFallbackDays }, mode: Gateway.mode(), rows: out };
  },

  /* staff: online orders of one booking (dashboard booking drawer) */
  async ordersOf(ref) {
    const [rows] = await getPool().query("SELECT id, purpose, amount, covers, gateway, status, payment_id, method, error, created_at FROM payment_orders WHERE booking_id=? OR JSON_SEARCH(covers, 'one', ?, NULL, '$[*].booking') IS NOT NULL ORDER BY created_at DESC LIMIT 50", [ref, ref]);
    return rows.map(r => ({ ...r, covers: typeof r.covers === 'string' ? JSON.parse(r.covers) : r.covers, payment_id: r.payment_id || '' }));
  },

  /* staff: refund suggestion for one booking */
  async refundInfo(ref) {
    const b = await repos.bookings.get(S(ref, 16).toUpperCase()); if (!b) throw notFound('Booking not found.');
    const bs = await Departures.settings();
    const online = (b.payments || []).filter(p => /^pay_/.test(p.ref || '')).reduce((a, p) => a + (+p.amount || 0), 0);
    return { ...this.refundQuote(b, bs), online, rules: bs.cancelRules, refunds: b.refunds || [] };
  },
};

module.exports = PaymentService;
