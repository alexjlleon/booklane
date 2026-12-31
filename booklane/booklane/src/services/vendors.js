'use strict';
// Outside vendors a company's customers can book: a caterer's tasting, held at the caterer's own
// place and on the caterer's own calendar, from a page that carries both names.
//
// A vendor is a login with NO membership of the company. That is the whole of their access control:
// everything about a company under /api/admin needs a membership, so a caterer can never open the
// company's leads, bookings or settings. What they can do is in routes/partner.js, and each call
// there starts from "the vendor this login owns".
//
// Underneath, a vendor owns one ordinary booking page (event_types.vendor_id), so open times,
// calendar sync, rescheduling and double-booking protection are the same code every page uses.
const db = require('../db');
const T = require('../lib/time');
const sms = require('../lib/sms');
const B = require('./business');
const { token } = require('../lib/security');
const { HttpError } = require('../lib/router');
const { isEmail, clampStr, int, slugify, esc, bool } = require('../lib/util');
const { sendEmail, layout, rows } = require('../lib/email');
const { VENDOR_STEPS } = require('../defaults');

const HOUR = 3600000;
const cap = (s) => String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);

function hydrate(v) { if (v) v.menus = db.json(v.menus, []); return v; }
const byId = (id) => hydrate(db.get('SELECT * FROM vendors WHERE id = ?', id));
const listFor = (businessId) => db.all('SELECT * FROM vendors WHERE business_id = ? AND archived_at IS NULL ORDER BY sort, name', businessId).map(hydrate);
/** The vendors this login runs. Someone can be the caterer for more than one company. */
const ownedBy = (userId) => db.all('SELECT * FROM vendors WHERE user_id = ? AND archived_at IS NULL AND accepted_at IS NOT NULL ORDER BY id', userId).map(hydrate);
const isPartner = (userId) => ownedBy(userId).length > 0;
const pageOf = (v) => (v.event_type_id ? db.get('SELECT * FROM event_types WHERE id = ?', v.event_type_id) : null);
const pageName = (v) => `${cap(v.meeting)} with ${v.name}`;

/** What is still missing before customers can book them, in words for both screens. */
function missing(v) {
  const out = [];
  if (!v.accepted_at || !v.user_id) out.push('login');
  if (!v.hours_set) out.push('hours');
  if (!String(v.address || '').trim()) out.push('address');
  return out;
}
const isLive = (v) => !!(v.active && v.accepting && !v.archived_at && !missing(v).length);

const cleanUrl = (u, what) => {
  let s = String(u || '').trim();
  if (!s) return null;
  if (what === 'logo') {
    if (/^\/u\/\d+\/[0-9a-f]{24}\.(png|jpg|gif|webp)$/.test(s)) return s;
    if (/^https:\/\/[^\s"'<>]+$/i.test(s)) return s.slice(0, 500);
    throw new HttpError(422, 'Upload the logo, or use an https:// address', { logo_url: 'Upload it instead' });
  }
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  if (!/^https?:\/\/[^\s"'<>]+\.[^\s"'<>]+$/i.test(s)) throw new HttpError(422, 'That website does not look right', { website: 'Check the address' });
  return s.slice(0, 300);
};

/** Fields either side may set. Only what was sent is returned. */
function fieldsFrom(body) {
  const f = {};
  if (body.name !== undefined) {
    f.name = clampStr(String(body.name || '').replace(/[<>"\r\n]/g, ' ').replace(/\s+/g, ' ').trim(), 100);
    if (!f.name) throw new HttpError(422, 'Add the business name', { name: 'Required' });
  }
  for (const [k, max] of [['category', 60], ['contact_name', 100], ['address', 300], ['blurb', 600]]) if (body[k] !== undefined) f[k] = clampStr(String(body[k] || '').trim(), max) || null;
  if (body.phone !== undefined) {
    const raw = String(body.phone || '').trim();
    if (raw && !sms.normalizeNumber(raw)) throw new HttpError(422, 'That does not look like a US phone number', { phone: 'Use 10 digits' });
    f.phone = raw ? clampStr(raw, 40) : null;
  }
  if (body.website !== undefined) f.website = cleanUrl(body.website);
  if (body.logo_url !== undefined) f.logo_url = cleanUrl(body.logo_url, 'logo');
  if (body.brand_color !== undefined) f.brand_color = /^#[0-9a-f]{6}$/i.test(body.brand_color || '') ? body.brand_color : null;
  if (body.meeting !== undefined) f.meeting = clampStr(String(body.meeting || '').replace(/[^\p{L}\p{N} '&-]/gu, '').replace(/\s+/g, ' ').trim().toLowerCase(), 24) || 'tasting';
  if (body.menus !== undefined) f.menus = JSON.stringify([...new Set([].concat(body.menus || []).map((m) => clampStr(String(m || '').trim(), 100)).filter(Boolean))].slice(0, 40));
  return f;
}
/** How their appointments run. These live on the booking page itself. */
function pageFieldsFrom(body) {
  const f = {};
  if (body.duration_min !== undefined) f.duration_min = int(body.duration_min, 60, 10, 480);
  if (body.buffer_after !== undefined) f.buffer_after = int(body.buffer_after, 0, 0, 240);
  if (body.min_notice_min !== undefined) f.min_notice_min = int(body.min_notice_min, 2880, 0, 60 * 24 * 60);
  if (body.max_days_ahead !== undefined) f.max_days_ahead = int(body.max_days_ahead, 90, 1, 730);
  if (body.slot_interval_min !== undefined) f.slot_interval_min = int(body.slot_interval_min, 30, 10, 480);
  if (body.daily_limit !== undefined) f.daily_limit = int(body.daily_limit, 0, 0, 50);
  return f;
}
const setRow = (table, id, f) => { const k = Object.keys(f); if (k.length) db.run(`UPDATE ${table} SET ${k.map((x) => `${x} = ?`).join(', ')} WHERE id = ?`, ...k.map((x) => f[x]), id); };

/** Bring the booking page in line with the vendor: its name, address, and whether it is open. */
function syncPage(id) {
  const v = byId(id); const et = v && pageOf(v);
  if (!et) return v;
  const settings = db.json(et.settings, {});
  settings.noun = v.meeting; settings.crm_lead = false;
  setRow('event_types', et.id, { name: pageName(v), description: v.blurb, location_type: 'in_person', location_value: v.address || '', location_options: '[]', active: isLive(v) ? 1 : 0, settings: JSON.stringify(settings), color: v.brand_color || et.color });
  return v;
}

function userFor(email, name, timezone) {
  const addr = String(email).trim().toLowerCase();
  const u = db.get('SELECT id FROM users WHERE email = ?', addr);
  // No password until they choose one from their own invite link.
  return u ? u.id : db.run("INSERT INTO users (email, name, password_hash, timezone) VALUES (?,?,'!',?)", addr, clampStr(name || addr.split('@')[0], 120), timezone).lastId;
}
function noDuplicate(businessId, userId, exceptId = 0) {
  if (db.get('SELECT 1 x FROM vendors WHERE business_id = ? AND user_id = ? AND archived_at IS NULL AND id != ?', businessId, userId, exceptId)) throw new HttpError(409, 'A vendor here already uses that email', { email: 'Already used' });
}

function create(business, body) {
  if (!isEmail(body.email)) throw new HttpError(422, 'Add the email they will log in with', { email: 'Enter a valid email' });
  const f = { meeting: 'tasting', ...fieldsFrom({ ...body, name: body.name || '' }) };
  const pf = { duration_min: 60, buffer_after: 0, min_notice_min: 2880, max_days_ahead: 90, slot_interval_min: 30, daily_limit: 0, ...pageFieldsFrom(body) };
  const id = db.tx(() => {
    const userId = userFor(body.email, f.contact_name || f.name, business.timezone);
    noDuplicate(business.id, userId);
    const base = slugify(`${f.meeting} ${f.name}`) || 'vendor';
    let slug = base, n = 2;
    while (db.get('SELECT 1 x FROM event_types WHERE business_id = ? AND slug = ?', business.id, slug)) slug = `${base}-${n++}`;
    const vid = db.run('INSERT INTO vendors (business_id, user_id, name, invite_token) VALUES (?,?,?,?)', business.id, userId, f.name, token(24)).lastId;
    const et = db.run(`INSERT INTO event_types (business_id, slug, name, vendor_id, assignment, active, sort, steps) VALUES (?,?,?,?,'single',0,9999,?)`,
      business.id, slug, f.name, vid, JSON.stringify(VENDOR_STEPS(business.name, f.name, f.meeting))).lastId;
    setRow('event_types', et, pf);
    setRow('vendors', vid, { ...f, event_type_id: et });
    return vid;
  });
  return syncPage(id);
}

function update(v, body, { byCompany = false } = {}) {
  const f = fieldsFrom(body);
  if (byCompany && body.active !== undefined) f.active = bool(body.active) ? 1 : 0;
  if (byCompany && body.email !== undefined) {
    const cur = v.user_id ? db.get('SELECT email FROM users WHERE id = ?', v.user_id) : null;
    if (String(body.email).trim().toLowerCase() !== String(cur?.email || '').toLowerCase()) {
      if (v.accepted_at && v.user_id) throw new HttpError(422, 'They already use that login. To hand this over to someone else, remove this vendor and add them again.', { email: 'Already in use by them' });
      if (!isEmail(body.email)) throw new HttpError(422, 'Enter a valid email', { email: 'Enter a valid email' });
      const uid = userFor(body.email, f.contact_name || v.contact_name || v.name, B.byId(v.business_id).timezone);
      noDuplicate(v.business_id, uid, v.id);
      f.user_id = uid; f.accepted_at = null;
      f.invite_token = token(24);
    }
  }
  db.tx(() => {
    setRow('vendors', v.id, f);
    setRow('event_types', v.event_type_id, pageFieldsFrom(body));
  });
  return syncPage(v.id);
}

/** Take a vendor off for good. Their history stays with the company; their access ends. */
function archive(v) {
  const n = db.get("SELECT COUNT(*) c FROM bookings WHERE event_type_id = ? AND status = 'confirmed' AND start_utc > ?", v.event_type_id, new Date().toISOString()).c;
  if (n) throw new HttpError(409, `${v.name} still has ${n} upcoming appointment${n === 1 ? '' : 's'}. Cancel or finish ${n === 1 ? 'it' : 'them'} first, or switch the vendor off so nobody new can book.`);
  db.run("UPDATE vendors SET archived_at = datetime('now'), invite_token = NULL, active = 0 WHERE id = ?", v.id);
  syncPage(v.id);
}

const inviteUrl = (v) => (v.invite_token ? B.linkFor(B.byId(v.business_id), `/partner?invite=${v.invite_token}`) : null);
async function sendInvite(v, from) {
  if (v.accepted_at && v.user_id) throw new HttpError(409, `${v.name} already has their login.`);
  if (!v.invite_token) { v.invite_token = token(24); db.run('UPDATE vendors SET invite_token = ? WHERE id = ?', v.invite_token, v.id); }
  const business = B.byId(v.business_id);
  const u = db.get('SELECT email FROM users WHERE id = ?', v.user_id);
  const first = String(v.contact_name || '').trim().split(/\s+/)[0];
  const r = await sendEmail({
    to: u.email, businessId: business.id, fromName: business.name, replyTo: business.email, kind: 'vendor:invite',
    subject: `Set up your ${v.meeting} calendar with ${business.name}`,
    html: layout(business, {
      heading: `Let ${business.name} customers book you directly`,
      body: `<p>Hi ${esc(first || v.name)}, we would love for our customers to book their ${esc(v.meeting)} with you without the back and forth, so we made you a page that carries both our names.</p>
        <p>You set it up once, in about five minutes: choose a password, set the hours you take ${esc(v.meeting)}s, and connect your Google or Outlook calendar so nobody can book over something you already have. Every ${esc(v.meeting)} is held at your place and lands on your calendar.</p>
        <p>You and the customer both get reminders, and afterwards we send you a short link to tell us how it went.</p>`,
      cta: { label: 'Set up my calendar', url: inviteUrl(v) },
      footer: esc(`Sent for ${from || business.name}. This link is only for you.`),
    }),
  });
  db.run("UPDATE vendors SET invited_at = datetime('now') WHERE id = ?", v.id);
  return { sent: r.status === 'sent', invite_url: inviteUrl(v) };
}
const byInvite = (t) => (t ? hydrate(db.get('SELECT * FROM vendors WHERE invite_token = ? AND archived_at IS NULL AND accepted_at IS NULL', String(t))) : null);

// ---------------------------------------------------------------- what each side sees

const publicVendor = (v) => ({ name: v.name, category: v.category, logo_url: v.logo_url, brand_color: v.brand_color, address: v.address, phone: v.phone, website: v.website, blurb: v.blurb, meeting: v.meeting });
// The central page's address. A company may already have a booking page called "vendors", and that
// one stays put: the central page takes the next free name. Every free name answers, so a link
// already handed out keeps working if this ever changes.
const CENTRAL = ['vendors', 'our-vendors', 'book-a-vendor'];
const taken = (businessId, slug) => !!db.get('SELECT 1 x FROM event_types WHERE business_id = ? AND slug = ?', businessId, slug);
const centralSlug = (businessId) => CENTRAL.find((s) => !taken(businessId, s)) || CENTRAL[2];
const isCentral = (businessId, slug) => CENTRAL.includes(String(slug)) && !taken(businessId, slug);
/** The central page: every vendor open for booking right now. */
const directory = (business) => listFor(business.id).filter(isLive).map((v) => { const et = pageOf(v); return { ...publicVendor(v), slug: et.slug, duration_min: et.duration_min }; });

function view(v) {
  const et = pageOf(v) || {};
  const u = v.user_id ? db.get('SELECT email, name, timezone FROM users WHERE id = ?', v.user_id) : null;
  const business = B.byId(v.business_id);
  return {
    id: v.id, ...publicVendor(v), contact_name: v.contact_name, menus: v.menus, active: !!v.active, accepting: !!v.accepting, email: u?.email || null, timezone: u?.timezone || business.timezone,
    accepted: !!(v.accepted_at && v.user_id), invited_at: v.invited_at, missing: missing(v), live: isLive(v),
    calendars: v.user_id && v.accepted_at ? db.all('SELECT provider, account_email, needs_reconnect FROM calendar_connections WHERE user_id = ?', v.user_id) : [],
    page_url: et.slug ? B.pageUrl(business, et.slug) : null, event_type_id: et.id || null,
    duration_min: et.duration_min, buffer_after: et.buffer_after, min_notice_min: et.min_notice_min, max_days_ahead: et.max_days_ahead, slot_interval_min: et.slot_interval_min, daily_limit: et.daily_limit,
    upcoming: et.id ? db.get("SELECT COUNT(*) c FROM bookings WHERE event_type_id = ? AND status = 'confirmed' AND start_utc > ?", et.id, new Date().toISOString()).c : 0,
    waiting: et.id ? db.get(`SELECT COUNT(*) c FROM bookings b LEFT JOIN vendor_recaps r ON r.booking_id = b.id WHERE b.event_type_id = ? AND b.status = 'confirmed' AND b.end_utc < ? AND r.submitted_at IS NULL`, et.id, new Date().toISOString()).c : 0,
  };
}

const SCOPES = {
  upcoming: ["b.status = 'confirmed' AND b.end_utc >= ?", 'ASC'],
  past: ["b.status IN ('confirmed','no_show') AND b.end_utc < ?", 'DESC'],
  cancelled: ["b.status = 'cancelled' AND ? IS NOT NULL", 'DESC'],
};
/** Appointments of one company's vendors, or of one vendor. */
function appointments({ businessId, vendorId, scope }) {
  const [cond, order] = SCOPES[scope] || SCOPES.upcoming;
  return db.all(`SELECT b.id, b.start_utc, b.end_utc, b.created_at, b.name, b.email, b.phone, b.guests, b.location, b.status, b.answers, b.cancel_reason, b.lead_id, b.external_events,
      v.id vendor_id, v.name vendor, v.meeting, r.data recap, r.submitted_at, r.updated_at recap_updated_at
    FROM bookings b JOIN event_types e ON e.id = b.event_type_id JOIN vendors v ON v.id = e.vendor_id LEFT JOIN vendor_recaps r ON r.booking_id = b.id
    WHERE ${vendorId ? 'v.id = ?' : 'v.business_id = ?'} AND ${cond} ORDER BY b.start_utc ${order} LIMIT 300`, vendorId || businessId, new Date().toISOString())
    .map((r) => ({ ...r, answers: require('./leads').answersToPairs(answersOnly(db.json(r.answers, {}))), guests: db.json(r.guests, []), synced: db.json(r.external_events, []).length > 0, external_events: undefined,
      started: Date.parse(r.start_utc) <= Date.now(), recap: r.submitted_at ? db.json(r.recap, {}) : null }));
}
// The time they first asked for is noise once it is booked.
const answersOnly = ({ requested_time, how_we_meet, ...rest }) => rest;

// ---------------------------------------------------------------- how it went

const ATTENDED = { held: 'It happened', no_show: 'They did not show up' };
// The caterer picks "They chose us"; the company reads "They chose Oak & Ember".
const decisionFor = (k, who) => (DECISIONS[k] && who ? DECISIONS[k].replace(/\bus$/, who) : DECISIONS[k]);
const DECISIONS = { chose: 'They chose us', deciding: 'Still deciding', passed: 'Not going with us' };

function recapFor(booking) {
  const row = db.get('SELECT * FROM vendor_recaps WHERE booking_id = ?', booking.id);
  if (row) return row;
  const et = db.get('SELECT vendor_id FROM event_types WHERE id = ?', booking.event_type_id);
  db.run('INSERT OR IGNORE INTO vendor_recaps (booking_id, vendor_id, token) VALUES (?,?,?)', booking.id, et?.vendor_id, token(18));
  return db.get('SELECT * FROM vendor_recaps WHERE booking_id = ?', booking.id);
}
const recapUrl = (business, booking) => B.linkFor(business, `/vr/${recapFor(booking).token}`);
/** The booking a recap link is for. It answers for 90 days after the appointment. */
function byRecapToken(t) {
  const r = db.get('SELECT * FROM vendor_recaps WHERE token = ?', String(t || ''));
  const b = r && db.get("SELECT * FROM bookings WHERE id = ? AND status != 'deleted'", r.booking_id);
  const et = b && db.get('SELECT * FROM event_types WHERE id = ?', b.event_type_id);
  const v = et && et.vendor_id ? byId(et.vendor_id) : null;
  if (!v || v.archived_at || Date.parse(b.end_utc) < Date.now() - 90 * 24 * HOUR) return null;
  return { booking: b, vendor: v, recap: r };
}
function recapView({ booking: b, vendor: v, recap: r }) {
  return { name: b.name || b.email, start: b.start_utc, timezone: B.byId(b.business_id).timezone, status: b.status, started: Date.parse(b.start_utc) <= Date.now(), meeting: v.meeting, menus: v.menus,
    submitted_at: r.submitted_at, data: db.json(r.data, {}), vendor: publicVendor(v) };
}

const RECAP_LABELS = [['attended', 'Did it happen?'], ['decision', 'Where they landed'], ['menus', 'What they picked'], ['selections', 'Selection details'], ['guest_count', 'Guest count'], ['price_per_person', 'Price per person'],
  ['total', 'Estimated total'], ['dietary', 'Allergies and dietary needs'], ['next_steps', 'What happens next'], ['notes', 'Notes']];
const money = (n) => (n == null ? '' : `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
function recapPairs(d, who) {
  return RECAP_LABELS.map(([k, label]) => {
    let x = d[k];
    if (k === 'attended') x = ATTENDED[x]; if (k === 'decision') x = decisionFor(x, who);
    if (k === 'price_per_person' || k === 'total') x = money(x);
    if (Array.isArray(x)) x = x.join(', ');
    return [label, x];
  }).filter(([, x]) => x !== undefined && x !== null && x !== '');
}
function cleanRecap(body) {
  if (!ATTENDED[body.attended]) throw new HttpError(422, 'Tell us whether it happened.', { attended: 'Pick one' });
  const held = body.attended === 'held';
  if (held && !DECISIONS[body.decision]) throw new HttpError(422, 'Tell us where they landed.', { decision: 'Pick one' });
  const n = (x, max) => { const v = Number(String(x ?? '').replace(/[$,\s]/g, '')); return String(x ?? '').trim() !== '' && Number.isFinite(v) && v >= 0 ? Math.min(v, max) : null; };
  const t = (x, max = 3000) => clampStr(String(x || '').trim(), max) || '';
  if (!held) return { attended: 'no_show', notes: t(body.notes) };
  return { attended: 'held', decision: body.decision, menus: [].concat(body.menus || []).map((m) => t(m, 100)).filter(Boolean).slice(0, 40), selections: t(body.selections),
    guest_count: n(body.guest_count, 100000), price_per_person: n(body.price_per_person, 1e6), total: n(body.total, 1e8), dietary: t(body.dietary), next_steps: t(body.next_steps), notes: t(body.notes) };
}

function saveRecap({ booking, vendor, recap }, body) {
  if (booking.status === 'cancelled') throw new HttpError(409, 'This appointment was cancelled, so there is nothing to report.');
  if (Date.parse(booking.start_utc) > Date.now()) throw new HttpError(409, 'This appointment has not happened yet. Come back to this link afterwards.');
  const data = cleanRecap(body || {});
  const first = !recap.submitted_at;
  if (!first && JSON.stringify(data) === recap.data) return { first: false, changed: false };
  db.run("UPDATE vendor_recaps SET data = ?, submitted_at = COALESCE(submitted_at, datetime('now')), updated_at = datetime('now') WHERE booking_id = ?", JSON.stringify(data), booking.id);
  // Only whether they turned up. "They chose us" is about the caterer, not a sale for the company.
  const MSG = require('./messaging');
  if (data.attended === 'no_show') MSG.setOutcome(booking, 'no_show', { by: vendor.name });
  else if (booking.status === 'no_show') MSG.setOutcome(booking, null, { by: vendor.name });
  if (booking.lead_id) B.logActivity(booking.business_id, booking.lead_id, 'booking', `${vendor.name} ${first ? 'told us how' : 'updated how'} the ${vendor.meeting} went: ${ATTENDED[data.attended]}${data.decision ? `. ${decisionFor(data.decision, vendor.name)}` : ''}`, { booking_id: booking.id });
  tellRecap(booking, vendor, data, first).catch((e) => console.error('[vendor recap email]', e.message));
  return { first, changed: true };
}
const companyEmails = (business) => { const own = (business.settings.vendors.recap_emails || []).filter(isEmail); return own.length ? own : B.teamEmails(business); };
async function tellRecap(b, v, data, first) {
  const business = B.byId(b.business_id);
  await sendEmail({
    to: companyEmails(business), businessId: business.id, bookingId: b.id, kind: 'team:recap',
    subject: `${first ? '' : 'Updated: '}${b.name || b.email}'s ${v.meeting} with ${v.name}: ${data.decision ? decisionFor(data.decision, v.name) : ATTENDED[data.attended]}`,
    html: layout(business, { heading: `${b.name || b.email}'s ${v.meeting} with ${v.name}`,
      body: rows([['When', T.formatDateTime(Date.parse(b.start_utc), business.timezone)], ...recapPairs(data, v.name)]), cta: { label: 'See all vendor appointments', url: B.linkFor(business, '/app#/vendors?tab=past') } }),
  });
}
/** Booked, moved or cancelled, for a company that asked to be told each time. */
async function tellCompany(kind, b) {
  const business = B.byId(b.business_id);
  const v = byId((db.get('SELECT vendor_id FROM event_types WHERE id = ?', b.event_type_id) || {}).vendor_id);
  const what = { created: 'booked', rescheduled: 'moved', cancelled: 'cancelled' }[kind];
  if (!v || !what) return;
  await sendEmail({ to: companyEmails(business), businessId: business.id, bookingId: b.id, kind: `team:${kind}`, subject: `${cap(v.meeting)} ${what}: ${b.name} with ${v.name}`,
    html: layout(business, { heading: `${cap(v.meeting)} with ${v.name} ${what}`, body: rows([['Customer', b.name], ['Email', b.email], ['Phone', b.phone], ['When', T.formatDateTime(Date.parse(b.start_utc), business.timezone)], ['Where', b.location], ['Reason', b.cancel_reason]]), cta: { label: 'See vendor appointments', url: B.linkFor(business, '/app#/vendors?tab=upcoming') } }) });
}

// ---------------------------------------------------------------- reminders

// How late one may still go out. Past this it is dropped: "tomorrow's tasting" is no use at the door.
const LATE = { remind_3d: 3 * HOUR, remind_1d: 3 * HOUR, remind_2h: 45 * 60000, recap: 48 * HOUR, recap_again: 24 * HOUR, recap_last: 24 * HOUR };

/** Every message still to go out for this booking: { kind, audience, channel, to, at }. */
function plannedFor(b, { now = Date.now(), includeLate = false } = {}) {
  if (b.status !== 'confirmed') return [];
  const et = db.get('SELECT vendor_id FROM event_types WHERE id = ?', b.event_type_id);
  const v = et && et.vendor_id ? byId(et.vendor_id) : null;
  if (!v) return [];
  const MSG = require('./messaging');
  const business = B.byId(b.business_id);
  if (business.suspended_at) return [];
  const cfg = business.settings.vendors;
  const u = v.user_id ? db.get('SELECT email, timezone FROM users WHERE id = ?', v.user_id) : null;
  const start = Date.parse(b.start_utc), end = Date.parse(b.end_utc);
  const canText = cfg.texts && B.canText(business) && sms.configured(business.id);
  const numberOf = (p) => { const n = canText ? sms.normalizeNumber(p) : null; return n && !MSG.isOptedOut(business.id, n) ? n : null; };
  const cust = { email: isEmail(b.email) ? b.email : null, sms: numberOf(b.phone), tz: b.invitee_tz || business.timezone };
  const vend = { email: u?.email || null, sms: numberOf(v.phone), tz: u?.timezone || business.timezone };
  const out = [];
  const add = (kind, audience, channel, at) => {
    const who = audience === 'vendor' ? vend : cust;
    if (!who[channel]) return;
    if (channel === 'sms') at = MSG.holdForQuietHours(at, who.tz);
    if (kind.startsWith('remind') && at >= start) return;
    out.push({ kind, audience, channel, to: who[channel], at });
  };
  if (cfg.remind_3d) add('remind_3d', 'customer', 'email', start - 72 * HOUR);
  if (cfg.remind_1d) { add('remind_1d', 'customer', 'email', start - 24 * HOUR); add('remind_1d', 'customer', 'sms', start - 24 * HOUR); add('remind_1d', 'vendor', 'email', start - 24 * HOUR); }
  if (cfg.remind_2h) { add('remind_2h', 'customer', 'sms', start - 2 * HOUR); add('remind_2h', 'vendor', 'sms', start - 2 * HOUR); }
  const recap = db.get('SELECT submitted_at FROM vendor_recaps WHERE booking_id = ?', b.id);
  if (!recap?.submitted_at && !b.outcome) {
    const ask = end + int(cfg.recap_after_min, 30, 0, 1440) * 60000;
    add('recap', 'vendor', 'email', ask); add('recap', 'vendor', 'sms', ask);
    add('recap_again', 'vendor', 'email', ask + 24 * HOUR); add('recap_last', 'vendor', 'email', ask + 72 * HOUR);
  }
  const made = Date.parse(`${b.created_at.replace(' ', 'T')}Z`);
  const done = new Set(db.all('SELECT kind, audience, channel FROM vendor_messages WHERE booking_id = ? AND for_start = ?', b.id, b.start_utc).map((m) => `${m.kind}|${m.audience}|${m.channel}`));
  return out.filter((m) => !done.has(`${m.kind}|${m.audience}|${m.channel}`)
    // Booked too close for this one: the confirmation has only just told them.
    && !(m.kind.startsWith('remind') && m.at < made)
    && (m.at > now || (includeLate && now - m.at <= LATE[m.kind])));
}

function compose(m, b) {
  const business = B.byId(b.business_id);
  const et = db.get('SELECT * FROM event_types WHERE id = ?', b.event_type_id);
  const v = byId(et.vendor_id);
  const start = Date.parse(b.start_utc);
  const vendorSide = m.audience === 'vendor';
  const vu = db.get('SELECT timezone FROM users WHERE id = ?', v.user_id);
  const tz = vendorSide ? vu?.timezone || business.timezone : b.invitee_tz || business.timezone;
  const when = T.formatDateTime(start, tz);
  const short = T.formatDateTime(start, tz, { weekday: 'short', month: 'short', year: undefined });
  const who = b.name || b.email;
  const first = String(b.name || '').split(/\s+/)[0] || 'there';
  const manage = B.linkFor(business, `/booking/${b.token}`);
  const both = { ...business, name: `${business.name} × ${v.name}` };
  if (m.kind.startsWith('recap')) {
    const url = recapUrl(business, b);
    if (m.channel === 'sms') return { text: `${business.name}: how did the ${v.meeting} with ${who} go? Tell us what they picked, it takes a minute: ${url}` };
    return { subject: `${m.kind === 'recap' ? '' : 'Reminder: '}How did ${who}'s ${v.meeting} go?`, fromName: business.name, replyTo: business.email,
      html: layout(both, { heading: `How did ${who}'s ${v.meeting} go?`,
        body: `<p>Thank you for hosting them. So we can plan the rest of their event around it, tell us whether they came, what they picked and what happens next. It takes about a minute, and you can come back to change it.</p>${rows([['Customer', who], ['When', when]])}`,
        cta: { label: 'Tell us how it went', url } }) };
  }
  if (vendorSide) {
    if (m.channel === 'sms') return { text: `${business.name}: ${who}'s ${v.meeting} with you is ${short}.${b.phone ? ` Their number: ${b.phone}.` : ''} Details: ${B.linkFor(business, '/partner')}` };
    return { subject: `Coming up: ${v.meeting} with ${who}, ${short}`, fromName: business.name, replyTo: b.email,
      html: layout(both, { heading: `${cap(v.meeting)} coming up`, body: rows([['Customer', who], ['When', when], ['Where', b.location], ['Phone', b.phone], ['Email', b.email], ...require('./leads').answersToPairs(answersOnly(db.json(b.answers, {})))]), cta: { label: 'See or change it', url: B.linkFor(business, '/partner') } }) };
  }
  if (m.channel === 'sms') return { text: `Hi ${first}! ${business.name} here. Your ${v.meeting} with ${v.name} is ${short} at ${b.location}. Need to change it? ${manage}${m.kind === 'remind_1d' ? ' Reply STOP to opt out.' : ''}` };
  return { subject: `Reminder: ${pageName(v)}, ${short}`, fromName: business.name, replyTo: db.get('SELECT email FROM users WHERE id = ?', v.user_id)?.email || business.email,
    html: layout(both, { heading: `Your ${v.meeting} is coming up`, body: `<p>Hi ${esc(first)}, ${esc(v.name)} is looking forward to meeting you. It is at their place, so here is where to go.</p>${rows([['When', when], ['Where', b.location], ['Their phone', v.phone]])}`, cta: { label: 'Reschedule or cancel', url: manage } }) };
}

async function send(m, b) {
  // Claimed first, so two overlapping runs can never send the same reminder twice.
  const row = db.run('INSERT OR IGNORE INTO vendor_messages (booking_id, kind, audience, channel, for_start) VALUES (?,?,?,?,?)', b.id, m.kind, m.audience, m.channel, b.start_utc);
  if (!row.changes) return false;
  const kind = `vendor:${m.kind}`;
  const msg = compose(m, b);
  let error = null;
  if (m.channel === 'email') {
    const r = await sendEmail({ to: m.to, businessId: b.business_id, bookingId: b.id, kind: m.audience === 'vendor' ? `team:${kind}` : kind, subject: msg.subject, html: msg.html, fromName: msg.fromName, replyTo: msg.replyTo });
    if (r.status === 'failed') error = r.error;
  } else {
    try {
      const r = await sms.sendSms({ businessId: b.business_id, to: m.to, body: msg.text });
      db.run('INSERT INTO sms_log (business_id, direction, to_addr, from_addr, body, status, provider_sid, segments, booking_id, kind) VALUES (?,?,?,?,?,?,?,?,?,?)', b.business_id, 'out', m.to, r.from || sms.sender(b.business_id), msg.text, r.status || 'sent', r.sid, r.segments, b.id, kind);
    } catch (e) {
      error = e.message;
      if (String(e.code) === '21610') require('./messaging').noteOptOut(b.business_id, m.to, 'opted out at Twilio');
      db.run('INSERT INTO sms_log (business_id, direction, to_addr, body, status, error, booking_id, kind) VALUES (?,?,?,?,?,?,?,?)', b.business_id, 'out', m.to, msg.text, 'failed', clampStr(e.message, 300), b.id, kind);
    }
  }
  db.run('UPDATE vendor_messages SET status = ?, error = ? WHERE id = ?', error ? 'failed' : 'sent', clampStr(error, 300), row.lastId);
  return !error;
}

/** The job loop calls this every minute. */
async function runMessages({ now = Date.now() } = {}) {
  let sent = 0;
  const due = db.all(`SELECT b.* FROM bookings b JOIN event_types e ON e.id = b.event_type_id JOIN vendors v ON v.id = e.vendor_id
    WHERE b.status = 'confirmed' AND b.start_utc < ? AND b.end_utc > ?`, new Date(now + 73 * HOUR).toISOString(), new Date(now - 7 * 24 * HOUR).toISOString());
  for (const b of due) {
    for (const m of plannedFor(b, { now, includeLate: true })) {
      if (m.at > now) continue;
      try { if (await send(m, b)) sent++; } catch (e) { console.error('[vendor message]', b.id, m.kind, e.message); }
    }
  }
  return { sent };
}

module.exports = { centralSlug, isCentral, byId, listFor, ownedBy, isPartner, pageOf, pageName, missing, isLive, create, update, archive, syncPage, sendInvite, byInvite, inviteUrl, publicVendor, directory, view,
  appointments, recapFor, byRecapToken, recapView, recapPairs, saveRecap, tellCompany, plannedFor, runMessages, DECISIONS, ATTENDED };
