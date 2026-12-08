/* =====================================================================
   Trip operations (PRD 9–10): room allotment, check-in, the Trip Captain's view.

   Travellers ("seats"): every adult / child of a live booking on the departure, key "<booking>#<index>".
     Details (name, gender, age) come from the booking's check-in (b.travellers), else the lead name / traveller
     names and, for Trip Partner bookings, the partner profile's gender.
   Rooms: rows of `rooms` (departure, type, members [{ b, i }], status Approved / Proposed).
     Rules — a group booking gets the rooms it chose (b.roomSplit); a matched Trip Partner pair stays together;
     rooms the company fills are same gender (an admin may override for odd cases); nobody is alone in a room
     unless they booked solo or an admin / Trip Manager approved it (a captain proposes, the admin decides).
   Check-in: opens when the booking is fully paid. The traveller checks in from My Trips (self), or the captain /
     staff does it at onboarding. An invitation goes out once the booking is fully paid (hourly run).
   Access: admin / ops everything; Trip Manager — departures of their packages; Trip Captain — departures where
     they are the captain (sees ID documents only with the seeIds permission).
   Trip day: the day before departure every booking gets a reminder (pickup point, Trip Captain, what to carry —
     the departure's own list or a general one). From that day the captain marks each traveller Present or No-show
     (departure.attendance); staff see every no-show in one list.
   ===================================================================== */
const { getPool, transaction } = require('../db/pool');
const { repos } = require('../repositories/RecordRepository');
const { S, N, now, uid, inr, digits10 } = require('../utils/common');
const { badRequest, notFound, forbidden } = require('../utils/errors');
const { can, inScope } = require('./policy');
const R = require('../content/departureRules');
const { CAP, ROOM_TYPES, splitLabel } = require('../content/rooms');
const Activity = require('./ActivityService');
const Notify = require('./NotifyService');
const { paidOf } = require('./BookingService');
const logger = require('../utils/logger');

const GENDERS = ['M', 'F', 'O'];
const GENDER_OF = { male: 'M', female: 'F', other: 'O', m: 'M', f: 'F', o: 'O' };
const gender = v => GENDER_OF[String(v || '').toLowerCase()] || (GENDERS.includes(v) ? v : '');
const key = (b, i) => `${b}#${i}`;
const parseKey = k => { const m = /^([A-Z0-9]{4,16})#(\d{1,2})$/.exec(String(k || '')); return m ? { b: m[1], i: +m[2] } : null; };
const isFullyPaid = b => +b.total > 0 && paidOf(b) >= +b.total;
const payState = b => { const p = paidOf(b); return p >= +b.total && +b.total > 0 ? 'Paid' : p >= (+b.adv || 0) && p > 0 ? 'Advance' : p > 0 ? 'Part' : 'Unpaid'; };
const owns = (c, b) => !!(c && b) && ((c.phone && digits10(b.phone) === digits10(c.phone)) || (c.email && String(b.email || '').toLowerCase() === String(c.email).toLowerCase()));
const roomOf = (rooms, k) => rooms.find(r => r.status !== 'Rejected' && r.members.some(m => key(m.b, m.i) === k));

/* ---------- access ---------- */
const isCaptain = s => s && s.role === 'captain';
function mayOpen(staff, dep) {
  if (!dep) throw notFound('Trip not found.');
  if (isCaptain(staff)) { if (dep.captain !== staff.id) throw forbidden('This is not your trip.'); return; }
  if (!can(staff, 'rooms', 'r') || !inScope(staff, dep.pkg)) throw forbidden('This trip is not assigned to you.');
}
const mayEditRooms = staff => !isCaptain(staff) && can(staff, 'rooms', 'w');
const mayDecide = staff => ['admin', 'ops', 'manager'].includes(staff.role);
const seesIds = staff => ['admin', 'ops'].includes(staff.role) || (isCaptain(staff) && !!staff.seeIds);

/* ---------- data of one departure ---------- */
async function bookingsOf(depId, conn = getPool()) {
  const [rows] = await conn.query('SELECT id FROM bookings WHERE departure_id=? AND cancelled=0 ORDER BY created_at', [depId]);
  const out = [];
  for (const { id } of rows) { const b = await repos.bookings.get(id, conn); if (b) out.push(b); }
  return out;
}
async function roomsOf(depId, conn = getPool(), lock = false) {
  const [rows] = await conn.query(`SELECT * FROM rooms WHERE departure_id=? AND status<>'Rejected' ORDER BY created_at, id${lock ? ' FOR UPDATE' : ''}`, [depId]);
  return rows.map(r => repos.rooms.toRecord(r, {}));
}
/* matched Trip Partner pairs on the departure: booking id → partner's booking id (+ the profiles, for gender / ID) */
async function partnersOf(depId, conn = getPool()) {
  const [pools] = await conn.query('SELECT id, booking_id, customer_id, status FROM partner_pool WHERE departure_id=?', [depId]);
  const [ms] = await conn.query('SELECT pool_a, pool_b FROM trip_partner_matches WHERE departure_id=?', [depId]);
  const byPool = Object.fromEntries(pools.map(p => [p.id, p])), pair = {}, profile = {};
  for (const m of ms) { const a = byPool[m.pool_a], b = byPool[m.pool_b]; if (a && b) { pair[a.booking_id] = b.booking_id; pair[b.booking_id] = a.booking_id; } }
  for (const p of pools) { const pr = await repos.partner_profiles.findBy('customer', p.customer_id, conn); if (pr) profile[p.booking_id] = pr; }
  return { pair, profile };
}

/* every traveller of the departure, with what the allotment and the captain need */
function seatsOf(bookings, partners) {
  const out = [];
  for (const b of bookings) {
    const n = Math.max(1, (+b.ad || 0) + (+b.ch || 0)), tr = Array.isArray(b.travellers) ? b.travellers : [];
    const names = String(b.names || '').split(/\n|,/).map(x => x.trim()).filter(Boolean);
    const prof = partners.profile[b.id];
    for (let i = 0; i < n; i++) {
      const t = tr[i] || {};
      out.push({
        key: key(b.id, i), b: b.id, i, lead: i === 0,
        name: t.name || (i === 0 ? b.name : names[i - 1] || `Traveller ${i + 1} of ${b.name}`),
        gender: gender(t.gender) || (i === 0 && prof ? gender(prof.gender) : ''), age: +t.age || (i === 0 && prof ? +prof.age || 0 : 0),
        sharing: b.sharing || 'double', split: b.roomSplit || null, group: n, partnerOf: i === 0 && partners.pair[b.id] ? key(partners.pair[b.id], 0) : '',
        profile: i === 0 && prof ? prof.id : '', idDoc: i === 0 && prof && prof.idFile ? prof.id : '',
      });
    }
  }
  return out;
}

/* warnings shown on the allotment screen */
function roomFlags(room, seats) {
  const ms = room.members.map(m => seats.find(s => s.key === key(m.b, m.i))).filter(Boolean), flags = [];
  const gs = [...new Set(ms.map(s => s.gender).filter(Boolean))], sameBooking = new Set(ms.map(s => s.b)).size === 1;
  const pairOnly = ms.length === 2 && ms[0].partnerOf === ms[1].key;
  if (gs.length > 1 && !sameBooking && !pairOnly) flags.push('Mixed gender');
  if (ms.some(s => !s.gender) && !sameBooking && !pairOnly) flags.push('Gender unknown');
  if (ms.length === 1 && CAP[room.type] > 1 && ms[0].sharing !== 'solo' && !room.aloneOk) flags.push('Alone — needs approval');
  if (ms.length < CAP[room.type] && ms.length > 1) flags.push(`${CAP[room.type] - ms.length} bed${CAP[room.type] - ms.length > 1 ? 's' : ''} free`);
  for (const s of ms) if (s.partnerOf && !ms.some(x => x.key === s.partnerOf)) flags.push(`${s.name}'s partner is in another room`);
  return flags;
}

/* checks for a room before it is saved (throws) */
function checkRoom(room, seats, rooms, staff, opts = {}) {
  if (!CAP[room.type]) throw badRequest('Choose the room type.');
  const keys = room.members.map(m => key(m.b, m.i));
  if (!keys.length) throw badRequest('Add at least one traveller to the room.');
  if (new Set(keys).size !== keys.length) throw badRequest('A traveller is listed twice.');
  if (keys.length > CAP[room.type]) throw badRequest(`A ${room.type} room holds ${CAP[room.type]}.`);
  const ms = keys.map(k => seats.find(s => s.key === k));
  if (ms.some(x => !x)) throw badRequest('A traveller is not on this trip (booking cancelled?). Reload the page.');
  for (const k of keys) { const other = rooms.find(r => r.id !== room.id && r.members.some(m => key(m.b, m.i) === k)); if (other) throw badRequest(`${ms[keys.indexOf(k)].name} is already in ${other.label || 'another room'}${other.status === 'Proposed' ? ' (a proposal)' : ''}.`); }
  /* a matched pair stays together */
  for (const s of ms) if (s.partnerOf && !keys.includes(s.partnerOf) && !(opts.force && staff.role === 'admin')) {
    const p = seats.find(x => x.key === s.partnerOf);
    throw badRequest(`${s.name} is matched with ${p ? p.name : 'a partner'} — put them in the same room.`);
  }
  /* rooms the company fills are same gender */
  const gs = [...new Set(ms.map(s => s.gender).filter(Boolean))], sameBooking = new Set(ms.map(s => s.b)).size === 1;
  const pairOnly = ms.length === 2 && ms[0].partnerOf === ms[1].key;
  if (gs.length > 1 && !sameBooking && !pairOnly && !(opts.force && staff.role === 'admin')) throw badRequest('Rooms the company assigns are same gender. An admin can override this for an odd case (tick “Admin decision”).');
}

/* what to carry: the departure's own list (one item per line) or a general one */
const DEFAULT_PACKING = ['Original government photo ID for every traveller', 'Your booking ID and the Trip Captain’s number saved on your phone',
  'Comfortable clothes, walking shoes and a warm layer', 'Personal medicines and a small first-aid kit', 'Power bank, chargers and a refillable water bottle',
  'Sunscreen, sunglasses and toiletries'];
const packingOf = d => { const own = String((d && d.packing) || '').split(/\r?\n/).map(x => x.replace(/^[-•*\s]+/, '').trim()).filter(Boolean); return own.length ? own : DEFAULT_PACKING; };
const hourIST = () => +new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }) % 24;
const attendanceOpen = d => !!d.date && R.todayIST() >= R.addDays(d.date, -1);

const roomLabel = (type, rooms) => `${type[0].toUpperCase() + type.slice(1)} ${rooms.filter(r => r.type === type).length + 1}`;
const tripName = d => `${d.pkgTitle || d.pkg} · ${d.date}`;

const OpsService = {
  /* trips the staff member works on (captain: their own; manager: their packages) */
  async trips(staff, { past = false } = {}) {
    const from = R.addDays(R.todayIST(), past ? -365 : -3);
    const [rows] = await getPool().query("SELECT id FROM departures WHERE status<>'Cancelled' AND COALESCE(end_date, departure_date) >= ? ORDER BY departure_date", [from]);
    const out = [];
    for (const { id } of rows) {
      const d = await repos.departures.get(id); if (!d) continue;
      if (isCaptain(staff) ? d.captain !== staff.id : !(can(staff, 'rooms', 'r') && inScope(staff, d.pkg))) continue;
      const [bs] = await getPool().query('SELECT id FROM bookings WHERE departure_id=? AND cancelled=0', [id]);
      if (!bs.length && isCaptain(staff)) { out.push({ ...pick(d), travellers: 0, paid: 0, checkedIn: 0, placed: 0, proposals: 0 }); continue; }
      const books = []; for (const { id: bid } of bs) books.push(await repos.bookings.get(bid));
      const rooms = await roomsOf(id), seats = books.reduce((a, b) => a + Math.max(1, (+b.ad || 0) + (+b.ch || 0)), 0);
      out.push({
        ...pick(d), travellers: seats, bookings: books.length,
        paid: books.filter(isFullyPaid).reduce((a, b) => a + Math.max(1, (+b.ad || 0) + (+b.ch || 0)), 0),
        checkedIn: books.filter(b => b.checkin).reduce((a, b) => a + Math.max(1, (+b.ad || 0) + (+b.ch || 0)), 0),
        placed: rooms.filter(r => r.status === 'Approved').reduce((a, r) => a + r.members.length, 0),
        proposals: rooms.filter(r => r.status === 'Proposed').length,
      });
    }
    return out;
  },

  /* the allotment / captain screen of one departure */
  async trip(staff, depId) {
    const d = await repos.departures.get(S(depId, 32)); mayOpen(staff, d);
    const books = await bookingsOf(d.id), partners = await partnersOf(d.id), seats = seatsOf(books, partners), rooms = await roomsOf(d.id);
    const ids = seesIds(staff), byId = Object.fromEntries(books.map(b => [b.id, b]));
    const captain = d.captain ? await repos.staff.get(d.captain) : null, att = d.attendance || {};
    const travellers = seats.map(s => {
      const b = byId[s.b], r = roomOf(rooms, s.key);
      return {
        ...s, att: (att[s.key] || {}).s || '', idDoc: ids ? s.idDoc : '', phone: s.lead ? b.phone : '', email: s.lead && !isCaptain(staff) ? b.email : '',
        pay: payState(b), balance: Math.max(0, (+b.total || 0) - paidOf(b)), checkin: b.checkin || null, emergency: b.emergency || null,
        room: r ? { id: r.id, label: r.label, status: r.status } : null, splitLabel: b.roomSplit ? splitLabel(b.roomSplit) : '',
      };
    });
    return {
      trip: { ...pick(d), captainName: captain ? captain.name : (d.captain && !captain ? d.captain : ''), captainPhone: captain ? captain.phone || '' : '', note: d.note || '', pickup: d.pickup || '', packing: packingOf(d) },
      can: { edit: mayEditRooms(staff), decide: mayDecide(staff), propose: isCaptain(staff) || mayEditRooms(staff), checkin: true, ids, attendance: attendanceOpen(d) },
      travellers,
      rooms: rooms.map(r => ({ ...r, cap: CAP[r.type], flags: r.status === 'Approved' ? roomFlags(r, seats) : [], members: r.members.map(m => ({ ...m, key: key(m.b, m.i), name: (seats.find(s => s.key === key(m.b, m.i)) || {}).name || '(left the trip)' })) })),
      unplaced: travellers.filter(t => !t.room).length,
    };
  },

  /* create or change a room (admin / ops / Trip Manager) */
  async saveRoom(staff, depId, x) {
    if (!mayEditRooms(staff)) throw forbidden('Only admin, operations or the Trip Manager can change rooms.');
    const d = await repos.departures.get(S(depId, 32)); mayOpen(staff, d);
    const room = await transaction(async conn => {
      const rooms = await roomsOf(d.id, conn, true), seats = seatsOf(await bookingsOf(d.id, conn), await partnersOf(d.id, conn));
      const cur = x.id ? rooms.find(r => r.id === x.id) : null; if (x.id && !cur) throw notFound('Room not found.');
      const type = ROOM_TYPES.includes(x.type) ? x.type : cur ? cur.type : 'double';
      const members = (Array.isArray(x.members) ? x.members : []).map(parseKey).filter(Boolean);
      const r = { id: cur ? cur.id : 'RM' + uid().slice(0, 8), type, members, label: S(x.label, 60) || (cur && cur.type === type ? cur.label : roomLabel(type, rooms.filter(z => !cur || z.id !== cur.id))), note: S(x.note, 300) };
      checkRoom(r, seats, rooms, staff, { force: !!x.force });
      const alone = members.length === 1 && CAP[type] > 1 && (seats.find(s => s.key === key(members[0].b, members[0].i)) || {}).sharing !== 'solo';
      const aloneOk = alone ? (cur && cur.aloneOk) || !!x.aloneOk : false;
      const data = { dep: d.id, type, label: r.label, members, status: 'Approved', note: r.note, aloneOk, ...(x.force && staff.role === 'admin' ? { adminDecision: true } : {}) };
      return cur ? repos.rooms.update(cur.id, data, conn) : repos.rooms.create({ ...data, proposedBy: '' }, r.id, conn);
    });
    await Activity.log(staff, x.id ? 'updated room' : 'created room', 'rooms', room.id, `${tripName(d)} · ${room.label} · ${room.members.length}/${CAP[room.type]}`);
    return room;
  },

  async removeRoom(staff, roomId) {
    if (!mayEditRooms(staff)) throw forbidden();
    const r = await repos.rooms.get(S(roomId, 32)); if (!r) throw notFound('Room not found.');
    const d = await repos.departures.get(r.dep); mayOpen(staff, d);
    await repos.rooms.remove(r.id);
    await Activity.log(staff, 'deleted room', 'rooms', r.id, `${tripName(d)} · ${r.label}`);
    return { ok: true };
  },

  /* fill the rooms for everyone not placed yet, following the rules; what cannot be decided stays unplaced */
  async autoAllot(staff, depId) {
    if (!mayEditRooms(staff)) throw forbidden();
    const d = await repos.departures.get(S(depId, 32)); mayOpen(staff, d);
    const res = await transaction(async conn => {
      const rooms = await roomsOf(d.id, conn, true), seats = seatsOf(await bookingsOf(d.id, conn), await partnersOf(d.id, conn));
      const free = seats.filter(s => !roomOf(rooms, s.key)), made = [], left = [];
      const add = async (type, ms, note) => {
        const r = await repos.rooms.create({ dep: d.id, type, label: roomLabel(type, [...rooms, ...made]), members: ms.map(s => ({ b: s.b, i: s.i })), status: 'Approved', note, proposedBy: '', aloneOk: false }, 'RM' + uid().slice(0, 8), conn);
        made.push(r); for (const s of ms) free.splice(free.indexOf(s), 1);
      };
      /* 1. group bookings: the rooms they chose, else rooms of their sharing type */
      for (const bId of [...new Set(free.filter(s => s.group > 1).map(s => s.b))]) {
        const mine = free.filter(s => s.b === bId); if (mine.length < 2) continue;
        const plan = mine[0].split ? mine[0].split.flatMap(r => Array(r.n).fill(r.type)) : Array(Math.floor(mine.length / CAP[mine[0].sharing] || 0)).fill(mine[0].sharing);
        for (const type of plan) { const ms = free.filter(s => s.b === bId).slice(0, CAP[type]); if (ms.length) await add(type, ms, 'Group booking'); }
      }
      /* 2. matched Trip Partner pairs: one double room */
      for (const s of free.slice()) {
        if (!free.includes(s) || !s.partnerOf) continue;
        const p = free.find(x => x.key === s.partnerOf); if (p) await add('double', [s, p], 'Trip Partner match');
      }
      /* 3. solo rooms */
      for (const s of free.filter(x => x.sharing === 'solo')) await add('solo', [s], 'Booked solo');
      /* 4. the rest: same gender, by the sharing type they paid for */
      for (const type of ['double', 'triple', 'quad']) {
        for (const g of GENDERS) {
          const pool = free.filter(s => s.sharing === type && s.gender === g && !s.partnerOf);
          while (pool.length >= CAP[type]) await add(type, pool.splice(0, CAP[type]), 'Auto · same gender');
          if (pool.length > 1) await add(type, pool.splice(0, pool.length), 'Auto · same gender, beds free');
        }
      }
      for (const s of free) left.push({ key: s.key, name: s.name, why: !s.gender ? 'Gender unknown — ask at check-in' : s.partnerOf ? 'Partner not on this trip' : `No other ${s.gender === 'F' ? 'woman' : s.gender === 'M' ? 'man' : 'traveller'} free for a ${s.sharing} room — captain proposes, admin decides` });
      return { created: made.length, left };
    });
    await Activity.log(staff, 'auto room allotment', 'rooms', d.id, `${tripName(d)} · ${res.created} room(s), ${res.left.length} left to decide`);
    return res;
  },

  /* Trip Captain (or staff) proposes an option for a traveller left alone: a room alone, or moving into a bigger room */
  async propose(staff, depId, x) {
    const d = await repos.departures.get(S(depId, 32)); mayOpen(staff, d);
    const k = parseKey(x.seat); if (!k) throw badRequest('Choose the traveller.');
    const option = x.option === 'move' ? 'move' : 'alone', note = S(x.note, 300);
    const out = await transaction(async conn => {
      const rooms = await roomsOf(d.id, conn, true), seats = seatsOf(await bookingsOf(d.id, conn), await partnersOf(d.id, conn));
      const s = seats.find(z => z.key === key(k.b, k.i)); if (!s) throw badRequest('This traveller is not on the trip.');
      if (roomOf(rooms, s.key)) throw badRequest(`${s.name} already has a room or a proposal.`);
      let target = null, type = 'double', what;
      if (option === 'move') {
        type = ['triple', 'quad'].includes(x.type) ? x.type : 'triple';
        target = x.room ? rooms.find(r => r.id === x.room && r.status === 'Approved') : null;
        if (x.room && !target) throw badRequest('Room not found.');
        if (target) { if (target.members.length >= CAP[target.type]) throw badRequest(`${target.label} is full.`); type = target.type; }
        what = `${s.name}: move to ${target ? target.label : 'a ' + type + ' room'}${x.refund ? ', refund the price difference' : ', no refund'}`;
      } else what = `${s.name}: double room alone`;
      const r = await repos.rooms.create({ dep: d.id, type, label: 'Proposal', members: [{ b: s.b, i: s.i }], status: 'Proposed', note, proposedBy: staff.name, kind: option, target: target ? target.id : '', refund: !!x.refund, what }, 'RM' + uid().slice(0, 8), conn);
      return { r, what };
    });
    await Activity.log(staff, 'room proposal', 'rooms', out.r.id, `${tripName(d)} · ${out.what}`);
    await Notify.send('room_proposal', { trip: d.pkgTitle || d.pkg, date: d.date, by: staff.name, what: out.what, note }, { ref: d.id });
    return out.r;
  },

  /* admin / ops / Trip Manager approve or reject a proposal */
  async decide(staff, roomId, x) {
    if (!mayDecide(staff)) throw forbidden('Only admin, operations or the Trip Manager can decide.');
    const p0 = await repos.rooms.get(S(roomId, 32)); if (!p0 || p0.status !== 'Proposed') throw notFound('Proposal not found.');
    const d = await repos.departures.get(p0.dep); mayOpen(staff, d);
    const approve = !!x.approve, reason = S(x.reason, 200);
    await transaction(async conn => {
      const p = await repos.rooms.get(p0.id, conn, { lock: true }); if (!p || p.status !== 'Proposed') throw badRequest('Already decided.');
      if (!approve) { await repos.rooms.update(p.id, { status: 'Rejected', decision: reason || 'Rejected', decidedBy: staff.name }, conn); return; }
      const rooms = await roomsOf(d.id, conn, true), seats = seatsOf(await bookingsOf(d.id, conn), await partnersOf(d.id, conn));
      if (p.kind === 'move' && p.target) {
        const t = rooms.find(r => r.id === p.target); if (!t) throw badRequest('The target room no longer exists.');
        const next = { ...t, members: [...t.members, ...p.members] };
        checkRoom(next, seats, rooms.filter(r => r.id !== p.id), staff, { force: !!x.force });
        await repos.rooms.update(t.id, { members: next.members }, conn);
        await repos.rooms.update(p.id, { status: 'Rejected', decision: 'Approved — moved into ' + t.label, decidedBy: staff.name }, conn);
      } else {
        const label = roomLabel(p.type, rooms.filter(r => r.status === 'Approved'));
        await repos.rooms.update(p.id, { status: 'Approved', label, aloneOk: true, decidedBy: staff.name }, conn);
      }
      /* a move to a bigger room with a refund of the price difference: note on the booking for the accounts team */
      if (p.kind === 'move' && p.refund) {
        const m = p.members[0], b = await repos.bookings.get(m.b, conn, { lock: true });
        if (b) await repos.bookings.update(b.id, { staffNotes: [...(b.staffNotes || []), { at: now(), by: staff.name, text: `Room: moved to a ${p.type} room — refund the price difference (approved proposal by ${p.proposedBy}).` }] }, conn);
      }
    });
    await Activity.log(staff, approve ? 'approved room proposal' : 'rejected room proposal', 'rooms', p0.id, `${tripName(d)} · ${p0.what || ''}${reason ? ' · ' + reason : ''}`);
    return { ok: true };
  },

  /* ---------- check-in ---------- */
  /* the form: travellers' details (prefilled) + emergency contact; room type once allotted (roommates are met at joining) */
  async checkinInfo(c, ref) {
    const b = await repos.bookings.get(S(ref, 16).toUpperCase());
    if (!b || !owns(c, b)) throw notFound('Booking not found in your account.');
    const partners = b.dep ? await partnersOf(b.dep) : { pair: {}, profile: {} };
    const seats = seatsOf([b], partners), prof = partners.profile[b.id];
    const rooms = b.dep ? await roomsOf(b.dep) : [], mine = [...new Set(seats.map(s => roomOf(rooms, s.key)).filter(r => r && r.status === 'Approved'))];
    return {
      ref: b.id, pkgTitle: b.pkgTitle, date: b.date, open: isFullyPaid(b) && !b.cancelled, cancelled: !!b.cancelled,
      balance: Math.max(0, (+b.total || 0) - paidOf(b)), checkin: b.checkin ? { at: b.checkin.at, mode: b.checkin.mode } : null,
      travellers: seats.map(s => ({ name: s.name.startsWith('Traveller ') ? '' : s.name, gender: s.gender, age: s.age || '' })),
      emergency: b.emergency || (prof && prof.emergencyName ? { name: prof.emergencyName, phone: prof.emergencyPhone } : { name: '', phone: '' }),
      rooms: mine.map(r => ({ type: r.type, label: r.label })),
    };
  },

  /* self check-in (customer) or captain / staff check-in at onboarding */
  async checkin(actor, ref, x, { staff = false } = {}) {
    const res = await transaction(async conn => {
      const b = await repos.bookings.get(S(ref, 16).toUpperCase(), conn, { lock: true });
      if (staff) { if (!b) throw notFound('Booking not found.'); const d = await repos.departures.get(b.dep, conn); mayOpen(actor, d); }
      else if (!b || !owns(actor, b)) throw notFound('Booking not found in your account.');
      if (b.cancelled) throw badRequest('This booking is cancelled.');
      if (!b.dep) throw badRequest('Check-in is for group departures.');
      if (!isFullyPaid(b)) throw badRequest(`Check-in opens once the booking is fully paid (balance ${inr((+b.total || 0) - paidOf(b))}).`);
      const n = Math.max(1, (+b.ad || 0) + (+b.ch || 0)), src = Array.isArray(x.travellers) ? x.travellers : [];
      const travellers = [];
      for (let i = 0; i < n; i++) {
        const t = src[i] || {}, name = S(t.name, 80), g = gender(t.gender), age = N(t.age, 0, 120);
        if (!name) throw badRequest(`Enter the full name of traveller ${i + 1}.`);
        if (!g) throw badRequest(`Choose the gender of ${name}.`);
        if (!(age >= 1)) throw badRequest(`Enter the age of ${name}.`);
        travellers.push({ name, gender: g, age });
      }
      const e = x.emergency || {}, emergency = { name: S(e.name, 80), phone: S(e.phone, 20) };
      if (!emergency.name || digits10(emergency.phone).length !== 10) throw badRequest('Add an emergency contact with a 10-digit mobile number.');
      if (digits10(emergency.phone) === digits10(b.phone) && !staff) throw badRequest('The emergency contact should be someone who is not travelling.');
      const mode = staff ? (isCaptain(actor) ? 'captain' : 'staff') : 'self';
      const checkin = { at: now(), mode, by: staff ? actor.name : 'Traveller' };
      const d = await repos.bookings.update(b.id, { travellers, emergency, checkin, names: travellers.slice(1).map(t => t.name).join('\n'), staffNotes: [...(b.staffNotes || []), { at: checkin.at, by: checkin.by, text: `Checked in (${mode})` }] }, conn);
      return d;
    });
    await Activity.log(staff ? actor : null, 'checked in', 'bookings', res.id, res.checkin.mode);
    return { ok: true, checkin: { at: res.checkin.at, mode: res.checkin.mode } };
  },

  /* staff undo (wrong person checked in) */
  async undoCheckin(staff, ref) {
    const b = await repos.bookings.get(S(ref, 16).toUpperCase()); if (!b) throw notFound();
    const d = await repos.departures.get(b.dep); mayOpen(staff, d);
    if (isCaptain(staff) && !(b.checkin && b.checkin.mode === 'captain')) throw forbidden('Only the admin can undo a self check-in.');
    await repos.bookings.update(b.id, { checkin: null, staffNotes: [...(b.staffNotes || []), { at: now(), by: staff.name, text: 'Check-in undone' }] });
    await Activity.log(staff, 'undid check-in', 'bookings', b.id);
    return { ok: true };
  },

  /* hourly: fully paid, upcoming, not checked in and not invited yet → "Check in for your trip" */
  async inviteCheckins() {
    const today = R.todayIST();
    const [rows] = await getPool().query(`SELECT b.id FROM bookings b WHERE b.cancelled=0 AND b.departure_id<>'' AND b.departure_date >= ? AND b.total > 0
      AND b.total <= (SELECT COALESCE(SUM(p.amount),0) FROM booking_payments p WHERE p.booking_id=b.id)`, [today]);
    let n = 0;
    for (const { id } of rows) {
      try {
        const b = await repos.bookings.get(id);
        if (!b || b.checkin || b.checkinInvitedAt) continue;
        await repos.bookings.update(b.id, { checkinInvitedAt: now() });
        await Notify.send('checkin_open', b, { email: b.email, phone: b.phone, ref: b.id });
        n++;
      } catch (e) { logger.warn('check-in invite', { id, error: e.message }); }
    }
    return n;
  },

  /* ---------- trip day ---------- */
  /* captain / staff: Present (P), No-show (N) or clear ('') for one traveller, from the day before departure */
  async attendance(staff, depId, x) {
    const d0 = await repos.departures.get(S(depId, 32)); mayOpen(staff, d0);
    const k = S(x.key, 24), st = ['P', 'N', ''].includes(x.status) ? x.status : null;
    if (!parseKey(k) || st === null) throw badRequest('Choose present or no-show.');
    if (!attendanceOpen(d0)) throw badRequest('Attendance opens the day before departure.');
    const s = await transaction(async conn => {
      const d = await repos.departures.get(d0.id, conn, { lock: true });
      const seat = seatsOf(await bookingsOf(d.id, conn), await partnersOf(d.id, conn)).find(y => y.key === k);
      if (!seat) throw badRequest('This traveller is not on this trip (booking cancelled?). Reload the page.');
      const attendance = { ...(d.attendance || {}) };
      if (st) attendance[k] = { s: st, at: now(), by: staff.name }; else delete attendance[k];
      await repos.departures.update(d.id, { attendance }, conn);
      return seat;
    });
    await Activity.log(staff, st === 'N' ? 'marked no-show' : st === 'P' ? 'marked present' : 'cleared attendance', 'bookings', s.b, `${s.name} · ${tripName(d0)}`);
    return { ok: true };
  },

  /* every no-show of the last year on trips this staff member can open */
  async noShows(staff) {
    const [rows] = await getPool().query("SELECT id FROM departures WHERE departure_date >= ? AND JSON_SEARCH(extra, 'one', 'N', NULL, '$.attendance.*.s') IS NOT NULL ORDER BY departure_date DESC", [R.addDays(R.todayIST(), -365)]);
    const out = [];
    for (const { id } of rows) {
      const d = await repos.departures.get(id); if (!d) continue;
      if (isCaptain(staff) ? d.captain !== staff.id : !(can(staff, 'rooms', 'r') && inScope(staff, d.pkg))) continue;
      const books = await bookingsOf(d.id), seats = seatsOf(books, await partnersOf(d.id)), byId = Object.fromEntries(books.map(b => [b.id, b]));
      for (const [k, a] of Object.entries(d.attendance || {})) {
        if (!a || a.s !== 'N') continue;
        const s = seats.find(x => x.key === k), b = byId[k.split('#')[0]];
        out.push({ dep: d.id, pkgTitle: d.pkgTitle, date: d.date, key: k, b: k.split('#')[0], name: s ? s.name : '(left the trip)', lead: s ? s.lead : false,
          phone: b ? b.phone : '', pay: b ? payState(b) : '', partner: !!(s && s.partnerOf), by: a.by, at: a.at });
      }
    }
    return out;
  },

  /* hourly (from 8 am IST): bookings that leave tomorrow → one reminder with pickup, captain and what to carry */
  async tripReminders({ any = false } = {}) {
    if (!any && hourIST() < 8) return 0;
    const [rows] = await getPool().query("SELECT id FROM bookings WHERE cancelled=0 AND departure_id<>'' AND departure_date=?", [R.addDays(R.todayIST(), 1)]);
    const deps = new Map(); let n = 0;
    for (const { id } of rows) {
      try {
        const b = await repos.bookings.get(id); if (!b || b.tripReminderAt || !(paidOf(b) > 0)) continue;
        if (!deps.has(b.dep)) {
          const d = await repos.departures.get(b.dep), cap = d && d.captain ? await repos.staff.get(d.captain) : null;
          deps.set(b.dep, { d, cap, partners: d ? await partnersOf(d.id) : { pair: {}, profile: {} } });
        }
        const { d, cap, partners } = deps.get(b.dep); if (!d || d.status === 'Cancelled') continue;
        const pb = partners.pair[b.id], pp = pb ? partners.profile[pb] : null;
        await repos.bookings.update(b.id, { tripReminderAt: now() });
        await Notify.send('trip_reminder', { b: { ...b, end: d.end || '' }, pickup: d.pickup || '', captain: cap ? cap.name : '', captainPhone: cap ? cap.phone || '' : '', partner: pp ? pp.firstName : '',
          packing: packingOf(d), balance: Math.max(0, (+b.total || 0) - paidOf(b)), checkedIn: !!b.checkin }, { email: b.email, phone: b.phone, ref: b.id });
        await Activity.log(null, 'trip reminder sent', 'bookings', b.id, tripName(d));
        n++;
      } catch (e) { logger.warn('trip reminder', { id, error: e.message }); }
    }
    return n;
  },

  /* ID document of a Trip Partner traveller (admin / ops, or the trip's captain with the permission) */
  async idDocument(staff, depId, profileId) {
    if (!seesIds(staff)) throw forbidden('You do not have permission to see ID documents.');
    const d = await repos.departures.get(S(depId, 32)); mayOpen(staff, d);
    const p = await repos.partner_profiles.get(S(profileId, 32)); if (!p || !p.idFile) throw notFound('No ID document.');
    const [[on]] = await getPool().query('SELECT 1 AS x FROM partner_pool WHERE departure_id=? AND customer_id=? LIMIT 1', [d.id, p.customer]);
    if (!on) throw forbidden('This traveller is not on this trip.');
    await Activity.log(staff, 'viewed ID document', 'partners', p.id, `${p.firstName} · ${tripName(d)}`);
    return require('./FileStorage').pathOf('partners', p.id, p.idFile);
  },
};

function pick(d) { return { id: d.id, pkg: d.pkg, pkgTitle: d.pkgTitle, date: d.date, end: d.end || '', seats: d.seats, status: d.status, captain: d.captain || '' }; }

OpsService.packingOf = packingOf;
module.exports = OpsService;
