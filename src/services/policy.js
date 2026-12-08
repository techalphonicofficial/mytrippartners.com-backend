/* Role-based access policy: r = read, w = create/update, d = delete. Admin can do everything.
   partners = Trip Partner (pool, requests, matches, profiles). rooms = room allotment + check-in (OpsService).
   manager (Trip Manager): trips, bookings and rooms of the packages assigned to them (staff.pkgs; none = all).
   captain (Trip Captain): no dashboard collections — only their own departures through /api/ops (OpsService). */
const PERM = {
  admin: '*',
  sales: { leads: 'rw', bookings: 'rw', departures: 'r', packages: 'r', coupons: 'r', partners: 'r', reviews: 'r', settings: 'r', activity: 'r', seo_pages: 'r', seo_templates: 'r', redirects: 'r', content: 'r', customers: 'r', notifications: 'r' },
  ops: { leads: 'r', bookings: 'rw', departures: 'rwd', packages: 'rw', coupons: 'rw', partners: 'rw', reviews: 'rw', settings: 'r', activity: 'r', seo_pages: 'rw', seo_templates: 'rw', redirects: 'rwd', content: 'rwd', customers: 'r', notifications: 'r', rooms: 'rw' },
  manager: { leads: 'r', bookings: 'rw', departures: 'rw', packages: 'r', partners: 'rw', settings: 'r', customers: 'r', notifications: 'r', rooms: 'rw' },
  captain: {},
};
const ROLES = ['admin', 'sales', 'ops', 'manager', 'captain'];

/* Trip Manager: the package ids they look after (null = every package) */
const pkgScope = staff => (staff && staff.role === 'manager' && Array.isArray(staff.pkgs) && staff.pkgs.length ? new Set(staff.pkgs) : null);
const inScope = (staff, pkg) => { const s = pkgScope(staff); return !s || s.has(pkg); };

/* collections exposed through the generic dashboard API (/api/:col) */
const COLS = ['leads', 'bookings', 'departures', 'packages', 'coupons', 'reviews', 'staff', 'settings', 'activity', 'seo_pages', 'seo_templates', 'redirects', 'customers', 'notifications'];

const can = (staff, area, op) => {
  const p = staff && PERM[staff.role];
  if (p === '*') return true;
  return !!(p && p[area] && p[area].includes(op));
};

module.exports = { PERM, COLS, ROLES, can, pkgScope, inScope };
