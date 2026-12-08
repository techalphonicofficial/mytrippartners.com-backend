/* =====================================================================
   Trip Partner rules shared by the service, the dashboard and the website model:
   settings (with defaults), profile choices, the predefined chat list and compatibility.
   ===================================================================== */
const { addDays, todayIST } = require('./departureRules');

/* predefined chat messages: travellers can only pick from this list (no typing → no phone numbers, no abuse) */
const DEFAULT_MESSAGES = [
  'Hi! Happy to be your travel partner 🙂',
  'Looking forward to the trip!',
  'Have you packed yet?',
  'I am a light packer — one backpack.',
  'I prefer an early start in the mornings.',
  'I am a night owl, but quiet in the room.',
  'I am fine with sharing the room with you.',
  'See you at the pickup point!',
  'I will reach the pickup point on time.',
  'My travel is booked, see you there.',
  'Thanks!',
  'Okay 👍',
].map((text, i) => ({ id: 'm' + (i + 1), text }));

const PARTNER_DEFAULTS = {
  profileApproval: 'direct', /* direct = profile shows at once · admin = staff approve it first */
  maxPending: 5,             /* pending requests a traveller may have sent at a time (0 = no limit) */
  requestCutoffDays: 2,      /* requests close this many days before departure */
  dateShift: false,          /* unmatched pool members may move to another date of the same trip */
  teaser: true,              /* show open-for-partner counts before booking */
};

/* site settings record → partner settings */
function partnerSettings(site = {}) {
  const n = (v, d, lo, hi) => { const x = Math.round(Number(v)); return v !== '' && v != null && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
  const msgs = Array.isArray(site.partnerMessages) ? site.partnerMessages.filter(m => m && m.id && String(m.text || '').trim()).map(m => ({ id: String(m.id).slice(0, 20), text: String(m.text).trim().slice(0, 200) })) : [];
  return {
    profileApproval: site.partnerApproval === 'admin' ? 'admin' : 'direct',
    /* left blank in the dashboard = no limit; never set = 5 */
    maxPending: site.partnerMaxPending === '' ? 0 : n(site.partnerMaxPending, PARTNER_DEFAULTS.maxPending, 0, 50),
    requestCutoffDays: n(site.partnerCutoffDays, PARTNER_DEFAULTS.requestCutoffDays, 0, 60),
    dateShift: !!site.partnerDateShift,
    teaser: site.partnerTeaser !== false,
    messages: msgs.length ? msgs : DEFAULT_MESSAGES,
  };
}

/* profile choices (website form + validation) */
const CHOICES = {
  gender: ['female', 'male', 'other'],
  food: ['veg', 'nonveg', 'vegan', 'jain', 'any'],
  smoking: ['no', 'sometimes', 'yes'],
  drinking: ['no', 'sometimes', 'yes'],
  prefGender: ['any', 'female', 'male'],
  idType: ['aadhaar', 'passport', 'dl', 'voter', 'pan'],
  styles: ['Adventure', 'Relaxed', 'Photography', 'Trekking', 'Culture', 'Food', 'Nightlife', 'Spiritual', 'Nature', 'Budget'],
  languages: ['Hindi', 'English', 'Punjabi', 'Bengali', 'Marathi', 'Gujarati', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Urdu', 'Odia'],
};

/* does profile a fit what b looks for (gender + age)? compatible = both ways */
const fits = (a, b) => (b.prefGender === 'any' || !b.prefGender || a.gender === b.prefGender) && a.age >= (b.prefAgeMin || 18) && a.age <= (b.prefAgeMax || 99);
const compatible = (a, b) => !!(a && b) && fits(a, b) && fits(b, a);

/* last day to send / accept requests on a departure (inclusive) */
const requestCutoff = (dep, s) => (dep && dep.date ? addDays(dep.date, -s.requestCutoffDays) : '');
const requestsOpen = (dep, s, now = Date.now()) => !!dep && !!dep.date && todayIST(now) <= requestCutoff(dep, s);

module.exports = { DEFAULT_MESSAGES, PARTNER_DEFAULTS, partnerSettings, CHOICES, compatible, requestCutoff, requestsOpen };
