/* =====================================================================
   Trip Partner rules shared by the service, the dashboard and the website model:
   settings (with defaults), profile choices, the predefined chat list and compatibility.
   ===================================================================== */
const { addDays, todayIST } = require('./departureRules');

/* predefined chat: travellers only pick from this list (no typing → no phone numbers, no abuse).
   Two kinds:
     say  — a plain message (greetings, thanks, "see you at pickup")
     ask  — a question with ready answers; the partner answers it with one tap and the reply shows the question
   An answer's key is "<question id>.<n>" (1-based), e.g. "q3.2". Old chats keep their text, so editing is safe. */
const say = (id, text) => ({ id, type: 'say', text });
const ask = (id, topic, text, answers) => ({ id, type: 'ask', topic, text, answers });
const DEFAULT_MESSAGES = [
  say('m1', 'Hi! Happy to be your travel partner 🙂'),
  say('m2', 'Looking forward to the trip!'),
  say('m3', 'See you at the pickup point!'),
  say('m4', 'I will reach the pickup point on time.'),
  say('m5', 'I may be a few minutes late — please wait for me 🙏'),
  say('m6', 'Thanks! 🙏'),
  say('m7', 'Okay 👍'),
  ask('q1', 'Getting there', 'How are you reaching the pickup point?', ['Metro / cab', 'Bus', 'Train', 'Someone is dropping me', 'Already in the city']),
  ask('q2', 'Getting there', 'Shall we meet a little early at the pickup point?', ['Yes, 15 minutes early', 'Yes, 30 minutes early', 'Let us meet on time']),
  ask('q3', 'About you', 'Is this your first trip like this?', ['Yes, my first! 🎉', 'I have done a few', 'I travel often']),
  ask('q4', 'About you', 'What are you most excited about?', ['Trekking 🥾', 'Photography 📸', 'Food & cafés ☕', 'Just relaxing', 'Meeting new people']),
  ask('q5', 'Room & habits', 'Are you a morning person or a night owl?', ['Early riser 🌅', 'Night owl 🌙', 'Somewhere in between']),
  ask('q6', 'Room & habits', 'Are you okay sharing the room with me?', ['Yes, totally fine', 'Yes, but I like some quiet time', 'Let us talk at the pickup point']),
  ask('q7', 'Room & habits', 'Lights off by what time?', ['By 10–11 pm', 'Around midnight', 'Whatever suits you']),
  ask('q8', 'Room & habits', 'Do you smoke or drink on trips?', ['Neither', 'Sometimes', 'Yes, but never in the room']),
  ask('q9', 'Food & plans', 'What food do you prefer?', ['Veg 🥗', 'Non-veg 🍗', 'Jain', 'Anything local']),
  ask('q10', 'Food & plans', 'Shall we spend the free time together?', ['Yes, let us explore together', 'Some together, some alone', 'I like to explore alone']),
  ask('q11', 'Packing', 'How much luggage are you bringing?', ['One backpack 🎒', 'Backpack + a small bag', 'A suitcase']),
  ask('q12', 'Packing', 'Have you packed yet?', ['All packed ✅', 'Halfway there', 'Not yet 😅']),
];

const PARTNER_DEFAULTS = {
  profileApproval: 'direct', /* direct = profile shows at once · admin = staff approve it first */
  maxPending: 5,             /* pending requests a traveller may have sent at a time (0 = no limit) */
  requestCutoffDays: 2,      /* requests close this many days before departure */
  dateShift: false,          /* unmatched pool members may move to another date of the same trip */
  teaser: true,              /* show open-for-partner counts before booking */
};

/* one saved chat item → { id, type, text, topic?, answers? } (a question needs at least 2 answers) */
function normMessage(m) {
  const id = String(m.id).replace(/[^\w-]/g, '').slice(0, 14), text = String(m.text).trim().slice(0, 200);
  if (!id || !text) return null;
  /* saved by an older dashboard page (only id + text): a built-in question keeps its answers */
  if (!m.type) { const d = DEFAULT_MESSAGES.find(x => x.id === id && x.type === 'ask' && x.text === text); if (d) return d; }
  if (m.type !== 'ask') return { id, type: 'say', text };
  const answers = (Array.isArray(m.answers) ? m.answers : []).map(a => String(a || '').trim().slice(0, 80)).filter(Boolean).slice(0, 8);
  return answers.length >= 2 ? { id, type: 'ask', topic: String(m.topic || '').trim().slice(0, 30), text, answers } : { id, type: 'say', text };
}
/* message key → what was sent: { text, ask?: question, re?: question it answers } or null */
function chatItem(messages, key) {
  const [qid, n] = String(key || '').split('.');
  const m = messages.find(x => x.id === qid); if (!m) return null;
  if (n === undefined) return { text: m.text, ...(m.type === 'ask' ? { ask: m } : {}) };
  const a = m.type === 'ask' && m.answers[+n - 1];
  return a ? { text: a, re: m } : null;
}

/* site settings record → partner settings */
function partnerSettings(site = {}) {
  const n = (v, d, lo, hi) => { const x = Math.round(Number(v)); return v !== '' && v != null && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
  const msgs = Array.isArray(site.partnerMessages) ? site.partnerMessages.filter(m => m && m.id && String(m.text || '').trim()).map(normMessage).filter(Boolean) : [];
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

/* reasons a traveller can give when reporting another (Report / Block) */
const REPORT_REASONS = {
  fake: 'Fake or misleading profile', rude: 'Rude or offensive', unsafe: 'Made me feel unsafe',
  contact: 'Asked for contact details or money', other: 'Something else',
};

module.exports = { DEFAULT_MESSAGES, PARTNER_DEFAULTS, partnerSettings, CHOICES, REPORT_REASONS, compatible, requestCutoff, requestsOpen, normMessage, chatItem };
