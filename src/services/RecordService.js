/* Dashboard CRUD for operational collections (/api/:col) with per-collection business rules. */
const PSEO = require('../../admin/pseo-shared.js');
const { repos } = require('../repositories/RecordRepository');
const { COLS, ROLES, can, pkgScope, inScope } = require('./policy');
const { S, now, isDate } = require('../utils/common');
const { badRequest, forbidden, notFound } = require('../utils/errors');
const Activity = require('./ActivityService');
const AuthService = require('./AuthService');
const BookingService = require('./BookingService');
const Departures = require('./DepartureService');
const { addDays } = require('../content/departureRules');
const { transaction, getPool } = require('../db/pool');
const { changed, SITE_COLLECTIONS } = require('./events');
const Notify = require('./NotifyService');

const out = (col, d) => (col === 'staff' ? AuthService.publicStaff(d) : d);
const seatsOf = b => (+b.ad || 0) + (+b.ch || 0);

/* departure fields from the dashboard form → checked values (partial updates keep what is not sent) */
const DEP_STATUS = ['Open', 'Closed', 'Cancelled'], PARTNER_MODES = ['inherit', 'on', 'off'];
function normDeparture(b) {
  const x = { ...b };
  for (const k of ['date', 'end', 'cutoff']) if (k in x) { x[k] = S(x[k], 10); if (x[k] && !isDate(x[k])) throw badRequest('Dates must be in YYYY-MM-DD format.'); }
  if ('date' in x && !x.date) throw badRequest('Departure date is required.');
  if (x.end && x.date && x.end < x.date) throw badRequest('The trip cannot end before it starts.');
  if (x.cutoff && x.date && x.cutoff > x.date) throw badRequest('Booking must close on or before the departure date.');
  for (const k of ['pDouble', 'pSolo', 'pTriple', 'pQuad']) if (k in x) x[k] = x[k] === '' || x[k] == null || !(+x[k] > 0) ? null : Math.round(+x[k]);
  if ('status' in x && !DEP_STATUS.includes(x.status)) x.status = x.status === 'Sold out' ? 'Closed' : 'Open';
  if ('partner' in x && !PARTNER_MODES.includes(x.partner)) x.partner = 'inherit';
  if ('seats' in x && !(+x.seats >= 0)) throw badRequest('Seats must be 0 or more.');
  if ('pickup' in x) x.pickup = S(x.pickup, 300);
  if ('packing' in x) x.packing = String(x.packing || '').slice(0, 1500);
  delete x.attendance; /* only through Rooms & check-in */
  return x;
}

/* Staff create / edit a booking on a departure: the departure must have room for it (staff may book past the cut-off
   or on a closed departure, never beyond its seats). Runs inside the write transaction. */
async function departureBooking(conn, cur, next) {
  if (!next.dep || next.cancelled) return next;
  /* only a new departure, a restored booking or more travellers need free seats (a note or a stage change never fails) */
  const moved = !cur || cur.dep !== next.dep || cur.cancelled || seatsOf(next) > seatsOf(cur);
  if (!moved) {
    /* the date of a departure booking is the departure's date (change the departure to change it) */
    if (next.date !== cur.date) { const d = await repos.departures.get(next.dep, conn); if (d) return { ...next, date: d.date }; }
    return next;
  }
  const { dep, pkg } = await Departures.reserve(conn, next.dep, seatsOf(next), { exceptBooking: cur && cur.id, staff: true });
  return { ...next, pkg: dep.pkg, pkgTitle: pkg.title, date: dep.date, holdUntil: null };
}

/* redirect validation + normalisation */
const normRedirect = r => {
  r.from = '/' + S(r.from, 300).replace(/^https?:\/\/[^/]+/, '').replace(/^\/+/, '');
  r.to = S(r.to, 500); r.code = [301, 302].includes(+r.code) ? +r.code : 301;
  if (!/^(\/|https?:\/\/)/.test(r.to)) throw badRequest('Redirect target must start with / or https://');
  if (r.from.replace(/\/+$/, '') === r.to.replace(/\/+$/, '')) throw badRequest('A page cannot redirect to itself.');
  return r;
};

function guard(staff, col, op) {
  if (!COLS.includes(col)) throw forbidden();
  if (op === 'd') { if (['activity', 'settings'].includes(col) || !(staff.role === 'admin' || can(staff, col, 'd'))) throw forbidden('Only an admin can delete.'); return; }
  if (op === 'w' && col === 'activity') throw forbidden();
  /* the outbox is written by the system only (staff retry through its own endpoint); customers sign up themselves */
  if (op === 'w' && col === 'notifications') throw forbidden('Messages cannot be edited. Use Retry.');
  if (!can(staff, col, op)) throw forbidden();
}
const touched = col => { if (SITE_COLLECTIONS.has(col)) changed(col); };
/* Trip Manager: only bookings / departures of their packages */
const SCOPED = new Set(['bookings', 'departures']);
const scopeCheck = (staff, col, rec) => { if (rec && SCOPED.has(col) && !inScope(staff, rec.pkg)) throw forbidden('This trip is not assigned to you.'); };
/* staff fields: role must be known; package assignment (Trip Manager) and ID-document access (Trip Captain) */
function normStaff(b) {
  if ('role' in b && !ROLES.includes(b.role)) throw badRequest('Unknown role.');
  if ('pkgs' in b) b.pkgs = (Array.isArray(b.pkgs) ? b.pkgs : String(b.pkgs || '').split(',')).map(x => S(x, 80)).filter(Boolean).slice(0, 200);
  if ('seeIds' in b) b.seeIds = !!b.seeIds;
  return b;
}

const RecordService = {
  normRedirect,

  async list(staff, col, { limit } = {}) {
    guard(staff, col, 'r');
    let rows = await repos[col].list({ limit: col === 'activity' ? (+limit || 300) : col === 'notifications' ? (+limit || 500) : undefined });
    const sc = SCOPED.has(col) && pkgScope(staff); if (sc) rows = rows.filter(r => sc.has(r.pkg));
    if (col === 'departures') return Departures.withSeats(rows);
    return rows.map(r => out(col, r));
  },

  async get(staff, col, id) {
    guard(staff, col, 'r');
    const d = await repos[col].get(id); if (!d) throw notFound();
    scopeCheck(staff, col, d);
    if (col === 'departures') return (await Departures.withSeats([d]))[0];
    return out(col, d);
  },

  async create(staff, col, body) {
    guard(staff, col, 'w');
    if (col === 'customers') throw forbidden('Customers create their account by logging in on the website.');
    const b = { ...(body || {}) };
    if (col === 'staff') {
      if (!/^\S+@\S+\.\S+$/.test(b.email || '') || String(b.password || '').length < 8) throw badRequest('Valid email and a password of 8+ characters are required.');
      b.email = b.email.toLowerCase();
      if (await repos.staff.findBy('email', b.email)) throw badRequest('A staff member with this email exists.');
      b.pass = AuthService.hashPw(b.password); delete b.password; b.active = true;
      normStaff(b);
    }
    if (col === 'bookings' || col === 'departures') scopeCheck(staff, col, b);
    if (col === 'bookings' && b.dep && pkgScope(staff)) scopeCheck(staff, 'departures', await repos.departures.get(b.dep));
    if (col === 'coupons') { b.code = S(b.code, 30).toUpperCase(); if (!b.code) throw badRequest('Code is required.'); if (await repos.coupons.findBy('code', b.code)) throw badRequest('A coupon with this code already exists.'); }
    if (col === 'redirects') { normRedirect(b); if (await repos.redirects.findBy('from', b.from)) throw badRequest('A redirect from this URL already exists.'); }
    if (col === 'seo_pages') { b.path = PSEO.normPath(b.path); b.id = PSEO.pid(b.path); if (await repos.seo_pages.exists(b.id)) throw badRequest('This page already has an override — edit it instead.'); }
    if (col === 'departures') {
      Object.assign(b, normDeparture(Departures.strip(b)));
      if (!b.pkg || !b.date) throw badRequest('Package and departure date are required.');
      const pkg = await Departures.packageInfo(b.pkg); if (!pkg) throw badRequest('Package not found.');
      b.pkgTitle = pkg.title;
      if (!b.end) b.end = addDays(b.date, pkg.nights); /* ends after the package's nights */
    }
    if (b.id && await repos[col].exists(b.id)) throw badRequest('This record already exists.');
    const d = col === 'bookings' && b.dep
      ? await transaction(async conn => repos.bookings.create(await departureBooking(conn, null, b), b.id, conn))
      : await repos[col].create(b, b.id);
    await Activity.log(staff, 'created', col, d.id, b.name || b.title || b.code || b.subject || '');
    if (col === 'bookings') await BookingService.notifyNew(d);
    touched(col);
    return out(col, d);
  },

  async update(staff, col, id, body) {
    guard(staff, col, 'w');
    let b = { ...(body || {}) }; delete b.id;
    if (col === 'staff') {
      if (b.password) { if (String(b.password).length < 8) throw badRequest('Password must be 8+ characters.'); b.pass = AuthService.hashPw(b.password); delete b.password; } else delete b.pass;
      if (id === staff.id && (b.active === false || (b.role && b.role !== 'admin'))) throw badRequest('You cannot disable or demote your own account.');
      if (b.email) { b.email = String(b.email).toLowerCase(); const other = await repos.staff.findBy('email', b.email); if (other && other.id !== id) throw badRequest('A staff member with this email exists.'); }
      normStaff(b);
    }
    if (SCOPED.has(col) && pkgScope(staff)) { const cur = await repos[col].get(id); if (!cur) throw notFound(); scopeCheck(staff, col, cur); if ('pkg' in b) scopeCheck(staff, col, b); }
    if (col === 'customers') b = { ...('active' in b ? { active: !!b.active } : {}), ...('name' in b ? { name: S(b.name, 80) } : {}) }; /* the verified number / email never changes */
    if (col === 'coupons' && b.code != null) { b.code = S(b.code, 30).toUpperCase(); const other = await repos.coupons.findBy('code', b.code); if (other && other.id !== id) throw badRequest('A coupon with this code already exists.'); }
    if (col === 'redirects' && (b.from != null || b.to != null)) {
      const cur = await repos.redirects.get(id); if (!cur) throw notFound();
      const merged = normRedirect({ ...cur, ...b });
      Object.assign(b, { from: merged.from, to: merged.to, code: merged.code });
      const other = await repos.redirects.findBy('from', b.from); if (other && other.id !== id) throw badRequest('A redirect from this URL already exists.');
    }
    if (col === 'departures') {
      b = normDeparture(Departures.strip(b));
      if ('seats' in b || 'booked' in b) {
        const cur = await repos.departures.get(id); if (!cur) throw notFound();
        const [w] = await Departures.withSeats([{ ...cur, ...b }]);
        if (+w.seats && w.taken > +w.seats) throw badRequest(`${w.taken} seats are already taken (${w.held} booked on the website + ${+w.booked || 0} sold offline). Total seats cannot be less than that.`);
      }
    }
    let d, before;
    if (col === 'bookings') {
      d = await transaction(async conn => {
        const cur = before = await repos.bookings.get(id, conn, { lock: true }); if (!cur) return null;
        const p = { ...b };
        /* a payment recorded by staff keeps the seats, like an approved proof */
        if (Array.isArray(p.payments) && p.payments.length > (cur.payments || []).length) {
          const before = p.staffNotes || cur.staffNotes || [], notes = [...before];
          Object.assign(p, await BookingService.keepSeats(conn, cur, staff.name, notes));
          if (notes.length > before.length) p.staffNotes = notes;
        }
        const next = await departureBooking(conn, cur, { ...cur, ...p });
        for (const k of ['pkg', 'pkgTitle', 'date', 'holdUntil']) if (next[k] !== cur[k]) p[k] = next[k];
        return repos.bookings.update(id, p, conn);
      });
    } else d = await repos[col].update(id, b);
    if (!d) throw notFound();
    /* the customer hears about a new stage or a cancellation */
    if (col === 'bookings' && before) {
      if (d.cancelled && !before.cancelled) { await Notify.send('booking_cancelled', d, { email: d.email, phone: d.phone }); await require('./TripPartnerService').onBookingCancelled(d).catch(e => require('../utils/logger').warn('partner pool on cancel', { error: e.message })); }
      else if (!d.cancelled && +d.status !== +before.status) await Notify.send('booking_stage', d, { email: d.email, phone: d.phone });
    }
    if (col === 'departures' && ('seats' in b || 'booked' in b || 'status' in b)) await require('./WaitlistService').seatFreed(id).catch(e => require('../utils/logger').warn('waitlist on seats', { error: e.message }));
    await Activity.log(staff, 'updated', col, id, Object.keys(b).filter(k => k !== 'pass').join(', '));
    touched(col);
    return out(col, d);
  },

  async remove(staff, col, id) {
    guard(staff, col, 'd');
    if (col === 'staff' && id === staff.id) throw badRequest('You cannot delete yourself.');
    if (col === 'departures') {
      const [[r]] = await getPool().query('SELECT COUNT(*) AS n FROM bookings WHERE departure_id=? AND cancelled=0', [String(id)]);
      if (r.n) throw badRequest(`${r.n} booking${r.n > 1 ? 's are' : ' is'} linked to this departure. Move or cancel ${r.n > 1 ? 'them' : 'it'} first, or set the departure to Cancelled.`);
    }
    if (!(await repos[col].remove(id))) throw notFound();
    await Activity.log(staff, 'deleted', col, id);
    touched(col);
    return { ok: true };
  },

  /* CSV export (formula-injection safe) */
  async exportCsv(staff, col) {
    if (!COLS.includes(col) || col === 'staff' || !can(staff, col, 'r')) throw forbidden();
    const rows = await repos[col].list();
    const keys = [...new Set(rows.flatMap(r => Object.keys(r)))].filter(k => !['pass', 'notes', 'payments', 'staffNotes'].includes(k));
    const esc = v => { let t = String(v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : v); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return `"${t.replace(/"/g, '""')}"`; };
    await Activity.log(staff, 'exported', col, '', rows.length + ' rows');
    return { filename: `${col}-${now().slice(0, 10)}.csv`, body: '﻿' + [keys.join(','), ...rows.map(r => keys.map(k => esc(r[k])).join(','))].join('\n') };
  },
};

module.exports = RecordService;
