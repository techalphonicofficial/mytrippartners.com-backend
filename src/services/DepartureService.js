/* =====================================================================
   Departures as bookable trips: live seat counts, seat reservation inside a booking transaction,
   the public list the website reads (GET /api/public/departures) and the dashboard's seat columns.

   Seats taken on a departure = seats sold outside the website (departures.booked)
     + adults and children of its bookings that are not cancelled and whose seat hold is still valid
       (hold_until is NULL = held until cancelled, or a time in the future).
   Infants do not take a seat.
   ===================================================================== */
const { getPool } = require('../db/pool');
const { repos } = require('../repositories/RecordRepository');
const { contentRepos } = require('../repositories/ContentRepository');
const R = require('../content/departureRules');
const { badRequest, notFound, conflict } = require('../utils/errors');

const COMPUTED = ['taken', 'left', 'held', 'state', 'bookable', 'prices', 'partnerOn', 'cutoffOn'];

async function settings(conn = getPool()) { return R.bookingSettings((await repos.settings.get('site', conn)) || {}); }

/* package as the website shows it: content + dashboard override (price, bookable) */
async function packageInfo(id, conn = getPool()) {
  const [p, o] = await Promise.all([contentRepos.packages.get(id, conn), repos.packages.get(id, conn)]);
  if (!p) return null;
  return {
    id: p.id, title: (o && o.title) || p.title, nights: +p.nights || 0, dest: p.destinationId,
    price: o && +o.price > 0 ? +o.price : +p.price || 0, pa: !!p.partnerAllowed,
    active: !!p.active && !(o && o.active === false),
  };
}

/* website seats taken per departure id (not counting departures.booked) */
async function bookedOnline(ids, conn = getPool(), { exceptBooking } = {}) {
  const out = new Map(); if (!ids.length) return out;
  const [rows] = await conn.query(
    `SELECT departure_id AS dep, COALESCE(SUM(adults + children), 0) AS n FROM bookings
      WHERE departure_id IN (?) AND cancelled = 0 AND (hold_until IS NULL OR hold_until > ?)${exceptBooking ? ' AND id <> ?' : ''}
      GROUP BY departure_id`, [ids, Date.now(), ...(exceptBooking ? [exceptBooking] : [])]);
  for (const r of rows) out.set(r.dep, Number(r.n) || 0);
  return out;
}

const DepartureService = {
  settings, packageInfo, COMPUTED,

  /* departures with live seats + customer-facing status (pkgId optional; upcoming only unless all) */
  async publicList({ pkg, all = false } = {}) {
    const [deps, s] = await Promise.all([repos.departures.list(), settings()]);
    const today = R.todayIST();
    const list = deps.filter(d => d.status !== 'Cancelled' && d.date && (!pkg || d.pkg === pkg) && (all || d.date >= today));
    const pkgIds = [...new Set(list.map(d => d.pkg))];
    const [online, pkgs] = await Promise.all([bookedOnline(list.map(d => d.id)), Promise.all(pkgIds.map(id => packageInfo(id)))]);
    const P = new Map(pkgs.filter(Boolean).map(p => [p.id, p]));
    return list.filter(d => P.get(d.pkg) && P.get(d.pkg).active)
      .map(d => R.publicState(d, { pkg: P.get(d.pkg), taken: (+d.booked || 0) + (online.get(d.id) || 0), settings: s }))
      .sort((a, b) => a.date.localeCompare(b.date));
  },

  /* dashboard: add seat columns to departure records (never saved back — see strip) */
  async withSeats(rows) {
    if (!rows.length) return rows;
    const [online, s] = await Promise.all([bookedOnline(rows.map(d => d.id)), settings()]);
    const pkgIds = [...new Set(rows.map(d => d.pkg).filter(Boolean))];
    const P = new Map((await Promise.all(pkgIds.map(id => packageInfo(id)))).filter(Boolean).map(p => [p.id, p]));
    return rows.map(d => {
      const held = online.get(d.id) || 0, taken = (+d.booked || 0) + held;
      const st = R.publicState(d, { pkg: P.get(d.pkg), taken, settings: s });
      return { ...d, held, taken, left: st.left, state: st.status, bookable: st.bookable, prices: st.prices, partnerOn: st.partner, cutoffOn: st.cutoff };
    });
  },
  strip(body) { const b = { ...body }; COMPUTED.forEach(k => delete b[k]); return b; },

  /* Inside a transaction: lock the departure row (so two bookings cannot both take the last seat), check it can be
     booked and that `seats` more fit. exceptBooking = a booking being moved/edited (its own seats are not counted). */
  async reserve(conn, depId, seats, { exceptBooking, staff = false } = {}) {
    const d = await repos.departures.get(depId, conn, { lock: true });
    if (!d || d.status === 'Cancelled') throw notFound('This departure is not available any more. Please choose another date.');
    const [pkg, s] = await Promise.all([packageInfo(d.pkg, conn), settings(conn)]);
    if (!pkg || (!pkg.active && !staff)) throw badRequest('This trip is not open for booking.');
    const online = (await bookedOnline([d.id], conn, { exceptBooking })).get(d.id) || 0;
    const taken = (+d.booked || 0) + online, st = R.publicState(d, { pkg, taken, settings: s });
    /* staff may still add travellers to a departure that is past its cut-off or marked closed, but never beyond its seats */
    if (!st.bookable && !staff) {
      throw conflict(st.status === 'Sold out' ? 'Sorry, this departure is sold out. Please choose another date.' : st.status === 'Booking closed' ? 'Booking for this departure has closed. Please choose another date.' : 'This departure is not open for booking. Please choose another date.');
    }
    if (st.seats && seats > st.left) throw conflict(st.left > 0 ? `Only ${st.left} seat${st.left > 1 ? 's' : ''} left on this departure.` : 'Sorry, this departure is sold out. Please choose another date.');
    return { dep: d, pkg, state: st, settings: s };
  },

  /* does this package take bookings only on its departures? (has at least one open one) */
  async hasOpenDepartures(pkgId) {
    return (await this.publicList({ pkg: pkgId })).some(d => d.bookable);
  },
};

module.exports = DepartureService;
