/* =====================================================================
   Trip Partner (per departure): partner profiles, the pool, requests, final matches, predefined chat,
   open-for-partner counts, "Notify me", date shift and the partner log.

   Rules (PRD §7 + decisions):
   - The pool of a departure holds solo bookings (1 adult, double sharing) on a departure with Trip Partner on,
     once at least the advance is paid. Travellers on different dates never see each other.
   - Profile: one per customer. Admin setting: shown at once ("direct") or after staff approval. Only approved
     profiles are visible, counted, and can send / receive requests.
   - Requests: to anyone open in the same pool, up to `maxPending` pending at a time, until the request cut-off.
     The sender chooses "each pays their own" or "I will pay both balances". Sending and accepting need the
     disclaimer ticked. Accepting makes a final match; every other pending request of both travellers expires.
   - Chat opens after the match; messages come only from the list in settings. Contact details are never shared.
   - Every partner action is written to the activity log (area "trip_partner") and notifies the people concerned.
   - Safety: a traveller can report another (staff see it under Reports) and block them — the two then never see each
     other and cannot send requests. Staff can end a match (both go back to the pool, blocked from each other) and
     mark a profile "ID verified" after checking the ID document.
   - Pay for both: money one partner paid into the other's booking belongs to the payer — if the other cancels, the
     refundable part goes back to the payer (staff note on the booking + email to the payer).
   - Hourly: requests past the cut-off expire; one reminder for a request waiting 24 h; travellers still open when
     requests close are told once that they travel as booked.
   ===================================================================== */
const { transaction, getPool } = require('../db/pool');
const { repos } = require('../repositories/RecordRepository');
const { S, N, now, uid, digits10, inr, isoToDb, dbToIso } = require('../utils/common');
const { badRequest, notFound, forbidden, conflict, unauthorized } = require('../utils/errors');
const R = require('../content/departureRules');
const P = require('../content/partnerRules');
const Activity = require('./ActivityService');
const Notify = require('./NotifyService');
const FileStorage = require('./FileStorage');
const Departures = require('./DepartureService');
const { paidOf, quote } = require('./BookingService');

const AREA = 'trip_partner';
const CONTACT_RE = /(\d[\d\s().-]{7,}\d)|@|https?:|www\.|\.com\b|insta|whats\s?app|telegram|snap/i;

/* ---------- small helpers ---------- */
const site = async conn => (await repos.settings.get('site', conn)) || {};
const settings = async conn => P.partnerSettings(await site(conn));
const who = c => ({ name: c ? (c.name || (c.phone ? '••' + String(c.phone).slice(-4) : c.email) || 'Customer') : 'Website', role: 'customer' });
const log = (c, action, ref, note, conn) => Activity.log(c && c.role ? c : who(c), action, AREA, ref, note, conn);
const owns = (c, b) => !!(c && b) && ((c.phone && digits10(b.phone) === digits10(c.phone)) || (c.email && String(b.email || '').toLowerCase() === String(c.email).toLowerCase()));
const balanceOf = b => Math.max(0, (+b.total || 0) - paidOf(b));
const advancePaid = b => !b.cancelled && ((+b.status || 0) >= 3 || (+b.adv > 0 && paidOf(b) >= +b.adv));
const pagePath = ref => `/my-trips/partner/${ref}/`;
const fmtDate = d => (d ? new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

async function customerOf(id, conn) { return id ? repos.customers.get(id, conn) : null; }
async function notifyCustomer(id, kind, data) {
  const c = await customerOf(id); if (!c) return;
  await Notify.send(kind, data, { email: c.email, phone: c.phone, ref: data.ref || '', batchKey: data.batchKey });
}

/* what other pool members see of a profile */
const publicProfile = p => p && ({
  id: p.id, firstName: p.firstName, age: p.age, gender: p.gender, city: p.city, bio: p.bio, languages: p.languages || [], food: p.food, smoking: p.smoking, drinking: p.drinking,
  styles: p.styles || [], prefGender: p.prefGender, prefAgeMin: p.prefAgeMin, prefAgeMax: p.prefAgeMax, photo: p.photo ? `/api/public/me/partner/photo/${p.id}` : '',
  verified: !!p.verified,
});
/* the owner's own profile (no file names) */
const ownProfile = p => p && ({ ...publicProfile(p), fullName: p.fullName, idType: p.idType, idLast4: p.idLast4, hasId: !!p.idFile, emergencyName: p.emergencyName, emergencyPhone: p.emergencyPhone, status: p.status, rejectReason: p.rejectReason, consentAt: p.consentAt });

async function profileOf(customerId, conn) { return customerId ? repos.partner_profiles.findBy('customer', customerId, conn) : null; }

/* customers this one blocked or was blocked by (the two never see each other) */
async function blockedWith(customerId, conn = getPool()) {
  if (!customerId) return new Set();
  const [rows] = await conn.query('SELECT customer_id, blocked_id FROM partner_blocks WHERE customer_id=? OR blocked_id=?', [customerId, customerId]);
  return new Set(rows.map(r => (r.customer_id === customerId ? r.blocked_id : r.customer_id)));
}
/* average rating from past partners, by profile id → { id: { avg, n } } */
async function ratingsOf(profileIds) {
  const ids = [...new Set(profileIds.filter(Boolean))]; if (!ids.length) return {};
  const [rows] = await getPool().query('SELECT pr.id, AVG(r.rating) AS a, COUNT(*) AS n FROM partner_ratings r JOIN partner_profiles pr ON pr.customer_id = r.to_customer WHERE pr.id IN (?) GROUP BY pr.id', [ids]);
  return Object.fromEntries(rows.map(r => [r.id, { avg: Math.round(Number(r.a) * 10) / 10, n: Number(r.n) }]));
}
async function addRatings(out) {
  const people = [...out.members, ...out.sent.map(r => r.person), ...out.received.map(r => r.person), out.match && out.match.person].filter(Boolean);
  const map = await ratingsOf(people.map(p => p.id));
  people.forEach(p => { if (map[p.id]) p.rating = map[p.id]; });
}
/* money other bookings paid into this one (pay for both) → [{ booking, amount }] */
async function paidByOthers(b, conn = getPool()) {
  const orders = [...new Set((b.payments || []).map(p => p.order).filter(Boolean))];
  if (!orders.length) return [];
  const [rows] = await conn.query('SELECT id, booking_id FROM payment_orders WHERE id IN (?)', [orders]);
  const by = new Map(rows.map(r => [r.id, r.booking_id])), sum = {};
  for (const p of b.payments || []) { const o = by.get(p.order); if (o && o !== b.id) sum[o] = (sum[o] || 0) + (+p.amount || 0); }
  return Object.entries(sum).map(([booking, amount]) => ({ booking, amount }));
}
const addNote = async (id, text, by = 'System') => { const cur = await repos.bookings.get(id); if (cur) await repos.bookings.update(id, { staffNotes: [...(cur.staffNotes || []), { at: now(), by, text }] }); };
async function depInfo(depId, conn) {
  const d = await repos.departures.get(depId, conn); if (!d) return null;
  const pkg = await Departures.packageInfo(d.pkg, conn);
  return { d, pkg, on: R.partnerOn(d, pkg) };
}

/* can this booking be in the pool of its departure? */
function eligibility(b, info) {
  if (!b.dep || !info) return { ok: false, why: 'Trip Partner works on fixed-date departures only.' };
  if (!info.on) return { ok: false, why: 'Trip Partner is not offered on this departure.' };
  if (b.cancelled) return { ok: false, why: 'This booking is cancelled.' };
  if ((+b.ad || 0) !== 1 || +b.ch || +b.inf) return { ok: false, why: 'Trip Partner is for solo travellers (a booking for one adult). Group bookings are not in the partner pool.' };
  if (b.sharing !== 'double') return { ok: false, why: 'Trip Partner pairs travellers in a double-sharing room. This booking is for another room type.' };
  if (!info.d.date || info.d.date < R.todayIST()) return { ok: false, why: 'This departure has already started.' };
  return { ok: true };
}

/* booking of the logged-in customer (or 404 / 403) */
async function myBooking(c, ref, conn) {
  if (!c) throw unauthorized('Please log in.');
  const b = await repos.bookings.get(String(ref || '').toUpperCase(), conn);
  if (!b || !owns(c, b)) throw notFound('Booking not found in your account.');
  return b;
}
async function myPool(c, poolId, conn, lock) {
  const p = await repos.partner_pool.get(poolId, conn, { lock });
  if (!p || p.customer !== c.id) throw notFound('Not found.');
  return p;
}
/* one chat row for the website: { id, me, text, at, key, ask?: question id, re?: { id, text } } */
function chatRow(x, c, messages) {
  const it = P.chatItem(messages, x.msg_key);
  return { id: Number(x.id), me: x.from_customer === c.id, text: x.text, at: dbToIso(x.created_at), key: x.msg_key || '', ...(it && it.ask ? { ask: it.ask.id } : {}), ...(it && it.re ? { re: { id: it.re.id, text: it.re.text } } : {}) };
}
async function poolOfBooking(bookingId, conn) { return repos.partner_pool.findBy('booking', bookingId, conn); }

/* visible open members of a departure: [{ pool, profile, booking }] */
/* this customer's other active pool entry on the same departure (one booking per traveller and date) */
async function otherEntry(customerId, depId, exceptPool, conn = getPool()) {
  const [[r]] = await conn.query("SELECT id, booking_id FROM partner_pool WHERE customer_id=? AND departure_id=? AND status IN ('Open','Matched') AND id<>? LIMIT 1", [customerId, depId, exceptPool || '']);
  return r || null;
}

async function openMembers(depId, conn = getPool()) {
  const [rows] = await conn.query(
    `SELECT pl.id AS pool, pr.id AS profile FROM partner_pool pl
       JOIN partner_profiles pr ON pr.customer_id = pl.customer_id
       JOIN bookings b ON b.id = pl.booking_id
      WHERE pl.departure_id = ? AND pl.status = 'Open' AND pr.status = 'Approved' AND b.cancelled = 0
      ORDER BY pl.created_at`, [depId]);
  const out = [], seen = new Set(); /* one entry per traveller (older data may have two bookings of one customer) */
  for (const r of rows) {
    const pool = await repos.partner_pool.get(r.pool, conn); if (seen.has(pool.customer)) continue; seen.add(pool.customer);
    out.push({ pool, profile: await repos.partner_profiles.get(r.profile, conn) });
  }
  return out;
}

/* expire requests (inside a transaction): every pending request of these pool entries, with a reason */
async function expireRequestsOf(conn, poolIds, reason, { except } = {}) {
  if (!poolIds.length) return [];
  const [rows] = await conn.query(`SELECT id FROM trip_partner_requests WHERE status='Pending' AND (from_pool IN (?) OR to_pool IN (?))${except ? ' AND id<>?' : ''}`, [poolIds, poolIds, ...(except ? [except] : [])]);
  const out = [];
  for (const r of rows) out.push(await repos.tp_requests.update(r.id, { status: 'Expired', reason, decidedAt: now() }, conn));
  return out;
}
async function tellExpired(list, reason) {
  for (const q of list) for (const cid of [q.fromCustomer, q.toCustomer]) await notifyCustomer(cid, 'partner_expired', { reason, ref: q.id });
}

const TripPartnerService = {
  eligibility, settings, publicProfile,

  /* ================= customer ================= */

  /* My Trips card: can this booking use Trip Partner, and where is it? → null | { status: '' | Open | Matched | Left | Removed, partner? } */
  async tripState(b) {
    if (!b.dep) return null;
    const info = await depInfo(b.dep); if (!info || !info.on) return null;
    const el = eligibility(b, info), pool = await poolOfBooking(b.id);
    if (!el.ok && !pool) return null;
    const out = { status: pool ? pool.status : '', paid: advancePaid(b) };
    if (pool && pool.status === 'Matched') {
      const [[m]] = await getPool().query('SELECT customer_a AS a, customer_b AS b FROM trip_partner_matches WHERE pool_a=? OR pool_b=?', [pool.id, pool.id]);
      if (m) { const other = await profileOf(m.a === pool.customer ? m.b : m.a); out.partner = other ? other.firstName : ''; }
    }
    return out;
  },

  /* everything the "Find your partner" page of one booking needs */
  async overview(c, ref) {
    const b = await myBooking(c, ref), s = await settings(), info = b.dep ? await depInfo(b.dep) : null;
    const el = eligibility(b, info), prof = await profileOf(c.id), pool = await poolOfBooking(b.id);
    const out = {
      booking: { ref: b.id, pkg: b.pkg, pkgTitle: b.pkgTitle, date: b.date, end: info ? info.d.end : '', sharing: b.sharing, ad: b.ad, total: b.total, adv: b.adv, paid: paidOf(b), balance: balanceOf(b), cancelled: !!b.cancelled, partnerWanted: !!b.partnerWanted },
      eligible: el, advancePaid: advancePaid(b), profile: ownProfile(prof), choices: P.CHOICES, reportReasons: P.REPORT_REASONS,
      settings: { approval: s.profileApproval, maxPending: s.maxPending, cutoff: info ? P.requestCutoff(info.d, s) : '', requestsOpen: info ? P.requestsOpen(info.d, s) : false, dateShift: s.dateShift },
      pool: pool ? { id: pool.id, status: pool.status, since: pool.created } : null,
      members: [], sent: [], received: [], match: null, otherDates: [],
    };
    if (!pool || !['Open', 'Matched'].includes(pool.status)) return out;

    /* requests of this pool entry */
    const [rq] = await getPool().query("SELECT id FROM trip_partner_requests WHERE (from_pool=? OR to_pool=?) ORDER BY created_at DESC LIMIT 100", [pool.id, pool.id]);
    const reqs = await Promise.all(rq.map(r => repos.tp_requests.get(r.id)));
    const profOfPool = new Map();
    const loadPool = async id => {
      if (profOfPool.has(id)) return profOfPool.get(id);
      const pl = await repos.partner_pool.get(id); const pr = pl && await profileOf(pl.customer);
      const v = { pool: pl, profile: pr }; profOfPool.set(id, v); return v;
    };
    for (const q of reqs) {
      const mine = q.fromPool === pool.id, other = await loadPool(mine ? q.toPool : q.fromPool);
      const row = { id: q.id, status: q.status, payMode: q.payMode, reason: q.reason, at: q.created, decidedAt: q.decidedAt || '', person: publicProfile(other.profile), pool: mine ? q.toPool : q.fromPool };
      (mine ? out.sent : out.received).push(row);
    }

    if (pool.status === 'Matched') {
      const [[m]] = await getPool().query('SELECT id FROM trip_partner_matches WHERE pool_a=? OR pool_b=?', [pool.id, pool.id]);
      if (m) {
        const mt = await repos.tp_matches.get(m.id), otherPool = mt.poolA === pool.id ? mt.poolB : mt.poolA, other = await loadPool(otherPool);
        const [chat] = await getPool().query('SELECT id, from_customer, msg_key, text, created_at FROM partner_chat WHERE match_id=? ORDER BY id LIMIT 500', [mt.id]);
        out.match = {
          id: mt.id, since: mt.created, person: publicProfile(other.profile), payMode: mt.payMode, payer: !mt.payer ? '' : mt.payer === c.id ? 'me' : 'partner',
          chat: chat.map(x => chatRow(x, c, s.messages)), messages: s.messages,
        };
      }
      await addRatings(out);
      return out;
    }

    /* open: the other visible members, with the state of any request between us */
    const blocked = await blockedWith(c.id);
    const members = (await openMembers(b.dep)).filter(x => x.pool.id !== pool.id && x.pool.customer !== c.id && !blocked.has(x.pool.customer)); /* never yourself (even from another booking), never someone blocked */
    out.members = members.map(x => {
      const sent = out.sent.find(q => q.pool === x.pool.id && q.status === 'Pending'), got = out.received.find(q => q.pool === x.pool.id && q.status === 'Pending');
      return { pool: x.pool.id, ...publicProfile(x.profile), compatible: P.compatible(prof, x.profile), request: sent ? { id: sent.id, dir: 'sent' } : got ? { id: got.id, dir: 'received' } : null };
    });
    /* the date at a glance: pairs already made, so a lone traveller knows why nobody is listed */
    const [[st]] = await getPool().query("SELECT SUM(status='Matched') AS matched FROM partner_pool WHERE departure_id=?", [b.dep]);
    out.date = { matchedPairs: Math.floor(Number(st && st.matched || 0) / 2), open: out.members.length };
    if (s.dateShift) out.otherDates = await this.shiftOptions(b, info, c);
    await addRatings(out);
    return out;
  },

  /* create / update the customer's partner profile (photo and ID as data: URIs) */
  async saveProfile(c, x) {
    if (!c) throw unauthorized('Please log in.');
    const s = await settings(), cur = await profileOf(c.id), ch = P.CHOICES;
    const pick = (v, list, d = '') => (list.includes(v) ? v : d);
    const bio = S(x.bio, 400);
    if (CONTACT_RE.test(bio)) throw badRequest('Please do not put phone numbers, emails, links or social media handles in your bio — contact details are never shared on Trip Partner.');
    const p = {
      customer: c.id, firstName: S(x.firstName, 40), fullName: S(x.fullName, 80) || c.name || '', age: N(x.age, 0, 99), gender: pick(x.gender, ch.gender), city: S(x.city, 60), bio,
      languages: (Array.isArray(x.languages) ? x.languages : []).filter(l => ch.languages.includes(l)).slice(0, 6),
      food: pick(x.food, ch.food), smoking: pick(x.smoking, ch.smoking), drinking: pick(x.drinking, ch.drinking),
      styles: (Array.isArray(x.styles) ? x.styles : []).filter(l => ch.styles.includes(l)).slice(0, 5),
      prefGender: pick(x.prefGender, ch.prefGender, 'any'), prefAgeMin: N(x.prefAgeMin, 18, 99), prefAgeMax: N(x.prefAgeMax || 99, 18, 99),
      idType: pick(x.idType, ch.idType, cur ? cur.idType : ''), idLast4: /^[0-9A-Za-z]{4}$/.test(x.idLast4 || '') ? String(x.idLast4).toUpperCase() : (cur ? cur.idLast4 : ''),
      emergencyName: S(x.emergencyName, 80), emergencyPhone: S(x.emergencyPhone, 20),
    };
    if (!p.firstName || !p.gender || !p.city) throw badRequest('First name, gender and city are required.');
    if (p.age < 18) throw badRequest('Trip Partner is for travellers aged 18 or more.');
    if (p.prefAgeMax < p.prefAgeMin) throw badRequest('The partner age range is the wrong way round.');
    if (!p.emergencyName || digits10(p.emergencyPhone).length !== 10) throw badRequest('Add an emergency contact with a 10-digit mobile number (seen only by our team).');
    if (!x.consent && !(cur && cur.consentAt)) throw badRequest('Please agree to show your profile to travellers on the same trip.');
    if (!p.idType) throw badRequest('Choose your ID type.');
    if (!cur && !x.idFile) throw badRequest('Upload a photo of your government ID (seen only by our team).');

    const id = cur ? cur.id : 'PP' + uid(), files = [];
    const save = (key, uri, opt) => { const { buf, ext } = FileStorage.decodeDataUri(uri, opt); const f = `${key}-${Date.now().toString(36)}.${ext}`; FileStorage.save('partners', id, f, buf); files.push(f); return f; };
    try {
      if (x.photo) p.photo = save('photo', x.photo, { typeError: 'The photo must be a JPG, PNG or WebP image.', sizeError: 'The photo must be under 3 MB.' });
      if (x.idFile) p.idFile = save('id', x.idFile, { pdf: true, typeError: 'The ID must be a JPG, PNG, WebP image or a PDF.', sizeError: 'The ID file must be under 3 MB.' });
    } catch (e) { files.forEach(f => FileStorage.remove('partners', id, f)); throw e; }

    /* status: new / resubmitted after rejection → Approved (direct) or Pending (admin);
       an approved profile that changes its photo or bio goes back for review when approval is on */
    let status = cur ? cur.status : '';
    if (!cur || status === 'Rejected') status = s.profileApproval === 'admin' ? 'Pending' : 'Approved';
    else if (s.profileApproval === 'admin' && status === 'Approved' && (p.photo || p.bio !== cur.bio)) status = 'Pending';
    const rec = { ...p, status, rejectReason: status === 'Pending' || status === 'Approved' ? '' : (cur && cur.rejectReason) || '', consentAt: (cur && cur.consentAt) || now() };
    if (!x.photo && cur) rec.photo = cur.photo;
    if (!x.idFile && cur) rec.idFile = cur.idFile;
    if (x.idFile && cur && cur.verified) Object.assign(rec, { verified: false, verifiedAt: '', verifiedBy: '' }); /* a new ID is checked again */
    const saved = cur ? await repos.partner_profiles.update(cur.id, rec) : await repos.partner_profiles.create(rec, id);
    if (cur) { if (x.photo && cur.photo) FileStorage.remove('partners', id, cur.photo); if (x.idFile && cur.idFile) FileStorage.remove('partners', id, cur.idFile); }
    await log(c, cur ? 'updated partner profile' : 'created partner profile', saved.id, `${saved.firstName}, ${saved.age}, ${saved.gender}, ${saved.city} · ${saved.status}`);
    if (status === 'Pending' && (!cur || cur.status !== 'Pending')) await Notify.send('partner_profile_review', { id: saved.id, name: saved.fullName || saved.firstName });
    if (status === 'Approved' && (!cur || cur.status !== 'Approved')) await this.poolBecameVisible(c.id);
    return ownProfile(saved);
  },

  /* join the pool with one booking */
  async join(c, ref) {
    const b = await myBooking(c, ref), info = await depInfo(b.dep), el = eligibility(b, info), s = await settings();
    if (!el.ok) throw badRequest(el.why);
    if (!advancePaid(b)) throw badRequest(`Pay the advance (${inr(b.adv)}) first — the partner pool is open to travellers with a confirmed seat.`);
    if (!P.requestsOpen(info.d, s)) throw badRequest('Partner requests for this departure have closed.');
    const prof = await profileOf(c.id);
    if (!prof) throw badRequest('Create your partner profile first.');
    if (prof.status === 'Rejected') throw badRequest('Your partner profile needs changes before you can join. Edit it and save again.');
    const cur = await poolOfBooking(b.id);
    if (cur && ['Open', 'Matched'].includes(cur.status)) return { pool: { id: cur.id, status: cur.status } };
    if (cur && cur.status === 'Removed') throw forbidden('Our team removed this booking from the partner pool. Please contact support.');
    const dupe = await otherEntry(c.id, b.dep, cur && cur.id);
    if (dupe) throw conflict(`You are already in the partner pool for this date with booking ${dupe.booking_id}. One booking per traveller can look for a partner on a date.`);
    const pool = cur ? await repos.partner_pool.update(cur.id, { status: 'Open', dep: b.dep, note: '' }) : await repos.partner_pool.create({ booking: b.id, dep: b.dep, customer: c.id, status: 'Open', note: '' }, 'PL' + uid());
    if (!b.partnerWanted) await repos.bookings.update(b.id, { partnerWanted: true });
    await log(c, 'opened for partner', b.id, `${b.pkgTitle} · ${b.date}${prof.status === 'Approved' ? '' : ' · profile awaiting approval'}`);
    if (prof.status === 'Approved') await this.notifyWatchers(b.dep, c.id);
    return { pool: { id: pool.id, status: pool.status } };
  },

  async leave(c, ref) {
    const b = await myBooking(c, ref);
    const expired = await transaction(async conn => {
      const pool = await poolOfBooking(b.id, conn);
      if (!pool || pool.status !== 'Open') throw badRequest(pool && pool.status === 'Matched' ? 'A match is final and cannot be undone. Contact support if something is wrong.' : 'This booking is not in the partner pool.');
      await repos.partner_pool.update(pool.id, { status: 'Left' }, conn);
      return expireRequestsOf(conn, [pool.id], 'The traveller left the partner pool.');
    });
    await log(c, 'left partner pool', b.id, `${b.pkgTitle} · ${b.date}${expired.length ? ` · ${expired.length} request(s) expired` : ''}`);
    await tellExpired(expired, 'A traveller left the partner pool.');
    return { ok: true };
  },

  /* amounts for the disclaimer: my balance and (when offering to pay both) the other traveller's balance */
  async quote(c, ref, toPool) {
    const b = await myBooking(c, ref), to = await repos.partner_pool.get(toPool);
    if (!to || to.dep !== b.dep || to.status !== 'Open') throw notFound('This traveller is not available any more.');
    const tb = await repos.bookings.get(to.booking);
    return { myBalance: balanceOf(b), theirBalance: tb ? balanceOf(tb) : 0 };
  },

  async sendRequest(c, ref, x) {
    if (!x.confirm) throw badRequest('Please tick the box to confirm you have read the terms.');
    const b = await myBooking(c, ref), s = await settings(), info = await depInfo(b.dep);
    if (!info || !P.requestsOpen(info.d, s)) throw badRequest('Partner requests for this departure have closed.');
    const payMode = x.payMode === 'both' ? 'both' : 'each';
    const q = await transaction(async conn => {
      const mine = await poolOfBooking(b.id, conn);
      if (!mine || mine.status !== 'Open') throw badRequest(mine && mine.status === 'Matched' ? 'You already have a partner on this trip.' : 'Join the partner pool first.');
      const me = await profileOf(c.id, conn);
      if (!me || me.status !== 'Approved') throw badRequest(me && me.status === 'Pending' ? 'Your profile is waiting for approval by our team. You can send requests once it is approved.' : 'Your partner profile is not active.');
      const to = await repos.partner_pool.get(S(x.to, 32), conn, { lock: true });
      if (!to || to.dep !== mine.dep || to.status !== 'Open' || to.id === mine.id || to.customer === c.id) throw conflict('This traveller is not available any more.');
      const them = await profileOf(to.customer, conn);
      if (!them || them.status !== 'Approved') throw conflict('This traveller is not available any more.');
      const [[bl]] = await conn.query('SELECT 1 AS x FROM partner_blocks WHERE (customer_id=? AND blocked_id=?) OR (customer_id=? AND blocked_id=?) LIMIT 1', [c.id, to.customer, to.customer, c.id]);
      if (bl) throw conflict('This traveller is not available any more.');
      const [dup] = await conn.query("SELECT from_pool FROM trip_partner_requests WHERE status='Pending' AND ((from_pool=? AND to_pool=?) OR (from_pool=? AND to_pool=?)) LIMIT 1", [mine.id, to.id, to.id, mine.id]);
      if (dup.length) throw conflict(dup[0].from_pool === mine.id ? 'You have already sent this traveller a request.' : 'This traveller has already sent you a request — open it under “Requests for you” to accept.');
      if (s.maxPending) {
        const [[{ n }]] = await conn.query("SELECT COUNT(*) AS n FROM trip_partner_requests WHERE from_pool=? AND status='Pending'", [mine.id]);
        if (n >= s.maxPending) throw conflict(`You can have up to ${s.maxPending} pending request${s.maxPending === 1 ? '' : 's'} at a time. Withdraw one, or wait for an answer.`);
      }
      const r = await repos.tp_requests.create({ dep: mine.dep, fromPool: mine.id, toPool: to.id, fromCustomer: c.id, toCustomer: to.customer, payMode, status: 'Pending', reason: '' }, 'PR' + uid(), conn);
      return { r, to, them, me };
    });
    await log(c, 'sent partner request', q.r.id, `${q.me.firstName} → ${q.them.firstName} · ${b.pkgTitle} ${b.date} · ${payMode === 'both' ? 'offers to pay both balances' : 'each pays own'}`);
    const toBooking = await repos.bookings.get(q.to.booking);
    await notifyCustomer(q.to.customer, 'partner_request', { ref: q.r.id, from: q.me.firstName, trip: b.pkgTitle, date: b.date, payMode, link: pagePath(toBooking ? toBooking.id : '') });
    return { ok: true, id: q.r.id };
  },

  async withdraw(c, id) {
    if (!c) throw unauthorized('Please log in.');
    const q = await repos.tp_requests.get(id);
    if (!q || q.fromCustomer !== c.id) throw notFound('Request not found.');
    if (q.status !== 'Pending') throw badRequest(`This request is already ${q.status.toLowerCase()}.`);
    await repos.tp_requests.update(q.id, { status: 'Withdrawn', decidedAt: now() });
    await log(c, 'withdrew partner request', q.id, '');
    return { ok: true };
  },

  /* accept (final match) or decline a request sent to me */
  async respond(c, id, x) {
    if (!c) throw unauthorized('Please log in.');
    const action = x.action === 'accept' ? 'accept' : x.action === 'decline' ? 'decline' : '';
    if (!action) throw badRequest('Choose accept or decline.');
    if (action === 'accept' && !x.confirm) throw badRequest('Please tick the box to confirm the match is final.');
    const s = await settings();
    const res = await transaction(async conn => {
      const q = await repos.tp_requests.get(id, conn, { lock: true });
      if (!q || q.toCustomer !== c.id) throw notFound('Request not found.');
      if (q.status !== 'Pending') throw badRequest(`This request is already ${q.status.toLowerCase()}.`);
      if (action === 'decline') { await repos.tp_requests.update(q.id, { status: 'Declined', decidedAt: now() }, conn); return { q, declined: true }; }
      const dep = await repos.departures.get(q.dep, conn);
      if (!P.requestsOpen(dep, s)) { await repos.tp_requests.update(q.id, { status: 'Expired', reason: 'The request cut-off passed.', decidedAt: now() }, conn); throw badRequest('Partner requests for this departure have closed.'); }
      /* lock both pool entries in a fixed order (no deadlock between two accepts) */
      const [ida, idb] = [q.fromPool, q.toPool].sort();
      const pa = await repos.partner_pool.get(ida, conn, { lock: true }), pb = await repos.partner_pool.get(idb, conn, { lock: true });
      const from = pa.id === q.fromPool ? pa : pb, to = pa.id === q.toPool ? pa : pb;
      if (from.status !== 'Open' || to.status !== 'Open') {
        await repos.tp_requests.update(q.id, { status: 'Expired', reason: 'One of you already has a partner or left the pool.', decidedAt: now() }, conn);
        throw conflict('This request can no longer be accepted — one of you already has a partner or left the pool.');
      }
      await repos.tp_requests.update(q.id, { status: 'Accepted', decidedAt: now() }, conn);
      await repos.partner_pool.update(from.id, { status: 'Matched' }, conn);
      await repos.partner_pool.update(to.id, { status: 'Matched' }, conn);
      const m = await repos.tp_matches.create({ dep: q.dep, poolA: from.id, poolB: to.id, customerA: q.fromCustomer, customerB: q.toCustomer, request: q.id, payMode: q.payMode, payer: q.payMode === 'both' ? q.fromCustomer : '' }, 'PM' + uid(), conn);
      const expired = await expireRequestsOf(conn, [from.id, to.id], 'Matched with another traveller.', { except: q.id });
      return { q, m, expired, from, to };
    });
    const [pf, pt] = await Promise.all([profileOf(res.q.fromCustomer), profileOf(res.q.toCustomer)]);
    if (res.declined) {
      await log(c, 'declined partner request', res.q.id, `${pt ? pt.firstName : ''} declined ${pf ? pf.firstName : ''}`);
      await notifyCustomer(res.q.fromCustomer, 'partner_declined', { ref: res.q.id, name: pt ? pt.firstName : 'The traveller' });
      return { ok: true, status: 'Declined' };
    }
    const [bf, bt] = await Promise.all([repos.bookings.get(res.from.booking), repos.bookings.get(res.to.booking)]);
    await log(c, 'accepted partner request — matched', res.m.id, `${pf.firstName} + ${pt.firstName} · ${bt ? bt.pkgTitle + ' ' + bt.date : ''}${res.m.payer ? ` · ${pf.firstName} pays both balances` : ''}${res.expired.length ? ` · ${res.expired.length} other request(s) expired` : ''}`);
    await notifyCustomer(res.q.fromCustomer, 'partner_matched', { ref: res.m.id, name: pt.firstName, trip: bf ? bf.pkgTitle : '', date: bf ? bf.date : '', link: pagePath(bf ? bf.id : ''), pays: res.m.payer ? 'you offered to pay both balances' : '' });
    await notifyCustomer(res.q.toCustomer, 'partner_matched', { ref: res.m.id, name: pf.firstName, trip: bt ? bt.pkgTitle : '', date: bt ? bt.date : '', link: pagePath(bt ? bt.id : ''), pays: res.m.payer ? `${pf.firstName} offered to pay your balance` : '' });
    await tellExpired(res.expired, 'The traveller found another partner.');
    return { ok: true, status: 'Accepted', match: res.m.id };
  },

  /* predefined chat: send one message from the list */
  async sendChat(c, matchId, msgId) {
    if (!c) throw unauthorized('Please log in.');
    const m = await repos.tp_matches.get(matchId);
    if (!m || (m.customerA !== c.id && m.customerB !== c.id)) throw notFound('Chat not found.');
    const s = await settings(), msg = P.chatItem(s.messages, S(msgId, 24));
    if (!msg) throw badRequest('Pick one of the messages from the list.');
    const q = msg.re || msg.ask;
    if (q) {
      /* the latest time each of us sent this question, and the latest answer to it */
      const [rows] = await getPool().query("SELECT id, from_customer, msg_key FROM partner_chat WHERE match_id=? AND (msg_key=? OR msg_key LIKE ?) ORDER BY id DESC LIMIT 50", [m.id, q.id, q.id + '.%']);
      const lastAsk = who => rows.find(r => r.msg_key === q.id && (who === 'me' ? r.from_customer === c.id : r.from_customer !== c.id));
      const answeredAfter = (ask, by) => ask && rows.some(r => r.msg_key.startsWith(q.id + '.') && Number(r.id) > Number(ask.id) && (by === 'me' ? r.from_customer === c.id : r.from_customer !== c.id));
      if (msg.re) {
        const theirs = lastAsk('partner');
        if (!theirs) throw badRequest('You can only answer a question your partner asked.');
        if (answeredAfter(theirs, 'me')) throw badRequest('You already answered this question.');
      } else {
        const mine = lastAsk('me');
        if (mine && !answeredAfter(mine, 'partner')) throw badRequest('You already asked this — wait for the answer.');
      }
    }
    const [[last]] = await getPool().query('SELECT COUNT(*) AS n FROM partner_chat WHERE match_id=? AND from_customer=? AND created_at > ?', [m.id, c.id, isoToDb(new Date(Date.now() - 60e3).toISOString())]);
    if (last.n >= 6) throw badRequest('Slow down a little — try again in a minute.');
    await getPool().query('INSERT INTO partner_chat (match_id, from_customer, msg_key, text, created_at) VALUES (?,?,?,?,?)', [m.id, c.id, S(msgId, 20), msg.text, isoToDb()]);
    const to = m.customerA === c.id ? m.customerB : m.customerA, me = await profileOf(c.id);
    const toPool = await repos.partner_pool.get(m.customerA === c.id ? m.poolB : m.poolA);
    await log(c, 'sent chat message', m.id, msg.text.slice(0, 80));
    /* one email per burst of messages (batched for 10 minutes) */
    await notifyCustomer(to, 'partner_chat', { ref: m.id, name: me ? me.firstName : 'Your partner', text: msg.text, re: msg.re ? msg.re.text : '', ask: !!msg.ask, link: pagePath(toPool ? toPool.booking : ''), batchKey: `chat:${m.id}:${to}` });
    return { ok: true };
  },

  async chat(c, matchId, after = 0) {
    if (!c) throw unauthorized('Please log in.');
    const m = await repos.tp_matches.get(matchId);
    if (!m || (m.customerA !== c.id && m.customerB !== c.id)) throw notFound('Chat not found.');
    const [rows] = await getPool().query('SELECT id, from_customer, msg_key, text, created_at FROM partner_chat WHERE match_id=? AND id>? ORDER BY id LIMIT 200', [m.id, N(after)]);
    const s = await settings();
    return rows.map(x => chatRow(x, c, s.messages));
  },

  /* ---------- counts before booking ---------- */
  /* { depId: { open, women?, men?, ageMin?, ageMax?, compatible?, watching? } } — gender split and ages only with 3+ */
  async counts(pkg, c) {
    const s = await settings();
    if (!s.teaser) return { teaser: false, counts: {} };
    const deps = (await Departures.publicList({ pkg: S(pkg, 80) || undefined })).filter(d => d.partner);
    const me = c ? await profileOf(c.id) : null, counts = {};
    let watching = new Set();
    if (c) { const [w] = await getPool().query('SELECT departure_id FROM partner_watch WHERE customer_id=? AND notified_at IS NULL', [c.id]); watching = new Set(w.map(r => r.departure_id)); }
    for (const d of deps) {
      const list = (await openMembers(d.id)).filter(x => !c || x.pool.customer !== c.id).map(x => x.profile);
      const o = { open: list.length };
      if (list.length >= 3) {
        o.women = list.filter(p => p.gender === 'female').length; o.men = list.filter(p => p.gender === 'male').length;
        o.ageMin = Math.min(...list.map(p => p.age)); o.ageMax = Math.max(...list.map(p => p.age));
      }
      if (me && me.status === 'Approved') o.compatible = list.filter(p => P.compatible(me, p)).length;
      if (watching.has(d.id)) o.watching = true;
      counts[d.id] = o;
    }
    return { teaser: true, counts };
  },

  /* "Notify me" when someone opens for partner on a departure */
  async watch(c, depId, on = true) {
    if (!c) throw unauthorized('Please log in to get a message.');
    const d = await repos.departures.get(S(depId, 32)); if (!d) throw notFound('Departure not found.');
    if (on) await getPool().query('INSERT INTO partner_watch (departure_id, customer_id, created_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE notified_at=NULL', [d.id, c.id, isoToDb()]);
    else await getPool().query('DELETE FROM partner_watch WHERE departure_id=? AND customer_id=?', [d.id, c.id]);
    await log(c, on ? 'asked to be notified (partner)' : 'stopped partner notification', d.id, `${d.pkgTitle} · ${d.date}`);
    return { ok: true, watching: on };
  },
  async notifyWatchers(depId, exceptCustomer) {
    await this.notifyOpenMembers(depId, exceptCustomer);
    const [w] = await getPool().query('SELECT id, customer_id FROM partner_watch WHERE departure_id=? AND notified_at IS NULL', [depId]);
    if (!w.length) return;
    const d = await repos.departures.get(depId);
    for (const r of w) {
      if (r.customer_id === exceptCustomer) continue;
      await getPool().query('UPDATE partner_watch SET notified_at=? WHERE id=?', [now(), r.id]);
      await notifyCustomer(r.customer_id, 'partner_pool_open', { ref: depId, trip: d ? d.pkgTitle : '', date: d ? d.date : '', link: `/book/${d ? d.pkg : ''}/?d=${depId}` });
    }
  },
  /* someone new is open on this date → tell the travellers already waiting there (still without a partner) */
  async notifyOpenMembers(depId, newCustomer) {
    const [rows] = await getPool().query("SELECT DISTINCT pl.customer_id, pl.booking_id FROM partner_pool pl JOIN bookings b ON b.id = pl.booking_id WHERE pl.departure_id=? AND pl.status='Open' AND b.cancelled=0 AND pl.customer_id<>?", [depId, newCustomer || '']);
    if (!rows.length) return;
    const d = await repos.departures.get(depId);
    for (const r of rows) await notifyCustomer(r.customer_id, 'partner_new_member', { ref: r.booking_id, trip: d ? d.pkgTitle : '', date: d ? d.date : '', link: `/my-trips/partner/${r.booking_id}/` });
  },
  /* a profile just became visible: its open pool entries now count → tell the watchers of those departures */
  async poolBecameVisible(customerId) {
    const [rows] = await getPool().query("SELECT DISTINCT departure_id FROM partner_pool WHERE customer_id=? AND status='Open'", [customerId]);
    for (const r of rows) await this.notifyWatchers(r.departure_id, customerId);
  },

  /* ---------- report / block ---------- */
  /* x: { pool } (a traveller on my date / a request) or { match } (my partner); reason (key of REPORT_REASONS), note,
     block (pool only: hide each other, pending requests between us expire), endAsk (match only: ask staff to end it) */
  async report(c, x) {
    if (!c) throw unauthorized('Please log in.');
    const reason = P.REPORT_REASONS[x.reason] ? x.reason : '', note = S(x.note, 600);
    let about, dep, match = '';
    if (x.match) {
      const m = await repos.tp_matches.get(S(x.match, 32));
      if (!m || (m.customerA !== c.id && m.customerB !== c.id)) throw notFound('Match not found.');
      about = m.customerA === c.id ? m.customerB : m.customerA; dep = m.dep; match = m.id;
    } else {
      const pl = await repos.partner_pool.get(S(x.pool, 32));
      if (!pl || pl.customer === c.id) throw notFound('Traveller not found.');
      const [[mine]] = await getPool().query('SELECT 1 AS x FROM partner_pool WHERE customer_id=? AND departure_id=? LIMIT 1', [c.id, pl.dep]);
      if (!mine) throw notFound('Traveller not found.');
      about = pl.customer; dep = pl.dep;
    }
    const block = !!x.block && !match, endAsk = !!x.endAsk && !!match;
    if (!reason && !block) throw badRequest('Choose what happened.');
    if (reason === 'other' && !note) throw badRequest('Tell us briefly what happened.');
    const [[{ n }]] = await getPool().query('SELECT COUNT(*) AS n FROM partner_reports WHERE from_customer=? AND created_at > ?', [c.id, isoToDb(new Date(Date.now() - 864e5).toISOString())]);
    if (reason && n >= 5) throw badRequest('You have sent several reports today. Our team is looking into them — please call us if it is urgent.');
    let expired = [];
    if (block) {
      await getPool().query('INSERT IGNORE INTO partner_blocks (customer_id, blocked_id, created_at) VALUES (?,?,?)', [c.id, about, isoToDb()]);
      expired = await transaction(async conn => {
        const [rows] = await conn.query("SELECT id FROM trip_partner_requests WHERE status='Pending' AND ((from_customer=? AND to_customer=?) OR (from_customer=? AND to_customer=?))", [c.id, about, about, c.id]);
        const out = []; for (const r of rows) out.push(await repos.tp_requests.update(r.id, { status: 'Expired', reason: 'Not available any more.', decidedAt: now() }, conn));
        return out;
      });
    }
    const [me, them, d] = await Promise.all([profileOf(c.id), profileOf(about), repos.departures.get(dep)]);
    const meName = me ? me.firstName : who(c).name, themName = them ? them.firstName : 'a traveller';
    let id = '';
    if (reason) {
      id = 'RP' + uid();
      await getPool().query('INSERT INTO partner_reports (id, departure_id, match_id, from_customer, about_customer, reason, note, blocked, status, extra, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [id, dep, match, c.id, about, reason, note, block ? 1 : 0, 'Open', JSON.stringify({ endAsk }), isoToDb(), isoToDb()]);
      await Notify.send('partner_report_staff', { from: meName, about: themName, reasonLabel: P.REPORT_REASONS[reason], note, block, endAsk, match: !!match, trip: d ? d.pkgTitle : '', date: d ? d.date : '' }, { ref: id });
    }
    await log(c, reason ? `reported a traveller${block ? ' and blocked them' : ''}` : 'blocked a traveller', id || dep, `${meName} → ${themName}${reason ? ' · ' + P.REPORT_REASONS[reason] : ''}${endAsk ? ' · asks to end the match' : ''}`);
    for (const q of expired) await notifyCustomer(about, 'partner_expired', { reason: 'The traveller is not available any more.', ref: q.id });
    return { ok: true, report: id, blocked: block };
  },

  /* ---------- date shift (admin switch) ---------- */
  async shiftOptions(b, info, c) {
    const deps = (await Departures.publicList({ pkg: b.pkg })).filter(d => d.id !== b.dep && d.partner && d.bookable && d.prices.double && (!d.seats || d.left >= 1));
    const st = await Departures.settings(), cnt = (await this.counts(b.pkg, c)).counts;
    return deps.map(d => { const q = quote({ pp: d.prices.double, ad: 1, settings: st }); return { id: d.id, date: d.date, end: d.end, left: d.seats ? d.left : null, total: q.total, diff: q.total - (+b.total || 0), open: (cnt[d.id] || {}).open || 0 }; });
  },
  async shiftDate(c, ref, x) {
    const s = await settings();
    if (!s.dateShift) throw forbidden('Changing the date is not available right now.');
    if (!x.confirm) throw badRequest('Please tick the box to confirm the new date and amount.');
    const b0 = await myBooking(c, ref);
    const res = await transaction(async conn => {
      const b = await repos.bookings.get(b0.id, conn, { lock: true });
      const pool = await poolOfBooking(b.id, conn);
      if (!pool || pool.status !== 'Open') throw badRequest(pool && pool.status === 'Matched' ? 'You already have a partner on this date — a match is final.' : 'Only travellers in the partner pool can move to another date here.');
      const to = S(x.dep, 32); if (to === b.dep) throw badRequest('This is already your date.');
      const dupe = await otherEntry(c.id, to, pool.id, conn);
      if (dupe) throw conflict(`You are already in the partner pool on that date with booking ${dupe.booking_id}.`);
      const { dep, state, settings: bs } = await Departures.reserve(conn, to, 1, { exceptBooking: b.id });
      if (dep.pkg !== b.pkg) throw badRequest('You can only move to another date of the same trip.');
      const pkg = await Departures.packageInfo(dep.pkg, conn);
      if (!R.partnerOn(dep, pkg)) throw badRequest('Trip Partner is not offered on that date.');
      if (!state.prices.double) throw badRequest('Double sharing is not offered on that date.');
      const cp = b.coupon ? await repos.coupons.findBy('code', b.coupon, conn) : null;
      const q = quote({ pp: state.prices.double, ad: 1, cpct: cp && cp.active ? +cp.pct || 0 : 0, settings: bs });
      if (q.total < paidOf(b)) throw badRequest('That date costs less than you have already paid. Please contact support to move.');
      const from = { dep: b.dep, date: b.date, total: b.total };
      const notes = [...(b.staffNotes || []), { at: now(), by: 'Customer', text: `Moved from ${from.date} to ${dep.date} (Trip Partner date shift). Total ${inr(from.total)} → ${inr(q.total)}.` }];
      await repos.bookings.update(b.id, { dep: dep.id, date: dep.date, total: q.total, staffNotes: notes }, conn);
      await repos.partner_pool.update(pool.id, { dep: dep.id }, conn);
      const expired = await expireRequestsOf(conn, [pool.id], 'The traveller moved to another date.');
      return { from, to: dep, total: q.total, expired, pool };
    });
    await log(c, 'moved to another date (partner)', b0.id, `${res.from.date} → ${res.to.date} · ${inr(res.from.total)} → ${inr(res.total)}`);
    await tellExpired(res.expired, 'A traveller moved to another date.');
    await notifyCustomer(c.id, 'partner_date_shift', { ref: b0.id, trip: b0.pkgTitle, from: res.from.date, date: res.to.date, total: res.total, diff: res.total - res.from.total, link: pagePath(b0.id) });
    const prof = await profileOf(c.id);
    if (prof && prof.status === 'Approved') await this.notifyWatchers(res.to.id, c.id);
    return { ok: true, date: res.to.date, total: res.total };
  },

  /* profile photo: the owner, and travellers in the same departure's pool */
  async photoFile(c, profileId) {
    if (!c) throw unauthorized();
    const p = await repos.partner_profiles.get(profileId); if (!p || !p.photo) throw notFound();
    if (p.customer !== c.id) {
      const [r] = await getPool().query(
        `SELECT 1 FROM partner_pool a JOIN partner_pool b ON a.departure_id = b.departure_id
          WHERE a.customer_id=? AND b.customer_id=? AND a.status IN ('Open','Matched') AND b.status IN ('Open','Matched') LIMIT 1`, [c.id, p.customer]);
      if (!r.length || p.status !== 'Approved') throw notFound();
    }
    return FileStorage.pathOf('partners', p.id, p.photo);
  },

  /* ================= system ================= */

  /* a cancelled booking leaves the pool; a matched partner goes back to the pool and is told */
  async onBookingCancelled(b) {
    await require('./WaitlistService').seatFreed(b.dep).catch(e => require('../utils/logger').warn('waitlist on cancel', { error: e.message }));
    await this.paidForCancelled(b).catch(e => require('../utils/logger').warn('pay-for-both on cancel', { error: e.message }));
    const pool = await poolOfBooking(b.id); if (!pool || !['Open', 'Matched'].includes(pool.status)) return;
    const res = await transaction(async conn => {
      await repos.partner_pool.update(pool.id, { status: 'Removed', note: 'Booking cancelled' }, conn);
      const expired = await expireRequestsOf(conn, [pool.id], 'The traveller cancelled the booking.');
      let partner = null;
      if (pool.status === 'Matched') {
        const [[m]] = await conn.query('SELECT id FROM trip_partner_matches WHERE pool_a=? OR pool_b=?', [pool.id, pool.id]);
        if (m) {
          const mt = await repos.tp_matches.get(m.id, conn), other = mt.poolA === pool.id ? mt.poolB : mt.poolA;
          partner = await repos.partner_pool.update(other, { status: 'Open', note: 'Partner cancelled — back in the pool' }, conn);
          await conn.query('DELETE FROM trip_partner_matches WHERE id=?', [mt.id]);
        }
      }
      return { expired, partner };
    });
    await log({ name: 'System', role: 'system' }, 'booking cancelled — left partner pool', b.id, res.partner ? `partner ${res.partner.booking} back in the pool` : '');
    await tellExpired(res.expired, 'A traveller cancelled their booking.');
    if (res.partner) await notifyCustomer(res.partner.customer, 'partner_cancelled', { ref: res.partner.booking, link: pagePath(res.partner.booking) });
  },

  /* a cancelled booking that a partner paid into (pay for both): the refundable part of that money goes to the payer */
  async paidForCancelled(b) {
    const by = await paidByOthers(b); if (!by.length) return;
    const prof = b.customer ? await profileOf(b.customer) : null, pool = await poolOfBooking(b.id), p2 = !prof && pool ? await profileOf(pool.customer) : prof;
    const name = (p2 && p2.firstName) || String(b.name || '').split(' ')[0] || 'Your partner';
    for (const x of by) {
      const payer = await repos.bookings.get(x.booking);
      await addNote(b.id, `⚠ Trip Partner pay for both: ${inr(x.amount)} of this booking was paid by ${x.booking}${payer ? ` (${payer.name})` : ''}. Any refund of that amount goes to the payer, not to this traveller.`);
      if (payer) await addNote(payer.id, `Partner booking ${b.id} (${name}) was cancelled. This traveller had paid ${inr(x.amount)} into it (pay for both) — refund the refundable part of it to this traveller.`);
      await log({ name: 'System', role: 'system' }, 'pay-for-both partner cancelled', b.id, `${inr(x.amount)} paid by ${x.booking} — refund goes to the payer`);
      if (payer && !payer.cancelled) await Notify.send('partner_paid_refund', { b: payer, name, ref: b.id, amount: x.amount, link: '/my-trips/' }, { email: payer.email, phone: payer.phone, ref: payer.id });
    }
  },

  /* hourly: pending requests past the cut-off expire */
  async expireDue() {
    const s = await settings();
    const [rows] = await getPool().query("SELECT DISTINCT departure_id FROM trip_partner_requests WHERE status='Pending'");
    for (const r of rows) {
      const d = await repos.departures.get(r.departure_id);
      if (d && P.requestsOpen(d, s)) continue;
      const expired = await transaction(async conn => {
        const [ids] = await conn.query("SELECT id FROM trip_partner_requests WHERE status='Pending' AND departure_id=?", [r.departure_id]);
        const out = []; for (const x of ids) out.push(await repos.tp_requests.update(x.id, { status: 'Expired', reason: 'The request cut-off passed.', decidedAt: now() }, conn));
        return out;
      });
      if (expired.length) await log({ name: 'System', role: 'system' }, 'partner requests expired (cut-off)', r.departure_id, `${expired.length} request(s)`);
      await tellExpired(expired, 'Partner requests for this departure have closed.');
    }
    const deps = new Map(), depOf = async id => { if (!deps.has(id)) deps.set(id, await repos.departures.get(id)); return deps.get(id); };
    const out = { none: 0, reminders: 0 };
    /* still open when requests closed → told once that the trip is confirmed as booked */
    const [open] = await getPool().query("SELECT pl.id FROM partner_pool pl JOIN bookings b ON b.id = pl.booking_id WHERE pl.status='Open' AND b.cancelled=0 AND b.departure_date >= ?", [R.todayIST()]);
    for (const { id } of open) {
      const pl = await repos.partner_pool.get(id); if (!pl || pl.noneAt) continue;
      const d = await depOf(pl.dep); if (!d || P.requestsOpen(d, s)) continue;
      await repos.partner_pool.update(pl.id, { noneAt: now() });
      await notifyCustomer(pl.customer, 'partner_none', { ref: pl.booking, trip: d.pkgTitle, date: d.date, link: '/my-trips/' });
      out.none++;
    }
    /* a request waiting 24 hours → one reminder to the traveller who has to answer */
    const [old] = await getPool().query("SELECT id FROM trip_partner_requests WHERE status='Pending' AND created_at < ?", [isoToDb(new Date(Date.now() - 864e5).toISOString())]);
    for (const { id } of old) {
      const q = await repos.tp_requests.get(id); if (!q || q.remindedAt) continue;
      const d = await depOf(q.dep); if (!d || !P.requestsOpen(d, s)) continue;
      const [from, toPool] = await Promise.all([profileOf(q.fromCustomer), repos.partner_pool.get(q.toPool)]);
      await repos.tp_requests.update(q.id, { remindedAt: now() });
      await notifyCustomer(q.toCustomer, 'partner_request_reminder', { ref: q.id, from: from ? from.firstName : 'A traveller', trip: d.pkgTitle, date: d.date, cutoff: P.requestCutoff(d, s), link: pagePath(toPool ? toPool.booking : '') });
      out.reminders++;
    }
    return out;
  },

  /* ================= staff ================= */

  /* everything for the dashboard's Trip Partner page (joined with names) */
  async adminData() {
    const pool = getPool();
    const [deps] = await pool.query(`SELECT d.id, d.package_title AS pkgTitle, d.departure_date AS date, d.end_date AS end,
        SUM(pl.status='Open') AS open, SUM(pl.status='Matched') AS matched, COUNT(pl.id) AS total
      FROM partner_pool pl JOIN departures d ON d.id = pl.departure_id GROUP BY d.id ORDER BY d.departure_date`);
    const [poolRows] = await pool.query(`SELECT pl.id, pl.booking_id AS booking, pl.departure_id AS dep, pl.customer_id AS customer, pl.status, pl.note, pl.created_at AS created,
        pr.id AS profile, pr.first_name AS firstName, pr.full_name AS fullName, pr.age, pr.gender, pr.city, pr.status AS profileStatus,
        c.name AS customerName, c.phone, c.email, b.package_title AS pkgTitle, b.departure_date AS date, b.cancelled
      FROM partner_pool pl LEFT JOIN partner_profiles pr ON pr.customer_id = pl.customer_id LEFT JOIN customers c ON c.id = pl.customer_id LEFT JOIN bookings b ON b.id = pl.booking_id
      ORDER BY pl.created_at DESC LIMIT 1000`);
    const [reqRows] = await pool.query(`SELECT q.id, q.departure_id AS dep, q.status, q.pay_mode AS payMode, q.reason, q.created_at AS created, q.decided_at AS decidedAt,
        fa.first_name AS fromName, ta.first_name AS toName, fp.booking_id AS fromBooking, tp.booking_id AS toBooking
      FROM trip_partner_requests q LEFT JOIN partner_profiles fa ON fa.customer_id = q.from_customer LEFT JOIN partner_profiles ta ON ta.customer_id = q.to_customer
        LEFT JOIN partner_pool fp ON fp.id = q.from_pool LEFT JOIN partner_pool tp ON tp.id = q.to_pool
      ORDER BY q.created_at DESC LIMIT 1000`);
    const [matchRows] = await pool.query(`SELECT m.id, m.departure_id AS dep, m.pay_mode AS payMode, m.payer, m.customer_a AS customerA, m.created_at AS created,
        pa.first_name AS aName, pb.first_name AS bName, a.booking_id AS aBooking, b.booking_id AS bBooking, d.package_title AS pkgTitle, d.departure_date AS date,
        (SELECT COUNT(*) FROM partner_chat ch WHERE ch.match_id = m.id) AS messages
      FROM trip_partner_matches m LEFT JOIN partner_profiles pa ON pa.customer_id = m.customer_a LEFT JOIN partner_profiles pb ON pb.customer_id = m.customer_b
        LEFT JOIN partner_pool a ON a.id = m.pool_a LEFT JOIN partner_pool b ON b.id = m.pool_b LEFT JOIN departures d ON d.id = m.departure_id
      ORDER BY m.created_at DESC LIMIT 1000`);
    const [repRows] = await pool.query(`SELECT r.*, fp.first_name AS fromName, ap.first_name AS aboutName, ap.id AS aboutProfile, fc.name AS fromFull, ac.name AS aboutFull, fc.phone AS fromPhone, ac.phone AS aboutPhone,
        d.package_title AS pkgTitle, d.departure_date AS date, (SELECT COUNT(*) FROM partner_reports x WHERE x.about_customer = r.about_customer) AS aboutCount,
        (SELECT m.id FROM trip_partner_matches m WHERE m.id = r.match_id) AS liveMatch
      FROM partner_reports r LEFT JOIN partner_profiles fp ON fp.customer_id = r.from_customer LEFT JOIN partner_profiles ap ON ap.customer_id = r.about_customer
        LEFT JOIN customers fc ON fc.id = r.from_customer LEFT JOIN customers ac ON ac.id = r.about_customer LEFT JOIN departures d ON d.id = r.departure_id
      ORDER BY r.status = 'Open' DESC, r.created_at DESC LIMIT 500`);
    const rawProfiles = await repos.partner_profiles.list(), rated = await ratingsOf(rawProfiles.map(p => p.id));
    const profiles = rawProfiles.map(p => ({ ...ownProfile(p), customer: p.customer, created: p.created, updated: p.updated, idFile: p.idFile ? true : false, verifiedAt: p.verifiedAt || '', verifiedBy: p.verifiedBy || '', rating: rated[p.id] || null }));
    const custs = new Map((await repos.customers.list()).map(c => [c.id, c]));
    profiles.forEach(p => { const c = custs.get(p.customer); p.customerName = c ? c.name : ''; p.phone = c ? c.phone : ''; p.email = c ? c.email : ''; });
    const ymd = v => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10));
    const iso = v => dbToIso(v);
    return {
      settings: await settings(),
      departures: deps.map(d => ({ ...d, date: ymd(d.date), end: ymd(d.end), open: Number(d.open), matched: Number(d.matched), total: Number(d.total) })),
      pool: poolRows.map(r => ({ ...r, date: ymd(r.date), created: iso(r.created), cancelled: !!r.cancelled })),
      requests: reqRows.map(r => ({ ...r, created: iso(r.created) })),
      matches: matchRows.map(r => ({ ...r, date: ymd(r.date), created: iso(r.created), messages: Number(r.messages), payerName: r.payer ? (r.payer === r.customerA ? r.aName : r.bName) : '' })),
      profiles,
      reasons: P.REPORT_REASONS,
      reports: repRows.map(r => {
        const ex = (typeof r.extra === 'string' ? JSON.parse(r.extra || '{}') : r.extra) || {};
        return { id: r.id, dep: r.departure_id, pkgTitle: r.pkgTitle, date: ymd(r.date), matchId: r.match_id, liveMatch: r.liveMatch || '', endAsk: !!ex.endAsk,
          from: r.from_customer, about: r.about_customer, aboutProfile: r.aboutProfile || '', fromName: r.fromName || r.fromFull || '', aboutName: r.aboutName || r.aboutFull || '', fromFull: r.fromFull || '', aboutFull: r.aboutFull || '',
          fromPhone: r.fromPhone || '', aboutPhone: r.aboutPhone || '', reason: r.reason, reasonLabel: P.REPORT_REASONS[r.reason] || r.reason || 'Blocked', note: r.note, blocked: !!r.blocked,
          status: r.status, resolution: r.resolution, resolvedBy: r.resolved_by, resolvedAt: iso(r.resolved_at), created: iso(r.created_at), aboutCount: Number(r.aboutCount) };
      }),
    };
  },

  async decideProfile(staff, id, x) {
    const p = await repos.partner_profiles.get(id); if (!p) throw notFound();
    if (x.action === 'approve') {
      await repos.partner_profiles.update(id, { status: 'Approved', rejectReason: '' });
      await log(staff, 'approved partner profile', id, p.firstName);
      await notifyCustomer(p.customer, 'partner_profile_approved', { ref: id, name: p.firstName });
      await this.poolBecameVisible(p.customer);
    } else if (x.action === 'reject') {
      const reason = S(x.reason, 200); if (!reason) throw badRequest('Give a reason so the traveller knows what to change.');
      await repos.partner_profiles.update(id, { status: 'Rejected', rejectReason: reason });
      /* a hidden profile cannot keep pending requests */
      const [pools] = await getPool().query("SELECT id FROM partner_pool WHERE customer_id=? AND status='Open'", [p.customer]);
      const expired = await transaction(conn => expireRequestsOf(conn, pools.map(r => r.id), 'The profile is being reviewed.'));
      await log(staff, 'rejected partner profile', id, `${p.firstName} · ${reason}`);
      await notifyCustomer(p.customer, 'partner_profile_rejected', { ref: id, name: p.firstName, reason });
      await tellExpired(expired, 'A traveller is not available right now.');
    } else throw badRequest('Choose approve or reject.');
    return repos.partner_profiles.get(id);
  },

  /* "ID verified" badge: staff checked the ID document against the profile */
  async verifyProfile(staff, id, on) {
    const p = await repos.partner_profiles.get(id); if (!p) throw notFound();
    if (on && !p.idFile) throw badRequest('This traveller has not uploaded an ID document.');
    await repos.partner_profiles.update(id, on ? { verified: true, verifiedAt: now(), verifiedBy: staff.name } : { verified: false, verifiedAt: '', verifiedBy: '' });
    await log(staff, on ? 'marked partner ID verified' : 'removed ID verified', id, p.firstName);
    return { ok: true, verified: !!on };
  },

  async resolveReport(staff, id, x) {
    const [[r]] = await getPool().query('SELECT * FROM partner_reports WHERE id=?', [S(id, 32)]); if (!r) throw notFound();
    const text = S(x.resolution, 600); if (!text) throw badRequest('Write what was done — it stays on the report.');
    await getPool().query("UPDATE partner_reports SET status='Resolved', resolution=?, resolved_by=?, resolved_at=?, updated_at=? WHERE id=?", [text, staff.name, isoToDb(), isoToDb(), r.id]);
    if (x.unblock) await getPool().query('DELETE FROM partner_blocks WHERE customer_id=? AND blocked_id=?', [r.from_customer, r.about_customer]);
    await log(staff, 'resolved partner report', r.id, text.slice(0, 160) + (x.unblock ? ' · unblocked' : ''));
    return { ok: true };
  },

  /* staff end a match (after a report): both back to the pool (if still booked), blocked from each other, both told */
  async endMatch(staff, matchId, x) {
    const reason = S(x.reason, 300); if (!reason) throw badRequest('Give a reason — both travellers are told.');
    const s = await settings();
    const res = await transaction(async conn => {
      const mt = await repos.tp_matches.get(S(matchId, 32), conn, { lock: true }); if (!mt) throw notFound('This match does not exist any more.');
      const d = await repos.departures.get(mt.dep, conn), reopen = !!d && P.requestsOpen(d, s), back = [];
      for (const pid of [mt.poolA, mt.poolB].sort()) {
        const pl = await repos.partner_pool.get(pid, conn, { lock: true }); if (!pl) continue;
        const b = await repos.bookings.get(pl.booking, conn), live = !!b && !b.cancelled;
        back.push({ pool: await repos.partner_pool.update(pl.id, { status: live ? 'Open' : 'Removed', note: 'Match ended by our team' }, conn), b, open: live && reopen });
      }
      await conn.query('DELETE FROM trip_partner_matches WHERE id=?', [mt.id]);
      const t = isoToDb();
      await conn.query('INSERT IGNORE INTO partner_blocks (customer_id, blocked_id, created_at) VALUES (?,?,?),(?,?,?)', [mt.customerA, mt.customerB, t, mt.customerB, mt.customerA, t]);
      await conn.query("UPDATE partner_reports SET status='Resolved', resolution=?, resolved_by=?, resolved_at=?, updated_at=? WHERE match_id=? AND status='Open'", ['Match ended: ' + reason, staff.name, t, t, mt.id]);
      return { mt, d, back };
    });
    const [pa, pb] = await Promise.all([profileOf(res.mt.customerA), profileOf(res.mt.customerB)]);
    const nameOf = cid => ((cid === res.mt.customerA ? pa : pb) || {}).firstName || 'your partner';
    await log(staff, 'ended partner match', res.mt.id, `${nameOf(res.mt.customerA)} + ${nameOf(res.mt.customerB)} · ${reason} · check their room`);
    for (const x of res.back) {
      if (!x.b) continue;
      const by = await paidByOthers(x.b);
      for (const p of by) await addNote(x.b.id, `Trip Partner match ended by ${staff.name}. ${inr(p.amount)} of this booking was paid by partner booking ${p.booking} (pay for both) — settle it with that traveller as per the Trip Partner terms.`, staff.name);
      if (x.b.cancelled) continue;
      const other = x.pool.customer === res.mt.customerA ? res.mt.customerB : res.mt.customerA;
      await notifyCustomer(x.pool.customer, 'partner_match_ended', { ref: x.b.id, name: nameOf(other), trip: res.d ? res.d.pkgTitle : x.b.pkgTitle, date: res.d ? res.d.date : x.b.date, reason, open: x.open, link: pagePath(x.b.id) });
    }
    return { ok: true };
  },

  async idDocument(staff, id) {
    const p = await repos.partner_profiles.get(id); if (!p || !p.idFile) throw notFound('No ID document.');
    await log(staff, 'viewed partner ID document', id, p.firstName);
    return FileStorage.pathOf('partners', p.id, p.idFile);
  },
  async staffPhoto(id) {
    const p = await repos.partner_profiles.get(id); if (!p || !p.photo) throw notFound();
    return FileStorage.pathOf('partners', p.id, p.photo);
  },

  /* staff remove a booking from the pool (not a matched one: a match is final) */
  async removeFromPool(staff, poolId, reason) {
    const expired = await transaction(async conn => {
      const pl = await repos.partner_pool.get(poolId, conn, { lock: true }); if (!pl) throw notFound();
      if (pl.status !== 'Open') throw badRequest(pl.status === 'Matched' ? 'This traveller is matched — a match is final. Cancel the booking if needed.' : 'This booking is not open in the pool.');
      await repos.partner_pool.update(pl.id, { status: 'Removed', note: S(reason, 300) || 'Removed by staff' }, conn);
      return expireRequestsOf(conn, [pl.id], 'The traveller is not in the partner pool any more.');
    });
    await log(staff, 'removed from partner pool', poolId, S(reason, 200));
    await tellExpired(expired, 'A traveller is not available any more.');
    return { ok: true };
  },

  async adminChat(staff, matchId) {
    const m = await repos.tp_matches.get(matchId); if (!m) throw notFound();
    const [rows] = await getPool().query('SELECT ch.id, ch.msg_key, ch.text, ch.created_at AS at, p.first_name AS name FROM partner_chat ch LEFT JOIN partner_profiles p ON p.customer_id = ch.from_customer WHERE ch.match_id=? ORDER BY ch.id', [m.id]);
    const s = await settings();
    return rows.map(r => { const it = P.chatItem(s.messages, r.msg_key); return { id: Number(r.id), name: r.name, at: dbToIso(r.at), text: it && it.re ? `${r.text}  (answer to: ${it.re.text})` : r.text }; });
  },
};

module.exports = TripPartnerService;
