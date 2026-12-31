'use strict';
// RSVP events: the public sign-up page, a guest's own RSVP, check-in at the door, and the admin's
// Events screen. The rules live in services/events.
const db = require('../db');
const T = require('../lib/time');
const { HttpError } = require('../lib/router');
const { rateLimit } = require('../lib/security');
const { requireRole, actorName } = require('../lib/auth');
const { bool, int, clampStr, esc } = require('../lib/util');
const { page } = require('../views');
const B = require('../services/business');
const EV = require('../services/events');

const signupLimit = rateLimit({ windowMs: 10 * 60000, max: 20 });
// Everyone at the door is on the same wifi, so this one is per minute and roomy.
const doorLimit = rateLimit({ windowMs: 60000, max: 60, key: (req) => `door:${req.ip}` });
const guestLimit = rateLimit({ windowMs: 60000, max: 40, key: (req) => `rsvp:${req.ip}` });

const publicBusiness = (b) => ({ id: b.id, slug: b.slug, name: b.name, logo_url: b.logo_url, brand_color: b.brand_color, timezone: b.timezone, phone: b.phone, email: b.email, website: b.website, settings: B.publicSettings(b) });

function eventPage(b, ev, { preview = false, embed = false } = {}) {
  const pub = EV.publicEvent(ev);
  const image = ev.image_url ? B.linkFor(b, ev.image_url) : '';
  return page({ title: `${ev.name} · ${b.name}`, description: ev.summary || `${pub.date}, ${pub.time}`, business: b, embed, scripts: ['common.js', 'event.js'],
    head: image ? `<meta property="og:image" content="${esc(image)}">` : '',
    data: { mode: 'event', preview, business: publicBusiness(b), event: preview && pub.state === 'draft' ? { ...pub, state: 'open' } : pub } });
}

function live(slug) {
  const b = B.bySlug(slug);
  if (!b) throw new HttpError(404, 'Business not found');
  if (!B.isLive(b)) throw new HttpError(404, 'This page is not available yet');
  return b;
}
function publicEv(req) {
  const b = live(req.params.slug);
  const ev = EV.bySlug(b.id, req.params.event);
  if (!ev || ev.status === 'draft') throw new HttpError(404, 'Event not found');
  return { b, ev };
}
/** A guest or door link only opens on its own company's domain, or on the platform's. */
function sameHouse(req, businessId) {
  if (req.hostBusiness && req.hostBusiness.id !== businessId) throw new HttpError(404, 'Not found');
  const b = B.byId(businessId);
  if (!B.isLive(b)) throw new HttpError(404, 'This page is not available yet');
  return b;
}
function guestOf(req) {
  const g = EV.guestByToken(req.params.token);
  if (!g) throw new HttpError(404, 'We could not find that RSVP');
  const b = sameHouse(req, g.business_id);
  return { g, b, ev: EV.byId(b.id, g.event_id) };
}
function doorOf(req) {
  const ev = EV.byDoor(req.params.token);
  if (!ev || ev.status === 'draft') throw new HttpError(404, 'We could not find that event');
  return { ev, b: sameHouse(req, ev.business_id) };
}
const isBot = (body) => !!String((body || {}).website || '').trim();

module.exports = function eventRoutes(app) {
  // ---------- Public ----------
  app.get('/b/:slug/event/:event', (req, res) => {
    const { b, ev } = publicEv(req);
    res.html(eventPage(b, ev, { embed: bool(req.query.embed) }));
  });

  app.post('/api/public/b/:slug/event/:event/rsvp', async (req) => {
    signupLimit(req);
    const { b, ev } = publicEv(req);
    const body = req.body || {};
    // A field people cannot see. Only a bot fills it in, and it is told everything went fine.
    if (isBot(body)) return { ok: true, already: true };
    const r = await EV.signUp(b, ev, body, { meta: { ...(body.meta || {}), user_agent: req.headers['user-agent'] } });
    if (r.already) return { ok: true, already: true };
    const now = EV.byId(b.id, ev.id);
    return { ok: true, event: EV.publicEvent(now, { guest: true }), guest: EV.publicGuest(b, now, r.guest), url: EV.guestUrl(b, r.guest) };
  });

  app.get('/rsvp/:token', (req, res) => {
    const { g, b, ev } = guestOf(req);
    res.set('X-Robots-Tag', 'noindex');
    res.html(page({ title: `${ev.name} · ${b.name}`, business: b, scripts: ['common.js', 'event.js'],
      data: { mode: 'guest', business: publicBusiness(b), event: EV.publicEvent(ev, { guest: true }), guest: EV.publicGuest(b, ev, g) } }));
  });
  const guestReply = (b, ev, g) => ({ ok: true, event: EV.publicEvent(ev, { guest: true }), guest: EV.publicGuest(b, ev, g) });
  app.post('/api/public/rsvp/:token', (req) => {
    guestLimit(req);
    const { g, b, ev } = guestOf(req);
    const body = req.body || {};
    return guestReply(b, ev, EV.guestUpdate(ev, g, { going: body.going, party_size: body.party_size }));
  });
  app.post('/api/public/rsvp/:token/checkin', (req) => {
    doorLimit(req);
    const { g, b, ev } = guestOf(req);
    return guestReply(b, ev, EV.selfCheckIn(ev, g));
  });
  app.get('/api/public/rsvp/:token/ics', (req, res) => {
    const { g, b, ev } = guestOf(req);
    res.set('Content-Disposition', 'attachment; filename="event.ics"');
    res.text(EV.icsFor(b, ev, g), 'text/calendar; charset=utf-8');
  });

  // The QR code at the entrance. It never lists who is coming: a guest types their own details.
  app.get('/checkin/:token', (req, res) => {
    const { b, ev } = doorOf(req);
    res.set('X-Robots-Tag', 'noindex');
    res.html(page({ title: `Check in · ${ev.name}`, business: b, scripts: ['common.js', 'event.js'],
      data: { mode: 'door', token: ev.door_token, business: publicBusiness(b), event: EV.publicEvent(ev), door: ev.settings.self_checkin ? EV.doorState(ev) : 'off', walk_ins: ev.settings.walk_ins } }));
  });
  app.get('/checkin/:token/sign', (req, res) => {
    const { b, ev } = doorOf(req);
    res.set('X-Robots-Tag', 'noindex');
    res.html(page({ title: `Check-in sign · ${ev.name}`, business: b, scripts: ['common.js', 'qr.js', 'event.js'],
      data: { mode: 'sign', url: EV.doorUrl(b, ev), business: publicBusiness(b), event: EV.publicEvent(ev) } }));
  });
  app.post('/api/public/checkin/:token', (req) => {
    doorLimit(req);
    const { ev } = doorOf(req);
    EV.assertDoorOpen(ev);
    const g = EV.findAtDoor(ev, (req.body || {}).contact);
    if (!g) return { found: false };
    const was = !!g.checked_in_at;
    const done = EV.selfCheckIn(ev, g);
    return { found: true, already: was, first_name: done.first_name || '', party_size: done.arrived || done.party_size };
  });
  app.post('/api/public/checkin/:token/walk-in', async (req) => {
    doorLimit(req);
    const { b, ev } = doorOf(req);
    EV.assertDoorOpen(ev);
    if (!ev.settings.walk_ins) throw new HttpError(409, 'Please see a member of our team to be added to the list');
    if (isBot(req.body)) return { found: true, first_name: '', party_size: 1 };
    const { guest } = await EV.signUp(b, ev, req.body || {}, { source: 'door', meta: { user_agent: req.headers['user-agent'] } });
    const done = EV.selfCheckIn(ev, guest);
    return { found: true, first_name: done.first_name || '', party_size: done.arrived || done.party_size };
  });

  // ---------- Admin ----------
  const bid = (req) => req.membership.id;
  const evOf = (req) => { const ev = EV.byId(bid(req), req.params.id); if (!ev) throw new HttpError(404, 'Event not found'); return ev; };
  const guestIn = (req, ev) => { const g = EV.guestById(ev, req.params.gid); if (!g) throw new HttpError(404, 'Guest not found'); return g; };
  const view = (b, ev) => {
    const s = T.utcToZoned(Date.parse(ev.start_utc), ev.timezone), e = T.utcToZoned(Date.parse(ev.end_utc), ev.timezone);
    return { id: ev.id, slug: ev.slug, name: ev.name, kind: ev.kind, kind_label: EV.KINDS[ev.kind] || 'Event', summary: ev.summary, details: ev.details, image_url: ev.image_url, start_utc: ev.start_utc, end_utc: ev.end_utc, timezone: ev.timezone,
      date: s.date, start_min: s.minutes, end_min: e.minutes, when: EV.whenOf(ev), venue: ev.venue, address: ev.address, capacity: ev.capacity, settings: ev.settings, status: ev.status, cancel_note: ev.cancel_note,
      state: EV.stateOf(ev), door: EV.doorState(ev), counts: EV.countsFor(ev.id), url: EV.urlFor(b, ev), door_url: EV.doorUrl(b, ev), sign_url: `/checkin/${ev.door_token}/sign` };
  };
  const guestView = (b, g) => ({ id: g.id, lead_id: g.lead_id, name: EV.nameOf(g), first_name: g.first_name, last_name: g.last_name, email: g.email, phone: g.phone, sms_consent: !!g.sms_consent, party_size: g.party_size, status: g.status, source: g.source, note: g.note,
    answers: db.json(g.answers, {}), checked_in_at: g.checked_in_at, checked_in_by: g.checked_in_by, arrived: g.arrived, created_at: g.created_at, url: EV.guestUrl(b, g) });

  app.get('/api/admin/events', (req) => {
    requireRole('host')(req);
    const b = B.byId(bid(req));
    const sms = require('../lib/sms');
    return { events: db.all('SELECT * FROM rsvp_events WHERE business_id = ? ORDER BY start_utc', b.id).map(EV.hydrate).map((ev) => view(b, ev)), kinds: EV.KINDS, defaults: EV.DEFAULTS, presets: EV.PRESETS, timezone: b.timezone, texting: B.canText(b) && sms.configured(b.id) };
  });
  app.post('/api/admin/events', (req) => { requireRole('admin')(req); const b = B.byId(bid(req)); return view(b, EV.save(b, req.body || {})); });
  app.get('/api/admin/events/:id', (req) => {
    requireRole('host')(req);
    const b = B.byId(bid(req)), ev = evOf(req);
    const guests = db.all('SELECT * FROM rsvp_guests WHERE event_id = ? ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE, id', ev.id).map((g) => guestView(b, g));
    return { event: view(b, ev), guests };
  });
  app.patch('/api/admin/events/:id', (req) => {
    requireRole('admin')(req);
    const b = B.byId(bid(req)), body = req.body || {};
    const before = evOf(req);
    const ev = EV.save(b, body, before);
    // Guests are told only when the admin says so, and only about a live event.
    const told = bool(body.notify_guests) && ev.status === 'live' ? EV.broadcast(b, ev, 'change') : 0;
    return { ...view(b, ev), moved: ev.moved, told };
  });
  app.post('/api/admin/events/:id/clone', (req) => { requireRole('admin')(req); const b = B.byId(bid(req)); return view(b, EV.clone(b, evOf(req))); });
  app.post('/api/admin/events/:id/cancel', (req) => {
    requireRole('admin')(req);
    const b = B.byId(bid(req)), ev = evOf(req);
    if (ev.status === 'cancelled') throw new HttpError(409, 'This event is already cancelled');
    db.run("UPDATE rsvp_events SET status = 'cancelled', cancel_note = ?, updated_at = datetime('now') WHERE id = ?", clampStr(String((req.body || {}).note || '').trim(), 1000), ev.id);
    const now = EV.byId(b.id, ev.id);
    const told = bool((req.body || {}).notify_guests) && ev.status === 'live' && Date.parse(ev.end_utc) > Date.now() ? EV.broadcast(b, now, 'cancel') : 0;
    return { ...view(b, now), told };
  });
  app.delete('/api/admin/events/:id', (req) => {
    requireRole('admin')(req);
    const ev = evOf(req);
    const upcoming = ev.status === 'live' && Date.parse(ev.end_utc) > Date.now() && db.get("SELECT 1 x FROM rsvp_guests WHERE event_id = ? AND status != 'cancelled'", ev.id);
    if (upcoming) throw new HttpError(409, 'People have signed up for this one. Cancel it first, so they can be told.');
    db.run('DELETE FROM rsvp_events WHERE id = ? AND business_id = ?', ev.id, bid(req));
    return { ok: true };
  });
  app.post('/api/admin/events/:id/test', async (req) => {
    requireRole('admin')(req);
    guestLimit(req);
    await EV.sendSample(B.byId(bid(req)), evOf(req), String((req.body || {}).to || req.user.email).trim());
    return { ok: true };
  });

  app.post('/api/admin/events/:id/guests', async (req) => {
    requireRole('host')(req);
    const b = B.byId(bid(req)), ev = evOf(req), body = req.body || {};
    let { guest } = await EV.signUp(b, ev, { ...body, sms_consent: false }, { source: 'team', by: actorName(req) });
    if (bool(body.checked_in)) guest = EV.checkIn(ev, guest, { by: actorName(req) });
    return guestView(b, guest);
  });
  app.post('/api/admin/events/:id/guests/:gid/checkin', (req) => {
    requireRole('host')(req);
    const b = B.byId(bid(req)), ev = evOf(req), g = guestIn(req, ev), body = req.body || {};
    return guestView(b, body.on === false ? EV.undoCheckIn(ev, g) : EV.checkIn(ev, g, { by: actorName(req), arrived: body.arrived }));
  });
  app.patch('/api/admin/events/:id/guests/:gid', async (req) => {
    requireRole('host')(req);
    const b = B.byId(bid(req)), ev = evOf(req), g = guestIn(req, ev), body = req.body || {};
    const status = ['going', 'waitlist', 'cancelled'].includes(body.status) ? body.status : g.status;
    const party = body.party_size !== undefined ? int(body.party_size, g.party_size, 1, 1000) : g.party_size;
    db.run('UPDATE rsvp_guests SET status = ?, party_size = ?, note = ? WHERE id = ?', status, party, body.note !== undefined ? clampStr(String(body.note || '').trim(), 1000) : g.note, g.id);
    if (status !== 'going') EV.undoCheckIn(ev, g);
    const now = EV.guestById(ev, g.id);
    // A place opened up for them: that is news, and the email carries the details.
    if (g.status !== 'going' && status === 'going' && ev.status === 'live') await EV.confirm(ev, now);
    return guestView(b, now);
  });
  app.delete('/api/admin/events/:id/guests/:gid', (req) => { requireRole('admin')(req); const ev = evOf(req); db.run('DELETE FROM rsvp_guests WHERE id = ?', guestIn(req, ev).id); return { ok: true }; });

  app.get('/api/admin/events/:id/guests.csv', (req, res) => {
    requireRole('admin')(req);
    const ev = evOf(req);
    const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const qs = ev.settings.questions;
    const lines = [['First name', 'Last name', 'Email', 'Phone', 'Party', 'Status', 'Arrived', 'Checked in at', 'Signed up', ...qs.map((q) => q.label), 'Note']]
      .concat(db.all('SELECT * FROM rsvp_guests WHERE event_id = ? ORDER BY id', ev.id).map((g) => { const a = db.json(g.answers, {}); return [g.first_name, g.last_name, g.email, g.phone, g.party_size, g.status, g.checked_in_at ? g.arrived || g.party_size : 0, g.checked_in_at ? T.formatDateTime(Date.parse(g.checked_in_at), ev.timezone) : '', g.created_at, ...qs.map((q) => a[q.id]), g.note]; }));
    res.set('Content-Disposition', `attachment; filename="${ev.slug}-guests.csv"`);
    res.text(lines.map((l) => l.map(cell).join(',')).join('\n'), 'text/csv; charset=utf-8');
  });
};
module.exports.eventPage = eventPage;
