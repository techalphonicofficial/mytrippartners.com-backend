/* =====================================================================
   After the trip: "Rate your trip" (/my-trips/review/<ref>/, logged-in customers).
   - The day after a departure ends every booking that travelled gets one invitation (hourly run, from 9 am IST;
     not when the lead traveller was marked No-show).
   - The trip review goes into `reviews` as Pending — staff approve it before it shows on the website.
   - A Trip Partner traveller also rates their partner (1–5, private note for our team). The average shows on the
     partner profile to travellers on later trips.
   ===================================================================== */
const { getPool } = require('../db/pool');
const { repos } = require('../repositories/RecordRepository');
const { S, N, now, uid, digits10, isoToDb } = require('../utils/common');
const { badRequest, notFound, unauthorized } = require('../utils/errors');
const R = require('../content/departureRules');
const Activity = require('./ActivityService');
const Notify = require('./NotifyService');
const { paidOf } = require('./BookingService');
const logger = require('../utils/logger');

const owns = (c, b) => !!(c && b) && ((c.phone && digits10(b.phone) === digits10(c.phone)) || (c.email && String(b.email || '').toLowerCase() === String(c.email).toLowerCase()));
const hourIST = () => +new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }) % 24;
const pagePath = ref => `/my-trips/review/${ref}/`;

/* the matched partner of a booking → { match, me, customer, name, photo } | null */
async function partnerOf(b) {
  const [[m]] = await getPool().query('SELECT m.id, m.customer_a AS a, m.customer_b AS b, pl.customer_id AS me FROM trip_partner_matches m JOIN partner_pool pl ON pl.id IN (m.pool_a, m.pool_b) WHERE pl.booking_id=? LIMIT 1', [b.id]);
  if (!m) return null;
  const other = m.a === m.me ? m.b : m.a, p = await repos.partner_profiles.findBy('customer', other);
  return { match: m.id, me: m.me, customer: other, name: p ? p.firstName : 'Your partner', photo: p && p.photo ? `/api/public/me/partner/photo/${p.id}` : '' };
}

const TripReviewService = {
  async info(c, ref) {
    if (!c) throw unauthorized('Please log in.');
    const b = await repos.bookings.get(S(ref, 16).toUpperCase());
    if (!b || !owns(c, b)) throw notFound('Booking not found in your account.');
    const d = b.dep ? await repos.departures.get(b.dep) : null, end = (d && (d.end || d.date)) || b.end || b.date || '';
    const [[rv]] = await getPool().query('SELECT id, rating, status FROM reviews WHERE booking_ref=? LIMIT 1', [b.id]);
    const p = await partnerOf(b);
    let rated = null;
    if (p) { const [[r]] = await getPool().query('SELECT rating FROM partner_ratings WHERE match_id=? AND from_customer=?', [p.match, p.me]); rated = r ? r.rating : null; }
    return {
      ref: b.id, pkgTitle: b.pkgTitle, date: b.date, end, name: b.name, cancelled: !!b.cancelled, open: !b.cancelled && !!end && R.todayIST() >= end,
      reviewed: rv ? { rating: rv.rating, status: rv.status } : null, partner: p ? { name: p.name, photo: p.photo, rated } : null,
    };
  },

  async submit(c, ref, x) {
    const i = await this.info(c, ref);
    if (i.cancelled) throw badRequest('This booking was cancelled.');
    if (!i.open) throw badRequest('You can rate this trip once it has ended.');
    const b = await repos.bookings.get(i.ref), out = {};
    if (!i.reviewed) {
      const rating = N(x.rating, 0, 5); if (!(rating >= 1)) throw badRequest('Choose 1 to 5 stars for the trip.');
      const text = S(x.text, 1000); if (text.length < 10) throw badRequest('Write a few words about the trip (10 characters or more).');
      const r = await repos.reviews.create({ name: S(x.name, 80) || b.name, city: S(x.city, 60), pkg: b.pkg, trip: b.pkgTitle, rating, text, status: 'Pending', bookingRef: b.id }, 'RV' + uid());
      out.review = r.id;
      await Activity.log({ name: b.name, role: 'customer' }, 'wrote a trip review', 'reviews', r.id, `${rating}★ · ${b.id}`);
    }
    if (i.partner && i.partner.rated == null && x.partnerRating != null && x.partnerRating !== '') {
      const p = await partnerOf(b), pr = N(x.partnerRating, 0, 5);
      if (!(pr >= 1)) throw badRequest(`Choose 1 to 5 stars for ${p.name}.`);
      await getPool().query('INSERT IGNORE INTO partner_ratings (match_id, departure_id, from_customer, to_customer, rating, note, created_at) VALUES (?,?,?,?,?,?,?)',
        [p.match, b.dep || '', p.me, p.customer, pr, S(x.partnerNote, 400), isoToDb()]);
      out.partner = pr;
      await Activity.log({ name: b.name, role: 'customer' }, 'rated travel partner', 'trip_partner', p.match, `${pr}★ for ${p.name}${x.partnerNote ? ' · ' + S(x.partnerNote, 120) : ''}`);
    }
    if (!out.review && !out.partner) throw badRequest(i.reviewed ? 'You have already rated this trip — thank you!' : 'Nothing to save.');
    return { ok: true, ...out };
  },

  /* hourly (from 9 am IST): trips that ended in the last 10 days → one "Rate your trip" each */
  async invite({ any = false } = {}) {
    if (!any && hourIST() < 9) return 0;
    const today = R.todayIST();
    const [rows] = await getPool().query(`SELECT b.id FROM bookings b JOIN departures d ON d.id = b.departure_id
      WHERE b.cancelled=0 AND COALESCE(d.end_date, d.departure_date) < ? AND COALESCE(d.end_date, d.departure_date) >= ?`, [today, R.addDays(today, -10)]);
    let n = 0;
    for (const { id } of rows) {
      try {
        const b = await repos.bookings.get(id); if (!b || b.reviewInvitedAt || !(paidOf(b) > 0)) continue;
        const d = await repos.departures.get(b.dep), lead = ((d && d.attendance) || {})[`${b.id}#0`];
        await repos.bookings.update(b.id, { reviewInvitedAt: now() });
        if (lead && lead.s === 'N') continue; /* did not travel */
        const [[rv]] = await getPool().query('SELECT 1 AS x FROM reviews WHERE booking_ref=? LIMIT 1', [b.id]); if (rv) continue;
        const p = await partnerOf(b);
        await Notify.send('trip_review', { b, partner: p ? p.name : '', link: pagePath(b.id) }, { email: b.email, phone: b.phone, ref: b.id });
        n++;
      } catch (e) { logger.warn('review invite', { id, error: e.message }); }
    }
    return n;
  },
};

module.exports = TripReviewService;
