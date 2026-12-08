/* =====================================================================
   Branded HTML emails (website colours + logo). One builder per notification kind returns a small spec:

     { pre, tag: [text, tone], title, hi, p: [...], code, amount: [label, value], details: [[label, value]],
       quote: [{ name, text }], button: [label, url], link: [label, url], note: [tone, text], staff }

   render(spec, site) turns it into a table-based, inline-styled email that works in Gmail, Outlook and phone
   mail apps. The logo is attached inline (cid:logo@trippartner) so it shows without loading remote images.
   Paragraph text may use **bold**. Every value is HTML-escaped. WhatsApp / SMS keep the plain-text version.
   ===================================================================== */
const path = require('path');
const config = require('../config');
const { inr } = require('../utils/common');

const LOGO_CID = 'logo@trippartner';
const LOGO_FILE = path.join(config.adminDir, 'email-logo.png');

/* website palette (client/app/globals.css) */
const C = {
  navy: '#0f1d33', ink: '#1b2b44', text: '#3d4e63', muted: '#5a6a80', line: '#dfe5ee', bg: '#eef3f9', card: '#f4f7fb',
  blue: '#1463c7', blueInk: '#0c4a99', blueSoft: '#e6f0fc', orange: '#f47c20', orangeInk: '#d9620a', orangeSoft: '#fff1e5',
  green: '#1f9d55', greenSoft: '#e7f6ee', red: '#d9251d', redSoft: '#fdecea', amberSoft: '#fff6e0',
};
const TONE = {
  ok: [C.green, C.greenSoft], info: [C.blue, C.blueSoft], warn: [C.orangeInk, C.orangeSoft], bad: [C.red, C.redSoft], brand: [C.orangeInk, C.orangeSoft],
};
const FONT = "'Plus Jakarta Sans','Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const rich = s => esc(s).replace(/\*\*(.+?)\*\*/g, `<b style="color:${C.navy}">$1</b>`).replace(/\n/g, '<br>');
const link = p => (/^https?:/.test(p || '') ? p : config.siteUrl + (p || '/'));
const first = n => String(n || '').trim().split(/\s+/)[0] || '';
const fmtDate = d => (d ? new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '');
const SHARING = { double: 'Double sharing', triple: 'Triple sharing', quad: 'Quad sharing', solo: 'Solo room' };
const STAGES = ['', 'Requested', 'Hotels confirmed', 'Advance paid', 'Vouchers sent', 'Trip completed'];
const people = b => { const a = +b.ad || 0, c = +b.ch || 0; return `${a} adult${a === 1 ? '' : 's'}${c ? `, ${c} child${c === 1 ? '' : 'ren'}` : ''}`; };
/* the standard "your trip" rows */
const trip = (b, extra = []) => [
  ['Booking', b.id], ['Trip', b.pkgTitle || b.pkg], ['Date', fmtDate(b.date) + (b.end ? ' – ' + fmtDate(b.end) : '')],
  ['Travellers', people(b)], ...(b.sharing ? [['Room', SHARING[b.sharing] || b.sharing]] : []), ...extra,
].filter(r => r[1]);
const admin = p => config.siteUrl + '/admin/#/' + p;

/* ---------- one builder per notification kind ---------- */
const MAIL = {
  otp: d => ({ pre: `${d.code} is your login code`, tag: ['Login code', 'info'], title: 'Your login code', p: ['Use this code to log in to TripPartner. It works for the next **5 minutes**.'], code: d.code,
    note: ['warn', 'Never share this code with anyone. TripPartner staff will never ask for it. If you did not try to log in, you can ignore this email.'] }),

  booking_new: b => ({ pre: `Booking ${b.id} received — pay the advance to confirm your seats`, tag: ['Booking received', 'info'], title: 'We have your booking request', hi: first(b.name),
    p: [`Thank you for choosing TripPartner! Your booking request **${b.id}** is in. Pay the advance to confirm your seats.`],
    details: trip(b, [['Trip total', inr(b.total)], ['Advance to confirm', inr(b.adv)]]),
    note: b.holdUntil ? ['warn', `Your seats are held until **${new Date(b.holdUntil).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', day: 'numeric', month: 'short' })}**. Pay the advance before then to keep them.`] : null,
    button: ['Pay the advance', `/pay/${b.id}/`], link: ['See all your trips', '/my-trips/'] }),
  booking_new_staff: b => ({ staff: true, pre: `${b.name} · ${b.pkgTitle}`, tag: ['New booking', 'brand'], title: `New booking ${b.id}`,
    details: [['Customer', b.name], ['Phone', b.phone], ['Email', b.email], ...trip(b).slice(1), ['Total', inr(b.total)], ['Advance', inr(b.adv)], ['Source', b.source || 'Website']],
    button: ['Open the booking', admin('bookings/' + b.id)] }),
  booking_stage: b => ({ pre: `Booking ${b.id} is now: ${STAGES[b.status] || 'updated'}`, tag: [STAGES[b.status] || 'Updated', 'info'], title: 'Your booking has moved ahead', hi: first(b.name),
    p: [`Your booking **${b.id}** is now at the stage **${STAGES[b.status] || b.status}**.`], steps: b.status, details: trip(b), button: ['View my trip', '/my-trips/'] }),
  booking_cancelled: b => ({ pre: `Booking ${b.id} has been cancelled`, tag: ['Cancelled', 'bad'], title: 'Your booking is cancelled', hi: first(b.name),
    p: [`Your booking **${b.id}** has been cancelled.`], details: trip(b),
    note: ['info', 'If you did not expect this, reply to this email or call us — we are happy to help.'], button: ['Plan another trip', '/'] }),

  proof_new_staff: d => ({ staff: true, pre: `${d.b.name} sent ${inr(d.p.amount)}`, tag: ['Payment proof', 'brand'], title: `Payment proof for ${d.b.id}`, amount: ['Amount', inr(d.p.amount)],
    details: [['Customer', d.b.name], ['Booking', d.b.id], ['Mode', d.p.mode], ['Paid on', d.p.paidAt]], button: ['Verify the payment', admin('proofs')] }),
  proof_approved: d => ({ pre: `Payment of ${inr(d.p.approvedAmount || d.p.amount)} verified`, tag: ['Payment verified', 'ok'], title: 'Payment received — thank you!', hi: first(d.b.name),
    p: [`We have verified your payment for booking **${d.b.id}**.`], amount: ['Amount received', inr(d.p.approvedAmount || d.p.amount)],
    details: trip(d.b, [['Receipt no.', d.p.receipt]]), button: ['Download receipt', `/receipt/${d.b.id}/${d.p.id}/`], link: ['View my trip', '/my-trips/'] }),
  proof_rejected: d => ({ pre: 'We could not verify your payment proof', tag: ['Action needed', 'bad'], title: 'We could not verify your payment', hi: first(d.b.name),
    p: [`The payment proof of **${inr(d.p.amount)}** you sent for booking **${d.b.id}** could not be verified.`], note: ['bad', `Reason: ${d.p.reason}`],
    details: trip(d.b), button: ['Send it again', `/pay/${d.b.id}/`] }),
  lead_new_staff: l => ({ staff: true, pre: `${l.name} · ${l.subject || 'website'}`, tag: ['New enquiry', 'brand'], title: `New enquiry ${l.id}`,
    details: [['Name', l.name], ['Phone', l.phone], ['Email', l.email], ['About', l.subject], ['When', l.month], ['People', l.pax]], quote: l.msg ? [{ name: l.name, text: l.msg }] : null,
    button: ['Open the enquiry', admin('leads/' + l.id)] }),

  /* ---------- online payments + balance ---------- */
  payment_received: d => ({ pre: `${inr(d.amount)} received for ${d.b.id}`, tag: ['Payment received', 'ok'], title: d.balance > 0 ? 'Payment received — thank you!' : 'Your trip is fully paid!', hi: first(d.b.name),
    p: [`We received your payment for booking **${d.b.id}**.`], amount: ['Amount received', inr(d.amount)],
    details: trip(d.b, [['Receipt no.', d.receipt], ['Balance due', d.balance > 0 ? inr(d.balance) : 'Nothing — fully paid']]),
    ...(d.balance > 0 ? { button: ['Pay the balance', d.link], link: ['View my trip', '/my-trips/'] } : { note: ['ok', 'Check-in is now open. Confirm your travellers and add an emergency contact — it takes a minute.'], button: ['Check in now', `/my-trips/checkin/${d.b.id}/`] }) }),
  payment_by_partner: d => ({ pre: `Your travel partner paid ${inr(d.amount)}`, tag: ['Paid by your partner', 'ok'], title: 'Your travel partner paid for you', hi: first(d.b.name),
    p: [`Your travel partner paid **${inr(d.amount)}** towards your booking **${d.b.id}**.`],
    details: trip(d.b, [['Receipt no.', d.receipt], ['Balance due', d.balance > 0 ? inr(d.balance) : 'Nothing — fully paid']]),
    button: d.balance > 0 ? ['Pay the rest', d.link] : ['Check in now', `/my-trips/checkin/${d.b.id}/`] }),
  payment_failed: d => ({ pre: `Your payment of ${inr(d.amount)} did not go through`, tag: ['Payment failed', 'bad'], title: 'Your payment did not go through', hi: first(d.b.name),
    p: [`Your payment of **${inr(d.amount)}** for booking **${d.b.id}** did not go through${d.reason ? ` (${d.reason})` : ''}.`],
    note: ['info', 'No money was taken for this attempt. If your bank shows a debit, it is returned to you automatically.'], details: trip(d.b), button: ['Try again', d.link] }),
  payment_staff: d => ({ staff: true, pre: `${inr(d.o.amount)} · ${d.o.booking_id}`, tag: ['Online payment', 'ok'], title: `Online payment for ${d.o.booking_id}`, amount: ['Amount', inr(d.o.amount)],
    details: [['Booking', d.o.booking_id], ['For', d.o.purpose], ['Also covers', d.o.covers && d.o.covers.length > 1 ? d.o.covers.slice(1).map(c => c.booking).join(', ') : ''], ['Payment id', d.paymentId], ['Gateway', d.o.gateway]],
    button: ['Open the booking', admin('bookings/' + d.o.booking_id)] }),
  balance_link: d => ({ pre: `${inr(d.balance)} due by ${fmtDate(d.due)}`, tag: ['Balance due', 'warn'], title: 'Your trip is coming up!', hi: first(d.b.name),
    p: [`Time to pay the balance for **${d.b.pkgTitle || 'your trip'}**. Pay by **${fmtDate(d.due)}** to keep your booking.`],
    amount: ['Balance due', inr(d.balance)], details: trip(d.b, [['Last day to pay', fmtDate(d.due)]]),
    ...(d.offered ? { p2: `**${d.offered}** offered to pay your balance. If it is not paid by ${fmtDate(d.fallback)}, please pay it yourself before ${fmtDate(d.due)}.` } : {}),
    button: ['Pay now', d.link], note: ['warn', 'If the balance is not paid by the due date, the booking is cancelled and the advance is not refunded.'] }),
  balance_reminder: d => ({ pre: `Reminder: ${inr(d.balance)} due by ${fmtDate(d.due)}`, tag: ['Reminder', 'warn'], title: 'Your balance is still due', hi: first(d.b.name),
    p: [`A friendly reminder — the balance for booking **${d.b.id}** is still open. Last day: **${fmtDate(d.due)}**.`],
    ...(d.offered ? { p2: `**${d.offered}** offered to pay it. If they have not paid by ${fmtDate(d.fallback)}, please pay it yourself.` } : {}),
    amount: ['Balance due', inr(d.balance)], details: trip(d.b), button: ['Pay now', d.link] }),
  balance_missed: d => ({ pre: `Booking ${d.b.id} cancelled — balance not paid`, tag: ['Cancelled', 'bad'], title: 'Your booking has been cancelled', hi: first(d.b.name),
    p: [`The balance for booking **${d.b.id}** was not paid by **${fmtDate(d.due)}**, so the booking has been cancelled under our booking terms. The advance is not refundable.`],
    details: trip(d.b), note: ['info', 'If you think this is a mistake, reply to this email or call us today.'] }),
  partner_pay_own: d => ({ pre: `Please pay your balance of ${inr(d.balance)}`, tag: ['Action needed', 'warn'], title: 'Please pay your own balance', hi: first(d.b.name),
    p: [`Your travel partner offered to pay your balance but has not paid it yet. To keep your seat, please pay it yourself by **${fmtDate(d.due)}**.`],
    amount: ['Balance due', inr(d.balance)], details: trip(d.b), button: ['Pay now', d.link] }),
  partner_fallback_payer: d => ({ pre: 'Your partner now pays their own balance', tag: ['Update', 'info'], title: 'Your partner now pays their own balance', hi: first(d.b.name),
    p: [`The last day to pay for your travel partner has passed, so we have asked them to pay their own balance. Please make sure your own balance is paid by **${fmtDate(d.due)}**.`],
    details: trip(d.b), button: ['See my payments', d.link] }),
  refund_sent: d => ({ pre: `Refund of ${inr(d.amount)} for ${d.b.id}`, tag: ['Refund', 'ok'], title: 'Your refund is on its way', hi: first(d.b.name),
    p: [`We have refunded **${inr(d.amount)}** for booking **${d.b.id}**.`], amount: ['Refund', inr(d.amount)], details: trip(d.b, [['Reason', d.reason]]),
    note: ['info', 'Online refunds reach your bank account or card in 5–7 working days.'] }),

  /* ---------- trip operations ---------- */
  checkin_open: b => ({ pre: 'Check in now — it takes a minute', tag: ['Check-in open', 'ok'], title: 'You are all set — please check in', hi: first(b.name),
    p: ['Your trip is fully paid — thank you! Please check in now: confirm every traveller’s name, gender and age, and add an emergency contact.'],
    details: trip(b), button: ['Check in now', `/my-trips/checkin/${b.id}/`], note: ['info', 'It saves time at the pickup point. Rooms are allotted before departure; you meet your roommates at pickup.'] }),
  room_proposal: d => ({ staff: true, pre: `${d.by} proposed a room change`, tag: ['Room proposal', 'brand'], title: `Room proposal — ${d.trip}`,
    details: [['Trip', d.trip], ['Date', fmtDate(d.date)], ['Proposed by', d.by], ['Change', d.what]], quote: d.note ? [{ name: d.by, text: d.note }] : null,
    button: ['Approve or reject', admin('rooms')] }),

  /* ---------- Trip Partner ---------- */
  partner_request: d => ({ pre: `${d.from} wants to be your travel partner`, tag: ['Partner request', 'brand'], title: `${d.from} wants to travel with you`,
    p: [`**${d.from}** sent you a Trip Partner request for **${d.trip}**.`, d.payMode === 'both' ? `${d.from} also offers to **pay your remaining balance**.` : ''],
    details: [['Trip', d.trip], ['Date', fmtDate(d.date)], ['Payment', d.payMode === 'both' ? `${d.from} pays both balances` : 'Each pays their own']],
    button: ['See profile & reply', d.link], note: ['info', 'A match is final once accepted. Contact details are never shared.'] }),
  partner_matched: d => ({ pre: `You and ${d.name} are travel partners`, tag: ['It’s a match!', 'ok'], title: `You are matched with ${d.name}!`,
    p: [`You and **${d.name}** are now travel partners for **${d.trip}**.`, d.pays ? `Note: ${d.pays}.` : ''], details: [['Trip', d.trip], ['Date', fmtDate(d.date)], ['Partner', d.name]],
    button: ['Say hello in the trip chat', d.link] }),
  partner_declined: d => ({ pre: 'Your Trip Partner request was declined', tag: ['Request declined', 'info'], title: 'Your request was declined',
    p: [`**${d.name}** declined your Trip Partner request. Other travellers on your trip may still be open — have a look.`], button: ['Find another partner', '/my-trips/'] }),
  partner_expired: d => ({ pre: 'A Trip Partner request closed', tag: ['Request closed', 'info'], title: 'A Trip Partner request closed', p: [d.reason ? `Reason: ${d.reason}` : 'The request is no longer open.'],
    button: ['See my trip', '/my-trips/'] }),
  partner_chat: d => ({ pre: `${d.name}: ${String(d.text || '').slice(0, 80)}`, tag: [d.ask ? 'New question' : 'New message', 'info'], title: d.ask ? `${d.name} asked you a question` : `New message from ${d.name}`,
    quote: [{ name: d.name, text: d.re ? `↩ ${d.re}\n**${d.text}**` : d.text }], button: [d.ask ? 'Answer with one tap' : 'Reply in the trip chat', d.link] }),
  partner_profile_approved: d => ({ pre: 'Your Trip Partner profile is live', tag: ['Profile approved', 'ok'], title: 'Your Trip Partner profile is live', hi: first(d.name),
    p: ['Your profile is approved. Travellers on your trip can now see it, and you can send requests.'], button: ['Find your partner', '/my-trips/'] }),
  partner_profile_rejected: d => ({ pre: 'Your Trip Partner profile needs a change', tag: ['Action needed', 'warn'], title: 'Your profile needs a small change', hi: first(d.name),
    p: ['We could not approve your Trip Partner profile yet.'], note: ['warn', `Reason: ${d.reason}`], button: ['Edit my profile', '/my-trips/'] }),
  partner_profile_review: d => ({ staff: true, pre: `${d.name} saved a profile`, tag: ['Profile to review', 'brand'], title: `Trip Partner profile to review — ${d.name}`,
    p: [`**${d.name}** saved a Trip Partner profile that needs approval.`], button: ['Review the profile', admin('trip-partner')] }),
  partner_new_member: d => ({ pre: `A new traveller is open for a partner on ${fmtDate(d.date)}`, tag: ['New traveller', 'ok'], title: 'Someone new is looking for a partner',
    p: [`Good news — a new traveller on **${d.trip}** is now looking for a travel partner. Have a look and send a request before someone else does.`],
    details: [['Trip', d.trip], ['Date', fmtDate(d.date)]], button: ['See their profile', d.link] }),
  partner_pool_open: d => ({ pre: `A traveller is looking for a partner on ${fmtDate(d.date)}`, tag: ['Partner available', 'ok'], title: 'A travel partner is waiting',
    p: [`Someone just opened for a travel partner on **${d.trip}**, the date you asked about.`], details: [['Trip', d.trip], ['Date', fmtDate(d.date)]], button: ['See the date & book', d.link] }),
  partner_cancelled: d => ({ pre: 'Your travel partner cancelled', tag: ['Partner cancelled', 'warn'], title: 'Your travel partner cancelled',
    p: ['Your travel partner cancelled their booking — sorry about that! You are back in the partner pool of your trip and can choose a new partner.'], button: ['Choose a new partner', d.link] }),
  partner_date_shift: d => ({ pre: `Your trip date is now ${fmtDate(d.date)}`, tag: ['Date changed', 'info'], title: 'Your trip date has changed',
    p: [`Your booking **${d.ref}** moved to a new date.`],
    details: [['Booking', d.ref], ['Trip', d.trip], ['Old date', fmtDate(d.from)], ['New date', fmtDate(d.date)], ['New total', inr(d.total)], ['Difference', d.diff > 0 ? `${inr(d.diff)} more (added to your balance)` : d.diff < 0 ? `${inr(-d.diff)} less` : 'No change']],
    button: ['View my trip', d.link] }),
  /* ---------- safety, conversion and trip-day messages ---------- */
  partner_report_staff: d => ({ staff: true, pre: `${d.from} reported ${d.about}`, tag: ['Partner report', 'bad'], title: `Trip Partner report — ${d.about}`,
    p: [`**${d.from}** reported **${d.about}**.`], details: [['Trip', d.trip], ['Date', fmtDate(d.date)], ['Reason', d.reasonLabel], ['Blocked', d.block ? 'Yes' : 'No'], ['Matched', d.match ? 'Yes' : 'No']],
    ...(d.note ? { quote: [{ name: d.from, text: d.note }] } : {}), ...(d.endAsk ? { note: ['warn', 'They are matched and ask our team to end the match.'] } : {}), button: ['Open reports', admin('trip-partner')] }),
  partner_match_ended: d => ({ pre: 'Your Trip Partner match has been ended', tag: ['Match ended', 'warn'], title: 'Your Trip Partner match has been ended',
    p: [`Our team has ended your Trip Partner match with **${d.name}**.`], details: [['Trip', d.trip], ['Date', fmtDate(d.date)], ...(d.reason ? [['Reason', d.reason]] : [])],
    note: ['ok', d.open ? 'Your seat is safe. You are back in the partner pool and can choose a new partner.' : 'Your seat is safe — you travel as booked.'], button: d.open ? ['Choose a new partner', d.link] : ['View my trip', '/my-trips/'] }),
  partner_paid_refund: d => ({ pre: `About the ${inr(d.amount)} you paid for ${d.name}`, tag: ['Partner cancelled', 'warn'], title: `${d.name} cancelled their booking`, hi: first(d.b.name),
    p: [`Your travel partner **${d.name}** cancelled booking **${d.ref}**. You had paid towards their balance (pay for both).`], amount: ['You paid for them', inr(d.amount)],
    note: ['info', 'Under the Trip Partner terms, the refundable part of this amount comes back **to you**, not to them, as per the cancellation policy. Our team will contact you about the refund.'],
    details: trip(d.b), button: ['View my trip', d.link] }),
  partner_none: d => ({ pre: `Your trip on ${fmtDate(d.date)} is confirmed`, tag: ['Trip confirmed', 'ok'], title: 'No partner this time — your trip is confirmed',
    p: [`Partner requests for **${d.trip}** have closed and no partner was matched for you this time.`], details: [['Trip', d.trip], ['Date', fmtDate(d.date)]],
    note: ['ok', 'Your trip is confirmed exactly as booked. Our team assigns your room with travellers of the same gender, and you meet everyone at the pickup point.'], button: ['View my trip', d.link] }),
  partner_request_reminder: d => ({ pre: `${d.from} is waiting for your answer`, tag: ['Request waiting', 'brand'], title: `${d.from} is waiting for your answer`,
    p: [`**${d.from}** sent you a Trip Partner request and is waiting for your answer.`], details: [['Trip', d.trip], ['Date', fmtDate(d.date)], ['Requests close', fmtDate(d.cutoff)]],
    button: ['Accept or decline', d.link], note: ['info', 'A match is final once accepted. Contact details are never shared.'] }),
  waitlist_seat: d => ({ pre: `A seat opened on ${fmtDate(d.date)}`, tag: ['Seat available', 'ok'], title: 'A seat just opened up!', hi: first(d.name),
    p: [`Good news — a seat opened on **${d.trip}**, the sold-out date you were waiting for.`], details: [['Trip', d.trip], ['Date', fmtDate(d.date)]],
    note: ['warn', 'Seats go to whoever books first — book soon to get it.'], button: ['Book my seat', d.link] }),
  trip_reminder: d => ({ pre: 'Your trip starts tomorrow', tag: ['Trip tomorrow', 'brand'], title: 'Your trip starts tomorrow!', hi: first(d.b.name),
    p: ['Here is everything you need for tomorrow.'],
    details: trip(d.b, [['Pickup', d.pickup || 'Our team will share the pickup point and time'], ...(d.captain ? [['Trip Captain', d.captain + (d.captainPhone ? ' · ' + d.captainPhone : '')]] : []), ...(d.partner ? [['Travel partner', d.partner]] : [])]),
    p2: `**What to carry**\n${d.packing.map(x => '• ' + x).join('\n')}`,
    ...(d.balance > 0 ? { note: ['bad', `Balance still due: **${inr(d.balance)}** — please pay it before you leave.`], button: ['Pay balance', `/pay/${d.b.id}/`] }
      : !d.checkedIn ? { note: ['warn', 'You have not checked in yet — it takes a minute and saves time at pickup.'], button: ['Check in now', `/my-trips/checkin/${d.b.id}/`] }
      : { button: ['View my trip', '/my-trips/'] }) }),
  trip_review: d => ({ pre: `How was ${d.b.pkgTitle}?`, tag: ['Your review', 'brand'], title: 'Welcome back! How was your trip?', hi: first(d.b.name),
    p: [`Rate **${d.b.pkgTitle}**${d.partner ? ` and your travel partner **${d.partner}**` : ''} — it takes a minute and helps other travellers choose.`],
    button: ['Rate my trip', d.link] }),
};

/* ---------- layout ---------- */
const STEPS = ['Requested', 'Confirmed', 'Advance paid', 'Vouchers', 'Completed'];
function stepsHtml(n) {
  const cells = STEPS.map((s, i) => { const done = i < n; return `<td align="center" style="padding:0 2px;font:600 11px/1.3 ${FONT};color:${done ? C.blueInk : C.muted}"><div style="height:6px;border-radius:3px;background:${done ? C.blue : C.line};margin-bottom:6px"></div>${esc(s)}</td>`; }).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 18px"><tr>${cells}</tr></table>`;
}
const btn = (label, url) => `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0 6px"><tr><td style="border-radius:12px;background:${C.orange}">
  <a href="${esc(link(url))}" style="display:inline-block;padding:14px 28px;font:700 15px/1 ${FONT};color:#ffffff;text-decoration:none;border-radius:12px">${esc(label)} &rarr;</a></td></tr></table>`;

function render(m, site = {}) {
  const tone = TONE[(m.tag && m.tag[1]) || 'info'] || TONE.info;
  const phone = site.phone && !String(site.phone).includes('00000') ? site.phone : '';
  const wa = site.whatsapp && !String(site.whatsapp).includes('00000') ? String(site.whatsapp).replace(/\D/g, '') : '';
  const mail = site.support || site.email || '';
  const P = s => (s ? `<p style="margin:0 0 14px;font:15px/1.65 ${FONT};color:${C.text}">${rich(s)}</p>` : '');
  const parts = [];
  if (m.tag) parts.push(`<span style="display:inline-block;padding:5px 12px;border-radius:999px;background:${tone[1]};color:${tone[0]};font:700 12px/1.2 ${FONT};letter-spacing:.04em;text-transform:uppercase">${esc(m.tag[0])}</span>`);
  parts.push(`<h1 style="margin:14px 0 16px;font:800 24px/1.3 ${FONT};color:${C.navy}">${esc(m.title)}</h1>`);
  if (m.hi) parts.push(P(`Hi ${m.hi},`));
  (m.p || []).forEach(s => parts.push(P(s)));
  if (m.p2) parts.push(P(m.p2));
  if (m.steps) parts.push(stepsHtml(+m.steps));
  if (m.code) parts.push(`<div style="margin:8px 0 18px;padding:18px;border-radius:14px;background:${C.blueSoft};text-align:center;font:800 34px/1 'Courier New',monospace;letter-spacing:10px;color:${C.blueInk}">${esc(m.code)}</div>`);
  if (m.amount) parts.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 16px"><tr><td style="padding:16px 18px;border-radius:14px;background:${tone[1]}">
    <div style="font:600 12px/1.2 ${FONT};color:${C.muted};text-transform:uppercase;letter-spacing:.06em">${esc(m.amount[0])}</div><div style="margin-top:6px;font:800 28px/1.1 ${FONT};color:${tone[0]}">${esc(m.amount[1])}</div></td></tr></table>`);
  (m.quote || []).forEach(q => parts.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 12px"><tr><td style="padding:14px 16px;border-radius:4px 14px 14px 14px;background:${C.card};border:1px solid ${C.line}">
    <div style="font:700 13px/1.2 ${FONT};color:${C.blueInk};margin-bottom:6px">${esc(q.name)}</div><div style="font:15px/1.6 ${FONT};color:${C.ink}">${rich(q.text)}</div></td></tr></table>`));
  const rows = (m.details || []).filter(r => r && r[1] !== '' && r[1] != null);
  if (rows.length) parts.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 8px;border:1px solid ${C.line};border-radius:14px;background:${C.card}">
    ${rows.map((r, i) => `<tr><td style="padding:11px 16px;${i ? `border-top:1px solid ${C.line};` : ''}font:13px/1.4 ${FONT};color:${C.muted};white-space:nowrap;vertical-align:top">${esc(r[0])}</td><td align="right" style="padding:11px 16px;${i ? `border-top:1px solid ${C.line};` : ''}font:700 14px/1.4 ${FONT};color:${C.navy}">${esc(r[1])}</td></tr>`).join('')}</table>`);
  if (m.note) { const t = TONE[m.note[0]] || TONE.info; parts.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:14px 0 4px"><tr><td style="padding:13px 16px;border-radius:12px;background:${t[1]};border-left:4px solid ${t[0]};font:14px/1.55 ${FONT};color:${C.ink}">${rich(m.note[1])}</td></tr></table>`); }
  if (m.button) parts.push(btn(m.button[0], m.button[1]));
  if (m.link) parts.push(`<p style="margin:10px 0 0;font:14px/1.5 ${FONT}"><a href="${esc(link(m.link[1]))}" style="color:${C.blue};text-decoration:none;font-weight:700">${esc(m.link[0])} &rarr;</a></p>`);
  if (!m.staff) parts.push(`<p style="margin:26px 0 0;font:15px/1.6 ${FONT};color:${C.text}">Happy travels,<br><b style="color:${C.navy}">Team TripPartner</b></p>`);

  const contact = [phone && `<a href="tel:${esc(String(phone).replace(/[^\d+]/g, ''))}" style="color:#ffffff;text-decoration:none">&#128222; ${esc(phone)}</a>`,
    wa && `<a href="https://wa.me/${esc(wa)}" style="color:#ffffff;text-decoration:none">&#128172; WhatsApp</a>`,
    mail && `<a href="mailto:${esc(mail)}" style="color:#ffffff;text-decoration:none">&#9993; ${esc(mail)}</a>`].filter(Boolean).join('&nbsp;&nbsp;&middot;&nbsp;&nbsp;');
  const footer = m.staff
    ? `<p style="margin:0;font:12px/1.6 ${FONT};color:#9aa9bd">Staff alert from the TripPartner dashboard. Change the alert address in Admin → Site settings → Notifications.</p>`
    : `${contact ? `<p style="margin:0 0 10px;font:600 13px/1.8 ${FONT};color:#ffffff">${contact}</p>` : ''}
       ${site.hours ? `<p style="margin:0 0 6px;font:12px/1.6 ${FONT};color:#9aa9bd">${esc(site.hours)}</p>` : ''}
       ${site.address ? `<p style="margin:0 0 12px;font:12px/1.6 ${FONT};color:#9aa9bd">${esc(site.address)}</p>` : ''}
       <p style="margin:0;font:12px/1.6 ${FONT};color:#9aa9bd"><a href="${esc(link('/my-trips/'))}" style="color:#8cbcff;text-decoration:none">My Trips</a>&nbsp;&middot;&nbsp;<a href="${esc(link('/'))}" style="color:#8cbcff;text-decoration:none">${esc(config.siteUrl.replace(/^https?:\/\//, ''))}</a><br>You get this email because of a booking or account at TripPartner.</p>`;

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${esc(m.title)}</title></head>
<body style="margin:0;padding:0;background:${C.bg};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(m.pre || m.title)}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.bg}"><tr><td align="center" style="padding:28px 12px">
 <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px">
  <tr><td style="background:#ffffff;border-radius:18px 18px 0 0;border-top:5px solid ${C.blue};padding:22px 28px 18px">
   <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td><a href="${esc(link('/'))}"><img src="cid:${LOGO_CID}" width="170" height="45" alt="TripPartner" style="display:block;border:0;width:170px;height:auto"></a></td>
   <td align="right" style="font:600 12px/1.4 ${FONT};color:${C.muted}">${m.staff ? 'Dashboard alert' : 'Explore &middot; Plan &middot; Travel &middot; Together'}</td></tr></table></td></tr>
  <tr><td style="background:#ffffff;padding:8px 28px 30px;border-top:1px solid ${C.line}"><div style="height:16px"></div>${parts.join('\n')}</td></tr>
  <tr><td style="background:${C.navy};border-radius:0 0 18px 18px;padding:22px 28px;text-align:center">${footer}</td></tr>
  <tr><td style="padding:14px 10px;text-align:center;font:11px/1.5 ${FONT};color:${C.muted}">&copy; ${new Date().getFullYear()} TripPartner. All rights reserved.</td></tr>
 </table></td></tr></table></body></html>`;
}

module.exports = { MAIL, render, LOGO_CID, LOGO_FILE };
