'use strict';
// Vendors: a caterer's own calendar, booked through a company, with reminders and a recap.
const os = require('node:os'); const fs = require('node:fs'); const path = require('node:path'); const http = require('node:http');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'availvo-vendors-'));
process.env.DB_FILE = path.join(dir, 'test.db'); process.env.DATA_DIR = dir; process.env.NODE_ENV = 'test';
const db = require('../src/db');
const { app } = require('../src/server');
const V = require('../src/services/vendors');
const MSG = require('../src/services/messaging');
const sms = require('../src/lib/sms');
const HOUR = 3600000;

let server, base, owner, partner, slug, biz, vid, page, booking;
async function req(method, url, body, cookie) {
  const res = await fetch(base + url, { method, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await res.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, cookie: (res.headers.get('set-cookie') || '').split(';')[0], location: res.headers.get('location') };
}
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
const fresh = (id) => db.get('SELECT * FROM bookings WHERE id = ?', id);
const settle = () => new Promise((r) => setTimeout(r, 60));
const slots = async () => Object.values(ok(await req('GET', `/api/public/b/${slug}/e/${page}/slots?tz=America/Chicago`)).days).flat();
const book = (start, email = 'dana@cust.test') => req('POST', `/api/public/b/${slug}/e/${page}/book`, { start, timezone: 'America/Chicago', answers: { event_guest_count: '120' }, contact: { first_name: 'Dana', last_name: 'Cole', email, phone: '8325550111' } });
const texts = []; const realSend = sms.sendSms, realConf = sms.configured;

before(async () => {
  server = http.createServer(app.handler); await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`; process.env.BASE_URL = base;
  sms.configured = () => true; sms.sendSms = async (m) => { texts.push(m); return { sid: `SM${texts.length}`, status: 'queued', segments: 1, from: '+19365550100' }; };
});
after(() => { sms.sendSms = realSend; sms.configured = realConf; server.close(); });

test('a company adds a caterer, who is not open until they have set up', async () => {
  const s = await req('POST', '/api/admin/auth/signup', { name: 'Jen', email: 'jen@mb.test', password: 'password123', business_name: 'Magnolia Test', timezone: 'America/Chicago', accept_terms: true });
  owner = s.cookie; biz = db.get("SELECT * FROM businesses WHERE name = 'Magnolia Test'"); slug = biz.slug;
  assert.equal((await req('POST', '/api/admin/vendors', { name: 'Oak & Ember', email: 'nope' }, owner)).status, 422);
  const v = ok(await req('POST', '/api/admin/vendors', { name: 'Oak & Ember', email: 'chef@oak.test', contact_name: 'Sam Oak', category: 'Caterer', send_invite: true }, owner));
  vid = v.id; page = V.pageOf(V.byId(vid)).slug;
  assert.equal(v.live, false); assert.deepEqual(v.missing, ['login', 'hours', 'address']);
  assert.match(db.get("SELECT html FROM email_log WHERE kind = 'vendor:invite'").html, /\/partner\?invite=/);
  assert.equal((await req('GET', `/api/public/b/${slug}/e/${page}/slots`)).status, 404);
  assert.equal((await req('POST', '/api/admin/vendors', { name: 'Again', email: 'chef@oak.test' }, owner)).status, 409);
});

test('the caterer sets up once: password, hours, address, open', async () => {
  const t = db.get('SELECT invite_token FROM vendors WHERE id = ?', vid).invite_token;
  assert.equal(ok(await req('GET', `/api/partner/invite/${t}`)).needs_password, true);
  assert.equal((await req('POST', '/api/partner/accept', { token: t, password: 'short' })).status, 422);
  const a = await req('POST', '/api/partner/accept', { token: t, password: 'tasting-time' }); ok(a); partner = a.cookie;
  assert.equal((await req('POST', '/api/partner/accept', { token: t, password: 'tasting-time' })).status, 404, 'an invite works once');
  assert.equal((await req('POST', `/api/partner/vendors/${vid}/accepting`, { on: true }, partner)).status, 422);
  assert.equal((await req('PUT', '/api/partner/availability', { timezone: 'America/Chicago', rules: [], overrides: [] }, partner)).status, 422);
  ok(await req('PUT', '/api/partner/availability', { timezone: 'America/Chicago', rules: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_min: 600, end_min: 960 })), overrides: [] }, partner));
  ok(await req('PATCH', `/api/partner/vendors/${vid}`, { address: '12 Main St, Magnolia, TX', phone: '(936) 555-0144', menus: ['Smokehouse', 'Garden'], min_notice_min: 1440 }, partner));
  assert.equal(ok(await req('POST', `/api/partner/vendors/${vid}/accepting`, { on: true }, partner)).live, true);
});

test('a caterer login reaches nothing of the company', async () => {
  for (const u of ['/leads', '/bookings', '/business', '/team', '/vendors', '/vendor-bookings', '/event-types', '/automations', '/quotes', '/dashboard']) {
    assert.equal((await req('GET', `/api/admin${u}`, null, partner)).status, 403, u);
  }
  assert.equal(ok(await req('GET', '/api/admin/auth/me', null, partner)).partner, true);
  assert.equal((await req('GET', '/api/partner/me')).status, 401);
  assert.equal((await req('PATCH', `/api/partner/vendors/${vid}`, { name: 'Mine now' }, owner)).status, 404, 'and an admin of the company is not the vendor');
  const other = V.create(require('../src/services/business').byId(biz.id), { name: 'Rival', email: 'rival@x.test' });
  assert.equal((await req('PATCH', `/api/partner/vendors/${other.id}`, { name: 'x' }, partner)).status, 404);
  assert.equal((await req('PATCH', `/api/partner/vendors/${vid}`, { logo_url: 'javascript:alert(1)' }, partner)).status, 422);
});

test('the central page lists open vendors, and the company page does not mix them with its calls', async () => {
  const dirPage = ok(await req('GET', `/b/${slug}/vendors`));
  assert.match(dirPage, /Oak & Ember/); assert.doesNotMatch(dirPage, /Rival/);
  assert.doesNotMatch(ok(await req('GET', `/b/${slug}`)), /Oak & Ember/);
  assert.match(ok(await req('GET', `/b/${slug}/${page}`)), /"partner":\{"name":"Oak & Ember"/);
});

test('a booking goes to the caterer, with both names, and skips the company automations and CRM', async () => {
  db.run("INSERT INTO message_automations (business_id, name, channel, trigger, offset_min, body_html, sms_body, active) VALUES (?, 'Tour reminder', 'both', 'before', 60, '<p>Tour!</p>', 'Tour!', 1)", biz.id);
  const list = await slots(); assert.ok(list.length > 10);
  const start = list.find((s) => Date.parse(s) > Date.now() + 5 * 24 * HOUR);
  const r = ok(await book(start)); await settle();
  booking = db.get('SELECT * FROM bookings WHERE token = ?', r.token);
  assert.equal(booking.host_user_id, V.byId(vid).user_id); assert.equal(booking.location, '12 Main St, Magnolia, TX');
  assert.equal(db.get('SELECT COUNT(*) c FROM scheduled_messages WHERE booking_id = ?', booking.id).c, 0);
  assert.equal(db.get('SELECT crm_sent_at, crm_attempts FROM leads WHERE id = ?', booking.lead_id).crm_attempts, null);
  const mail = db.all('SELECT * FROM email_log WHERE booking_id = ? ORDER BY id', booking.id);
  assert.deepEqual(mail.map((m) => [m.kind, m.to_addr]), [['created', 'dana@cust.test'], ['team:created', 'chef@oak.test']]);
  assert.match(mail[0].subject, /Tasting with Oak & Ember on/); assert.match(mail[0].html, /Magnolia Test × Oak &amp; Ember/); assert.match(mail[1].html, /\/partner"/);
  assert.equal((await book(start, 'late@cust.test')).status, 409, 'no double booking');
  assert.equal(ok(await req('GET', '/api/admin/vendor-bookings?scope=upcoming', null, owner))[0].vendor, 'Oak & Ember');
  assert.equal(ok(await req('GET', `/api/partner/vendors/${vid}/bookings`, null, partner))[0].name, 'Dana Cole');
});

test('both sides are reminded once each, and again after a move', async () => {
  const at = (b, h) => Date.parse(b.start_utc) - h * HOUR + 60000;
  const kinds = () => db.all('SELECT kind, audience, channel FROM vendor_messages WHERE booking_id = ? AND for_start = ? ORDER BY id', booking.id, booking.start_utc).map((m) => `${m.kind} ${m.audience} ${m.channel}`);
  db.run("UPDATE bookings SET created_at = datetime('now', '-1 day') WHERE id = ?", booking.id); booking = fresh(booking.id);
  await V.runMessages({ now: at(booking, 72) });
  assert.deepEqual(kinds(), ['remind_3d customer email']);
  await V.runMessages({ now: at(booking, 24) }); await V.runMessages({ now: at(booking, 24) });
  assert.equal(kinds().length, 4); assert.match(texts[0].body, /Tasting|tasting with Oak & Ember/); assert.equal(texts[0].to, '+18325550111');
  // Twelve hours of downtime: a reminder that is no longer true is dropped, not sent late.
  await V.runMessages({ now: at(booking, 0.5) });
  assert.equal(kinds().length, 4);
  const next = (await slots()).find((s) => Date.parse(s) > Date.parse(booking.start_utc) + 24 * HOUR);
  ok(await req('POST', `/api/partner/vendors/${vid}/bookings/${booking.id}/reschedule`, { start: next }, partner)); await settle();
  booking = fresh(booking.id); assert.equal(booking.start_utc, next);
  await V.runMessages({ now: at(booking, 24) }); await V.runMessages({ now: at(booking, 1.9) });
  assert.deepEqual(kinds(), ['remind_1d customer email', 'remind_1d customer sms', 'remind_1d vendor email', 'remind_2h customer sms', 'remind_2h vendor sms']);
  assert.equal(texts.at(-1).to, '+19365550144');
  MSG.noteOptOut(biz.id, '+18325550111');
  assert.ok(!V.plannedFor(booking).some((m) => m.audience === 'customer' && m.channel === 'sms'), 'STOP is respected');
  const line = ok(await req('GET', `/api/admin/bookings/${booking.id}/messages`, null, owner));
  assert.ok(line.sent.some((m) => m.name === 'Reminder, 2 hours before')); assert.ok(line.upcoming.some((m) => m.name === 'How did it go? link to the vendor'));
});

test('afterwards the caterer is asked, and their answer reaches the company', async () => {
  assert.equal((await req('POST', `/api/public/recap/${V.recapFor(booking).token}`, { attended: 'held', decision: 'chose' })).status, 409, 'not before it happens');
  const start = new Date(Date.now() - 3 * HOUR).toISOString();
  db.run('UPDATE bookings SET start_utc = ?, end_utc = ? WHERE id = ?', start, new Date(Date.now() - 2 * HOUR).toISOString(), booking.id); booking = fresh(booking.id);
  await V.runMessages(); 
  const ask = db.get("SELECT * FROM email_log WHERE booking_id = ? AND kind = 'team:vendor:recap'", booking.id);
  assert.equal(ask.to_addr, 'chef@oak.test');
  const t = /\/vr\/([A-Za-z0-9_-]+)/.exec(ask.html)[1];
  assert.match(ok(await req('GET', `/vr/${t}`)), /Smokehouse/);
  assert.equal(db.get('SELECT submitted_at s FROM vendor_recaps WHERE booking_id = ?', booking.id).s, null, 'opening it changes nothing');
  assert.equal((await req('POST', `/api/public/recap/${t}`, { attended: 'held' })).status, 422);
  ok(await req('POST', `/api/public/recap/${t}`, { attended: 'held', decision: 'chose', menus: ['Smokehouse'], selections: 'Brisket & <b>slaw</b>', guest_count: '120', total: '$5,760' })); await settle();
  const told = db.get("SELECT * FROM email_log WHERE booking_id = ? AND kind = 'team:recap'", booking.id);
  assert.equal(told.to_addr, 'jen@mb.test'); assert.match(told.html, /\$5,760/); assert.doesNotMatch(told.html, /<b>slaw/);
  const row = ok(await req('GET', '/api/admin/vendor-bookings?scope=past', null, owner))[0];
  assert.equal(row.recap.decision, 'chose'); assert.ok(row.recap_pairs.some(([, x]) => x === 'Smokehouse'));
  assert.equal(db.get('SELECT COUNT(*) c FROM booked_contacts').c, 0, 'choosing the caterer is not a venue sale');
  await V.runMessages({ now: Date.now() + 26 * HOUR });
  assert.equal(db.get("SELECT COUNT(*) c FROM vendor_messages WHERE kind = 'recap_again'").c, 0, 'not asked again once answered');
  ok(await req('POST', `/api/public/recap/${t}`, { attended: 'no_show' }));
  assert.equal(fresh(booking.id).status, 'no_show');
  ok(await req('POST', `/api/public/recap/${t}`, { attended: 'held', decision: 'deciding' }));
  assert.equal(fresh(booking.id).status, 'confirmed');
  assert.equal((await req('GET', '/vr/nonsense')).status, 200);
  assert.equal((await req('POST', '/api/public/recap/nonsense', {})).status, 404);
});

test('switching off, cancelling and removing', async () => {
  const start = (await slots())[5];
  const b = db.get('SELECT * FROM bookings WHERE token = ?', ok(await book(start, 'two@cust.test')).token);
  assert.equal((await req('DELETE', `/api/admin/vendors/${vid}`, {}, owner)).status, 409, 'not with someone still booked');
  assert.equal(ok(await req('PATCH', `/api/admin/vendors/${vid}`, { active: false }, owner)).live, false);
  assert.equal((await book((await V.byId(vid)) && start)).status, 404);
  ok(await req('POST', `/api/partner/vendors/${vid}/bookings/${b.id}/cancel`, { reason: 'Kitchen closed' }, partner));
  assert.equal(fresh(b.id).status, 'cancelled');
  const et = V.pageOf(V.byId(vid));
  assert.equal((await req('DELETE', `/api/admin/event-types/${et.id}`, {}, owner)).status, 409);
  ok(await req('PATCH', `/api/admin/event-types/${et.id}`, { name: 'Hijack', hosts: [1], active: true, description: 'x' }, owner));
  assert.equal(V.pageOf(V.byId(vid)).active, 0);
  ok(await req('DELETE', `/api/admin/vendors/${vid}`, {}, owner));
  assert.equal((await req('GET', `/api/partner/vendors/${vid}/bookings`, null, partner)).status, 404);
  assert.equal(ok(await req('GET', '/api/admin/vendor-bookings?scope=past', null, owner)).length, 1, 'history stays');
});

test('connecting a calendar from the vendor page comes back to it', async () => {
  const uid = db.get("SELECT id FROM users WHERE email = 'chef@oak.test'").id;
  db.run("INSERT INTO oauth_states (state, user_id, provider, return_to, created_at) VALUES ('st1', ?, 'google', 'partner', ?)", uid, Date.now());
  assert.match((await req('GET', '/oauth/google/finish?state=st1&error=access_denied', null, partner)).location, /^\/partner\?error=/);
});

test('an upcoming vendor booking is not reported as crossing companies', async () => {
  const ISO = require('../src/services/isolation');
  const v = V.create(require('../src/services/business').byId(biz.id), { name: 'Second Kitchen', email: 'two@kitchen.test' });
  db.run("INSERT INTO bookings (business_id, event_type_id, host_user_id, token, start_utc, end_utc, name, email) VALUES (?,?,?,'iso-1','2099-01-01T16:00:00.000Z','2099-01-01T17:00:00.000Z','Kim','kim@cust.test')", biz.id, v.event_type_id, v.user_id);
  const a = ISO.audit();
  assert.deepEqual(a.found, {});
});

test('a company that already has a page called vendors keeps it, and the central page moves over', async () => {
  const et = ok(await req('POST', '/api/admin/event-types', { name: 'Vendor Meeting', slug: 'vendors' }, owner));
  assert.equal(et.slug, 'vendors');
  assert.match(ok(await req('GET', `/b/${slug}/vendors`)), /Vendor Meeting/);
  assert.match(ok(await req('GET', '/api/admin/vendors', null, owner)).page_url, /\/our-vendors$/);
  assert.match(ok(await req('GET', `/b/${slug}/our-vendors`)), /Book your vendors/);
});
