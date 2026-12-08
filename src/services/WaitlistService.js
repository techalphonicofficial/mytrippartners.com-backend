/* =====================================================================
   Sold-out waitlist (per departure).
   - The website shows "Join the waitlist" on a sold-out date: name + mobile or email (login optional).
   - When a seat frees up (a booking on that date is cancelled, or staff raise the seats) everyone still waiting is
     told once (email / WhatsApp) — seats go to whoever books first. Staff see the list on the departure and can
     send the message again or remove someone.
   ===================================================================== */
const { getPool } = require('../db/pool');
const { repos } = require('../repositories/RecordRepository');
const { S, N, isoToDb, dbToIso, digits10 } = require('../utils/common');
const { badRequest, notFound } = require('../utils/errors');
const Departures = require('./DepartureService');
const Activity = require('./ActivityService');
const Notify = require('./NotifyService');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const liveDep = async id => (await Departures.publicList({ all: true })).find(d => d.id === id) || null;
const bookLink = d => `/book/${d.pkg}/?d=${encodeURIComponent(d.id)}`;

const WaitlistService = {
  /* website: join the waitlist of a sold-out date */
  async join(c, x) {
    const depId = S(x.dep, 32), dep = await liveDep(depId);
    if (!dep) throw notFound('Departure not found.');
    if (dep.bookable) throw badRequest('Seats are available on this date — you can book it now.');
    if (dep.status !== 'Sold out') throw badRequest('This date is not open for booking.');
    const name = S(x.name, 80) || (c && c.name) || '';
    const phone = digits10(x.phone || (c && c.phone) || ''), email = S(x.email || (c && c.email) || '', 160).toLowerCase();
    if (!name) throw badRequest('Enter your name.');
    if (x.phone && phone.length !== 10) throw badRequest('Enter a 10-digit mobile number.');
    if (email && !EMAIL_RE.test(email)) throw badRequest('Enter a valid email.');
    if (phone.length !== 10 && !email) throw badRequest('Enter your mobile number or email so we can tell you.');
    const seats = N(x.seats, 1, 10) || 1;
    const [[dup]] = await getPool().query("SELECT id FROM waitlist WHERE departure_id=? AND status='Waiting' AND ((phone<>'' AND phone=?) OR (email<>'' AND email=?)) LIMIT 1", [depId, phone, email]);
    if (dup) return { ok: true, already: true };
    const [[{ n }]] = await getPool().query("SELECT COUNT(*) AS n FROM waitlist WHERE departure_id=? AND status='Waiting'", [depId]);
    if (n >= 200) throw badRequest('The waitlist for this date is full.');
    await getPool().query('INSERT INTO waitlist (departure_id, name, phone, email, seats, customer_id, status, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [depId, name, phone.length === 10 ? phone : '', email, seats, c ? c.id : '', 'Waiting', isoToDb()]);
    await Activity.log({ name, role: 'customer' }, 'joined waitlist', 'departures', depId, `${seats} seat${seats > 1 ? 's' : ''} · ${phone.length === 10 ? '••' + phone.slice(-4) : email}`);
    return { ok: true, position: n + 1 };
  },

  /* a seat may have freed up: tell everyone still waiting (once each) */
  async seatFreed(depId) {
    if (!depId) return 0;
    const d = await liveDep(depId); if (!d || !d.bookable) return 0;
    const [rows] = await getPool().query("SELECT * FROM waitlist WHERE departure_id=? AND status='Waiting' ORDER BY id LIMIT 200", [depId]);
    if (!rows.length) return 0;
    const dep = await repos.departures.get(depId);
    for (const r of rows) {
      await getPool().query("UPDATE waitlist SET status='Notified', notified_at=? WHERE id=?", [isoToDb(), r.id]);
      await Notify.send('waitlist_seat', { name: r.name, trip: dep.pkgTitle, date: dep.date, left: d.left, link: bookLink(dep) }, { email: r.email, phone: r.phone, ref: depId });
    }
    await Activity.log(null, 'waitlist told about a free seat', 'departures', depId, `${rows.length} ${rows.length === 1 ? 'person' : 'people'} · ${d.left} seat(s) left`);
    return rows.length;
  },

  /* ---------- dashboard ---------- */
  async list(depId) {
    const [rows] = await getPool().query('SELECT * FROM waitlist WHERE departure_id=? ORDER BY id', [S(depId, 32)]);
    return rows.map(r => ({ id: Number(r.id), name: r.name, phone: r.phone, email: r.email, seats: r.seats, status: r.status, notifiedAt: dbToIso(r.notified_at), created: dbToIso(r.created_at) }));
  },
  /* staff: tell the people waiting now (needs a free seat); again = also those told before */
  async notify(staff, depId, again) {
    const d = await liveDep(S(depId, 32));
    if (!d) throw notFound('Departure not found.');
    if (!d.bookable) throw badRequest(d.status === 'Sold out' ? 'There is no free seat on this date yet. Raise the seats first.' : `This date is not open for booking (${d.status}).`);
    if (again) await getPool().query("UPDATE waitlist SET status='Waiting' WHERE departure_id=? AND status='Notified'", [d.id]);
    const n = await this.seatFreed(d.id);
    await Activity.log(staff, 'sent waitlist message', 'departures', d.id, `${n} ${n === 1 ? 'person' : 'people'}`);
    return { ok: true, sent: n };
  },
  async remove(staff, id) {
    const [r] = await getPool().query('DELETE FROM waitlist WHERE id=?', [N(id)]);
    if (!r.affectedRows) throw notFound();
    await Activity.log(staff, 'removed from waitlist', 'departures', String(id), '');
    return { ok: true };
  },
};

module.exports = WaitlistService;
