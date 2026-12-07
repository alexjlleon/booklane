'use strict';
// Who hears about a booking: the person the call is with, not the whole team inbox.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'availvo-notify-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';

const db = require('../src/db');
const { app } = require('../src/server');

let server, base;
async function req(method, url, body, { cookie } = {}) {
  const res = await fetch(base + url, { method, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}
before(async () => {
  server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.BASE_URL = base;
});
after(() => server.close());

let owner, slug, hostId, slots, day;
const teamMail = (token, kind) => {
  const b = db.get('SELECT id FROM bookings WHERE token = ?', token);
  const row = db.get('SELECT to_addr FROM email_log WHERE booking_id = ? AND kind = ? ORDER BY id DESC', b.id, `team:${kind}`);
  return row ? row.to_addr.split(', ').sort() : null;
};
const book = (start, email) => req('POST', `/api/public/b/${slug}/e/call-with-zina/book`, { start, timezone: 'America/Chicago', answers: {}, contact: { first_name: 'Sam', last_name: 'Customer', email, phone: '5555550100' } });

test('set up: an owner, a team inbox, and a page whose only host is Zina', async () => {
  require('../src/lib/security').resetRateLimits();
  const r = await req('POST', '/api/admin/auth/signup', { name: 'Alex Owner', email: 'alex@notify.test', password: 'password123', business_name: 'Notify Test', timezone: 'America/Chicago', accept_terms: true });
  assert.equal(r.status, 200);
  owner = r.cookie;
  db.run("UPDATE users SET email_verified = 1 WHERE email = 'alex@notify.test'");
  db.run("UPDATE businesses SET activated = 1, access = 'full' WHERE name = 'Notify Test'");
  slug = db.get("SELECT slug FROM businesses WHERE name = 'Notify Test'").slug;
  const inv = await req('POST', '/api/admin/team', { name: 'Zina Host', email: 'zina@notify.test', role: 'host' }, { cookie: owner });
  hostId = inv.data.user_id;
  const tok = db.get('SELECT invite_token FROM memberships WHERE user_id = ?', hostId).invite_token;
  assert.equal((await req('POST', '/api/admin/auth/accept', { token: tok, name: 'Zina Host', password: 'password123' })).status, 200);
  const set = await req('PATCH', '/api/admin/business', { settings: { notifications: { team_emails: ['sales@notify.test', 'alex@notify.test'] } } }, { cookie: owner });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.settings.notifications.booking_emails_to, 'host');
  const rules = [1, 2, 3, 4, 5, 6, 0].map((weekday) => ({ weekday, start: '09:00', end: '17:00' }));
  assert.equal((await req('PUT', '/api/admin/availability', { user_id: hostId, rules, overrides: [] }, { cookie: owner })).status, 200);
  const page = await req('POST', '/api/admin/event-types', { name: 'Call with Zina', hosts: [hostId], assignment: 'single', duration_min: 30,
    steps: [{ type: 'schedule', title: 'Pick a time' }, { type: 'contact', title: 'Contact' }] }, { cookie: owner });
  assert.equal(page.status, 200, JSON.stringify(page.data));
  day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  slots = (await req('GET', `/api/public/b/${slug}/e/call-with-zina/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
  assert.ok(slots && slots.length > 3, 'the host has open times');
});

test('a new booking emails the person it is with, not the team inbox', async () => {
  const b = await book(slots[0], 'one@x.dev');
  assert.equal(b.status, 200, JSON.stringify(b.data));
  assert.deepEqual(teamMail(b.data.token, 'created'), ['zina@notify.test']);
  // The customer still gets their own confirmation.
  const id = db.get('SELECT id FROM bookings WHERE token = ?', b.data.token).id;
  assert.ok(db.get("SELECT 1 FROM email_log WHERE booking_id = ? AND kind = 'created' AND to_addr = 'one@x.dev'", id));
});

test('a cancellation also goes to the host alone', async () => {
  const b = await book(slots[1], 'two@x.dev');
  const c = await req('POST', `/api/public/bookings/${b.data.token}/cancel`, { reason: 'Changed plans' });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.deepEqual(teamMail(b.data.token, 'cancelled'), ['zina@notify.test']);
});

test('a company can ask for the team inbox to be copied', async () => {
  const set = await req('PATCH', '/api/admin/business', { settings: { notifications: { booking_emails_to: 'team' } } }, { cookie: owner });
  assert.equal(set.data.settings.notifications.booking_emails_to, 'team');
  const b = await book(slots[2], 'three@x.dev');
  assert.deepEqual(teamMail(b.data.token, 'created'), ['alex@notify.test', 'sales@notify.test', 'zina@notify.test']);
  await req('PATCH', '/api/admin/business', { settings: { notifications: { booking_emails_to: 'host' } } }, { cookie: owner });
});

test('people on Always invite still hear about it', async () => {
  const id = db.get("SELECT id FROM event_types WHERE slug = 'call-with-zina'").id;
  assert.equal((await req('PATCH', `/api/admin/event-types/${id}`, { slug: 'call-with-zina', always_invite: [{ name: 'Jen', email: 'jen@notify.test' }] }, { cookie: owner })).status, 200);
  const b = await book(slots[3], 'four@x.dev');
  assert.deepEqual(teamMail(b.data.token, 'created'), ['jen@notify.test', 'zina@notify.test']);
});
