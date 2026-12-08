/* Content model tests (no database): every seeded record passes validation, the website mapping round-trips
   exactly, and plain-text rules hold. */
const test = require('node:test'), assert = require('node:assert');
const { TYPES } = require('../src/content/types');
const { validate } = require('../src/content/validate');
const { fromSiteModel, settingsFromSiteModel, toSiteModel } = require('../src/content/siteModel');
const X = require('../src/db/seeds/content.json');

test('every seeded content record passes validation (so it can be re-saved in the dashboard)', () => {
  const d = fromSiteModel(X); let n = 0;
  for (const [k, rows] of Object.entries(d)) for (const r of rows) { validate(TYPES[k], r); n++; }
  assert.ok(n > 400);
});

test('website data → DTOs → website data is lossless', () => {
  const d = fromSiteModel(X), s = settingsFromSiteModel(X);
  const coupons = Object.entries(X.CONFIG.coupons).map(([code, c]) => ({ code, ...c, active: true }));
  const M = toSiteModel(d, { site: s.site, content: s.content, departures: X.DEPARTURES.map(([pkg, date]) => ({ pkg, date, status: 'Open' })), coupons });
  /* CONFIG keys added after the legacy site (booking settings, old partner menu switch) are not in the seed */
  const { booking, oldPartnerMenu, ...cfg } = M.CONFIG;
  assert.ok(booking && booking.advancePct > 0); assert.equal(oldPartnerMenu, false);
  for (const k of Object.keys(X)) assert.deepStrictEqual(JSON.parse(JSON.stringify(k === 'CONFIG' ? cfg : M[k])), X[k], k);
  /* every seeded departure is listed for booking, with the package price as the double-sharing price */
  assert.equal(M.DEPS.length, X.DEPARTURES.filter(([pkg]) => M.PKG.some(p => p.id === pkg)).length);
  const d0 = M.DEPS[0], p0 = M.PKG.find(p => p.id === d0.pkg); assert.equal(d0.prices.double, p0.price);
});

test('validation rejects HTML, bad ids, bad references and wrong types', () => {
  const bad = (t, o) => assert.throws(() => validate(TYPES[t], o), e => e.status === 400);
  bad('themes', { id: 'ok', name: 'x <script>' });
  bad('themes', { id: 'Not A Slug', name: 'x' });
  bad('packages', { id: 'p', title: 'x', destinationId: '', nights: 2 });
  bad('packages', { id: 'p', title: 'x', destinationId: 'goa', nights: 'many' });
  bad('holidays', { id: 'h', date: '25/12/2026', label: 'x' });
  bad('guides', { id: 'g', title: 'x', table: '[["<b>"]]' });
  const ok = validate(TYPES.packages, { id: 'p', title: 'x', destinationId: 'goa', themes: ['family'], days: [{ title: 'Day', details: 'd' }], weekend: null });
  assert.equal(ok.active, true); assert.deepStrictEqual(ok.days, [{ title: 'Day', details: 'd' }]);
  assert.deepStrictEqual(Object.keys(validate(TYPES.packages, { price: 9 }, { partial: true })), ['price']);
});
