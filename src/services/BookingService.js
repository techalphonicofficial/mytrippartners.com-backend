/* Enquiries (leads), booking requests, customer booking status and payment proofs. */
const { transaction } = require('../db/pool');
const { repos } = require('../repositories/RecordRepository');
const { now, uid, S, N, phoneOk, samePhone, mask, inr, isDate } = require('../utils/common');
const { badRequest, notFound, conflict } = require('../utils/errors');
const { SHARING_KEYS } = require('../content/departureRules');
const Activity = require('./ActivityService');
const FileStorage = require('./FileStorage');
const Departures = require('./DepartureService');
const Notify = require('./NotifyService');
const Rooms = require('../content/rooms');

/* ---------- price (same rules as the website's price summary, lib/booking/calc.js) ---------- */
const HOTEL_MULT = { std: 1, dlx: 1.25, prm: 1.6 };
const r100 = v => Math.round(v / 100) * 100;
/* departure booking: pp = per-person price of the chosen sharing type × adults.
   free-date booking: package price × hotel factor; children 70%; an odd adult pays a 40% single-room supplement. */
function quote({ pp, price = 0, hotel = 'std', ad = 1, ch = 0, cpct = 0, settings, roomsGross = 0 }) {
  let unit, gross;
  if (roomsGross) { unit = Math.round(roomsGross / ad); gross = roomsGross; } /* group room split: each room at its own price */
  else if (pp) { unit = pp; gross = pp * ad; }
  else { unit = r100(price * (HOTEL_MULT[hotel] || 1)); gross = unit * ad + r100(unit * 0.7) * ch + (ad % 2 === 1 ? r100(unit * 0.4) : 0); }
  const disc = cpct ? Math.round(gross * cpct / 100) : 0, sub = gross - disc, gst = Math.round(sub * settings.gstPct / 100), total = sub + gst;
  return { unit, gross, disc, sub, gst, total, adv: Math.min(total, r100(total * settings.advancePct / 100)) };
}
const withinDays = (date, max) => Math.round((new Date(date + 'T00:00:00') - new Date()) / 864e5) <= max;
/* coupon as the server sees it (date = null: the caller checks maxDays itself) */
async function couponFor(code, date) {
  const K = S(code, 30).toUpperCase(); if (!K) return { ok: false };
  const c = await repos.coupons.findBy('code', K);
  if (!c || !c.active || (c.validTill && c.validTill < new Date().toISOString().slice(0, 10))) return { ok: false };
  if (date && c.maxDays && !withinDays(date, c.maxDays)) return { ok: false };
  return { ok: true, code: K, pct: +c.pct || 0, maxDays: +c.maxDays || 0 };
}

/* Once money arrives (proof sent, payment recorded) a departure booking keeps its seats until cancelled.
   If its seat hold had already run out and the seats were taken meanwhile, the seat is still kept (the customer has paid)
   but staff get a note to sort it out. Returns the patch to apply (inside the caller's transaction). */
async function keepSeats(conn, b, by, notes) {
  if (!b.dep || b.holdUntil == null || b.cancelled) return {};
  if (b.holdUntil <= Date.now()) {
    try { await Departures.reserve(conn, b.dep, (+b.ad || 0) + (+b.ch || 0), { exceptBooking: b.id, staff: true }); }
    catch (e) { if (e.status !== 409 && e.status !== 404) throw e; notes.push({ at: now(), by, text: `⚠ Seat hold had expired and the departure has no free seats now (${e.message}). Move this booking or add seats.` }); }
  }
  return { holdUntil: null };
}

const PROOF_MODES = ['UPI', 'Bank transfer', 'Other'];
const NOT_FOUND = 'Booking not found. Check the booking reference and the mobile number used for booking.';
const normUtr = v => String(v || '').toUpperCase().replace(/[\s-]/g, '');
const paidOf = b => (b.payments || []).reduce((a, p) => a + (+p.amount || 0), 0);

/* what the customer may see about their booking */
const publicBooking = b => ({
  ref: b.id, status: b.status, paid: paidOf(b), total: b.total, adv: b.adv, pkg: b.pkg, pkgTitle: b.pkgTitle, date: b.date, from: b.from, hotel: b.hotel,
  dep: b.dep || '', sharing: b.sharing || '', holdUntil: b.holdUntil || null, partnerWanted: !!b.partnerWanted,
  ad: b.ad, ch: b.ch, inf: b.inf, name: String(b.name || '').split(' ')[0], cancelled: !!b.cancelled,
  proofs: (b.proofs || []).map(p => ({ id: p.id, amount: p.amount, approved: p.approvedAmount, mode: p.mode, utr: mask(p.utr), paidAt: p.paidAt, at: p.at, status: p.status, reason: p.reason || '', receipt: p.receipt || '' })),
  payments: (b.payments || []).map(p => ({ amount: p.amount, mode: p.mode, at: p.at, ref: mask(p.ref), receipt: p.receipt || '', online: String(p.ref || '').startsWith('pay_') })),
  refunds: (b.refunds || []).map(r => ({ amount: r.amount, mode: r.mode, at: r.at, status: r.status })),
  cancelReason: b.cancelled ? b.cancelReason || '' : '',
  roomSplit: b.roomSplit || null,
  /* check-in (OpsService): opens once the booking is fully paid */
  checkin: b.checkin ? { at: b.checkin.at, mode: b.checkin.mode } : null,
  checkinOpen: !b.cancelled && !!b.dep && +b.total > 0 && paidOf(b) >= +b.total,
  /* after the trip (TripReviewService invites once the trip has ended): "Rate your trip" */
  reviewOpen: !b.cancelled && !!b.reviewInvitedAt,
});

/* a UTR may be used once across all bookings (non-rejected proofs and recorded payments) — index lookups */
async function utrUsed(utr, conn) {
  const [a] = await conn.query("SELECT 1 FROM payment_proofs WHERE utr=? AND status<>'Rejected' LIMIT 1", [utr]);
  if (a.length) return true;
  const [b] = await conn.query('SELECT 1 FROM booking_payments WHERE reference_norm=? LIMIT 1', [utr]);
  return b.length > 0;
}

const BookingService = {
  publicBooking, paidOf, keepSeats,

  async createLead(b) {
    if (!S(b.name) || !phoneOk(b.phone)) throw badRequest('Name and a valid mobile number are required.');
    const l = await repos.leads.create({ subject: S(b.subject, 160), name: S(b.name, 80), phone: S(b.phone, 20), email: S(b.email, 120), month: S(b.month, 40), pax: S(b.pax, 60), msg: S(b.msg, 1000), source: S(b.source || 'Website', 40), status: 'New', assigned: '', followup: '', notes: [] }, 'EQ' + uid());
    await Activity.log(null, 'new lead', 'leads', l.id, l.subject);
    await Notify.send('lead_new_staff', l);
    return { ok: true, id: l.id };
  },

  quote,

  /* Website booking. The price is always worked out here; totals sent by the browser are ignored.
     - Package with open departures: the customer books one departure (b.dep) and a sharing type; its seats are
       reserved in the same transaction (seat hold for `holdMinutes`, kept once a payment proof is sent or a payment recorded).
     - Package without departures: the original request with a free date and hotel category. */
  async createBooking(b) {
    if (!S(b.name) || !phoneOk(b.phone) || !S(b.pkg)) throw badRequest('Package, name and a valid mobile number are required.');
    const ref = /^TP\d{2}[A-Z0-9]{5}$/.test(b.ref || '') && !(await repos.bookings.exists(b.ref)) ? b.ref : 'TP' + String(new Date().getFullYear()).slice(2) + uid().slice(0, 5);
    const ad = N(b.ad, 1, 50), base = {
      name: S(b.name, 80), phone: S(b.phone, 20), email: S(b.email, 120), names: S(b.names, 1000), addons: (Array.isArray(b.addons) ? b.addons : []).map(x => S(x, 30)).slice(0, 10),
      from: S(b.from, 60), notes: S(b.notes, 1000), pay: S(b.pay, 10), status: 1, cancelled: false, payments: [], proofs: [], staffNotes: [], quoteConfirmed: false,
    };
    const depId = S(b.dep, 32);
    let bk;
    if (depId) {
      let sharing = SHARING_KEYS.includes(b.sharing) ? b.sharing : '';
      if (+b.ch || +b.inf) throw badRequest('Group departures are for adults (18+). For a family trip with children, send us an enquiry.');
      const cp = await couponFor(b.coupon, null); /* date-limited coupons are checked against the departure below */
      bk = await transaction(async conn => {
        const { dep, pkg, state, settings } = await Departures.reserve(conn, depId, ad);
        if (dep.pkg !== S(b.pkg, 80)) throw badRequest('This departure belongs to another trip. Please reload the page.');
        /* a group may split itself into rooms of different types (each priced on its own) */
        const split = b.rooms && ad > 1 && !b.partnerWanted ? Rooms.roomSplit(b.rooms, ad, state.prices) : null;
        if (split) sharing = Rooms.mainType(split);
        if (!sharing || !state.prices[sharing]) throw badRequest('Please choose one of the room-sharing options offered for this departure.');
        /* looking for a travel partner: one adult in double sharing, on a departure with Trip Partner on */
        if (b.partnerWanted && (!state.partner || ad !== 1 || sharing !== 'double')) throw badRequest(state.partner ? 'Trip Partner is for one traveller in double sharing.' : 'Trip Partner is not offered on this departure.');
        const c = cp.ok && (!cp.maxDays || withinDays(dep.date, cp.maxDays)) ? cp : null;
        const q = quote({ pp: state.prices[sharing], ad, cpct: c ? c.pct : 0, settings, roomsGross: split ? Rooms.splitGross(split, state.prices) : 0 });
        return repos.bookings.create({
          ...base, pkg: dep.pkg, pkgTitle: pkg.title, dep: dep.id, date: dep.date, hotel: '', sharing, ad, ch: 0, inf: 0, ...(split ? { roomSplit: split } : {}),
          coupon: c ? c.code : '', total: q.total, adv: q.adv, holdUntil: Date.now() + settings.holdMinutes * 60e3, partnerWanted: !!b.partnerWanted,
        }, ref, conn);
      });
    } else {
      const pkg = await Departures.packageInfo(S(b.pkg, 80));
      if (!pkg || !pkg.active) throw badRequest('This trip is not open for online booking. Please send us an enquiry.');
      if (await Departures.hasOpenDepartures(pkg.id)) throw badRequest('This trip runs on fixed departures. Please choose one of the dates shown.');
      const date = S(b.date, 10), settings = await Departures.settings(), ch = N(b.ch, 0, 20), hotel = HOTEL_MULT[b.hotel] ? b.hotel : 'std';
      if (!isDate(date)) throw badRequest('Please choose a departure date.');
      const cp = await couponFor(b.coupon, date);
      const q = quote({ price: pkg.price, hotel, ad, ch, cpct: cp.ok ? cp.pct : 0, settings });
      bk = await repos.bookings.create({ ...base, pkg: pkg.id, pkgTitle: pkg.title, date, hotel, ad, ch, inf: N(b.inf, 0, 10), coupon: cp.ok ? cp.code : '', total: q.total, adv: q.adv }, ref);
    }
    await Activity.log(null, 'new booking request', 'bookings', bk.id, bk.pkgTitle + (bk.dep ? ` · ${bk.date} · ${bk.sharing}` : ''));
    await BookingService.notifyNew(bk);
    return { ok: true, ref: bk.id, total: bk.total, adv: bk.adv, coupon: bk.coupon, holdUntil: bk.holdUntil || null, sharing: bk.sharing || '', roomSplit: bk.roomSplit || null };
  },

  async statusFor(ref, phone) {
    const b = await repos.bookings.get(String(ref).toUpperCase());
    if (!b || !samePhone(b.phone, phone)) throw notFound(NOT_FOUND);
    return publicBooking(b);
  },

  /* customer uploads a UPI / bank-transfer screenshot + UTR; staff verify it before it counts as paid */
  async submitProof(ref, x) {
    const id = 'PF' + uid().slice(0, 8);
    let file, saved;
    const result = await transaction(async conn => {
      const b = await repos.bookings.get(String(ref).toUpperCase(), conn, { lock: true });
      if (!b || !samePhone(b.phone, x.phone)) throw notFound(NOT_FOUND);
      if (b.cancelled) throw badRequest('This booking is cancelled. Please contact support before paying.');
      const proofs = b.proofs || [], pend = proofs.filter(p => p.status === 'Pending');
      if (pend.length >= 3) throw badRequest('You already have 3 proofs under verification. Please wait for our team to verify them.');
      const mode = PROOF_MODES.includes(x.mode) ? x.mode : 'UPI', utr = normUtr(x.utr);
      if (mode === 'UPI' ? !/^\d{12}$/.test(utr) : !/^[A-Z0-9]{6,22}$/.test(utr)) throw badRequest(mode === 'UPI' ? 'UPI transaction ID (UTR) must be 12 digits.' : 'Enter the bank reference / UTR (6–22 letters or digits).');
      if (await utrUsed(utr, conn)) throw conflict('This transaction ID has already been submitted. If you think this is a mistake, contact support.');
      const amount = N(x.amount, 0, 1e8), bal = (+b.total || 0) - paidOf(b) - pend.reduce((a, p) => a + (+p.amount || 0), 0);
      if (amount < 1) throw badRequest('Enter the amount you paid.');
      if (+b.total > 0 && amount > bal + 1) throw badRequest(`The amount is more than the balance due (₹${Math.max(0, bal).toLocaleString('en-IN')}).`);
      const paidAt = S(x.paidAt, 10), today = new Date(Date.now() + 14 * 3600e3).toISOString().slice(0, 10) /* any Indian calendar date */, oldest = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(paidAt) || paidAt > today || paidAt < oldest) throw badRequest('Enter the payment date (within the last 90 days).');
      const { buf, ext } = FileStorage.decodeDataUri(x.file, { pdf: true, typeError: 'Attach the payment screenshot (JPG, PNG, WebP) or bank receipt (PDF).', sizeError: 'The file must be under 3 MB.' });
      file = id + '.' + ext;
      FileStorage.save('payments', b.id, file, buf); saved = b.id;
      const pr = { id, amount, mode, utr, paidAt, payer: S(x.payer, 80), app: S(x.app, 30), note: S(x.note, 300), file, size: buf.length, type: ext, status: 'Pending', at: now() };
      const notes = [...(b.staffNotes || [])], seat = await keepSeats(conn, b, 'System', notes);
      const upd = await repos.bookings.update(b.id, { proofs: [...proofs, pr], ...seat, ...(notes.length > (b.staffNotes || []).length ? { staffNotes: notes } : {}) }, conn);
      await Activity.log(null, 'payment proof submitted', 'bookings', b.id, `${inr(amount)} · ${mode} · UTR ${mask(utr)}`, conn);
      return { ok: true, id, booking: publicBooking(upd), notify: { b: upd, p: pr } };
    }).catch(e => { if (saved) FileStorage.remove('payments', saved, file); throw e; });
    const { notify, ...res } = result;
    await Notify.send('proof_new_staff', notify, { ref: notify.b.id });
    return res;
  },

  /* staff decision on a proof: approve → payment + receipt no. (+ stage "Advance paid"), reject → reason */
  async decideProof(staff, ref, pid, x) {
    let pr;
    const d = await transaction(async conn => {
      const b = await repos.bookings.get(ref, conn, { lock: true }); if (!b) throw notFound('Booking not found.');
      const proofs = (b.proofs || []).map(p => ({ ...p })); pr = proofs.find(p => p.id === pid);
      if (!pr) throw notFound('Proof not found.');
      if (pr.status !== 'Pending') throw badRequest(`This proof is already ${pr.status.toLowerCase()}.`);
      const at = now(), patch = { proofs }, notes = [...(b.staffNotes || [])];
      if (x.action === 'approve') {
        const amt = N(x.amount || pr.amount, 1, 1e8), receipt = 'TPR-' + at.slice(2, 4) + at.slice(5, 7) + '-' + uid().slice(0, 5);
        Object.assign(pr, { status: 'Approved', approvedAmount: amt, receipt, by: staff.name, decidedAt: at });
        patch.payments = [...(b.payments || []), { at: pr.paidAt, amount: amt, mode: pr.mode, ref: pr.utr, by: staff.name, proof: pr.id, receipt }];
        const np = patch.payments.reduce((a, p) => a + (+p.amount || 0), 0);
        if (!b.cancelled && b.status < 3 && np >= (+b.adv || 0)) patch.status = 3;
        Object.assign(patch, await keepSeats(conn, b, staff.name, notes));
        notes.push({ at, by: staff.name, text: `Payment proof ${pr.id} approved — ₹${amt.toLocaleString('en-IN')} (${receipt})` });
      } else if (x.action === 'reject') {
        const reason = S(x.reason, 200); if (!reason) throw badRequest('Give a reason so the customer knows what to fix.');
        Object.assign(pr, { status: 'Rejected', reason, by: staff.name, decidedAt: at });
        notes.push({ at, by: staff.name, text: `Payment proof ${pr.id} rejected — ${reason}` });
      } else throw badRequest('Choose approve or reject.');
      patch.staffNotes = notes;
      const d = await repos.bookings.update(b.id, patch, conn);
      await Activity.log(staff, x.action === 'approve' ? 'approved payment proof' : 'rejected payment proof', 'bookings', b.id, pr.id + (pr.receipt ? ' · ' + pr.receipt : '') + (pr.reason ? ' · ' + pr.reason : ''), conn);
      return d;
    });
    await Notify.send(pr.status === 'Approved' ? 'proof_approved' : 'proof_rejected', { b: d, p: pr, id: d.id }, { email: d.email, phone: d.phone });
    return d;
  },

  /* a new booking (website or dashboard): confirmation to the customer, alert to staff */
  async notifyNew(bk) {
    await Notify.send('booking_new', bk, { email: bk.email, phone: bk.phone });
    await Notify.send('booking_new_staff', bk);
  },

  async proofFile(ref, file) {
    const b = await repos.bookings.get(ref); const p = b && (b.proofs || []).find(x => x.file === file);
    if (!p) throw notFound();
    return { booking: b, proof: p, path: FileStorage.pathOf('payments', b.id, p.file) };
  },

  async validateCoupon(code, date) {
    const c = await repos.coupons.findBy('code', S(code, 30).toUpperCase());
    if (!c || !c.active) return { status: 404, body: { ok: false, msg: 'This code is not valid.' } };
    if (c.validTill && c.validTill < new Date().toISOString().slice(0, 10)) return { status: 200, body: { ok: false, msg: 'This code has expired.' } };
    if (c.maxDays) { const d = Math.round((new Date(S(date, 10) + 'T00:00:00') - new Date()) / 864e5); if (!(d <= c.maxDays)) return { status: 200, body: { ok: false, msg: `Valid only for departures within ${c.maxDays} days.` } }; }
    return { status: 200, body: { ok: true, pct: c.pct, desc: c.desc } };
  },
};

module.exports = BookingService;
