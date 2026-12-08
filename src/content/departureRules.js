/* =====================================================================
   Departure rules shared by the website data (siteModel), the booking service and the dashboard API:
   sharing prices, booking cut-off, Trip Partner switch, seats and the status shown to customers.
   Pure functions — no database access.
   ===================================================================== */

/* booking settings (Site settings → Bookings & seats); defaults when not set */
/* balance timeline (days before the departure): pay link → reminders → due day (then auto-cancel);
   pay-for-both fallback day: after it the partner is told to pay their own balance */
const BOOKING_DEFAULTS = { advancePct: 20, holdMinutes: 60, bookCloseDays: 2, gstPct: 5, allowFull: true, advanceRefundable: false, cancelRules: [],
  balanceLinkDays: 7, balanceDueDays: 2, autoCancel: true, reminderDays: 1, partnerFallbackDays: 4 };
const bookingSettings = (site = {}) => {
  const n = (v, d, lo, hi) => { const x = Math.round(Number(v)); return Number.isFinite(x) && v !== '' && v != null ? Math.min(hi, Math.max(lo, x)) : d; };
  return {
    advancePct: n(site.advancePct, BOOKING_DEFAULTS.advancePct, 1, 100),
    holdMinutes: n(site.holdMinutes, BOOKING_DEFAULTS.holdMinutes, 5, 7 * 24 * 60),
    bookCloseDays: n(site.bookCloseDays, BOOKING_DEFAULTS.bookCloseDays, 0, 60),
    gstPct: n(site.gstPct, BOOKING_DEFAULTS.gstPct, 0, 28),
    allowFull: site.allowFull == null ? BOOKING_DEFAULTS.allowFull : !!site.allowFull,
    advanceRefundable: !!site.advanceRefundable,
    /* refund % of the amount above the advance (all of it if the advance is refundable), by days before departure */
    cancelRules: (Array.isArray(site.cancelRules) ? site.cancelRules : []).map(r => ({ days: n(r.days, 0, 0, 365), pct: n(r.pct, 0, 0, 100) })).sort((a, b) => b.days - a.days),
    balanceLinkDays: n(site.balanceLinkDays, BOOKING_DEFAULTS.balanceLinkDays, 1, 90),
    balanceDueDays: n(site.balanceDueDays, BOOKING_DEFAULTS.balanceDueDays, 0, 60),
    autoCancel: site.autoCancel == null ? BOOKING_DEFAULTS.autoCancel : !!site.autoCancel,
    reminderDays: n(site.reminderDays, BOOKING_DEFAULTS.reminderDays, 1, 14),
    partnerFallbackDays: n(site.partnerFallbackDays, BOOKING_DEFAULTS.partnerFallbackDays, 0, 60),
  };
};

/* sharing types in display order: key, label, departure field */
const SHARING = [['double', 'Double sharing', 'pDouble'], ['triple', 'Triple sharing', 'pTriple'], ['quad', 'Quad sharing', 'pQuad'], ['solo', 'Solo room', 'pSolo']];
const SHARING_KEYS = SHARING.map(s => s[0]);

/* per-person price for each sharing type offered (double falls back to the package price) */
function prices(d, pkg) {
  const out = {};
  for (const [k, , field] of SHARING) {
    const v = +d[field] || 0;
    if (v > 0) out[k] = v;
    else if (k === 'double' && pkg && +pkg.price > 0) out[k] = +pkg.price;
  }
  return out;
}

const addDays = (ymd, n) => { const t = new Date(ymd + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
/* today in India (the business runs on IST) */
const todayIST = (now = Date.now()) => new Date(now + 5.5 * 3600e3).toISOString().slice(0, 10);

/* last day a customer can book: the departure's own cut-off, or N days before it starts */
const cutoffOf = (d, s) => d.cutoff || (d.date ? addDays(d.date, -s.bookCloseDays) : '');

/* Trip Partner on for this departure? on / off, or the package's default */
const partnerOn = (d, pkg) => (d.partner === 'on' ? true : d.partner === 'off' ? false : !!(pkg && (pkg.pa || pkg.partnerAllowed)));

/* what customers see; taken = seats already taken (offline + website bookings + live holds) */
function publicState(d, { pkg, taken = 0, settings, now = Date.now() }) {
  const s = settings || bookingSettings();
  const seats = Math.max(0, +d.seats || 0), left = Math.max(0, seats - taken), cutoff = cutoffOf(d, s), today = todayIST(now);
  let status;
  if (d.status === 'Cancelled') status = 'Cancelled';
  else if (d.status === 'Closed' || !d.date || d.date < today) status = 'Closed';
  else if (cutoff && today > cutoff) status = 'Booking closed';
  else if (seats && left <= 0) status = 'Sold out';
  else if (seats && taken / seats >= 0.7) status = 'Filling fast';
  else status = 'Open';
  return {
    id: d.id, pkg: d.pkg, date: d.date, end: d.end || '', seats, left, cutoff, status,
    bookable: status === 'Open' || status === 'Filling fast',
    prices: prices(d, pkg), partner: partnerOn(d, pkg),
  };
}

module.exports = { BOOKING_DEFAULTS, bookingSettings, SHARING, SHARING_KEYS, prices, cutoffOf, partnerOn, publicState, todayIST, addDays };
