'use strict';
// Scheduled emails and texts around a booking.
//
// How it fits together:
//   1. A booking is made, cancelled or moved. `scheduleFor` finds every automation whose
//      conditions match and writes one outbox row per channel, with the moment it is due.
//   2. `processDue` runs from the job loop, renders each one and sends it. The outbox has a unique
//      key on (automation, booking, channel), so a second run can never send the same thing twice.
//   3. Texts are held until 8am in the recipient's own timezone, and anyone who has replied STOP
//      is never texted again.
const db = require('../db');
const T = require('../lib/time');
const { esc, clampStr, int, baseUrl, isEmail } = require('../lib/util');
const { sendEmail, layout } = require('../lib/email');
const sms = require('../lib/sms');
const config = require('../lib/config');
const B = require('./business');
const UP = require('./uploads');
const fs = require('fs');

const QUIET_START = () => int(process.env.SMS_QUIET_START_HOUR, 8, 0, 23);   // do not text before
const QUIET_END = () => int(process.env.SMS_QUIET_END_HOUR, 21, 1, 24);      // or after
const MAX_ATTEMPTS = 4;
const TRIGGERS = {
  booked: 'When it is booked', before: 'Before the appointment', after: 'After the appointment', cancelled: 'When it is cancelled', rescheduled: 'When it is moved',
  // Set after the call, by the host's text reply or from Bookings. Timed from the moment it is marked.
  no_show: 'When marked a no-show', not_booked: 'When they showed up but have not booked yet', won: 'When they booked on the call',
};
// The outcome each of those triggers waits for, and the triggers tied to a call's outcome.
const OUTCOME_OF = { no_show: 'no_show', not_booked: 'not_booked', won: 'booked' };
const TRIGGER_OF = { no_show: 'no_show', not_booked: 'not_booked', booked: 'won' };
// 'invalid': not a real sales call (already a client, or meant for another department). No follow-ups.
const OUTCOMES = ['booked', 'not_booked', 'no_show', 'invalid'];

// ---------------------------------------------------------------- merge fields

// Shown in the editor so nobody has to guess the spelling.
const VARIABLES = [
  ['first_name', 'Their first name'],
  ['last_name', 'Their last name'],
  ['full_name', 'Their full name'],
  ['email', 'Their email'],
  ['phone', 'Their mobile number'],
  ['session', 'What they booked, e.g. Engagement Session'],
  ['duration', 'How long it runs, e.g. 90 minutes'],
  ['when', 'Full date and time in their timezone'],
  ['date', 'Just the date, e.g. Saturday, October 3'],
  ['time', 'Just the time, e.g. 3:00 PM'],
  ['weekday', 'e.g. Saturday'],
  ['time_tz', 'The time with its timezone, e.g. 3:00 PM CST'],
  ['timezone', 'Their timezone'],
  ['meeting', 'What this is: call, tour, consultation or session'],
  ['phone_note', 'A line asking them to keep their phone close (only when we are calling them)'],
  ['pickup_note', 'The same, shorter, for texts (only when we are calling them)'],
  ['market', 'The calendar it is on, e.g. Houston'],
  ['location', 'Where it happens'],
  ['host', 'Who is running it'],
  ['sign_off', 'Sign-off: the host\'s name and the company, or just the company when no person is assigned'],
  ['from_name', 'Short sign-off for texts: "Ben at Weddings Unlimited", or just the company'],
  ['host_first_name', 'The host\'s first name (empty for a market calendar)'],
  ['services', 'Services they showed interest in'],
  ['booking_number', 'Their booking number, when they gave one'],
  ['manage_url', 'Link to reschedule or cancel'],
  ['rebook_url', 'Link to book a new time on the same booking page'],
  ['quote_url', 'Link to their quote, when they have one'],
  ['business_name', 'Your business name'],
  ['business_phone', 'Your phone number'],
  ['business_email', 'Your email'],
  ['website', 'Your website'],
];

/** "3:00 PM CST": a bare "3:00 PM" is ambiguous for anyone booking from another timezone. */
function timeWithZone(ms, tz) {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(ms));
}

/**
 * What to call the appointment in a message. A page can set its own word (settings.noun);
 * otherwise a booking page named "Tour ..." is a tour, a session is a session, and the rest are calls.
 */
function meetingNoun(et) {
  if (!et) return 'appointment';
  const settings = typeof et.settings === 'string' ? db.json(et.settings, {}) : (et.settings || {});
  const own = String(settings.noun || '').trim().toLowerCase();
  if (own) return own.slice(0, 24);
  if (et.kind === 'session') return 'session';
  const name = String(et.name || '');
  if (/\btours?\b/i.test(name)) return 'tour';
  if (/\bconsult/i.test(name)) return 'consultation';
  if (/\btasting\b/i.test(name)) return 'tasting';
  return 'call';
}

// People screen calls from numbers they do not know, which reads to us as a no-show.
const PICKUP_NOTE = 'Our call may show as an unknown number, so please pick up.';
const PHONE_NOTE = 'Please keep your phone close. Our call may come from a number you have not saved, so please pick up.';

/** "we will call you at 12142457818" reads as a typo; "(214) 245-7818" reads as their number. */
function prettyLocation(location) {
  const text = String(location || '');
  if (!/^phone call/i.test(text.trim())) return text;   // addresses and meeting links are left exactly as written
  return text.replace(/(?<!\d)(?:\+?1[\s.-]?)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})(?!\d)/g, '($1) $2-$3');
}

/** A text, rendered. An empty merge field must not leave a double space behind. */
function smsText(template, ctx) {
  const r = render(template, ctx);
  return { text: r.text.replace(/[ \t]{2,}/g, ' ').replace(/ +([.,!?])/g, '$1').trim(), unknown: r.unknown };
}

// ---------------------------------------------------------------- attachments

// Twilio takes 5MB for a whole picture message, words included, so leave a little room.
const PICTURE_MAX_BYTES = 4.5 * 1024 * 1024;
const ATTACH_ON = ['both', 'email', 'sms'];
const ATTACHMENT_RE = /^\/u\/(\d+)\/([0-9a-f]{24}\.(png|jpg|gif|pdf))$/;

/** A safe file name for an email attachment, always ending in the file's real type. */
function attachmentName(name, ext) {
  const base = String(name || '').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^\w .()-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${base || 'attachment'}.${ext}`;
}

/**
 * The file an automation sends along, or null when it has none (or the file is gone, or it is
 * another company's). `email` and `sms` say which messages carry it.
 */
function attachmentOf(a, business) {
  const m = ATTACHMENT_RE.exec(String((a && a.attachment_url) || ''));
  if (!m || !business || Number(m[1]) !== Number(business.id)) return null;
  const hit = UP.resolve(m[1], m[2]);
  if (!hit) return null;
  const on = ATTACH_ON.includes(a.attachment_on) ? a.attachment_on : 'both';
  let bytes = 0;
  try { bytes = fs.statSync(hit.file).size; } catch { return null; }
  return {
    path: m[0], file: hit.file, type: hit.type, ext: m[3], bytes, on,
    name: attachmentName(a.attachment_name, m[3]), picture: m[3] !== 'pdf',
    email: on !== 'sms', sms: on !== 'email',
    // The customer's link is on the company's own domain; Twilio collects from the platform's.
    link: B.linkFor(business, m[0]), fetch_url: `${baseUrl()}${m[0]}`,
  };
}

/**
 * A text ready to send: the words, and how its attachment travels. A picture goes inside the
 * text itself (a picture message) to US and Canadian numbers; a PDF, a picture too big for that,
 * or a number elsewhere gets a link on the last line instead. `mode` is 'picture', 'link' or null.
 */
function textFor(a, ctx, to) {
  const r = smsText(a.sms_body, ctx);
  const att = r.text ? attachmentOf(a, ctx._business) : null;
  if (!att || !att.sms) return { text: r.text, unknown: r.unknown, mediaUrl: null, mode: null };
  const picture = att.picture && att.bytes <= PICTURE_MAX_BYTES && /^https:\/\//.test(att.fetch_url) && (!to || String(to).startsWith('+1'));
  if (picture) return { text: r.text, unknown: r.unknown, mediaUrl: att.fetch_url, mode: 'picture' };
  return { text: `${r.text}\n${att.link}`, unknown: r.unknown, mediaUrl: null, mode: 'link' };
}

/** The attachment as the email sender wants it, or nothing. */
function emailAttachments(a, business) {
  const att = attachmentOf(a, business);
  if (!att || !att.email) return undefined;
  try { return [{ filename: att.name, content: fs.readFileSync(att.file) }]; } catch { return undefined; }
}

/** Everything a template can refer to, for one booking. */
function contextFor(booking) {
  const business = B.byId(booking.business_id);
  const et = db.get('SELECT * FROM event_types WHERE id = ?', booking.event_type_id);
  const host = booking.host_user_id ? db.get('SELECT name, is_resource FROM users WHERE id = ?', booking.host_user_id) : null;
  const cal = host ? db.get('SELECT name FROM calendar_profiles WHERE user_id = ? AND business_id = ?', booking.host_user_id, booking.business_id) : null;
  const lead = booking.lead_id ? db.get('SELECT * FROM leads WHERE id = ?', booking.lead_id) : null;
  const quote = booking.quote_id ? db.get('SELECT token FROM quotes WHERE id = ?', booking.quote_id) : null;
  const answers = db.json(booking.answers, {});
  const leadAnswers = lead ? db.json(lead.answers, {}) : {};
  const tz = booking.invitee_tz || business.timezone;
  const start = Date.parse(booking.start_utc);

  // "What services they were interested in" can come from the form's multi-select, from the
  // session they bought, or from the line items on a quote. Gather all three.
  const services = new Set();
  for (const src of [answers, leadAnswers]) {
    for (const v of Object.values(src || {})) {
      if (Array.isArray(v)) v.forEach((x) => x && services.add(String(x)));
    }
  }
  if (answers.session) services.add(String(answers.session));
  if (booking.quote_id) {
    for (const row of db.all(`SELECT s.name FROM services s WHERE s.business_id = ? AND s.id IN (
      SELECT CAST(json_extract(value, '$.service_id') AS INTEGER) FROM json_each((SELECT items FROM quotes WHERE id = ?)))`, booking.business_id, booking.quote_id)) {
      if (row.name) services.add(row.name);
    }
  }
  const serviceList = [...services].filter(Boolean);

  const first = String(booking.name || '').trim().split(/\s+/)[0] || '';
  const location = prettyLocation(booking.location);
  const person = host && !host.is_resource && String(host.name || '').trim() ? String(host.name).trim() : '';
  return {
    _booking: booking, _business: business, _et: et, _lead: lead, _services: serviceList,
    _calendar_name: cal ? cal.name : null, _start: start, _tz: tz,
    first_name: first,
    last_name: String(booking.name || '').trim().split(/\s+/).slice(1).join(' '),
    full_name: booking.name || '',
    email: booking.email || '',
    phone: booking.phone || '',
    session: et ? et.name : 'your appointment',
    duration: et ? `${et.duration_min} minutes` : '',
    when: T.formatDateTime(start, tz),
    date: T.formatDateTime(start, tz, { hour: undefined, minute: undefined, timeZoneName: undefined, year: undefined }),
    time: T.formatTime(start, tz),
    time_tz: timeWithZone(start, tz),
    weekday: new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(new Date(start)),
    timezone: tz,
    meeting: meetingNoun(et),
    phone_note: /^phone call/i.test(location) ? PHONE_NOTE : '',
    pickup_note: /^phone call/i.test(location) ? PICKUP_NOTE : '',
    market: cal ? cal.name : '',
    location,
    host: host && !host.is_resource ? host.name : (cal ? cal.name : ''),
    // Signed by the person on the call now (a handed-off call signs as the new host), or by the
    // company alone when nobody is: market calendars like "Houston" are not people.
    host_first_name: person ? person.split(/\s+/)[0] : '',
    sign_off: person ? `${person}\n${business.name}` : business.name,
    from_name: person ? `${person.split(/\s+/)[0]} at ${business.name}` : business.name,
    services: serviceList.join(', '),
    booking_number: answers.booking_number ? String(answers.booking_number) : '',
    manage_url: B.linkFor(business, `/booking/${booking.token}`),
    rebook_url: et ? B.pageUrl(business, et.kind === 'session' ? `s/${et.slug}` : et.slug) : B.pageUrl(business),
    quote_url: quote ? B.linkFor(business, `/q/${quote.token}`) : '',
    business_name: business.name,
    business_phone: business.phone || '',
    business_email: business.email || '',
    website: business.website || '',
  };
}

/**
 * Replace {{name}} and {{name|fallback}}. Values are escaped for email and left raw for texts.
 * An unknown name renders empty and is reported, so the preview can warn about a typo rather than
 * shipping "Hi {{frist_name}}" to a customer.
 */
function render(template, ctx, { html = false } = {}) {
  const unknown = new Set();
  const out = String(template || '').replace(/\{\{\s*([a-z0-9_]+)\s*(?:\|([^}]*))?\}\}/gi, (_, rawName, fallback) => {
    const name = rawName.toLowerCase();
    if (!(name in ctx) || String(name).startsWith('_')) {
      if (!(name in ctx)) unknown.add(name);
      return fallback !== undefined ? String(fallback).trim() : '';
    }
    const v = ctx[name];
    const s = v === null || v === undefined || v === '' ? (fallback !== undefined ? String(fallback).trim() : '') : String(v);
    return html ? esc(s) : s;
  });
  return { text: out, unknown: [...unknown] };
}

// ---------------------------------------------------------------- conditions

const norm = (s) => String(s || '').trim().toLowerCase();

function hydrateAutomation(a) {
  if (!a) return a;
  const parse = (v, f) => (typeof v === 'string' ? db.json(v, f) : (v ?? f));
  a.event_type_ids = parse(a.event_type_ids, []);
  a.calendar_ids = parse(a.calendar_ids, []);
  a.service_match = parse(a.service_match, []);
  return a;
}

/** Does this automation apply to this booking? */
function matches(a, ctx) {
  const bk = ctx._booking;
  // A vendor's appointments have their own reminders (services/vendors.js). The company's
  // automations are about its own tours and calls, so one only applies here when it names the page.
  if (ctx._et && ctx._et.vendor_id && !a.event_type_ids.map(Number).includes(Number(bk.event_type_id))) return false;
  if (a.calls_only && ctx._et && ctx._et.kind === 'session') return false;
  if (a.event_type_ids.length && !a.event_type_ids.map(Number).includes(Number(bk.event_type_id))) return false;
  if (a.calendar_ids.length) {
    const cal = db.get('SELECT id FROM calendar_profiles WHERE user_id = ? AND business_id = ?', bk.host_user_id, bk.business_id);
    if (!cal || !a.calendar_ids.map(Number).includes(Number(cal.id))) return false;
  }
  if (a.service_match.length) {
    const have = ctx._services.map(norm);
    const want = a.service_match.map(norm).filter(Boolean);
    // Substring both ways, so "photo booth" matches "Photo Booth (3 hours)".
    const hit = (w) => have.some((h) => h === w || h.includes(w) || w.includes(h));
    if (a.match_mode === 'all' ? !want.every(hit) : !want.some(hit)) return false;
  }
  return true;
}

// ---------------------------------------------------------------- scheduling

/** When is this automation due for this booking, in epoch ms? */
function dueAt(a, ctx, now = Date.now()) {
  const start = ctx._start;
  switch (a.trigger) {
    case 'booked': case 'cancelled': case 'rescheduled': case 'no_show': case 'not_booked': case 'won': return now + Math.max(0, a.offset_min) * 60000;
    case 'before': return start - Math.max(0, a.offset_min) * 60000;
    case 'after': return start + Math.max(0, a.offset_min) * 60000;
    default: return now;
  }
}

/**
 * Push a texting time into the allowed window, in the recipient's own timezone.
 * A message due at 5:30am waits for 8am; one due at 10pm waits for 8am tomorrow.
 */
function holdForQuietHours(ms, tz) {
  if (!T.isValidTz(tz)) return ms;
  const startH = QUIET_START();
  const endH = QUIET_END();
  if (startH >= endH) return ms;
  const z = T.utcToZoned(ms, tz);
  if (z.minutes < startH * 60) return T.zonedToUtc(z.date, startH * 60, tz);
  if (z.minutes >= endH * 60) return T.zonedToUtc(T.addDays(z.date, 1), startH * 60, tz);
  return ms;
}

function channelsOf(a) {
  return a.channel === 'both' ? ['email', 'sms'] : [a.channel];
}

/**
 * Queue every automation that matches this booking for the given trigger.
 * Returns what was queued and what was skipped, which the tests and the admin both use.
 * `only` limits it to one automation, for a booking that was made before that automation existed:
 * then a time that has already passed is always skipped, never sent late.
 */
function scheduleFor(booking, trigger, { now = Date.now(), only = null } = {}) {
  // A call marked not valid (already a client, or the wrong department) never gets anything.
  const current = booking.id ? db.get('SELECT outcome FROM bookings WHERE id = ?', booking.id) : null;
  if ((current ? current.outcome : booking.outcome) === 'invalid') return { queued: 0, skipped: [{ reason: 'marked not a valid call' }] };
  // Someone who has booked is a client now: nothing chases them about this call.
  if (SALES_FOLLOW_UPS.includes(trigger) && bookedSince(booking, trigger)) return { queued: 0, skipped: [{ reason: 'they have booked' }] };
  const rows = db.all("SELECT * FROM message_automations WHERE business_id = ? AND active = 1 AND trigger = ? ORDER BY sort, id", booking.business_id, trigger)
    .filter((a) => !only || a.id === only).map(hydrateAutomation);
  if (!rows.length) return { queued: 0, skipped: [] };
  const page = booking.event_type_id ? db.get('SELECT business_id FROM event_types WHERE id = ?', booking.event_type_id) : null;
  if (page && page.business_id !== booking.business_id) {
    console.error(`[isolation] nothing queued: booking ${booking.id} (company ${booking.business_id}) is on a page of company ${page.business_id}`);
    return { queued: 0, skipped: [{ reason: 'the booking is on another company\'s page' }] };
  }
  const ctx = contextFor(booking);
  const result = { queued: 0, skipped: [] };

  for (const a of rows) {
    if (!matches(a, ctx)) { result.skipped.push({ automation: a.id, reason: 'conditions did not match' }); continue; }
    for (const channel of channelsOf(a)) {
      const to = channel === 'sms' ? sms.normalizeNumber(booking.phone) : (isEmail(booking.email) ? booking.email : null);
      if (!to) { result.skipped.push({ automation: a.id, channel, reason: channel === 'sms' ? 'no usable mobile number' : 'no email address' }); continue; }
      // An email-and-text automation keeps sending its emails while texting is not connected yet.
      if (channel === 'sms' && !sms.configured(booking.business_id)) { result.skipped.push({ automation: a.id, channel, reason: 'texting is not connected yet' }); continue; }
      if (channel === 'sms' && !B.canText(B.byId(booking.business_id))) { result.skipped.push({ automation: a.id, channel, reason: 'texting is not turned on for this company' }); continue; }
      if (channel === 'sms' && isOptedOut(booking.business_id, to)) { result.skipped.push({ automation: a.id, channel, reason: 'they replied STOP' }); continue; }
      if (channel === 'sms' && !(a.sms_body || '').trim()) { result.skipped.push({ automation: a.id, channel, reason: 'no text written' }); continue; }
      if (channel === 'email' && !(a.body_html || '').trim()) { result.skipped.push({ automation: a.id, channel, reason: 'no email written' }); continue; }

      let due = dueAt(a, ctx, now);
      // A "3 days before" rule on a booking made tomorrow has already passed. Normally it goes out
      // now rather than being dropped; with skip_if_late it is skipped, so a call booked an hour out
      // does not get the 3-day, 1-day and 2-hour reminders all at once. Never after it has started.
      if (a.trigger === 'before' && due < now && a.skip_if_late) { result.skipped.push({ automation: a.id, channel, reason: 'booked too close to the appointment for this one' }); continue; }
      if (a.trigger === 'before' && due < now) due = ctx._start > now ? now : 0;
      if (only && dueAt(a, ctx, now) < now) { result.skipped.push({ automation: a.id, channel, reason: 'its time has already passed' }); continue; }
      if (!due) { result.skipped.push({ automation: a.id, channel, reason: 'the appointment already started' }); continue; }
      if (channel === 'sms') {
        due = holdForQuietHours(due, ctx._tz);
        // A reminder text for a 7am call would otherwise be held until 8am, after the call.
        if (a.trigger === 'before' && due > ctx._start) { result.skipped.push({ automation: a.id, channel, reason: 'quiet hours would hold this text until after the appointment' }); continue; }
      }

      // One dropped only because the automation was edited may be queued again; one a person
      // cancelled by hand, or that already went out, stays as it is.
      if (only) db.run("DELETE FROM scheduled_messages WHERE automation_id = ? AND booking_id = ? AND channel = ? AND status = 'cancelled' AND skip_reason = 'the automation was edited'", a.id, booking.id, channel);
      const r = db.run(`INSERT OR IGNORE INTO scheduled_messages (business_id, automation_id, booking_id, lead_id, channel, to_addr, send_after, due_at)
        VALUES (?,?,?,?,?,?,?,?)`, booking.business_id, a.id, booking.id, booking.lead_id, channel, to, due, new Date(due).toISOString());
      if (r.changes) result.queued++;
    }
  }
  return result;
}

/**
 * Queue one before/after automation for the upcoming bookings that were made before it was added
 * or changed. Safe to run twice: what is already queued, sent or cancelled by hand is left alone.
 */
function queueForExisting(automation, { now = Date.now() } = {}) {
  const out = { bookings: 0, queued: 0, skipped: 0 };
  if (!automation || !automation.active || !['before', 'after'].includes(automation.trigger)) return out;
  const rows = db.all("SELECT * FROM bookings WHERE business_id = ? AND status = 'confirmed' AND start_utc > ? ORDER BY start_utc", automation.business_id, new Date(now).toISOString());
  for (const b of rows) {
    const { queued } = scheduleFor(b, automation.trigger, { now, only: automation.id });
    if (queued) { out.bookings++; out.queued += queued; } else out.skipped++;
  }
  return out;
}

/** Drop anything still waiting for a booking that is no longer happening. */
function cancelQueued(bookingId, reason = 'the booking was cancelled') {
  return db.run("UPDATE scheduled_messages SET status = 'cancelled', skip_reason = ? WHERE booking_id = ? AND status = 'queued'", clampStr(reason, 200), bookingId).changes;
}

/**
 * A moved booking needs its before/after messages recomputed against the new time. That includes
 * reminders that already went out for the old time: the outbox key is automation + booking +
 * channel, so a "1 day before" sent for Friday would otherwise block the one for the new Tuesday.
 * What was sent stays on the booking's history, marked with the time it was sent for.
 */
function rescheduleQueued(booking, { previousStart } = {}) {
  // What already went out stays on the booking's history. Taking the automation off the row frees
  // the outbox key for the new time, so its name and the time it was sent for are kept on the row.
  db.run(`UPDATE scheduled_messages SET automation_name = (SELECT name FROM message_automations a WHERE a.id = scheduled_messages.automation_id),
      for_start = COALESCE(?, for_start), automation_id = NULL
    WHERE booking_id = ? AND status = 'sent' AND automation_id IN (SELECT id FROM message_automations WHERE trigger IN ('before', 'after'))`, previousStart || null, booking.id);
  db.run(`DELETE FROM scheduled_messages WHERE booking_id = ?
    AND automation_id IN (SELECT id FROM message_automations WHERE trigger IN ('before', 'after'))`, booking.id);
  cancelQueued(booking.id, 'the booking moved, so this was rescheduled');
  db.run("DELETE FROM scheduled_messages WHERE booking_id = ? AND status = 'cancelled' AND skip_reason LIKE 'the booking moved%'", booking.id);
  const out = { before: 0, after: 0 };
  out.before = scheduleFor(booking, 'before').queued;
  out.after = scheduleFor(booking, 'after').queued;
  return out;
}

/**
 * Put a number on a company's do-not-text list and drop whatever texts are waiting for it.
 * Returns how many queued texts were dropped.
 */
function noteOptOut(businessId, phone, reason = 'replied STOP') {
  if (!businessId || !phone) return 0;
  db.run('INSERT OR IGNORE INTO sms_optouts (business_id, phone, reason) VALUES (?,?,?)', businessId, phone, reason);
  return db.run("UPDATE scheduled_messages SET status = 'cancelled', skip_reason = 'they replied STOP' WHERE channel = 'sms' AND status = 'queued' AND to_addr = ? AND business_id = ?", phone, businessId).changes;
}
/** Twilio refusing a text because the person texted STOP to the number (its error 21610). */
const isUnsubscribedError = (e) => !!e && (String(e.code) === '21610' || /unsubscribed recipient/i.test(String(e.message || '')));

/**
 * Catch up the do-not-text list from the text history: anyone Twilio refused as unsubscribed, when
 * their STOP never reached us (the number's replies go somewhere else). Someone who has had a text
 * delivered since is left alone, because they must have texted START. Runs once.
 */
function backfillOptOuts() {
  if (db.get("SELECT 1 x FROM app_settings WHERE key = 'optouts_backfilled'")) return 0;
  let n = 0;
  const rows = db.all(`SELECT business_id, to_addr, MAX(id) last FROM sms_log
    WHERE direction = 'out' AND business_id IS NOT NULL AND to_addr IS NOT NULL AND (error_code = '21610' OR error LIKE '%unsubscribed recipient%')
    GROUP BY business_id, to_addr`);
  for (const r of rows) {
    if (db.get("SELECT 1 x FROM sms_log WHERE business_id = ? AND to_addr = ? AND direction = 'out' AND status = 'delivered' AND id > ?", r.business_id, r.to_addr, r.last)) continue;
    if (isOptedOut(r.business_id, r.to_addr)) continue;
    noteOptOut(r.business_id, r.to_addr, 'opted out at Twilio');
    n++;
  }
  db.run("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('optouts_backfilled', datetime('now'))");
  if (n) console.log(`[sms] ${n} number(s) Twilio had as unsubscribed are now on the do-not-text list`);
  return n;
}

// ---------------------------------------------------------------- people who have booked

const SALES_FOLLOW_UPS = ['no_show', 'not_booked'];
const BOOKED_LOOKBACK_MS = 90 * 86400000;
const contactKeys = ({ email, phone, phones } = {}) => {
  const out = [];
  const e = String(email || '').trim().toLowerCase();
  if (isEmail(e)) out.push(['email', e]);
  for (const p of [phone].concat(phones || [])) { const n = sms.normalizeNumber(p); if (n) out.push(['phone', n]); }
  return out;
};
/** Remember that these contact details belong to someone who has booked the company. */
function noteBooked(businessId, contact, { source = 'crm', at } = {}) {
  for (const [kind, value] of contactKeys(contact)) {
    db.run('INSERT OR IGNORE INTO booked_contacts (business_id, kind, value, source, booked_at) VALUES (?,?,?,?,COALESCE(?, datetime(\'now\')))', businessId, kind, value, source, at || null);
  }
}
/**
 * When this call's customer booked the company, if that makes a follow-up about the call wrong;
 * else null.
 *  - "Showed up but has not booked yet" messages are wrong for anyone who booked after the call
 *    or in the three months before it (signed last week, call still on the calendar).
 *  - "Sorry we missed you" is only wrong once they have booked after the call: a client who
 *    misses a meeting should still hear about it.
 * A client from long ago with a new enquiry is not caught, so that call is followed up as usual.
 */
function bookedSince(booking, trigger = 'not_booked') {
  if (!booking || !booking.business_id) return null;
  const start = (Date.parse(booking.start_utc) || 0) - (trigger === 'no_show' ? 0 : BOOKED_LOOKBACK_MS);
  for (const [kind, value] of contactKeys(booking)) {
    for (const r of db.all('SELECT booked_at FROM booked_contacts WHERE business_id = ? AND kind = ? AND value = ? ORDER BY booked_at DESC', booking.business_id, kind, value)) {
      const at = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(r.booked_at) ? r.booked_at : `${String(r.booked_at).replace(' ', 'T')}Z`);
      if (at && at >= start) return r.booked_at;
    }
  }
  return null;
}
/** Fill the list from what is already known: calls marked booked, and what the CRM has sent. */
function backfillBooked() {
  const before = db.get('SELECT COUNT(*) c FROM booked_contacts').c;
  for (const b of db.all("SELECT id, business_id, email, phone, outcome_at FROM bookings WHERE outcome = 'booked'")) {
    noteBooked(b.business_id, b, { source: `booking:${b.id}`, at: b.outcome_at });
  }
  for (const a of db.all("SELECT business_id, meta, created_at FROM activity WHERE type = 'crm_sync' AND meta LIKE '%\"email\"%'")) {
    try { const m = JSON.parse(a.meta); noteBooked(a.business_id, { email: m.email, phones: m.phones }, { source: 'crm', at: a.created_at }); } catch { /* skip */ }
  }
  return db.get('SELECT COUNT(*) c FROM booked_contacts').c - before;
}

const isOptedOut = (businessId, phone) => !!db.get('SELECT 1 FROM sms_optouts WHERE business_id = ? AND phone = ?', businessId, phone);

// ---------------------------------------------------------------- sending

function emailHtml(business, a, ctx) {
  const body = render(a.body_html, ctx, { html: true }).text;
  // Written as plain paragraphs in the editor, wrapped in the branded shell on the way out.
  const looksLikeHtml = /<(p|div|table|ul|ol|h[1-6]|br)\b/i.test(body);
  const inner = looksLikeHtml ? body : body.split(/\n{2,}/).filter((p) => p.trim()).map((p) => `<p style="margin:0 0 14px">${p.replace(/\n/g, '<br>')}</p>`).join('');
  return layout(business, { heading: render(a.subject || '', ctx, { html: true }).text, body: inner, cta: { label: 'View or change your booking', url: ctx.manage_url } });
}

async function sendOne(msg) {
  const a = hydrateAutomation(db.get('SELECT * FROM message_automations WHERE id = ?', msg.automation_id));
  const booking = db.get('SELECT * FROM bookings WHERE id = ?', msg.booking_id);
  if (!a || !booking) {
    db.run("UPDATE scheduled_messages SET status = 'skipped', skip_reason = ? WHERE id = ?", 'the automation or booking was deleted', msg.id);
    return 'skipped';
  }
  // One company's automation only ever writes to that company's own bookings. The queue is filled
  // per company already; this is the last look before anything leaves, so a record that somehow
  // joined two companies is stopped here and never reaches a customer.
  const page = booking.event_type_id ? db.get('SELECT business_id FROM event_types WHERE id = ?', booking.event_type_id) : null;
  if (a.business_id !== booking.business_id || msg.business_id !== booking.business_id || (page && page.business_id !== booking.business_id)) {
    console.error(`[isolation] message ${msg.id} NOT sent: automation ${a.id} (company ${a.business_id}), booking ${booking.id} (company ${booking.business_id}), queued for company ${msg.business_id}`);
    db.run("UPDATE scheduled_messages SET status = 'skipped', skip_reason = ? WHERE id = ?", 'it belongs to another company', msg.id);
    return 'skipped';
  }
  if (booking.status === 'deleted') {
    db.run("UPDATE scheduled_messages SET status = 'skipped', skip_reason = ? WHERE id = ?", 'the booking was deleted', msg.id);
    return 'skipped';
  }
  if (booking.outcome === 'invalid') {
    db.run("UPDATE scheduled_messages SET status = 'skipped', skip_reason = ? WHERE id = ?", 'marked not a valid call', msg.id);
    return 'skipped';
  }
  // Outcome messages only go while the call's outcome is still the one they were written for: a
  // no-show later marked "they booked" must not get "sorry we missed you".
  if (OUTCOME_OF[a.trigger] && booking.outcome !== OUTCOME_OF[a.trigger]) {
    db.run("UPDATE scheduled_messages SET status = 'skipped', skip_reason = ? WHERE id = ?", 'the call outcome changed', msg.id);
    return 'skipped';
  }
  if (SALES_FOLLOW_UPS.includes(a.trigger) && bookedSince(booking, a.trigger)) {
    db.run("UPDATE scheduled_messages SET status = 'skipped', skip_reason = ? WHERE id = ?", 'they have booked', msg.id);
    return 'skipped';
  }
  if (booking.status !== 'confirmed' && a.trigger !== 'cancelled' && !(a.trigger === 'no_show' && booking.status === 'no_show')) {
    db.run("UPDATE scheduled_messages SET status = 'skipped', skip_reason = ? WHERE id = ?", 'the booking is no longer confirmed', msg.id);
    return 'skipped';
  }
  if (a.skip_if_rebooked && db.get("SELECT 1 FROM bookings WHERE lead_id = ? AND id != ? AND status = 'confirmed' AND created_at > ?", booking.lead_id, booking.id, booking.created_at)) {
    db.run("UPDATE scheduled_messages SET status = 'skipped', skip_reason = ? WHERE id = ?", 'they already booked again', msg.id);
    return 'skipped';
  }

  const ctx = contextFor(booking);
  const business = ctx._business;
  db.run('UPDATE scheduled_messages SET attempts = attempts + 1 WHERE id = ?', msg.id);

  try {
    if (msg.channel === 'sms') {
      if (!B.canText(business)) {
        db.run("UPDATE scheduled_messages SET status = 'skipped', skip_reason = ? WHERE id = ?", 'texting is not turned on for this company', msg.id);
        return 'skipped';
      }
      // Re-check the opt-out list at send time, not just when it was queued.
      if (isOptedOut(business.id, msg.to_addr)) {
        db.run("UPDATE scheduled_messages SET status = 'skipped', skip_reason = ? WHERE id = ?", 'they replied STOP', msg.id);
        return 'skipped';
      }
      const { text: body, mediaUrl } = textFor(a, ctx, msg.to_addr);
      if (!body) throw new Error('The text came out empty');
      const r = await sms.sendSms({ businessId: business.id, to: msg.to_addr, body, mediaUrl });
      db.run('INSERT INTO sms_log (business_id, direction, to_addr, from_addr, body, status, provider_sid, segments, media_url, booking_id, kind) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        business.id, 'out', msg.to_addr, r.from || sms.sender(business.id), body, r.status || 'sent', r.sid, r.segments, mediaUrl || null, booking.id, 'automation');
      db.run("UPDATE scheduled_messages SET status = 'sent', sent_at = datetime('now'), body = ?, provider_sid = ?, last_error = NULL WHERE id = ?", body, r.sid || null, msg.id);
      return 'sent';
    }
    const subject = render(a.subject || `${ctx.session} with ${business.name}`, ctx).text;
    const html = emailHtml(business, a, ctx);
    const r = await sendEmail({ to: msg.to_addr, businessId: business.id, fromName: business.name, replyTo: business.email, subject, html, attachments: emailAttachments(a, business), bookingId: booking.id, kind: 'automation' });
    if (r.status === 'failed') throw new Error(r.error || 'the email provider rejected it');
    db.run("UPDATE scheduled_messages SET status = 'sent', sent_at = datetime('now'), subject = ?, body = ?, last_error = NULL WHERE id = ?", subject, html, msg.id);
    return 'sent';
  } catch (e) {
    // Twilio says they texted STOP. Their STOP may never have reached us (replies can go to
    // another app), so learn it here: no retries, and nothing more to this number.
    if (msg.channel === 'sms' && isUnsubscribedError(e)) {
      noteOptOut(business.id, msg.to_addr, 'opted out at Twilio');
      db.run("UPDATE scheduled_messages SET status = 'skipped', skip_reason = 'they replied STOP', last_error = ? WHERE id = ?", clampStr(e.message, 300), msg.id);
      db.run('INSERT INTO sms_log (business_id, direction, to_addr, body, status, error, error_code, booking_id, kind) VALUES (?,?,?,?,?,?,?,?,?)',
        business.id, 'out', msg.to_addr, textFor(a, ctx, msg.to_addr).text, 'failed', SMS_ERRORS[21610], '21610', booking.id, 'automation');
      return 'skipped';
    }
    const attempts = (msg.attempts || 0) + 1;
    const fatal = attempts >= MAX_ATTEMPTS || /not set up|bad_number|does not look like/i.test(e.message);
    db.run(`UPDATE scheduled_messages SET status = ?, last_error = ?, send_after = ? WHERE id = ?`,
      fatal ? 'failed' : 'queued', clampStr(e.message, 300),
      // Back off, so a provider having a bad minute is not hammered.
      fatal ? msg.send_after : Date.now() + attempts * 5 * 60000, msg.id);
    if (msg.channel === 'sms') {
      db.run('INSERT INTO sms_log (business_id, direction, to_addr, body, status, error, booking_id, kind) VALUES (?,?,?,?,?,?,?,?)',
        business.id, 'out', msg.to_addr, textFor(a, ctx, msg.to_addr).text, 'failed', clampStr(e.message, 300), booking.id, 'automation');
    }
    return fatal ? 'failed' : 'retry';
  }
}

/** Called from the job loop. Sends what is due, oldest first. */
async function processDue({ limit = 40, now = Date.now() } = {}) {
  const due = db.all("SELECT * FROM scheduled_messages WHERE status = 'queued' AND send_after <= ? ORDER BY send_after LIMIT ?", now, int(limit, 40, 1, 200));
  const tally = { sent: 0, skipped: 0, failed: 0, retry: 0 };
  for (const msg of due) {
    try { tally[await sendOne(msg)] += 1; } catch (e) { console.error('[messaging]', e); tally.failed += 1; }
  }
  return tally;
}

// ---------------------------------------------------------------- preview and test

/** A stand-in booking so an automation can be previewed before anyone has booked anything. */
function sampleContext(business) {
  const tz = business.timezone;
  // Round to a believable 10am three days out, rather than whatever minute it happens to be now.
  const day = T.addDays(T.utcToZoned(Date.now(), tz).date, 3);
  const start = T.zonedToUtc(day, 10 * 60, tz);
  return {
    _booking: { id: 0, business_id: business.id, token: 'sample' }, _business: business, _services: ['Photography', 'Photo Booth'],
    _start: start, _tz: tz, _calendar_name: 'Houston',
    first_name: 'Dana', last_name: 'Ruiz', full_name: 'Dana Ruiz', email: 'dana@example.com', phone: '(832) 555-1234',
    session: 'Engagement Session', duration: '90 minutes',
    when: T.formatDateTime(start, tz), date: T.formatDateTime(start, tz, { hour: undefined, minute: undefined, timeZoneName: undefined, year: undefined }),
    time: T.formatTime(start, tz), time_tz: timeWithZone(start, tz), weekday: new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(new Date(start)), timezone: tz,
    meeting: 'call', phone_note: '', pickup_note: '',
    market: 'Houston', location: 'Hermann Park, Houston', host: 'Jordan Lee', services: 'Photography, Photo Booth',
    host_first_name: 'Jordan', sign_off: `Jordan Lee\n${business.name}`, from_name: `Jordan at ${business.name}`,
    booking_number: 'WU-10432',
    manage_url: B.linkFor(business, '/booking/sample'), rebook_url: B.pageUrl(business, 'discovery-call'), quote_url: '',
    business_name: business.name, business_phone: business.phone || '', business_email: business.email || '', website: business.website || '',
  };
}

/** Render an automation against a real booking when there is one, otherwise the sample. */
function preview(business, a, { bookingId } = {}) {
  const auto = hydrateAutomation({ ...a });
  const booking = bookingId
    ? db.get('SELECT * FROM bookings WHERE id = ? AND business_id = ?', int(bookingId, 0), business.id)
    : db.get("SELECT * FROM bookings WHERE business_id = ? AND status = 'confirmed' ORDER BY start_utc DESC LIMIT 1", business.id);
  const ctx = booking ? contextFor(booking) : sampleContext(business);
  const subject = render(auto.subject || '', ctx);
  const emailBody = auto.body_html ? render(auto.body_html, ctx, { html: true }) : { text: '', unknown: [] };
  const smsBody = auto.sms_body ? textFor(auto, ctx) : { text: '', unknown: [], mode: null };
  const att = attachmentOf(auto, business);
  const unknown = [...new Set([...subject.unknown, ...emailBody.unknown, ...smsBody.unknown])];
  const seg = sms.segmentInfo(smsBody.text);
  return {
    using: booking ? 'a real booking' : 'sample details',
    booking_id: booking ? booking.id : null,
    subject: subject.text,
    email_html: auto.body_html ? emailHtml(business, auto, ctx) : '',
    sms_text: smsBody.text,
    // A picture message is billed as one message, not by the segment.
    sms: { encoding: seg.encoding, characters: seg.units, segments: smsBody.mode === 'picture' ? 1 : seg.segments, picture: smsBody.mode === 'picture' },
    attachment: att ? {
      name: att.name, url: att.path, type: att.type, bytes: att.bytes, picture: att.picture, on: att.on,
      email: att.email && !!auto.body_html && auto.channel !== 'sms',
      sms: att.sms && !!smsBody.text && auto.channel !== 'email' ? smsBody.mode : null,
    } : null,
    due_example: describeTiming(auto),
    unknown_variables: unknown,
  };
}

function describeTiming(a) {
  const mins = Math.max(0, a.offset_min || 0);
  const human = mins === 0 ? 'straight away'
    : mins % 1440 === 0 ? `${mins / 1440} day${mins / 1440 === 1 ? '' : 's'}`
      : mins % 60 === 0 ? `${mins / 60} hour${mins / 60 === 1 ? '' : 's'}` : `${mins} minutes`;
  switch (a.trigger) {
    case 'booked': return mins ? `${human} after they book` : 'the moment they book';
    case 'before': return mins ? `${human} before the appointment` : 'right as the appointment starts';
    case 'after': return `${human} after the appointment`;
    case 'cancelled': return mins ? `${human} after it is cancelled` : 'when it is cancelled';
    case 'rescheduled': return mins ? `${human} after it moves` : 'when it moves';
    case 'no_show': return mins ? `${human} after it is marked a no-show` : 'when it is marked a no-show';
    case 'not_booked': return mins ? `${human} after they are marked "not booked yet"` : 'when they are marked "not booked yet"';
    case 'won': return mins ? `${human} after they are marked "booked on the call"` : 'when they are marked "booked on the call"';
    default: return human;
  }
}

/** Send one message to yourself, right now, without touching the queue or any customer. */
async function sendTest(business, a, { to, channel }) {
  const auto = hydrateAutomation({ ...a });
  const ctx = sampleContext(business);
  if (channel === 'sms') {
    if (!B.canText(business)) throw new Error('Texting is not turned on for this company yet.');
    const number = sms.normalizeNumber(to);
    if (!number) throw new Error('Enter a mobile number to test with.');
    const { text: body, mediaUrl, mode } = textFor(auto, ctx, number);
    if (!body) throw new Error('Write the text first.');
    const r = await sms.sendSms({ businessId: business.id, to: number, body, mediaUrl });
    db.run('INSERT INTO sms_log (business_id, direction, to_addr, body, status, provider_sid, segments, media_url) VALUES (?,?,?,?,?,?,?,?)',
      business.id, 'out', number, `[test] ${body}`, r.status || 'sent', r.sid, r.segments, mediaUrl || null);
    return { channel: 'sms', to: number, segments: r.segments, attachment: mode };
  }
  if (!isEmail(to)) throw new Error('Enter an email address to test with.');
  const subject = `[Test] ${render(auto.subject || 'Your booking', ctx).text}`;
  const r = await sendEmail({ to, businessId: business.id, fromName: business.name, replyTo: business.email, subject, html: emailHtml(business, auto, ctx), attachments: emailAttachments(auto, business) });
  if (r.status === 'failed') throw new Error(r.error || 'the email provider rejected it');
  return { channel: 'email', to, status: r.status };
}

// ---------------------------------------------------------------- inbound texts

/**
 * Handle a reply. STOP adds a permanent opt-out; START removes it. Everything else is logged so
 * staff can see it. The caller verifies the signature before this runs.
 */
function handleInboundSms({ from, to, body, businessId, sid: providerSid }) {
  const number = sms.normalizeNumber(from);
  const word = sms.keywordOf(body);
  let bizId = businessId || null;
  if (!bizId && number) {
    // Work out who they were talking to, so the opt-out lands on the right business rather than
    // all of them. Last text we sent, then anything queued for them, then their last booking.
    const hit = db.get("SELECT business_id FROM sms_log WHERE to_addr = ? AND direction = 'out' AND business_id IS NOT NULL ORDER BY id DESC LIMIT 1", number)
      || db.get('SELECT business_id FROM scheduled_messages WHERE to_addr = ? ORDER BY id DESC LIMIT 1', number)
      || db.all("SELECT business_id, phone FROM bookings WHERE phone IS NOT NULL AND phone != '' ORDER BY id DESC LIMIT 500")
        .find((r) => sms.normalizeNumber(r.phone) === number);
    bizId = hit ? hit.business_id : null;
  }
  db.run('INSERT INTO sms_log (business_id, direction, to_addr, from_addr, body, status, provider_sid) VALUES (?,?,?,?,?,?,?)',
    bizId, 'in', to || null, number, clampStr(body, 1000), word || 'received', providerSid || null);

  if (!number) return { action: 'ignored', reason: 'unreadable number' };
  // A host answering the after-call question. Checked before START, because "yes" is both.
  if (word !== 'stop') {
    const hostReply = handleHostReply(number, body, Date.now(), businessId || null);
    if (hostReply) return hostReply;
  }
  if (word === 'stop') {
    const targets = bizId ? [bizId] : db.all('SELECT id FROM businesses').map((r) => r.id);
    for (const id of targets) noteOptOut(id, number, 'replied STOP');
    // A STOP sent to one company's number stops that company's texts, not another company's.
    const dropped = bizId
      ? db.run("UPDATE scheduled_messages SET status = 'cancelled', skip_reason = 'they replied STOP' WHERE channel = 'sms' AND status = 'queued' AND to_addr = ? AND business_id = ?", number, bizId).changes
      : db.run("UPDATE scheduled_messages SET status = 'cancelled', skip_reason = 'they replied STOP' WHERE channel = 'sms' AND status = 'queued' AND to_addr = ?", number).changes;
    return { action: 'opted_out', number, cancelled: dropped };
  }
  if (word === 'start') {
    if (bizId) db.run('DELETE FROM sms_optouts WHERE phone = ? AND business_id = ?', number, bizId);
    else db.run('DELETE FROM sms_optouts WHERE phone = ?', number);
    return { action: 'opted_in', number };
  }
  if (bizId && !word) {
    try { const alerted = alertTeamOfReply(bizId, number, body); if (alerted) return alerted; } catch (e) { console.error('[reply alert]', e.message); }
  }
  return { action: 'logged', number, keyword: word };
}

// ---------------------------------------------------------------- did the text arrive?
//
// "Sent" only means Twilio took it. Carriers drop texts from numbers that are not registered for
// business texting (error 30034) or that they judge to be spam (30007), and nothing bounces back to
// the customer or to us unless we ask. So Twilio is told to report each text's fate, and anything it
// has not reported on is looked up.

const SMS_FINAL = ['delivered', 'undelivered', 'failed', 'received', 'read'];
const SMS_ERRORS = {
  30003: 'the phone was off or out of reach', 30004: 'the number blocks these messages', 30005: 'the number does not exist',
  30006: 'a landline, or a carrier that cannot take texts', 30007: 'the carrier filtered it as spam', 30008: 'the carrier gave no reason',
  30032: 'the toll-free number is not verified', 30034: 'the sending number is not registered for business texting (A2P 10DLC)',
  21610: 'they replied STOP to this number', 21614: 'not a mobile number', 21211: 'not a valid number',
};
const maskNumber = (n) => `...${String(n || '').replace(/\D/g, '').slice(-4)}`;

/** One delivery report, from the webhook or from a lookup. Returns true when it changed anything. */
function recordSmsStatus({ sid: providerSid, status, errorCode, businessId }) {
  const row = providerSid ? db.get("SELECT id, status, to_addr, business_id FROM sms_log WHERE provider_sid = ? AND direction = 'out' ORDER BY id DESC LIMIT 1", String(providerSid)) : null;
  const next = String(status || '').toLowerCase();
  if (!row || !next) return false;
  // Reported by one company's Twilio account about another company's text: not ours to believe.
  if (businessId && row.business_id && row.business_id !== businessId) { console.error(`[isolation] delivery report ignored: company ${businessId}'s account reported on a text of company ${row.business_id}`); return false; }
  // Reports can arrive out of order; a final answer is never replaced by "sent".
  if (SMS_FINAL.includes(row.status) && !SMS_FINAL.includes(next)) return false;
  const code = errorCode ? String(errorCode) : null;
  db.run("UPDATE sms_log SET status = ?, error_code = ?, error = COALESCE(?, error), status_at = datetime('now') WHERE id = ?",
    next, code, code ? (SMS_ERRORS[code] || `Twilio error ${code}`) : null, row.id);
  if (code === '21610') noteOptOut(row.business_id, row.to_addr, 'opted out at Twilio');
  if (next !== row.status && (next === 'undelivered' || next === 'failed')) {
    console.warn(`[sms] NOT delivered to ${maskNumber(row.to_addr)}: ${code ? `${code} ${SMS_ERRORS[code] || ''}` : next}`);
  }
  return next !== row.status;
}

/**
 * Ask Twilio about texts it has not reported on. Called from the job loop. The first runs after
 * this shipped also go back over the last two weeks, so the history is filled in.
 */
async function reconcileSmsStatuses({ limit = 25 } = {}) {
  if (process.env.NODE_ENV === 'test') return { checked: 0, changed: 0 };
  // Each text is looked up in the account of the company that sent it.
  const rows = db.all(`SELECT id, provider_sid, business_id FROM sms_log
    WHERE direction = 'out' AND provider_sid IS NOT NULL AND provider_sid LIKE 'SM%' AND business_id IS NOT NULL
      AND status NOT IN ('delivered', 'undelivered', 'failed')
      AND ((status_at IS NULL AND created_at >= datetime('now', '-14 day')) OR (status_at < datetime('now', '-30 minute') AND created_at >= datetime('now', '-2 day')))
    ORDER BY id DESC LIMIT ?`, int(limit, 25, 1, 100));
  let changed = 0;
  for (const r of rows) {
    try {
      if (!sms.configured(r.business_id)) { db.run("UPDATE sms_log SET status_at = datetime('now') WHERE id = ?", r.id); continue; }
      const m = await sms.fetchMessage(r.business_id, r.provider_sid);
      db.run("UPDATE sms_log SET status_at = datetime('now') WHERE id = ?", r.id);
      if (recordSmsStatus({ sid: r.provider_sid, status: m.status, errorCode: m.error_code, businessId: r.business_id })) changed++;
    } catch (e) {
      db.run("UPDATE sms_log SET status_at = datetime('now') WHERE id = ?", r.id);
    }
  }
  if (changed) logSmsHealth();
  return { checked: rows.length, changed };
}

/** Texting at a glance, per company, for the last 14 days. No names or numbers. */
function smsHealth() {
  return db.all('SELECT id, name, access, suspended_at FROM businesses').map((b) => {
    const by = (sql, ...args) => Object.fromEntries(db.all(sql, ...args).map((r) => [r.k || 'none', r.c]));
    return {
      business: b.name, can_text: B.canText(B.byId(b.id)), ...twilioSummary(b.id),
      text_automations_on: db.get("SELECT COUNT(*) c FROM message_automations WHERE business_id = ? AND active = 1 AND channel IN ('sms', 'both')", b.id).c,
      texts_14d: by("SELECT status k, COUNT(*) c FROM sms_log WHERE business_id = ? AND direction = 'out' AND created_at >= datetime('now', '-14 day') GROUP BY status", b.id),
      error_codes_14d: by("SELECT COALESCE(error_code, error) k, COUNT(*) c FROM sms_log WHERE business_id = ? AND direction = 'out' AND status IN ('undelivered', 'failed') AND created_at >= datetime('now', '-14 day') GROUP BY 1", b.id),
      replies_14d: db.get("SELECT COUNT(*) c FROM sms_log WHERE business_id = ? AND direction = 'in' AND created_at >= datetime('now', '-14 day')", b.id).c,
      queue_14d: by("SELECT channel || ':' || status k, COUNT(*) c FROM scheduled_messages WHERE business_id = ? AND created_at >= datetime('now', '-14 day') GROUP BY 1", b.id),
      text_skips_14d: by("SELECT skip_reason k, COUNT(*) c FROM scheduled_messages WHERE business_id = ? AND channel = 'sms' AND status IN ('skipped', 'cancelled') AND created_at >= datetime('now', '-14 day') GROUP BY 1", b.id),
      opt_outs: db.get('SELECT COUNT(*) c FROM sms_optouts WHERE business_id = ?', b.id).c,
      host_check_on: !!(((B.byId(b.id) || {}).settings || {}).host_check || {}).enabled,
      outcomes_14d: by("SELECT COALESCE(outcome, 'unmarked') k, COUNT(*) c FROM bookings WHERE business_id = ? AND status NOT IN ('cancelled','deleted') AND end_utc < ? AND end_utc >= ? GROUP BY 1", b.id, new Date().toISOString(), new Date(Date.now() - 14 * 86400000).toISOString()),
    };
  });
}

/**
 * Which Twilio account a company texts from, with nothing secret in it: connected or not, the tail
 * of the account SID, Twilio's own name for the account, and the sender.
 */
function twilioSummary(businessId) {
  const c = sms.credsOf(businessId);
  return {
    twilio_connected: sms.configured(businessId),
    twilio_account: c.sid ? `AC...${c.sid.slice(-4)}` : null,
    twilio_account_name: config.own('TWILIO_ACCOUNT_NAME', businessId) || null,
    twilio_sender: c.service ? `messaging service ...${c.service.slice(-4)}` : (c.from ? `number ${maskNumber(c.from)}` : null),
  };
}

function logSmsHealth() {
  try {
    const shared = Object.entries(sharedTwilioAccounts());
    console.log(`[sms health] each company texts from its own Twilio account; accounts used by more than one company: ${shared.length ? shared.map(([k, v]) => `AC...${k.slice(-4)} (${v.join(', ')})`).join('; ') : 'none'}`);
    for (const h of smsHealth()) console.log(`[sms health] ${JSON.stringify(h)}`);
  } catch (e) { console.error('[sms health]', e.message); }
}

/** Account SIDs saved on more than one company, with the companies' names. Should be empty. */
function sharedTwilioAccounts() {
  const out = {};
  for (const r of db.all(`SELECT lower(trim(c.value)) sid, b.name FROM business_credentials c JOIN businesses b ON b.id = c.business_id
    WHERE c.key = 'TWILIO_ACCOUNT_SID' AND trim(c.value) != '' ORDER BY b.id`)) (out[r.sid] = out[r.sid] || []).push(r.name);
  for (const k of Object.keys(out)) if (out[k].length < 2) delete out[k];
  return out;
}

/**
 * The move from one platform-wide Twilio account to one per company. The shared account goes to
 * the company that has been texting from it (or the first company, if nobody has), and stops being
 * a platform default, so no other company can send from it. Runs on boot; does nothing afterwards.
 */
function claimSharedTwilio() {
  const names = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'TWILIO_MESSAGING_SERVICE_SID'];
  const stored = db.all(`SELECT key FROM app_settings WHERE key IN (${names.map(() => '?').join(',')})`, ...names).map((r) => r.key);
  const shared = Object.fromEntries(names.map((n) => [n, config.get(n)]).filter(([, v]) => v));
  let moved = null;
  if (shared.TWILIO_ACCOUNT_SID && shared.TWILIO_AUTH_TOKEN && !db.get("SELECT 1 x FROM business_credentials WHERE key = 'TWILIO_ACCOUNT_SID'")) {
    // Whose account it really is cannot always be told from the text history: a company that only
    // borrowed the shared account may have sent the most. TWILIO_SHARED_OWNER names the true owner
    // by its page link (e.g. magnolia-bells). If it names no company, nothing moves, and nobody
    // texts until that is put right; guessing here would hand one company's account to another.
    const named = String(process.env.TWILIO_SHARED_OWNER || '').trim();
    const owner = named
      ? db.get('SELECT id, name FROM businesses WHERE slug = ?', named)
      : db.get(`SELECT b.id, b.name FROM businesses b
      ORDER BY (SELECT COUNT(*) FROM sms_log l WHERE l.business_id = b.id AND l.direction = 'out') DESC, b.id LIMIT 1`);
    if (named && !owner) console.error(`[twilio] TWILIO_SHARED_OWNER is "${named}" but no company has that page link; the shared Twilio account was not given to anyone`);
    if (owner) {
      for (const [k, v] of Object.entries(shared)) config.set(k, v, null, owner.id);
      moved = owner;
      console.log(`[twilio] the shared Twilio account AC...${shared.TWILIO_ACCOUNT_SID.slice(-4)} now belongs to ${owner.name} alone; every other company needs its own`);
      try { B.logActivity(owner.id, null, 'integration', 'Twilio is now per company: the account this platform shared became this company\'s own.'); } catch { /* not worth failing boot */ }
    }
  }
  // Whether or not it moved, a platform-wide Twilio account must not linger where it could be mistaken for a default.
  if (stored.length && (moved || db.get("SELECT 1 x FROM business_credentials WHERE key = 'TWILIO_ACCOUNT_SID'"))) {
    for (const k of stored) config.clear(k);
  }
  return moved;
}

/** Ask Twilio what each connected account is called, where we have not noted it yet. */
async function noteTwilioAccountNames() {
  if (process.env.NODE_ENV === 'test') return 0;
  let n = 0;
  for (const { id } of db.all('SELECT id FROM businesses')) {
    if (!sms.configured(id) || config.own('TWILIO_ACCOUNT_NAME', id)) continue;
    try {
      const acct = await sms.account(id);
      if (acct && acct.friendly_name) { config.set('TWILIO_ACCOUNT_NAME', String(acct.friendly_name).slice(0, 120), null, id); n++; }
    } catch { /* the Integrations check will say what is wrong */ }
  }
  return n;
}

/**
 * Log where each company's replies go: here, another app, or nowhere. A number whose replies go
 * elsewhere never tells us about a STOP or a host's answer. Hosts only, nothing secret.
 */
async function logReplyRoutes() {
  if (process.env.NODE_ENV === 'test') return;
  const here = `${baseUrl()}/api/public/sms/inbound`;
  for (const { id, name } of db.all('SELECT id, name FROM businesses')) {
    const c = sms.credsOf(id);
    if (!sms.configured(id) || !c.from) continue;
    try {
      const hit = ((await sms.lookupNumber(id, c.from)).incoming_phone_numbers || [])[0];
      if (!hit) continue;
      const set = String(hit.sms_url || '').trim();
      let host = ''; try { host = new URL(set).host; } catch { /* not set */ }
      console.log(`[sms health] ${JSON.stringify({ business: name, replies_go_to: set === here ? 'availvo' : (host || 'nowhere'), in_messaging_service: !!c.service })}`);
    } catch (e) { console.log(`[sms health] ${JSON.stringify({ business: name, replies_go_to: 'could not check', error: clampStr(e.message, 80) })}`); }
  }
}

// ---------------------------------------------------------------- template copies

/**
 * Bring companies' copies of the shared templates up to the current wording, but only copies
 * nobody has edited: a body still exactly matching an earlier version of its template. Email and
 * text are checked separately, so editing one leaves the other free to update. Runs on boot.
 */
function refreshUntouchedCopies() {
  const TPL = require('./message-templates');
  let updated = 0;
  for (const a of db.all('SELECT id, template_key, subject, body_html, sms_body FROM message_automations WHERE template_key IS NOT NULL')) {
    const now = TPL.byKey(a.template_key);
    const before = TPL.PREVIOUS[a.template_key] || [];
    if (!now) continue;
    const sets = [];
    const args = [];
    if (a.body_html !== now.body_html && before.some((p) => p.body_html === a.body_html)) { sets.push('body_html = ?'); args.push(now.body_html); }
    if (a.sms_body !== now.sms_body && before.some((p) => p.sms_body === a.sms_body)) { sets.push('sms_body = ?'); args.push(now.sms_body); }
    if (a.subject !== now.subject && before.some((p) => p.subject !== undefined && p.subject === a.subject)) { sets.push('subject = ?'); args.push(now.subject); }
    if (!sets.length) continue;
    db.run(`UPDATE message_automations SET ${sets.join(', ')} WHERE id = ?`, ...args, a.id);
    updated++;
  }
  if (updated) console.log(`[templates] ${updated} unedited template cop${updated === 1 ? 'y' : 'ies'} updated to the current wording`);
  return updated;
}

// ---------------------------------------------------------------- after-call check to the host
//
// A few minutes after each call ends, the host gets a text asking how it went, with a link to a
// page where one tap answers: booked, showed up but not booked yet, no-show, or not a valid call.
// The answer sets the call's outcome, which starts the matching follow-ups and stops the others.
// A link rather than "reply 1, 2, 3 or 4" because replies to a company's number often go to
// another app (a shared inbox) and never reach us; a reply is still understood when it does.
// Switched on per company (settings.host_check). Only people get it, never market calendars, and
// only when they have a mobile number on their profile.

const HOST_CHECK_WINDOW_MS = 16 * 3600000;   // never ask about a call that ended longer ago than this
const HOST_REPLY_WINDOW = 48 * 3600000;      // a reply only counts against a question this recent
const HOST_LINK_WINDOW = 30 * 86400000;      // the link in the text answers for this long
const newHostCheckToken = () => require('crypto').randomBytes(12).toString('base64url');
const hostCheckLink = (business, token) => B.linkFor(business, `/hc/${token}`);

function hostCheckText(booking, business, host) {
  const et = db.get('SELECT name, kind, settings FROM event_types WHERE id = ?', booking.event_type_id);
  const tz = host.timezone || business.timezone;
  const who = String(booking.name || booking.email || 'the customer').trim().slice(0, 40);
  // A venue's tour is a tour, not a call.
  const ask = `${business.name}: how did your ${T.formatTime(Date.parse(booking.start_utc), tz)} ${et ? meetingNoun(et) : 'call'} with ${who}${et ? ` (${et.name})` : ''} go?`;
  // Questions sent before the link existed have no token; those can still be answered by reply.
  if (!booking.host_check_token) return `${ask} Reply 1 if they booked on the call, 2 if they showed up but have not booked yet, 3 if it was a no-show, or 4 if it was not a valid call.`;
  return `${ask} Tap to answer: ${hostCheckLink(business, booking.host_check_token)}`;
}

/** Called from the job loop. Sends the after-call question for calls that have just ended. */
async function sendHostChecks({ now = Date.now() } = {}) {
  let sent = 0;
  for (const { id } of db.all('SELECT id FROM businesses WHERE suspended_at IS NULL')) {
    const business = B.byId(id);
    const cfg = (business.settings || {}).host_check || {};
    if (!cfg.enabled || !B.canText(business) || !sms.configured(id)) continue;
    const after = int(cfg.after_min, 10, 0, 720) * 60000;
    const rows = db.all(`SELECT b.*, u.phone host_phone, u.timezone host_tz, u.name host_name, u.is_resource FROM bookings b
      JOIN users u ON u.id = b.host_user_id
      WHERE b.business_id = ? AND b.status = 'confirmed' AND b.outcome IS NULL AND b.host_check_sent_at IS NULL AND b.end_utc <= ? AND b.end_utc >= ?
        AND NOT EXISTS (SELECT 1 FROM event_types e WHERE e.id = b.event_type_id AND e.vendor_id IS NOT NULL)`,
    id, new Date(now - after).toISOString(), new Date(now - HOST_CHECK_WINDOW_MS).toISOString());
    for (const b of rows) {
      const to = sms.normalizeNumber(b.host_phone);
      if (b.is_resource || !to || isOptedOut(id, to)) continue;
      // Respect quiet hours in the host's own timezone; the next run picks it up in the morning.
      const due = holdForQuietHours(Date.parse(b.end_utc) + after, b.host_tz || business.timezone);
      if (due > now) continue;
      b.host_check_token = b.host_check_token || newHostCheckToken();
      const body = hostCheckText(b, business, { timezone: b.host_tz });
      // Claim it first, so an overlapping run can never text the same question twice.
      if (!db.run('UPDATE bookings SET host_check_sent_at = ?, host_check_to = ?, host_check_token = ? WHERE id = ? AND host_check_sent_at IS NULL', new Date(now).toISOString(), to, b.host_check_token, b.id).changes) continue;
      try {
        const r = await sms.sendSms({ businessId: id, to, body });
        db.run('INSERT INTO sms_log (business_id, direction, to_addr, from_addr, body, status, provider_sid, segments, booking_id, kind) VALUES (?,?,?,?,?,?,?,?,?,?)',
          id, 'out', to, r.from || sms.sender(id), body, r.status || 'sent', r.sid, r.segments, b.id, 'host_check');
        sent++;
      } catch (e) {
        if (isUnsubscribedError(e)) noteOptOut(id, to, 'opted out at Twilio');
        db.run('INSERT INTO sms_log (business_id, direction, to_addr, body, status, error, booking_id, kind) VALUES (?,?,?,?,?,?,?,?)', id, 'out', to, body, 'failed', clampStr(e.message, 300), b.id, 'host_check');
      }
    }
  }
  return { sent };
}

// The same question on the host's phone, for anyone with the app: no setting to switch on and no
// mobile number needed. Tapping it opens the four answers in the app. Each host can turn it off
// on their account page. A company that also has the text switched on gets both; either answers it.
const OUTCOME_PUSH_AFTER_MIN = 5;
async function sendOutcomePushes({ now = Date.now() } = {}) {
  const PUSH = require('./push');
  let sent = 0;
  const rows = db.all(`SELECT b.*, u.timezone host_tz, u.is_resource FROM bookings b JOIN users u ON u.id = b.host_user_id
    JOIN businesses z ON z.id = b.business_id
    WHERE z.suspended_at IS NULL AND b.status = 'confirmed' AND b.outcome IS NULL AND b.outcome_push_at IS NULL AND b.end_utc <= ? AND b.end_utc >= ?
      AND NOT EXISTS (SELECT 1 FROM event_types e WHERE e.id = b.event_type_id AND e.vendor_id IS NOT NULL)`,
  new Date(now - OUTCOME_PUSH_AFTER_MIN * 60000).toISOString(), new Date(now - HOST_CHECK_WINDOW_MS).toISOString());
  for (const b of rows) {
    const business = B.byId(b.business_id);
    const cfg = (business.settings || {}).host_check || {};
    const after = (cfg.enabled ? int(cfg.after_min, 10, 0, 720) : OUTCOME_PUSH_AFTER_MIN) * 60000;
    const tz = b.host_tz || business.timezone;
    // Not yet due, or it is the middle of the host's night (a later run asks in the morning).
    if (Date.parse(b.end_utc) + after > now || holdForQuietHours(now, tz) > now) continue;
    if (!db.run('UPDATE bookings SET outcome_push_at = ? WHERE id = ? AND outcome_push_at IS NULL', new Date(now).toISOString(), b.id).changes) continue;
    if (b.is_resource) continue;
    const who = String(b.name || b.email || 'the customer').trim().slice(0, 40);
    const r = await PUSH.notifyUsers([b.host_user_id], 'outcomes', {
      title: 'How did it go?',
      body: `Your ${T.formatTime(Date.parse(b.start_utc), tz)} call with ${who}. Tap to say whether they booked.`,
      url: `/app#/bookings?scope=past&ask=${b.id}`,
    });
    sent += r.sent;
  }
  return { sent };
}

/** 'booked', 'not_booked', 'no_show', 'invalid' or null, from a host's reply. */
function hostAnswerOf(body) {
  const t = String(body || '').trim().toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ');
  if (/^(1|booked|they booked|booked on the call|won|signed)$/.test(t)) return 'booked';
  if (/^(2|not booked|not yet|not booked yet|showed|showed up|held|thinking)$/.test(t)) return 'not_booked';
  if (/^(4|invalid|not valid|not a valid call|wrong department|wrong dept|already booked|already a client)$/.test(t)) return 'invalid';
  if (/^(3|no ?-?show|no show up|didn'?t show|did not show|no answer|didn'?t pick up|did not pick up)$/.test(t)) return 'no_show';
  return null;
}

const OUTCOME_LABEL = { booked: 'booked on the call', not_booked: 'showed up, not booked yet', no_show: 'a no-show', invalid: 'not a valid call' };

/**
 * Record how a call went and start the matching follow-ups. The one place an outcome changes, from
 * the host's text reply and from Bookings alike.
 *   - Messages waiting for a different outcome are cancelled (and "after the call" thank-yous too
 *     for a no-show, since they never had the call).
 *   - The new outcome's automations are queued, timed from now.
 *   - A no-show also sets the booking's status, which the team numbers count.
 * Passing null clears the outcome. Returns the updated booking.
 */
function setOutcome(bookingOrId, outcome, { by } = {}) {
  const b = typeof bookingOrId === 'object' ? bookingOrId : db.get('SELECT * FROM bookings WHERE id = ?', bookingOrId);
  if (!b) throw new Error('Booking not found');
  const next = OUTCOMES.includes(outcome) ? outcome : null;
  if ((b.outcome || null) === next && (next !== 'no_show' || b.status === 'no_show')) return b;
  if (b.status === 'cancelled') throw new Error('A cancelled call has no outcome.');

  // Messages for the old outcome are stale now.
  const stale = Object.entries(TRIGGER_OF).filter(([o]) => o !== next).map(([, t]) => t);
  db.run(`UPDATE scheduled_messages SET status = 'cancelled', skip_reason = 'the call outcome changed'
    WHERE booking_id = ? AND status = 'queued' AND automation_id IN (SELECT id FROM message_automations WHERE trigger IN (${stale.map(() => '?').join(',')}))`, b.id, ...stale);
  if (next === 'no_show') cancelQueued(b.id, 'they did not show up for the call');
  // Already a client, or the wrong department: nothing after the call applies to them.
  if (next === 'invalid') cancelQueued(b.id, 'marked not a valid call');
  // Let a re-marked outcome queue its messages again (the outbox key is automation + booking + channel).
  db.run(`DELETE FROM scheduled_messages WHERE booking_id = ? AND status = 'cancelled' AND skip_reason = 'the call outcome changed'`, b.id);

  const status = next === 'no_show' ? 'no_show' : (b.status === 'no_show' ? 'confirmed' : b.status);
  db.run("UPDATE bookings SET outcome = ?, outcome_at = datetime('now'), status = ? WHERE id = ?", next, status, b.id);
  // A call marked booked makes its customer a client; un-marking it takes that back.
  if (next === 'booked') noteBooked(b.business_id, b, { source: `booking:${b.id}` });
  else db.run('DELETE FROM booked_contacts WHERE business_id = ? AND source = ?', b.business_id, `booking:${b.id}`);
  const fresh = db.get('SELECT * FROM bookings WHERE id = ?', b.id);
  let queued = 0;
  if (next) queued = scheduleFor(fresh, TRIGGER_OF[next]).queued;
  if (b.lead_id) {
    try {
      B.logActivity(b.business_id, b.lead_id, 'booking', next ? `Call marked ${OUTCOME_LABEL[next]}${by ? ` by ${by}` : ''}` : `Call outcome cleared${by ? ` by ${by}` : ''}`, { booking_id: b.id, outcome: next, queued });
    } catch (e) { /* log only */ }
  }
  return { ...fresh, follow_ups_queued: queued };
}

/**
 * Record a host's answer to the after-call question, from a text reply or from the link in the
 * text. Returns the outcome the call ended up with, and whether the customer had already booked.
 */
function answerHostCheck(b, answer, { via = 'by text' } = {}) {
  const host = db.get('SELECT name FROM users WHERE id = ?', b.host_user_id);
  db.run('UPDATE bookings SET host_check_answer = ? WHERE id = ?', answer, b.id);
  // The CRM already has them as booked: a "not yet" or "no-show" answered from memory must not
  // undo that and start chasing a client.
  const already = SALES_FOLLOW_UPS.includes(answer) && !!bookedSince(b, answer);
  const outcome = already ? 'booked' : answer;
  let queued = 0;
  if (b.status !== 'cancelled') queued = setOutcome(b, outcome, { by: host ? `${host.name} (${via})` : via }).follow_ups_queued || 0;
  return { outcome, already, follow_ups_queued: queued };
}

/** The call a host-check link points at, while the link still answers; else null. */
function hostCheckByToken(token, now = Date.now()) {
  const t = String(token || '');
  if (!/^[A-Za-z0-9_-]{16}$/.test(t)) return null;
  const b = db.get('SELECT * FROM bookings WHERE host_check_token = ?', t);
  if (!b || !b.host_check_sent_at || Date.parse(b.host_check_sent_at) < now - HOST_LINK_WINDOW) return null;
  return b;
}

/**
 * A reply from a host to the after-call question. Answers the most recent open question sent to
 * that number, then asks about the next one if more are waiting. Returns null when nobody asked
 * this number anything, so normal inbound handling carries on.
 */
function handleHostReply(number, body, now = Date.now(), businessId = null) {
  // A host who works for two companies answers the company whose number they replied to.
  const open = () => db.all(`SELECT * FROM bookings WHERE host_check_to = ? AND host_check_answer IS NULL AND host_check_sent_at >= ?
    ${businessId ? 'AND business_id = ?' : ''} ORDER BY host_check_sent_at DESC, id DESC`, ...[number, new Date(now - HOST_REPLY_WINDOW).toISOString()].concat(businessId ? [businessId] : []));
  const pending = open();
  if (!pending.length) return null;
  const answer = hostAnswerOf(body);
  if (!answer) {
    // A short reply that is not 1, 2 or 3 is almost certainly a fumbled answer: say how to answer.
    if (String(body || '').trim().length <= 20 && !sms.keywordOf(body)) return { action: 'host_check_help', reply: 'Please reply 1 if they booked on the call, 2 if they showed up but have not booked yet, 3 if it was a no-show, or 4 if it was not a valid call.' };
    return null;
  }
  const b = pending[0];
  const { outcome, already } = answerHostCheck(b, answer, { via: 'by text' });
  const who = String(b.name || 'them').trim().split(/\s+/)[0];
  let reply = already ? `${who} has already booked, so they stay marked ${OUTCOME_LABEL.booked}.` : `Got it, ${who} is marked ${OUTCOME_LABEL[answer]}.`;
  const next = open()[0];
  if (next) reply += ` Next: ${hostCheckText(next, B.byId(next.business_id), { timezone: (db.get('SELECT timezone FROM users WHERE id = ?', next.host_user_id) || {}).timezone }).replace(/^[^:]*: /, '')}`;
  return { action: 'host_check', booking_id: b.id, answer: outcome, reply };
}

// ---------------------------------------------------------------- customers texting back

const wantsProposal = (body) => /\bproposal\b/i.test(String(body || ''));

/**
 * A customer replied to one of our texts (not STOP or START). Emails the team so the conversation
 * can pick back up, notes it on their lead, and, when they asked for a proposal, tells them it is
 * on the way. Fire and forget: a slow email never holds up Twilio's webhook.
 */
function alertTeamOfReply(businessId, number, body) {
  const business = B.byId(businessId);
  if (!business) return null;
  const booking = db.all("SELECT * FROM bookings WHERE business_id = ? AND phone IS NOT NULL AND phone != '' ORDER BY id DESC LIMIT 500", businessId)
    .find((r) => sms.normalizeNumber(r.phone) === number) || null;
  const lead = booking && booking.lead_id ? db.get('SELECT * FROM leads WHERE id = ?', booking.lead_id)
    : db.all("SELECT * FROM leads WHERE business_id = ? AND phone IS NOT NULL ORDER BY id DESC LIMIT 500", businessId).find((l) => sms.normalizeNumber(l.phone) === number) || null;
  const name = (booking && booking.name) || (lead && [lead.first_name, lead.last_name].filter(Boolean).join(' ')) || number;
  const proposal = wantsProposal(body);
  if (lead) { try { B.logActivity(businessId, lead.id, 'sms', `${proposal ? 'Asked for a proposal by text' : 'Texted back'}: ${clampStr(body, 300)}`, { from: number }); } catch (e) { /* log only */ } }
  const { rows: kv } = require('../lib/email');
  const to = B.replyEmails(business);
  const outcome = booking && booking.outcome ? OUTCOME_LABEL[booking.outcome] : null;
  if (to.length) {
    require('./push').notify(require('./push').membersWithEmails(businessId, to), 'replies',
      { title: proposal ? `${name} wants a proposal` : `${name} texted back`, body: clampStr(body, 200), url: lead ? `/app#/leads/${lead.id}` : '/app#/leads' });
    sendEmail({
      to, businessId, fromName: business.name,
      subject: proposal ? `${name} asked for a proposal by text` : `Text reply from ${name}`,
      html: layout(business, {
        heading: proposal ? `${esc(name)} wants a proposal by text` : `${esc(name)} texted back`,
        body: `<p style="margin:0 0 14px;white-space:pre-wrap">${esc(clampStr(body, 1000))}</p>` + kv([['From', number], ['Their call', booking ? T.formatDateTime(Date.parse(booking.start_utc), business.timezone) : null], ['How it went', outcome]]),
        cta: lead ? { label: 'Open their lead', url: B.linkFor(business, `/app#/leads/${lead.id}`) } : undefined,
      }),
    }).catch((e) => console.error('[reply alert]', e.message));
  }
  return { action: proposal ? 'proposal_requested' : 'reply_alerted', number, lead_id: lead ? lead.id : null,
    reply: proposal ? `Thanks! ${business.name} will text you a proposal shortly.` : null };
}

// ---------------------------------------------------------------- one booking's messages
//
// Everything about one booking in one place: what has gone out, what is still going out, and what
// was held back and why. Automations come from the outbox; the built-in emails (confirmation,
// moved, cancelled, the plain reminder) and the after-call question to the host come from the
// email and text logs, which carry the booking they were about.

const BUILT_IN = {
  created: 'Booking confirmation', rescheduled: 'Rescheduled notice', cancelled: 'Cancellation notice',
  reassigned: 'New host notice', reminder: 'Reminder (built in, the day before)',
  'guest:created': 'Guest invite', 'guest:rescheduled': 'Guest rescheduled notice', 'guest:cancelled': 'Guest cancellation notice',
  'guest:reassigned': 'Guest new host notice', 'guest:removed': 'Guest removed notice', 'guest:reminder': 'Guest reminder',
  'team:created': 'Team alert: new booking', 'team:rescheduled': 'Team alert: rescheduled', 'team:cancelled': 'Team alert: cancelled',
  'vendor:remind_3d': 'Reminder, 3 days before', 'vendor:remind_1d': 'Reminder, 1 day before', 'vendor:remind_2h': 'Reminder, 2 hours before',
  'vendor:recap': 'How did it go? link to the vendor', 'vendor:recap_again': 'How did it go? asked again', 'vendor:recap_last': 'How did it go? last ask',
  'team:recap': 'Team alert: vendor recap', 'team:reassigned': 'Team alert: passed on', 'team:guests': 'Team alert: guests changed',
};
const audienceOf = (kind) => (String(kind).startsWith('guest:') ? 'guest' : String(kind).startsWith('team:') ? 'team' : 'customer');
const toMs = (s) => (s ? Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? s : `${String(s).replace(' ', 'T')}Z`) : NaN);
const iso = (s) => { const t = typeof s === 'number' ? s : toMs(s); return Number.isFinite(t) ? new Date(t).toISOString() : null; };

/** Whether a text arrived: Twilio's last word on it, in plain words. */
function deliveryOf(log) {
  if (!log) return null;
  const st = String(log.status || '').toLowerCase();
  if (st === 'delivered' || st === 'read') return { state: 'delivered', label: 'Delivered' };
  if (st === 'undelivered' || st === 'failed') return { state: 'failed', label: 'Not delivered', detail: log.error || (log.error_code ? `Twilio error ${log.error_code}` : null) };
  return { state: 'pending', label: 'Sent, no delivery report yet' };
}

/** The text-log row for a text an automation sent: by Twilio's id, or for older rows by who, what and when. */
function smsLogFor(m) {
  if (m.provider_sid) {
    const hit = db.get("SELECT status, error, error_code FROM sms_log WHERE provider_sid = ? AND direction = 'out' ORDER BY id DESC LIMIT 1", m.provider_sid);
    if (hit) return hit;
  }
  if (!m.sent_at || !m.body) return null;
  return db.get(`SELECT status, error, error_code FROM sms_log WHERE business_id = ? AND direction = 'out' AND to_addr = ? AND body = ?
    AND created_at BETWEEN datetime(?, '-10 minute') AND datetime(?, '+10 minute') ORDER BY id DESC LIMIT 1`, m.business_id, m.to_addr, m.body, m.sent_at, m.sent_at) || null;
}

function timelineFor(booking, { now = Date.now() } = {}) {
  const business = B.byId(booking.business_id);
  const et = db.get('SELECT id, name, kind, settings, vendor_id FROM event_types WHERE id = ?', booking.event_type_id);
  const host = booking.host_user_id ? db.get('SELECT name, phone, is_resource FROM users WHERE id = ?', booking.host_user_id) : null;
  const start = Date.parse(booking.start_utc);
  const end = Date.parse(booking.end_utc);
  const upcoming = [], sent = [], notSent = [];
  let ctx = null;
  const context = () => { if (!ctx) ctx = contextFor(booking); return ctx; };

  // ---- automations, from the outbox
  const rows = db.all(`SELECT m.*, a.name a_name, a.trigger a_trigger, a.offset_min a_offset, a.active a_active, a.channel a_channel
    FROM scheduled_messages m LEFT JOIN message_automations a ON a.id = m.automation_id WHERE m.booking_id = ? ORDER BY m.send_after, m.id`, booking.id);
  for (const m of rows) {
    const item = {
      id: m.id, source: 'automation', audience: 'customer', channel: m.channel, to: m.to_addr,
      name: m.a_name || m.automation_name || 'Automation (since deleted)',
      timing: m.a_trigger ? describeTiming({ trigger: m.a_trigger, offset_min: m.a_offset }) : null,
    };
    if (m.status === 'queued') {
      item.at = iso(m.send_after);
      // What it will say, as it stands right now. The real one is rendered at the moment it goes.
      try {
        const a = hydrateAutomation(db.get('SELECT * FROM message_automations WHERE id = ?', m.automation_id));
        if (a && m.channel === 'sms') item.preview = textFor(a, context(), m.to_addr).text;
        if (a && m.channel === 'email') item.preview = render(a.subject || `${context().session} with ${business.name}`, context()).text;
      } catch { /* a preview is a nicety */ }
      if (m.attempts && m.last_error) item.note = `Tried ${m.attempts} time${m.attempts === 1 ? '' : 's'} and will try again: ${m.last_error}`;
      item.can_cancel = true;
      upcoming.push(item);
    } else if (m.status === 'sent') {
      item.at = iso(m.sent_at);
      item.preview = m.channel === 'sms' ? m.body : m.subject;
      if (m.channel === 'sms') item.delivery = deliveryOf(smsLogFor(m)) || { state: 'pending', label: 'Sent' };
      if (m.for_start) item.note = `Sent for the earlier time, ${T.formatDateTime(Date.parse(m.for_start), business.timezone)}, before this booking moved`;
      sent.push(item);
    } else {
      item.at = iso(m.send_after);
      item.status = m.status;
      item.reason = m.status === 'failed' ? (m.last_error || 'it could not be sent') : (m.skip_reason || (m.status === 'cancelled' ? 'cancelled' : 'skipped'));
      item.can_restore = m.status === 'cancelled' && ['the automation was edited', 'cancelled by hand'].includes(m.skip_reason)
        && !!m.a_active && booking.status === 'confirmed' && !(['booked', 'before'].includes(m.a_trigger) && start <= now);
      notSent.push(item);
    }
  }

  // ---- built-in emails, from the email log
  let emails = db.all("SELECT id, to_addr, subject, status, error, kind, created_at FROM email_log WHERE booking_id = ? AND COALESCE(kind, '') != 'automation' ORDER BY id", booking.id);
  if (!emails.length && booking.email) {
    // Bookings made before messages carried their booking. The confirmation is safe to recognise
    // (same address, moments after it was booked); later notices only when this customer has just
    // the one booking, so one booking never shows another's emails.
    const only = db.get('SELECT COUNT(*) c FROM bookings WHERE business_id = ? AND lower(email) = lower(?)', booking.business_id, booking.email).c === 1;
    emails = db.all(`SELECT id, to_addr, subject, status, error, created_at,
        CASE WHEN subject LIKE 'Confirmed:%' THEN 'created' WHEN subject LIKE 'Rescheduled:%' THEN 'rescheduled' WHEN subject LIKE 'Cancelled:%' THEN 'cancelled'
             WHEN subject LIKE 'Reminder:%' THEN 'reminder' ELSE 'reassigned' END kind
      FROM email_log WHERE business_id = ? AND booking_id IS NULL AND lower(to_addr) = lower(?) AND created_at >= ?
        AND ((subject LIKE 'Confirmed:%' AND created_at <= datetime(?, '+5 minute'))
          OR (? = 1 AND (subject LIKE 'Rescheduled:%' OR subject LIKE 'Cancelled:%' OR subject LIKE 'Reminder:%' OR subject LIKE 'Update:%')))
      ORDER BY id`, booking.business_id, booking.email, booking.created_at, booking.created_at, only ? 1 : 0);
  }
  for (const e of emails) {
    const item = { id: `e${e.id}`, source: 'built_in', audience: audienceOf(e.kind), channel: 'email', to: e.to_addr, name: BUILT_IN[e.kind] || BUILT_IN[String(e.kind).replace(/^team:/, '')] || 'Email', at: iso(e.created_at), preview: e.subject };
    if (e.status === 'failed' || e.status === 'held') { item.status = 'failed'; item.reason = e.error || 'the email provider rejected it'; notSent.push(item); }
    else sent.push(item);
  }

  // ---- the after-call question to the host
  const checks = db.all("SELECT id, to_addr, body, status, error, error_code, created_at FROM sms_log WHERE booking_id = ? AND kind = 'host_check' ORDER BY id", booking.id);
  const answer = booking.host_check_answer ? `The host answered: ${OUTCOME_LABEL[booking.host_check_answer] || booking.host_check_answer}` : 'No answer from the host yet';
  for (const c of checks) {
    const item = { id: `t${c.id}`, source: 'built_in', audience: 'host', channel: 'sms', to: c.to_addr, name: 'Host check: did the call happen?', at: iso(c.created_at), preview: c.body };
    if (c.status === 'failed') { item.status = 'failed'; item.reason = c.error || 'it could not be sent'; notSent.push(item); }
    else { item.delivery = deliveryOf(c); item.note = answer; sent.push(item); }
  }
  if (!checks.length && booking.host_check_sent_at) {
    sent.push({ id: 'host-check', source: 'built_in', audience: 'host', channel: 'sms', to: booking.host_check_to, name: 'Host check: did the call happen?', at: iso(booking.host_check_sent_at), note: answer });
  }

  // ---- built-in messages still to come
  const live = booking.status === 'confirmed';
  if (et && et.vendor_id) {
    for (const t of db.all("SELECT id, to_addr, body, status, error, error_code, kind, created_at FROM sms_log WHERE booking_id = ? AND kind LIKE 'vendor:%' ORDER BY id", booking.id)) {
      const item = { id: `t${t.id}`, source: 'built_in', audience: t.to_addr === sms.normalizeNumber(booking.phone) ? 'customer' : 'host', channel: 'sms', to: t.to_addr, name: BUILT_IN[t.kind] || 'Text', at: iso(t.created_at), preview: t.body };
      if (t.status === 'failed') { item.status = 'failed'; item.reason = t.error || 'it could not be sent'; notSent.push(item); } else { item.delivery = deliveryOf(t); sent.push(item); }
    }
    for (const m of require('./vendors').plannedFor(booking, { now })) {
      upcoming.push({ id: `v-${m.kind}-${m.audience}-${m.channel}`, source: 'built_in', audience: m.audience === 'vendor' ? 'host' : 'customer', channel: m.channel, to: m.to, name: BUILT_IN[`vendor:${m.kind}`], at: iso(m.at) });
    }
  }
  if (live && !booking.reminder_sent_at && start - 24 * 3600000 > now) {
    const own = (et && et.vendor_id) || db.get("SELECT 1 x FROM message_automations WHERE business_id = ? AND active = 1 AND trigger = 'before' LIMIT 1", booking.business_id);
    const at = iso(start - 24 * 3600000);
    if (!own && isEmail(booking.email)) upcoming.push({ id: 'reminder', source: 'built_in', audience: 'customer', channel: 'email', to: booking.email, name: BUILT_IN.reminder, at, timing: '1 day before the appointment' });
    const guests = db.json(booking.guests, []);
    if (guests.length) upcoming.push({ id: 'guest-reminder', source: 'built_in', audience: 'guest', channel: 'email', to: guests.join(', '), name: BUILT_IN['guest:reminder'], at, timing: '1 day before the appointment' });
  }
  const check = (business.settings || {}).host_check || {};
  if (live && !(et && et.vendor_id) && check.enabled && !booking.outcome && !booking.host_check_sent_at && end > now && host && !host.is_resource && B.canText(business) && sms.configured(business.id)) {
    const to = sms.normalizeNumber(host.phone);
    if (to && !isOptedOut(business.id, to)) {
      upcoming.push({ id: 'host-check', source: 'built_in', audience: 'host', channel: 'sms', to, name: 'Host check: did the call happen?',
        at: iso(holdForQuietHours(end + int(check.after_min, 10, 0, 720) * 60000, business.timezone)), timing: 'after the call ends' });
    }
  }

  // ---- follow-ups that start once the call is marked (nothing is queued for these until then)
  const onOutcome = [];
  if (live && !booking.outcome) {
    const autos = db.all("SELECT * FROM message_automations WHERE business_id = ? AND active = 1 AND trigger IN ('no_show', 'not_booked', 'won') ORDER BY trigger, offset_min, sort, id", booking.business_id).map(hydrateAutomation);
    for (const a of autos) {
      let fits = false; try { fits = matches(a, context()); } catch { /* skip */ }
      if (fits) onOutcome.push({ id: a.id, name: a.name, channel: a.channel, when: TRIGGERS[a.trigger], timing: describeTiming(a) });
    }
  }

  const byTime = (x, y) => (Date.parse(x.at) || 0) - (Date.parse(y.at) || 0);
  const phone = sms.normalizeNumber(booking.phone);
  return {
    booking: {
      id: booking.id, name: booking.name, email: booking.email, phone: booking.phone, status: booking.status, outcome: booking.outcome || null,
      start_utc: booking.start_utc, event_name: et ? et.name : null, host: host ? host.name : null, lead_id: booking.lead_id || null,
      opted_out: !!phone && isOptedOut(booking.business_id, phone),
    },
    upcoming: upcoming.sort(byTime), sent: sent.sort(byTime), not_sent: notSent.sort(byTime), on_outcome: onOutcome,
  };
}

// ---------------------------------------------------------------- admin listing

function listAutomations(businessId) {
  return db.all('SELECT * FROM message_automations WHERE business_id = ? ORDER BY sort, id', businessId).map((a) => {
    hydrateAutomation(a);
    const counts = db.get(`SELECT
        SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) queued,
        SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) sent,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) failed
      FROM scheduled_messages WHERE automation_id = ?`, a.id) || {};
    const att = attachmentOf(a, { id: businessId });
    return { ...a, attachment: att ? { name: att.name, url: att.path, type: att.type, bytes: att.bytes, picture: att.picture, on: att.on } : null, active: !!a.active, skip_if_rebooked: !!a.skip_if_rebooked, skip_if_late: !!a.skip_if_late, calls_only: !!a.calls_only, timing: describeTiming(a),
      queued: counts.queued || 0, sent: counts.sent || 0, failed: counts.failed || 0 };
  });
}

function listQueue(businessId, { status, limit = 100 } = {}) {
  const where = ['m.business_id = ?'];
  const args = [businessId];
  if (status) { where.push('m.status = ?'); args.push(status); }
  const rows = db.all(`SELECT m.*, COALESCE(a.name, m.automation_name) shown_name, b.name customer, b.token booking_token, b.start_utc
    FROM scheduled_messages m
    LEFT JOIN message_automations a ON a.id = m.automation_id
    LEFT JOIN bookings b ON b.id = m.booking_id
    WHERE ${where.join(' AND ')} ORDER BY m.send_after DESC LIMIT ?`, ...args, int(limit, 100, 1, 500));
  return rows.map((r) => ({
    id: r.id, automation: r.shown_name, channel: r.channel, to: r.to_addr, status: r.status,
    due: r.due_at, sent_at: r.sent_at, attempts: r.attempts, error: r.last_error, skip_reason: r.skip_reason,
    customer: r.customer, booking_token: r.booking_token, appointment: r.start_utc, subject: r.subject,
  }));
}

function summary(businessId) {
  const q = db.get("SELECT COUNT(*) c FROM scheduled_messages WHERE business_id = ? AND status = 'queued'", businessId).c;
  const sent7 = db.get("SELECT COUNT(*) c FROM scheduled_messages WHERE business_id = ? AND status = 'sent' AND sent_at >= datetime('now','-7 day')", businessId).c;
  const failed = db.get("SELECT COUNT(*) c FROM scheduled_messages WHERE business_id = ? AND status = 'failed'", businessId).c;
  const optouts = db.get('SELECT COUNT(*) c FROM sms_optouts WHERE business_id = ?', businessId).c;
  const texts7 = db.get("SELECT COALESCE(SUM(segments),0) s FROM sms_log WHERE business_id = ? AND direction = 'out' AND status != 'failed' AND created_at >= datetime('now','-7 day')", businessId).s;
  return { queued: q, sent_7d: sent7, failed, optouts, sms_segments_7d: texts7, sms_ready: sms.configured(businessId) && B.canText(B.byId(businessId)), quiet_hours: { from: QUIET_END(), to: QUIET_START() } };
}

module.exports = {
  VARIABLES, TRIGGERS, contextFor, meetingNoun, prettyLocation, timeWithZone, render, matches, hydrateAutomation, dueAt, holdForQuietHours,
  scheduleFor, queueForExisting, cancelQueued, rescheduleQueued, processDue, sendOne, isOptedOut, noteOptOut, backfillOptOuts,
  noteBooked, bookedSince, backfillBooked, logReplyRoutes,
  refreshUntouchedCopies, sendHostChecks, sendOutcomePushes, handleHostReply, hostAnswerOf, hostCheckText, answerHostCheck, hostCheckByToken, OUTCOME_LABEL, setOutcome, OUTCOMES, alertTeamOfReply,
  recordSmsStatus, reconcileSmsStatuses, smsHealth, logSmsHealth, smsText,
  twilioSummary, sharedTwilioAccounts, claimSharedTwilio, noteTwilioAccountNames,
  preview, sampleContext, sendTest, describeTiming, handleInboundSms,
  listAutomations, listQueue, timelineFor, summary, attachmentOf, attachmentName, textFor, ATTACH_ON, ATTACHMENT_RE,
};
