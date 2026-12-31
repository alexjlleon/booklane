'use strict';
// Vendors: the caterer's own page (/partner), the "how did it go?" link (/vr/<token>), and the
// company's screen for adding them. See services/vendors.js for how it fits together.
const db = require('../db');
const T = require('../lib/time');
const { HttpError } = require('../lib/router');
const { rateLimit, hashPassword, verifyPassword } = require('../lib/security');
const { createSession, requireAuth, requireRole, actorName } = require('../lib/auth');
const { int, bool } = require('../lib/util');
const { page } = require('../views');
const B = require('../services/business');
const BK = require('../services/bookings');
const S = require('../services/scheduling');
const UP = require('../services/uploads');
const V = require('../services/vendors');
const calendars = require('../services/calendars');
const { ensureDefaultAvailability } = require('../services/setup');

const authLimit = rateLimit({ windowMs: 15 * 60000, max: 30 });
const writeLimit = rateLimit({ windowMs: 60000, max: 60 });
const brandOf = (b) => ({ id: b.id, slug: b.slug, name: b.name, logo_url: b.logo_url, brand_color: b.brand_color, timezone: b.timezone, phone: b.phone, email: b.email, settings: B.publicSettings(b) });

module.exports = function partnerRoutes(app) {
  // ---------------------------------------------------------------- the vendor's own page
  app.get('/partner', (req, res) => {
    const invited = V.byInvite(req.query.invite);
    const mine = req.user ? V.ownedBy(req.user.id) : [];
    const business = invited ? B.byId(invited.business_id) : mine[0] ? B.byId(mine[0].business_id) : req.hostBusiness;
    res.set('X-Robots-Tag', 'noindex'); res.set('Cache-Control', 'no-store'); res.set('Referrer-Policy', 'no-referrer');
    res.html(page({ title: business ? `Your appointments · ${business.name}` : 'Vendor calendar', business, bodyClass: 'partner', scripts: ['common.js', 'scheduler.js', 'partner.js'], data: { business: business ? brandOf(business) : null } }));
  });

  app.get('/api/partner/invite/:token', (req) => {
    authLimit(req);
    const v = V.byInvite(req.params.token);
    if (!v) throw new HttpError(404, 'This invite link was already used or is no longer valid. If you have a login, use it below.');
    const u = db.get('SELECT email, password_hash FROM users WHERE id = ?', v.user_id);
    return { vendor: v.name, contact_name: v.contact_name, company: B.byId(v.business_id).name, email: u.email, meeting: v.meeting, needs_password: u.password_hash === '!' };
  });
  app.post('/api/partner/accept', (req, res) => {
    authLimit(req);
    const { token: t, password } = req.body || {};
    const v = V.byInvite(t);
    if (!v) throw new HttpError(404, 'This invite link was already used or is no longer valid.');
    const u = db.get('SELECT * FROM users WHERE id = ?', v.user_id);
    if (u.password_hash === '!') {
      if (String(password || '').length < 8) throw new HttpError(422, 'Use at least 8 characters', { password: 'Use at least 8 characters' });
      db.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(password), u.id);
    } else if (!verifyPassword(password || '', u.password_hash)) throw new HttpError(401, 'Enter the password for your existing Availvo login', { password: 'Wrong password' });
    db.run("UPDATE vendors SET accepted_at = datetime('now'), invite_token = NULL WHERE id = ?", v.id);
    ensureDefaultAvailability(u.id);
    V.syncPage(v.id);
    B.logActivity(v.business_id, null, 'team', `${v.name} set up their vendor login`);
    createSession(res, u.id);
    return { ok: true };
  });

  // Each call below begins here: a signed-in person, as themselves, and a vendor that is theirs.
  const signedIn = (req) => { requireAuth(req); if (req.impersonator) throw new HttpError(403, 'Not while logged in as someone else.'); };
  const own = (req) => {
    signedIn(req);
    const v = V.ownedBy(req.user.id).find((x) => x.id === int(req.params.id));
    if (!v) throw new HttpError(404, 'Not found');
    return v;
  };
  const ownBooking = (req) => {
    const v = own(req);
    const bk = db.get("SELECT * FROM bookings WHERE id = ? AND event_type_id = ? AND business_id = ? AND status != 'deleted'", int(req.params.bid), v.event_type_id, v.business_id);
    if (!bk) throw new HttpError(404, 'Appointment not found');
    return { v, bk };
  };

  app.get('/api/partner/me', (req) => {
    signedIn(req);
    const uid = req.user.id;
    return {
      user: { name: req.user.name, email: req.user.email, timezone: req.user.timezone }, dashboard: !!req.membership,
      vendors: V.ownedBy(uid).map((v) => ({ ...V.view(v), company: brandOf(B.byId(v.business_id)) })),
      rules: db.all('SELECT weekday, start_min, end_min FROM availability_rules WHERE user_id = ? ORDER BY weekday, start_min', uid),
      overrides: db.all("SELECT date, start_min, end_min, unavailable FROM date_overrides WHERE user_id = ? AND date >= date('now','-1 day') ORDER BY date, start_min", uid),
      connections: db.all('SELECT id, provider, account_email, needs_reconnect, last_error, check_busy, write_events, busy_all_day FROM calendar_connections WHERE user_id = ? ORDER BY id', uid),
      providers: Object.entries(calendars.PROVIDERS).filter(([k]) => calendars.isConfigured(k)).map(([k, p]) => ({ id: k, label: p.label })),
    };
  });
  app.put('/api/partner/availability', (req) => {
    signedIn(req);
    const mine = V.ownedBy(req.user.id);
    if (!mine.length) throw new HttpError(403, 'This login has no vendor page');
    const b = req.body || {};
    if (!T.isValidTz(b.timezone)) throw new HttpError(422, 'Unknown timezone');
    const rules = (Array.isArray(b.rules) ? b.rules : []).slice(0, 70).map((r) => ({ weekday: int(r.weekday, 0, 0, 6), start_min: int(r.start_min, 540, 0, 1440), end_min: int(r.end_min, 1020, 0, 1440) }));
    if (!rules.length) throw new HttpError(422, 'Switch on at least one day.');
    if (rules.some((r) => r.end_min <= r.start_min)) throw new HttpError(422, 'Each time range must end after it starts.');
    const off = (Array.isArray(b.overrides) ? b.overrides : []).slice(0, 400).filter((o) => T.isDateStr(o.date)).map((o) => ({ date: o.date, unavailable: bool(o.unavailable) ? 1 : 0, start_min: int(o.start_min, 540, 0, 1440), end_min: int(o.end_min, 1020, 0, 1440) }));
    db.tx(() => {
      db.run('UPDATE users SET timezone = ? WHERE id = ?', b.timezone, req.user.id);
      db.run('DELETE FROM availability_rules WHERE user_id = ?', req.user.id);
      for (const r of rules) db.run('INSERT INTO availability_rules (user_id, weekday, start_min, end_min) VALUES (?,?,?,?)', req.user.id, r.weekday, r.start_min, r.end_min);
      db.run("DELETE FROM date_overrides WHERE user_id = ? AND date >= date('now','-1 day')", req.user.id);
      for (const o of off) db.run('INSERT INTO date_overrides (user_id, date, start_min, end_min, unavailable) VALUES (?,?,?,?,?)', req.user.id, o.date, o.start_min, o.end_min, o.unavailable);
      for (const v of mine) db.run('UPDATE vendors SET hours_set = 1 WHERE id = ?', v.id);
    });
    for (const v of mine) V.syncPage(v.id);
    calendars.clearBusyCache(req.user.id);
    return { ok: true };
  });
  app.patch('/api/partner/vendors/:id', (req) => { const v = own(req); return V.view(V.update(v, req.body || {})); });
  app.post('/api/partner/vendors/:id/uploads', (req) => { const v = own(req); writeLimit(req); return UP.save(v.business_id, (req.body || {}).data, { kind: 'logo' }); });
  app.post('/api/partner/vendors/:id/accepting', (req) => {
    const v = own(req);
    const on = bool((req.body || {}).on);
    const need = V.missing(v);
    if (on && need.length) throw new HttpError(422, need.includes('hours') ? 'Save your hours first.' : 'Add your address first, so customers know where to go.');
    db.run('UPDATE vendors SET accepting = ? WHERE id = ?', on ? 1 : 0, v.id);
    return V.view(V.syncPage(v.id));
  });

  app.get('/api/partner/vendors/:id/bookings', (req) => {
    const v = own(req);
    const business = B.byId(v.business_id);
    return V.appointments({ vendorId: v.id, scope: req.query.scope }).map(({ lead_id, ...r }) => ({ ...r, recap_url: r.started && r.status !== 'cancelled' ? B.linkFor(business, `/vr/${V.recapFor({ id: r.id, event_type_id: v.event_type_id }).token}`) : null, recap_pairs: r.recap ? V.recapPairs(r.recap) : null }));
  });
  app.get('/api/partner/vendors/:id/bookings/:bid/slots', async (req) => {
    const { bk } = ownBooking(req);
    const et = BK.hydrateEt(db.get('SELECT * FROM event_types WHERE id = ?', bk.event_type_id));
    const tz = T.isValidTz(req.query.tz) ? req.query.tz : req.user.timezone;
    const from = T.isDateStr(req.query.from) ? req.query.from : T.utcToZoned(Date.now(), tz).date;
    let to = T.isDateStr(req.query.to) ? req.query.to : T.addDays(from, 30);
    if (to < from) to = from;
    if (Date.parse(to) - Date.parse(from) > 62 * 86400000) to = T.addDays(from, 62);
    const slots = await S.computeSlots(et, from, to, tz, { excludeBookingId: bk.id });
    return { timezone: tz, days: Object.fromEntries(Object.entries(slots).map(([d, l]) => [d, l.map((s) => s.start)])) };
  });
  // One of their open times, or (with date and time) any other time they type.
  app.post('/api/partner/vendors/:id/bookings/:bid/reschedule', async (req) => {
    const { bk } = ownBooking(req);
    const b = req.body || {};
    if (b.start) return { ok: true, start: (await BK.rescheduleBooking(bk, b.start, bk.invitee_tz)).start_utc };
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(b.time || ''));
    if (!T.isDateStr(b.date) || !m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new HttpError(422, 'Pick a date and a time.');
    const at = T.zonedToUtc(b.date, Number(m[1]) * 60 + Number(m[2]), T.isValidTz(req.user.timezone) ? req.user.timezone : 'America/Chicago');
    const clash = BK.overlapping(bk, at, (Date.parse(bk.end_utc) - Date.parse(bk.start_utc)) / 60000)[0];
    if (clash && !b.overlap_ok) throw new HttpError(409, `That overlaps your appointment with ${clash.name || clash.email}.`, { overlap: true });
    return { ok: true, start: (await BK.rescheduleBooking(bk, new Date(at).toISOString(), bk.invitee_tz, { anyTime: true })).start_utc };
  });
  app.post('/api/partner/vendors/:id/bookings/:bid/cancel', async (req) => {
    const { v, bk } = ownBooking(req);
    if (Date.parse(bk.start_utc) < Date.now()) throw new HttpError(422, 'This one already started. Tell us how it went instead.');
    await BK.cancelBooking(bk, req.body?.reason, v.name);
    return { ok: true };
  });

  // ---------------------------------------------------------------- how did it go?
  // Opening the link changes nothing (phones and mail apps open links on their own); saving does.
  app.get('/vr/:token', (req, res) => {
    const hit = V.byRecapToken(req.params.token);
    res.set('X-Robots-Tag', 'noindex'); res.set('Cache-Control', 'no-store'); res.set('Referrer-Policy', 'no-referrer');
    const business = hit ? B.byId(hit.booking.business_id) : null;
    res.html(page({ title: hit ? `How did it go? · ${business.name}` : 'This link has expired', business, scripts: ['common.js', 'recap.js'],
      data: hit ? { business: brandOf(business), recap: V.recapView(hit), token: req.params.token } : { expired: true } }));
  });
  app.post('/api/public/recap/:token', (req) => {
    writeLimit(req);
    const hit = V.byRecapToken(req.params.token);
    if (!hit) throw new HttpError(404, 'This link has expired.');
    return { ok: true, ...V.saveRecap(hit, req.body || {}) };
  });

  // ---------------------------------------------------------------- the company's screen
  const bid = (req) => req.membership.id;
  const ours = (req) => {
    requireRole('admin')(req);
    const v = V.byId(int(req.params.id));
    if (!v || v.business_id !== bid(req) || v.archived_at) throw new HttpError(404, 'Vendor not found');
    return v;
  };
  const adminView = (v) => ({ ...V.view(v), invite_url: V.inviteUrl(v) });
  app.get('/api/admin/vendors', (req) => {
    requireRole('admin')(req);
    const b = B.byId(bid(req));
    return { vendors: V.listFor(b.id).map(adminView), settings: b.settings.vendors, page_url: B.pageUrl(b, V.centralSlug(b.id)), page_path: V.centralSlug(b.id), can_text: B.canText(b) && require('../lib/sms').configured(b.id), team_emails: B.teamEmails(b) };
  });
  app.post('/api/admin/vendors', async (req) => {
    requireRole('admin')(req);
    const v = V.create(B.byId(bid(req)), req.body || {});
    B.logActivity(bid(req), null, 'team', `${actorName(req)} added ${v.name} as a vendor`);
    const invite = bool((req.body || {}).send_invite) ? await V.sendInvite(v, actorName(req)) : { sent: false };
    return { ...adminView(V.byId(v.id)), sent: invite.sent };
  });
  app.patch('/api/admin/vendors/:id', (req) => adminView(V.update(ours(req), req.body || {}, { byCompany: true })));
  app.post('/api/admin/vendors/:id/invite', async (req) => V.sendInvite(ours(req), actorName(req)));
  app.delete('/api/admin/vendors/:id', (req) => {
    const v = ours(req);
    V.archive(v);
    B.logActivity(bid(req), null, 'team', `${actorName(req)} removed the vendor ${v.name}`);
    return { ok: true };
  });
  app.get('/api/admin/vendor-bookings', (req) => {
    requireRole('admin')(req);
    return V.appointments({ businessId: bid(req), scope: req.query.scope }).map((r) => ({ ...r, recap_pairs: r.recap ? V.recapPairs(r.recap, r.vendor) : null }));
  });
};
