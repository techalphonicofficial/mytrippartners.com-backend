/* Room types and the group room split (PRD 6.3, 9): a group booking chooses its rooms, e.g. 5 travellers =
   1 double + 1 triple. Each room type has its own per-person price on the departure. */
const { badRequest } = require('../utils/errors');

const CAP = { solo: 1, double: 2, triple: 3, quad: 4 };
const ROOM_TYPES = Object.keys(CAP);
const people = split => split.reduce((a, r) => a + r.n * CAP[r.type], 0);

/* rooms from the website: { double: 1, triple: 1 } or [{ type, n }] → [{ type, n }] that adds up to the group */
function roomSplit(raw, ad, prices) {
  const list = Array.isArray(raw) ? raw.map(r => [r && r.type, r && r.n]) : Object.entries(raw || {});
  const out = [];
  for (const [type, n] of list) {
    const k = Math.max(0, Math.min(25, Math.round(+n || 0)));
    if (!k) continue;
    if (!CAP[type]) throw badRequest('Unknown room type.');
    if (!(prices && +prices[type] > 0)) throw badRequest(`${type[0].toUpperCase() + type.slice(1)} rooms are not offered on this departure.`);
    const cur = out.find(r => r.type === type); if (cur) cur.n += k; else out.push({ type, n: k });
  }
  if (!out.length) return null;
  if (people(out) !== ad) throw badRequest(`The rooms must add up to your group: they hold ${people(out)} travellers, the group is ${ad}.`);
  return ROOM_TYPES.map(t => out.find(r => r.type === t)).filter(Boolean);
}
const splitGross = (split, prices) => split.reduce((a, r) => a + r.n * CAP[r.type] * (+prices[r.type] || 0), 0);
/* the sharing type most of the group is in (kept in `sharing` for lists and filters) */
const mainType = split => split.slice().sort((a, b) => b.n * CAP[b.type] - a.n * CAP[a.type])[0].type;
const splitLabel = split => split.map(r => `${r.n} ${r.type}`).join(' + ');

module.exports = { CAP, ROOM_TYPES, roomSplit, splitGross, mainType, splitLabel, people };
