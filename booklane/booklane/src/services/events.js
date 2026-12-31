'use strict';
// Events people RSVP to: an open house, a tasting day.
//
//   1. The team sets one up: when, where, the details guests are emailed, how many can come.
//   2. People sign up on its page. They get an email with everything and a calendar file.
//   3. Reminders go out before it. Every message is a row in rsvp_sends, delivered by the job loop
//      (or straight away for a confirmation), so nothing is sent twice and a failure is retried.
//   4. On the day the team checks people in from the guest list, or guests do it themselves: from
//      the link in their email, or by scanning the QR code at the door.
const db = require('../db');
const T = require('../lib/time');
const { HttpError } = require('../lib/router');
const { token } = require('../lib/security');
const { esc, clampStr, int, bool, isEmail, slugify } = require('../lib/util');
const { sendEmail, layout, rows } = require('../lib/email');
const { buildIcs, googleCalendarLink } = require('../lib/ics');
const sms = require('../lib/sms');
const B = require('./business');
const L = require('./leads');
const MSG = require('./messaging');

const KINDS = { open_house: 'Open house', tasting: 'Tasting', other: 'Other event' };
const Q_TYPES = ['text', 'textarea', 'choice', 'date'];
const MAX_TRIES = 4;
const HOUR = 3600000;
// Guests can check themselves in from two hours before it starts until two hours after it ends.
const DOOR_BEFORE = 2 * HOUR;
const DOOR_AFTER = 2 * HOUR;
// A reminder this far past its time (the server was down, or it was only just added) is not sent.
const LATE = 3 * HOUR;

const DEFAULTS = {
  phone: 'optional',            // required | optional | hidden
  max_party: 4,
  questions: [],
  reminders: [{ minutes: 1440, channel: 'both', text: '', note: '' }, { minutes: 120, channel: 'sms', text: '', note: '' }],
  hide_address: false,          // only shown once they have signed up
  show_spots: false,
  waitlist: false,
  close_hours: 0,               // stop taking RSVPs this long before it starts
  self_checkin: true,
  walk_ins: true,
  crm_lead: true,
  notify_emails: [],
};
/** What a new event of each kind starts with. */
const PRESETS = {
  open_house: { questions: [{ id: 'event_date', label: 'Your event date, if you have one', type: 'date', required: false, options: [] }] },
  // People at a tasting are usually clients already, so they are not sent to the CRM as new leads.
  tasting: { crm_lead: false, questions: [{ id: 'dietary', label: 'Any food allergies or dietary needs?', type: 'text', required: false, options: [] }] },
  other: {},
};

// ---------------------------------------------------------------- reading

function hydrate(ev) {
  if (!ev) return null;
  ev.settings = { ...DEFAULTS, ...(typeof ev.settings === 'string' ? db.json(ev.settings, {}) : ev.settings) };
  return ev;
}
const byId = (businessId, id) => hydrate(db.get('SELECT * FROM rsvp_events WHERE id = ? AND business_id = ?', int(id, 0), businessId));
const bySlug = (businessId, slug) => hydrate(db.get('SELECT * FROM rsvp_events WHERE business_id = ? AND slug = ?', businessId, String(slug)));
const byDoor = (t) => hydrate(db.get('SELECT * FROM rsvp_events WHERE door_token = ?', String(t || '')));
const guestByToken = (t) => db.get('SELECT * FROM rsvp_guests WHERE token = ?', String(t || ''));
const guestById = (ev, id) => db.get('SELECT * FROM rsvp_guests WHERE id = ? AND event_id = ?', int(id, 0), ev.id);

function countsFor(eventId) {
  const r = db.get(`SELECT COUNT(CASE WHEN status = 'going' THEN 1 END) rsvps, COALESCE(SUM(CASE WHEN status = 'going' THEN party_size END), 0) people,
      COUNT(CASE WHEN status = 'waitlist' THEN 1 END) waitlist, COUNT(CASE WHEN status = 'cancelled' THEN 1 END) cancelled,
      COUNT(CASE WHEN status = 'going' AND checked_in_at IS NOT NULL THEN 1 END) checked_in,
      COALESCE(SUM(CASE WHEN status = 'going' AND checked_in_at IS NOT NULL THEN COALESCE(arrived, party_size) END), 0) arrived
    FROM rsvp_guests WHERE event_id = ?`, eventId);
  return { ...r };
}
/** Places left, or null when there is no limit. */
function spotsLeft(ev) {
  if (!ev.capacity) return null;
  return Math.max(0, ev.capacity - countsFor(ev.id).people);
}

const startMs = (ev) => Date.parse(ev.start_utc);
const endMs = (ev) => Date.parse(ev.end_utc);
/** Can someone sign up right now? 'open', or why not. */
function stateOf(ev, now = Date.now()) {
  if (ev.status === 'cancelled') return 'cancelled';
  if (ev.status !== 'live') return 'draft';
  if (now >= endMs(ev)) return 'ended';
  if (ev.settings.close_hours > 0 && now >= startMs(ev) - ev.settings.close_hours * HOUR) return 'closed';
  const left = spotsLeft(ev);
  if (left === 0) return ev.settings.waitlist ? 'waitlist' : 'full';
  return 'open';
}
function doorState(ev, now = Date.now()) {
  if (ev.status !== 'live') return 'off';
  if (now < startMs(ev) - DOOR_BEFORE) return 'early';
  if (now > endMs(ev) + DOOR_AFTER) return 'over';
  return 'open';
}

/** { date: 'Saturday, January 10, 2027', time: '2:00 PM to 5:00 PM CST' } in the event's own timezone. */
function whenOf(ev) {
  const s = startMs(ev), e = endMs(ev), tz = ev.timezone;
  const day = (ms) => T.formatDateTime(ms, tz, { hour: undefined, minute: undefined, timeZoneName: undefined });
  const oneDay = day(s) === day(e);
  return { date: day(s), time: oneDay ? `${T.formatTime(s, tz)} to ${MSG.timeWithZone(e, tz)}` : `${T.formatTime(s, tz)} until ${T.formatDateTime(e, tz, { year: undefined })}` };
}
const whereOf = (ev) => [ev.venue, ev.address].filter(Boolean).join(', ');
const mapUrl = (ev) => (ev.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(whereOf(ev))}` : '');

const urlFor = (business, ev) => B.pageUrl(business, `event/${ev.slug}`);
const guestUrl = (business, g) => B.linkFor(business, `/rsvp/${g.token}`);
const doorUrl = (business, ev) => B.linkFor(business, `/checkin/${ev.door_token}`);

/** What anyone may see. The details and a hidden address are for people on the list. */
function publicEvent(ev, { guest = false } = {}) {
  const s = ev.settings, hide = s.hide_address && !guest;
  const left = spotsLeft(ev);
  return {
    name: ev.name, slug: ev.slug, summary: ev.summary || '', image_url: ev.image_url || '', ...whenOf(ev),
    start: ev.start_utc, end: ev.end_utc, venue: ev.venue || '', address: hide ? '' : ev.address || '', address_hidden: !!(hide && ev.address),
    map_url: hide ? '' : mapUrl(ev), state: stateOf(ev), cancel_note: ev.status === 'cancelled' ? ev.cancel_note || '' : '',
    spots_left: s.show_spots ? left : null, reminders: s.reminders.length > 0, phone: s.phone, questions: s.questions,
    // Never offer a bigger party than there is room for, except for the waitlist.
    max_party: left ? Math.min(s.max_party, left) : s.max_party,
    ...(guest ? { details: ev.details || '' } : {}),
  };
}
function publicGuest(business, ev, g) {
  return {
    token: g.token, first_name: g.first_name || '', name: nameOf(g), email: g.email || '', party_size: g.party_size, status: g.status,
    checked_in: !!g.checked_in_at, can_check_in: ev.settings.self_checkin && g.status === 'going' && doorState(ev) === 'open',
    self_checkin: ev.settings.self_checkin, is_past: Date.now() >= endMs(ev),
    google_link: googleCalendarLink({ start: startMs(ev), end: endMs(ev), summary: ev.name, location: whereOf(ev), description: guestUrl(business, g) }),
    ics_url: `/api/public/rsvp/${g.token}/ics`,
  };
}
const nameOf = (g) => [g.first_name, g.last_name].filter(Boolean).join(' ') || g.email || g.phone || 'Guest';

function icsFor(business, ev, g, { method = 'PUBLISH' } = {}) {
  return buildIcs({ uid: `rsvp-${ev.id}-${g.id}@availvo`, start: startMs(ev), end: endMs(ev), summary: ev.name, location: whereOf(ev), url: guestUrl(business, g),
    description: [ev.details, guestUrl(business, g)].filter(Boolean).join('\n\n'), organizerName: business.name, organizerEmail: business.email || undefined,
    method, sequence: ev.seq, cancelled: ev.status === 'cancelled' || g.status === 'cancelled' });
}

// ---------------------------------------------------------------- setting one up

const cleanEmails = (v) => [...new Set((Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean))].slice(0, 20);

function cleanSettings(input, base) {
  const s = { ...DEFAULTS, ...base }, i = input && typeof input === 'object' ? input : {};
  const has = (k) => i[k] !== undefined && i[k] !== null;
  if (['required', 'optional', 'hidden'].includes(i.phone)) s.phone = i.phone;
  if (has('max_party')) s.max_party = int(i.max_party, 4, 1, 50);
  if (has('close_hours')) s.close_hours = int(i.close_hours, 0, 0, 24 * 60);
  for (const k of ['hide_address', 'show_spots', 'waitlist', 'self_checkin', 'walk_ins', 'crm_lead']) if (has(k)) s[k] = bool(i[k]);
  if (has('notify_emails')) {
    s.notify_emails = cleanEmails(i.notify_emails);
    const bad = s.notify_emails.find((e) => !isEmail(e));
    if (bad) throw new HttpError(422, `"${bad}" is not an email address`, { 'settings.notify_emails': 'Check this address' });
  }
  if (Array.isArray(i.questions)) {
    const used = new Set();
    s.questions = i.questions.filter((q) => q && String(q.label || '').trim()).slice(0, 12).map((q, n) => {
      let id = slugify(q.id || q.label).replace(/-/g, '_').slice(0, 40) || `q${n + 1}`;
      while (used.has(id)) id += '_2';
      used.add(id);
      const type = Q_TYPES.includes(q.type) ? q.type : 'text';
      const options = type === 'choice' ? (Array.isArray(q.options) ? q.options : []).map((o) => clampStr(String(o).trim(), 120)).filter(Boolean).slice(0, 20) : [];
      if (type === 'choice' && options.length < 2) throw new HttpError(422, `"${q.label}" needs at least two choices`);
      return { id, label: clampStr(String(q.label).trim(), 160), type, required: bool(q.required), options };
    });
  }
  if (Array.isArray(i.reminders)) {
    const seen = new Set();
    s.reminders = i.reminders.filter((r) => r && int(r.minutes, 0) > 0).slice(0, 8)
      .map((r) => ({ minutes: int(r.minutes, 1440, 5, 60 * 24 * 60), channel: ['email', 'sms', 'both'].includes(r.channel) ? r.channel : 'email', text: clampStr(String(r.text || '').trim(), 600), note: clampStr(String(r.note || '').trim(), 2000) }))
      .filter((r) => !seen.has(r.minutes) && seen.add(r.minutes)).sort((a, b) => b.minutes - a.minutes);
    for (const r of s.reminders) {
      const { unknown } = MSG.render(r.text, SAMPLE);
      if (unknown.length) throw new HttpError(422, `The reminder text uses {{${unknown[0]}}}, which is not a name we can fill in`);
    }
  }
  return s;
}
// The names a reminder text can use.
const SAMPLE = { first_name: 'Dana', event: '', date: '', time: '', location: '', link: '', business_name: '' };

function uniqueSlug(businessId, want, exceptId = 0) {
  const base = slugify(want) || 'event';
  let slug = base, n = 2;
  while (db.get('SELECT 1 x FROM rsvp_events WHERE business_id = ? AND slug = ? AND id != ?', businessId, slug, exceptId)) slug = `${base}-${n++}`;
  return slug;
}

/** Create or change an event. Returns it, with `moved` when its time or place is different. */
function save(business, body = {}, existing = null) {
  const kind = KINDS[body.kind] ? body.kind : existing ? existing.kind : 'other';
  const pick = (k, max) => (body[k] !== undefined ? clampStr(String(body[k] || '').trim(), max) : existing ? existing[k] : '');
  const name = pick('name', 120);
  if (!name) throw new HttpError(422, 'Give the event a name', { name: 'Required' });
  const tz = body.timezone !== undefined ? body.timezone : existing ? existing.timezone : business.timezone;
  if (!T.isValidTz(tz)) throw new HttpError(422, 'Pick a timezone');

  let start = existing && existing.start_utc, end = existing && existing.end_utc;
  if (!existing || body.date !== undefined || body.start_min !== undefined || body.end_min !== undefined || tz !== existing.timezone) {
    const was = existing ? T.utcToZoned(Date.parse(start), existing.timezone) : null;
    const wasEnd = existing ? T.utcToZoned(Date.parse(end), existing.timezone) : null;
    const date = body.date !== undefined ? body.date : was && was.date;
    const from = int(body.start_min, was ? was.minutes : -1), to = int(body.end_min, wasEnd ? wasEnd.minutes : -1);
    if (!T.isDateStr(date)) throw new HttpError(422, 'Pick the date', { date: 'Required' });
    if (from < 0 || from > 1439 || to < 0 || to > 1440) throw new HttpError(422, 'Pick a start and end time');
    if (from === to) throw new HttpError(422, 'The end time is the same as the start time', { end_min: 'Pick a later time' });
    const s = T.zonedToUtc(date, from, tz);
    // Ending "before" it starts means it runs past midnight.
    const e = T.zonedToUtc(to > from ? date : T.addDays(date, 1), to, tz);
    if (!existing && e <= Date.now()) throw new HttpError(422, 'That date has already passed', { date: 'Pick a date to come' });
    start = new Date(s).toISOString(); end = new Date(e).toISOString();
  }

  const image = pick('image_url', 500);
  if (image && !new RegExp(`^/u/${business.id}/[0-9a-f]{24}\\.(png|jpg|gif|webp)$`).test(image)) throw new HttpError(422, 'Upload the picture here rather than linking to it');
  const settings = cleanSettings(body.settings, existing ? existing.settings : PRESETS[kind]);
  let status = existing ? existing.status : 'draft';
  if (['draft', 'live'].includes(body.status)) status = body.status;
  if (existing && existing.status === 'cancelled' && status === 'live' && Date.parse(end) <= Date.now()) throw new HttpError(422, 'That date has already passed. Pick a new one first.');
  const capacity = body.capacity !== undefined ? int(body.capacity, 0, 0, 100000) : existing ? existing.capacity : 0;
  const vals = [name, kind, pick('summary', 2000), pick('details', 8000), image, start, end, tz, pick('venue', 160), pick('address', 300), capacity, JSON.stringify(settings), status];

  let id;
  if (existing) {
    const slug = body.slug !== undefined ? uniqueSlug(business.id, body.slug || name, existing.id) : existing.slug;
    db.run(`UPDATE rsvp_events SET name = ?, kind = ?, summary = ?, details = ?, image_url = ?, start_utc = ?, end_utc = ?, timezone = ?, venue = ?, address = ?, capacity = ?, settings = ?, status = ?, slug = ?, updated_at = datetime('now') WHERE id = ?`, ...vals, slug, existing.id);
    id = existing.id;
  } else {
    id = db.run(`INSERT INTO rsvp_events (name, kind, summary, details, image_url, start_utc, end_utc, timezone, venue, address, capacity, settings, status, slug, business_id, door_token) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ...vals, uniqueSlug(business.id, body.slug || name), business.id, token(12)).lastId;
  }
  const ev = byId(business.id, id);
  ev.moved = !!existing && (existing.start_utc !== ev.start_utc || existing.end_utc !== ev.end_utc || whereOf(existing) !== whereOf(ev));
  return ev;
}

/** The same event again, as a draft with nobody on it, four weeks later (or from today if that is past). */
function clone(business, ev) {
  const z = T.utcToZoned(startMs(ev), ev.timezone), e = T.utcToZoned(endMs(ev), ev.timezone);
  let date = T.addDays(z.date, 28);
  const today = T.utcToZoned(Date.now(), ev.timezone).date;
  if (date <= today) date = T.addDays(today, 28);
  return save(business, { ...ev, name: clampStr(`${ev.name} (copy)`, 120), slug: undefined, status: 'draft', date, start_min: z.minutes, end_min: e.minutes });
}

// ---------------------------------------------------------------- signing up

function readContact(ev, body, { door = false, team = false } = {}) {
  const errors = {};
  const c = {
    first_name: clampStr(String(body.first_name || '').trim(), 80), last_name: clampStr(String(body.last_name || '').trim(), 80),
    email: String(body.email || '').trim().toLowerCase().slice(0, 200), phone: clampStr(String(body.phone || '').trim(), 40),
  };
  const relaxed = door || team;
  if (!c.first_name) errors.first_name = 'Please enter a first name';
  if (!c.last_name && !relaxed) errors.last_name = 'Please enter a last name';
  if (c.email && !isEmail(c.email)) errors.email = 'Please check this email address';
  if (!c.email && !relaxed) errors.email = 'Please enter an email address';
  if (!c.email && door && !c.phone) errors.email = 'Please enter an email or a mobile number';
  if (c.phone && !sms.normalizeNumber(c.phone)) errors.phone = 'Please check this phone number';
  if (!c.phone && !relaxed && ev.settings.phone === 'required') errors.phone = 'Please enter a mobile number';
  c.sms_consent = !!c.phone && bool(body.sms_consent);
  const party = int(body.party_size, 1, 1, 1000);
  if (party > ev.settings.max_party && !team) errors.party_size = `Up to ${ev.settings.max_party} people per sign-up`;
  const answers = {}, given = body.answers && typeof body.answers === 'object' ? body.answers : {};
  for (const q of ev.settings.questions) {
    let v = clampStr(String(given[q.id] ?? '').trim(), 2000);
    if (q.type === 'choice' && v && !q.options.includes(v)) v = '';
    if (q.type === 'date' && v && !T.isDateStr(v)) v = '';
    if (!v && q.required && !relaxed) errors[`answers.${q.id}`] = 'Please answer this one';
    if (v) answers[q.id] = v;
  }
  if (Object.keys(errors).length) throw new HttpError(422, 'Please check the highlighted answers', errors);
  return { contact: c, party, answers };
}

const activeByEmail = (ev, email) => (email ? db.get("SELECT * FROM rsvp_guests WHERE event_id = ? AND email = ? AND status != 'cancelled' ORDER BY id LIMIT 1", ev.id, email) : null);

/**
 * Put someone on the list. `source` is page, team or door.
 * Someone already on it is not added again: they are emailed their RSVP once more, and the page is
 * told only that, because whoever typed the address may not be the person it belongs to.
 */
async function signUp(business, ev, body, { source = 'page', meta = {}, by = '' } = {}) {
  const team = source === 'team', door = source === 'door';
  const { contact, party, answers } = readContact(ev, body, { door, team });
  const already = activeByEmail(ev, contact.email);
  if (already && team) throw new HttpError(409, `${nameOf(already)} is already on the list with that email`);
  if (already && !door) { await confirm(ev, already); return { already: true }; }
  if (already && door) return { guest: already, already: true };

  const state = stateOf(ev);
  let status = 'going';
  if (team) { if (body.waitlist) status = 'waitlist'; } else {
    if (['draft', 'cancelled', 'ended'].includes(state)) throw new HttpError(409, state === 'cancelled' ? 'This event was cancelled' : 'This event is not taking RSVPs');
    if (state === 'closed' && !door) throw new HttpError(409, 'RSVPs for this event are closed');
    const left = spotsLeft(ev);
    if (left !== null && party > left) {
      if (door) throw new HttpError(409, 'We are at capacity right now. Please see a member of our team.');
      if (left > 0) throw new HttpError(409, `Only ${left} ${left === 1 ? 'place is' : 'places are'} left`, { party_size: `Only ${left} left` });
      if (!ev.settings.waitlist) throw new HttpError(409, 'Sorry, this event just filled up');
      status = 'waitlist';
    }
  }

  const lead = L.createLead(business, { source: 'event', meta });
  // Labels rather than ids for the answers, except the ones the CRM knows by name.
  L.updateLead(lead, { contact, answers: { event: ev.name, attending_on: whenOf(ev).date, party_size: String(party), ...answers } });
  L.setStatus(lead, 'new', { complete: true });
  const t = token(18);
  const { lastId } = db.run(`INSERT INTO rsvp_guests (business_id, event_id, lead_id, token, first_name, last_name, email, phone, sms_consent, party_size, answers, note, status, source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    business.id, ev.id, lead.id, t, contact.first_name, contact.last_name, contact.email || null, contact.phone || null, contact.sms_consent ? 1 : 0, party, JSON.stringify(answers), team ? clampStr(body.note, 1000) : null, status, source);
  const guest = db.get('SELECT * FROM rsvp_guests WHERE id = ?', lastId);
  B.logActivity(business.id, lead.id, 'rsvp', status === 'waitlist' ? `Joined the waitlist for ${ev.name}` : `${team ? `Added by ${by} to` : door ? 'Walked in to' : 'RSVP\'d to'} ${ev.name}${party > 1 ? ` (party of ${party})` : ''}`, { event_id: ev.id });
  if (ev.settings.crm_lead) require('./crm-leads').queue(business, lead, { kind: 'rsvp', sourceName: ev.name });
  if (!door && !(team && body.no_email)) await confirm(ev, guest);
  if (!team) await tellTeam(business, ev, guest).catch((e) => console.error('[events] team email', e.message));
  return { guest };
}

/** Email the people named on the event. Nobody is, unless the event says so. */
async function tellTeam(business, ev, g) {
  if (!ev.settings.notify_emails.length) return;
  const c = countsFor(ev.id), answers = db.json(g.answers, {});
  await sendEmail({
    businessId: business.id, to: ev.settings.notify_emails, kind: 'rsvp_team', subject: `${ev.name}: ${nameOf(g)}${g.party_size > 1 ? ` (${g.party_size})` : ''}${g.status === 'waitlist' ? ' joined the waitlist' : g.source === 'door' ? ' walked in' : ' is coming'}`,
    html: layout(business, { heading: g.status === 'waitlist' ? 'New on the waitlist' : 'New RSVP',
      body: rows([['Event', ev.name], ['When', whenOf(ev).date], ['Name', nameOf(g)], ['Party', String(g.party_size)], ['Email', g.email], ['Phone', g.phone],
        ...ev.settings.questions.map((q) => [q.label, answers[q.id]]), ['Total coming', `${c.people}${ev.capacity ? ` of ${ev.capacity}` : ''}`]]),
      cta: { label: 'Open the guest list', url: B.linkFor(business, `/app#/events/${ev.id}`) } }),
  });
}

/** The guest changes their mind, or how many are coming. */
function guestUpdate(ev, g, { going, party_size: size } = {}) {
  if (ev.status !== 'live') throw new HttpError(409, 'This event is no longer running');
  if (Date.now() >= endMs(ev)) throw new HttpError(409, 'This event has ended');
  let party = size !== undefined ? int(size, g.party_size, 1, 1000) : g.party_size;
  if (going === false) {
    db.run("UPDATE rsvp_guests SET status = 'cancelled', checked_in_at = NULL, checked_in_by = NULL, arrived = NULL WHERE id = ?", g.id);
    if (g.lead_id && g.status !== 'cancelled') B.logActivity(ev.business_id, g.lead_id, 'rsvp', `Can no longer make it to ${ev.name}`, { event_id: ev.id });
    return guestById(ev, g.id);
  }
  // A party the team set above the usual limit can stay as it is or shrink.
  const max = Math.max(ev.settings.max_party, g.party_size);
  if (party > max) throw new HttpError(422, `Up to ${max} people`);
  const mine = g.status === 'going' ? g.party_size : 0;
  const left = spotsLeft(ev);
  let status = g.status === 'waitlist' ? 'waitlist' : 'going';
  if (status === 'going' && left !== null && party > left + mine) {
    if (mine || left > 0) throw new HttpError(409, `Only ${left + mine} ${left + mine === 1 ? 'place is' : 'places are'} available`);
    if (!ev.settings.waitlist) throw new HttpError(409, 'Sorry, this event has filled up');
    status = 'waitlist';
  }
  db.run('UPDATE rsvp_guests SET status = ?, party_size = ? WHERE id = ?', status, party, g.id);
  if (g.lead_id && g.status === 'cancelled') B.logActivity(ev.business_id, g.lead_id, 'rsvp', `Coming to ${ev.name} after all`, { event_id: ev.id });
  return guestById(ev, g.id);
}

// ---------------------------------------------------------------- checking in

function checkIn(ev, g, { by = 'self', arrived } = {}) {
  const n = arrived !== undefined && arrived !== null ? int(arrived, g.party_size, 1, 1000) : (g.arrived || g.party_size);
  // The first arrival time stands; tapping twice does not move it.
  db.run("UPDATE rsvp_guests SET status = 'going', checked_in_at = COALESCE(checked_in_at, ?), checked_in_by = COALESCE(checked_in_by, ?), arrived = ? WHERE id = ?", new Date().toISOString(), clampStr(by, 80), n, g.id);
  if (!g.checked_in_at && g.lead_id) B.logActivity(ev.business_id, g.lead_id, 'rsvp', `Arrived at ${ev.name}${by === 'self' ? '' : ` (checked in by ${by})`}`, { event_id: ev.id });
  return guestById(ev, g.id);
}
function undoCheckIn(ev, g) {
  db.run('UPDATE rsvp_guests SET checked_in_at = NULL, checked_in_by = NULL, arrived = NULL WHERE id = ?', g.id);
  return guestById(ev, g.id);
}
function assertDoorOpen(ev) {
  if (!ev.settings.self_checkin) throw new HttpError(409, 'Please check in with a member of our team');
  const d = doorState(ev);
  if (d === 'early') throw new HttpError(409, `Check-in opens at ${T.formatDateTime(startMs(ev) - DOOR_BEFORE, ev.timezone, { year: undefined })}`);
  if (d !== 'open') throw new HttpError(409, 'Check-in for this event is closed');
}
function selfCheckIn(ev, g) {
  if (g.checked_in_at) return g;
  assertDoorOpen(ev);
  if (g.status === 'waitlist') throw new HttpError(409, 'You are on the waitlist. Please see a member of our team.');
  if (g.status !== 'going') throw new HttpError(409, 'This RSVP was cancelled. Please see a member of our team.');
  return checkIn(ev, g);
}
/** Someone at the door types their email or mobile number. */
function findAtDoor(ev, contact) {
  const v = String(contact || '').trim().toLowerCase();
  const list = db.all("SELECT * FROM rsvp_guests WHERE event_id = ? AND status != 'cancelled' ORDER BY (status = 'going') DESC, (checked_in_at IS NULL) DESC, id", ev.id);
  if (isEmail(v)) return list.find((g) => g.email === v) || null;
  const n = sms.normalizeNumber(v);
  return n ? list.find((g) => sms.normalizeNumber(g.phone) === n) || null : null;
}

// ---------------------------------------------------------------- messages

function queueOne(ev, g, key, channel) {
  return db.run('INSERT OR IGNORE INTO rsvp_sends (business_id, event_id, guest_id, key, channel) VALUES (?,?,?,?,?)', ev.business_id, ev.id, g.id, key, channel);
}
/** The number to text this guest on, or null. Only people who ticked the box, and never after a STOP. */
function textable(business, g) {
  if (!g.sms_consent || !B.canText(business) || !sms.configured(business.id)) return null;
  const n = sms.normalizeNumber(g.phone);
  return n && !MSG.isOptedOut(business.id, n) ? n : null;
}

async function confirm(ev, g) {
  if (!g.email) return;
  const r = queueOne(ev, g, `confirm:${Date.now()}-${token(3)}`, 'email');
  await deliver(db.get('SELECT * FROM rsvp_sends WHERE id = ?', r.lastId));
}
/** Tell everyone on the list that it moved, or is off. The job loop sends them. */
function broadcast(business, ev, what) {
  db.run('UPDATE rsvp_events SET seq = seq + 1 WHERE id = ?', ev.id);
  const key = `${what}:${ev.seq + 1}`;
  let n = 0;
  for (const g of db.all("SELECT * FROM rsvp_guests WHERE event_id = ? AND status IN ('going','waitlist')", ev.id)) {
    let any = false;
    if (g.email) any = queueOne(ev, g, key, 'email').changes > 0 || any;
    if (textable(business, g)) any = queueOne(ev, g, key, 'sms').changes > 0 || any;
    if (any) n++;
  }
  return n;
}

const para = (text) => String(text || '').split(/\n{2,}/).filter((p) => p.trim())
  .map((p) => `<p style="margin:0 0 14px">${esc(p).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (u) => `<a href="${u}">${u}</a>`).replace(/\n/g, '<br>')}</p>`).join('');

function emailFor(business, ev, g, kind, reminder) {
  const w = whenOf(ev), first = g.first_name || 'there', wait = g.status === 'waitlist';
  const lead = {
    confirm: wait ? [`You are on the waitlist for ${ev.name}`, `Hi ${first}, this one is full right now, so we have put you on the waitlist. We will email you if a place opens up.`]
      : [`You are on the list for ${ev.name}`, `Hi ${first}, thanks for signing up. We are looking forward to seeing you. Here is everything you need.`],
    r: [`Coming up: ${ev.name}`, `Hi ${first}, a quick reminder about ${ev.name}. We are looking forward to seeing you.`],
    change: [`Updated details for ${ev.name}`, `Hi ${first}, some details for ${ev.name} have changed. Here is the latest, and a new calendar file is attached.`],
    cancel: [`${ev.name} has been cancelled`, `Hi ${first}, we are sorry, but ${ev.name} on ${w.date} will not be going ahead.`],
  }[kind];
  const table = rows([['When', `${w.date}, ${w.time}`], ['Where', whereOf(ev)], ['Party', wait || g.party_size === 1 ? '' : `${g.party_size} people`]]);
  const map = mapUrl(ev) ? `<p style="margin:0 0 14px"><a href="${esc(mapUrl(ev))}">Get directions</a></p>` : '';
  const day = ev.settings.self_checkin && !wait ? '<p style="margin:14px 0 0;color:#6b6779">When you arrive, open your RSVP and tap "I\'m here" to check in. If your plans change, you can let us know there too.</p>'
    : '<p style="margin:14px 0 0;color:#6b6779">If your plans change, you can let us know from your RSVP.</p>';
  const body = kind === 'cancel' ? para(lead[1]) + para(ev.cancel_note)
    : para(lead[1]) + (reminder ? para(reminder.note) : '') + table + map + para(ev.details) + day;
  return {
    subject: kind === 'confirm' && !wait ? `You're on the list: ${ev.name}` : lead[0],
    html: layout(business, { heading: lead[0], body, cta: kind === 'cancel' ? null : { label: 'View your RSVP', url: guestUrl(business, g) } }),
    // Nothing for the calendar until they have a place.
    attachments: wait ? undefined : [{ filename: 'event.ics', content: icsFor(business, ev, g) }],
  };
}

function textFor(business, ev, g, kind, reminder) {
  const w = whenOf(ev), link = guestUrl(business, g);
  const ctx = { first_name: g.first_name || '', event: ev.name, date: w.date, time: T.formatTime(startMs(ev), ev.timezone), location: whereOf(ev), link, business_name: business.name };
  const short = T.formatDateTime(startMs(ev), ev.timezone, { weekday: 'short', month: 'short', year: undefined, timeZoneName: undefined });
  let t;
  if (kind === 'cancel') t = `${business.name}: we are sorry, ${ev.name} on ${short} has been cancelled.`;
  else if (kind === 'change') t = `${business.name}: details for ${ev.name} have changed. It is now ${short}${whereOf(ev) ? ` at ${whereOf(ev)}` : ''}. ${link}`;
  else if (reminder && reminder.text) t = MSG.render(reminder.text, ctx).text.replace(/[ \t]{2,}/g, ' ').trim();
  else t = `Hi {{first_name|there}}, a reminder from ${business.name}: ${ev.name} is ${short}${whereOf(ev) ? ` at ${whereOf(ev)}` : ''}. Details, check-in, or if you can't make it: ${link}`.replace('{{first_name|there}}', () => g.first_name || 'there');
  return /\b(reply|text|send)\s+"?stop\b/i.test(t) ? t : `${t} Reply STOP to opt out.`;
}

const reminderFor = (ev, key) => { const m = /^r:(\d+):(.+)$/.exec(key); return m ? { minutes: Number(m[1]), start: m[2], rule: ev.settings.reminders.find((r) => r.minutes === Number(m[1])) } : null; };

/** Send one row. Everything is checked again here, because the world may have moved since it was queued. */
async function deliver(row) {
  const ev = hydrate(db.get('SELECT * FROM rsvp_events WHERE id = ?', row.event_id));
  const g = db.get('SELECT * FROM rsvp_guests WHERE id = ?', row.guest_id);
  const business = ev && B.byId(ev.business_id);
  const finish = (status, error = null) => { db.run("UPDATE rsvp_sends SET status = ?, error = ?, sent_at = CASE WHEN ? = 'sent' THEN datetime('now') ELSE sent_at END WHERE id = ?", status, clampStr(error, 300), status, row.id); return status; };
  if (!ev || !g || !business || g.business_id !== ev.business_id) return finish('skipped', 'no longer there');
  const kind = row.key.split(':')[0], rem = reminderFor(ev, row.key);
  if (g.status === 'cancelled') return finish('skipped', 'they are not coming');
  if (kind === 'cancel' ? ev.status !== 'cancelled' : ev.status !== 'live') return finish('skipped', `the event is ${ev.status}`);
  if (kind !== 'confirm' && Date.now() >= endMs(ev)) return finish('skipped', 'the event is over');
  if (rem && (!rem.rule || rem.start !== ev.start_utc || g.status !== 'going' || g.checked_in_at || Date.now() >= startMs(ev))) return finish('skipped', 'no longer needed');
  db.run('UPDATE rsvp_sends SET attempts = attempts + 1 WHERE id = ?', row.id);
  const failed = (msg) => finish(row.attempts + 1 >= MAX_TRIES ? 'failed' : 'queued', msg);

  if (row.channel === 'email') {
    const m = emailFor(business, ev, g, kind, rem && rem.rule);
    const r = await sendEmail({ to: g.email, businessId: business.id, fromName: business.name, replyTo: business.email, kind: 'rsvp', ...m });
    return r.status === 'failed' ? failed(r.error) : finish('sent');
  }
  const to = textable(business, g);
  if (!to) return finish('skipped', 'cannot be texted');
  const body = textFor(business, ev, g, kind, rem && rem.rule);
  const log = (status, x = {}) => db.run('INSERT INTO sms_log (business_id, direction, to_addr, from_addr, body, status, provider_sid, segments, error, kind) VALUES (?,?,?,?,?,?,?,?,?,?)', business.id, 'out', to, x.from || null, body, status, x.sid || null, x.segments || null, x.error || null, 'rsvp');
  try {
    const r = await sms.sendSms({ businessId: business.id, to, body });
    log(r.status || 'sent', r);
    return finish('sent');
  } catch (e) {
    log('failed', { error: clampStr(e.message, 300) });
    if (String(e.code) === '21610') MSG.noteOptOut(business.id, to, 'opted out at Twilio');
    // Twilio refusing the number will not change its mind; not reaching Twilio might.
    return ['network', 'timeout'].includes(e.code) || e.status >= 500 || e.status === 429 ? failed(e.message) : finish('failed', e.message);
  }
}

/** Queue the reminders whose time has come. */
function queueReminders(now = Date.now()) {
  let n = 0;
  for (const ev of db.all("SELECT * FROM rsvp_events WHERE status = 'live' AND start_utc > ? AND start_utc < ?", new Date(now).toISOString(), new Date(now + 61 * 24 * HOUR).toISOString()).map(hydrate)) {
    const business = B.byId(ev.business_id);
    for (const r of ev.settings.reminders) {
      const due = startMs(ev) - r.minutes * 60000;
      if (now < due) continue;
      const textDue = MSG.holdForQuietHours(due, ev.timezone);
      const emailOk = r.channel !== 'sms' && now <= due + LATE;
      const textOk = r.channel !== 'email' && now >= textDue && now <= textDue + LATE && textDue < startMs(ev);
      if (!emailOk && !textOk) continue;
      const key = `r:${r.minutes}:${ev.start_utc}`;
      for (const g of db.all("SELECT * FROM rsvp_guests WHERE event_id = ? AND status = 'going' AND checked_in_at IS NULL", ev.id)) {
        // Someone who signed up after this reminder was due has just had everything in the confirmation.
        if (Date.parse(`${g.created_at.replace(' ', 'T')}Z`) > due) continue;
        if (emailOk && g.email) n += queueOne(ev, g, key, 'email').changes;
        if (textOk && textable(business, g)) n += queueOne(ev, g, key, 'sms').changes;
      }
    }
  }
  return n;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Called from the job loop. */
async function runDue({ now = Date.now(), limit = 60 } = {}) {
  queueReminders(now);
  const tally = {};
  for (const row of db.all("SELECT * FROM rsvp_sends WHERE status = 'queued' ORDER BY id LIMIT ?", limit)) {
    let s;
    try { s = await deliver(row); } catch (e) { console.error('[events] send', e); db.run("UPDATE rsvp_sends SET status = 'failed', error = ? WHERE id = ?", clampStr(e.message, 300), row.id); s = 'failed'; }
    tally[s] = (tally[s] || 0) + 1;
    // The email provider takes a couple a second; a full guest list would otherwise be refused.
    if (process.env.NODE_ENV !== 'test') await wait(550);
  }
  return tally;
}

/** The confirmation and first reminder, sent to a member of the team to look at. */
async function sendSample(business, ev, to) {
  if (!isEmail(to)) throw new HttpError(422, 'Enter an email address');
  const g = { id: 0, token: 'sample', first_name: 'Dana', last_name: 'Ruiz', email: to, party_size: 2, status: 'going' };
  const m = emailFor(business, ev, g, 'confirm');
  const r = await sendEmail({ to, businessId: business.id, fromName: business.name, replyTo: business.email, kind: 'rsvp_test', ...m, subject: `[Test] ${m.subject}` });
  if (r.status === 'failed') throw new HttpError(502, r.error || 'The email could not be sent');
}

module.exports = { KINDS, DEFAULTS, PRESETS, byId, bySlug, byDoor, guestByToken, guestById, countsFor, spotsLeft, stateOf, doorState, whenOf, whereOf, urlFor, guestUrl, doorUrl,
  publicEvent, publicGuest, nameOf, icsFor, save, clone, signUp, confirm, guestUpdate, checkIn, undoCheckIn, selfCheckIn, assertDoorOpen, findAtDoor, broadcast, queueReminders, runDue, textFor, emailFor, sendSample, hydrate };
