'use strict';
// A new before/after automation can be added to upcoming bookings that were made before it.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'availvo-queue-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';

const db = require('../src/db');
const cfg = require('../src/lib/config');
const { app } = require('../src/server');

let server, base, owner, bizId, tour, other;
async function req(method, url, body) {
  const res = await fetch(base + url, { method, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...(owner ? { Cookie: owner } : {}) }, body: body ? JSON.stringify(body) : undefined });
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

const HOUR = 3600000;
let n = 0;
// Noon UTC-6 a number of days out, so quiet hours never move the send time.
const noon = (days) => { const d = new Date(Date.now() + days * 24 * HOUR); d.setUTCHours(18, 0, 0, 0); return d.getTime(); };
function addBooking(startMs, { type = tour, status = 'confirmed', business = bizId, phone = '+18325550100' } = {}) {
  const host = db.get('SELECT user_id FROM memberships WHERE business_id = ?', bizId).user_id;
  const row = { business_id: business, event_type_id: type, host_user_id: host, name: 'Sam Customer', email: 'sam@x.dev', phone, start_utc: new Date(startMs).toISOString(), end_utc: new Date(startMs + HOUR).toISOString(), timezone: 'America/Chicago', status, token: `tok${++n}` };
  const cols = db.all('PRAGMA table_info(bookings)').map((c) => c.name);
  const keys = Object.keys(row).filter((k) => cols.includes(k));
  return db.run(`INSERT INTO bookings (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map((k) => row[k])).lastId;
}
const rowsOf = (id) => db.all('SELECT * FROM scheduled_messages WHERE automation_id = ? ORDER BY send_after', id);

test('set up a company with texting and two booking pages', async () => {
  const r = await req('POST', '/api/admin/auth/signup', { name: 'Alex Owner', email: 'alex@queue.test', password: 'password123', business_name: 'Queue Test', timezone: 'America/Chicago', accept_terms: true });
  assert.equal(r.status, 200);
  owner = r.cookie;
  db.run("UPDATE users SET email_verified = 1 WHERE email = 'alex@queue.test'");
  db.run("UPDATE businesses SET activated = 1, access = 'full' WHERE name = 'Queue Test'");
  bizId = db.get("SELECT id FROM businesses WHERE name = 'Queue Test'").id;
  cfg.set('TWILIO_ACCOUNT_SID', 'AC' + '0'.repeat(32), null, bizId);
  cfg.set('TWILIO_AUTH_TOKEN', 'x', null, bizId);
  cfg.set('TWILIO_FROM_NUMBER', '+18325550000', null, bizId);
  const host = db.get('SELECT user_id FROM memberships WHERE business_id = ?', bizId).user_id;
  const mk = async (name) => (await req('POST', '/api/admin/event-types', { name, hosts: [host], assignment: 'single', duration_min: 60, steps: [{ type: 'schedule', title: 'Time' }, { type: 'contact', title: 'You' }] })).data.id;
  tour = await mk('Tour'); other = await mk('Vendor Meeting');
  assert.ok(tour && other);
});

const auto = (patch = {}) => req('POST', '/api/admin/automations', { name: 'Day before', channel: 'sms', kind: 'transactional', trigger: 'before', offset_min: 1440, event_type_ids: [tour], sms_body: 'See you tomorrow at {{time}}', active: true, ...patch });

test('it reaches matching upcoming bookings once, a day ahead, and nothing else', async () => {
  const far = addBooking(noon(5));
  addBooking(Date.now() + 3 * HOUR);                 // too close: must not go out late
  addBooking(noon(5), { type: other });              // another page
  addBooking(noon(5), { status: 'cancelled' });
  addBooking(Date.now() - 48 * HOUR);                // past
  addBooking(noon(5), { phone: '' });                // nothing to text
  const a = (await auto()).data;                     // skip_if_late off on purpose
  assert.ok(a.id, JSON.stringify(a));
  assert.equal(rowsOf(a.id).length, 0, 'saving alone queues nothing');
  const r = await req('POST', `/api/admin/automations/${a.id}/queue-existing`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.bookings, 1);
  const rows = rowsOf(a.id);
  assert.deepEqual(rows.map((x) => x.booking_id), [far]);
  assert.equal(new Date(rows[0].due_at).getTime(), noon(5) - 24 * HOUR);
  assert.equal((await req('POST', `/api/admin/automations/${a.id}/queue-existing`)).data.bookings, 0, 'twice adds nothing');
  assert.equal(rowsOf(a.id).length, 1);
});

test('one cancelled by hand stays cancelled; one dropped by an edit comes back', async () => {
  const a = (await auto({ name: 'Second' })).data;
  const hit = () => req('POST', `/api/admin/automations/${a.id}/queue-existing`);
  await hit();
  db.run("UPDATE scheduled_messages SET status = 'cancelled', skip_reason = 'cancelled by hand' WHERE automation_id = ?", a.id);
  assert.equal((await hit()).data.bookings, 0);
  assert.equal(rowsOf(a.id)[0].status, 'cancelled');
  db.run("UPDATE scheduled_messages SET skip_reason = 'the automation was edited' WHERE automation_id = ?", a.id);
  assert.equal((await hit()).data.bookings, 1);
  assert.deepEqual(rowsOf(a.id).map((x) => x.status), ['queued']);
});

test('refused when switched off, for other triggers, and for another company', async () => {
  const off = (await auto({ active: false })).data;
  assert.equal((await req('POST', `/api/admin/automations/${off.id}/queue-existing`)).status, 422);
  const booked = (await auto({ trigger: 'booked', offset_min: 0 })).data;
  assert.equal((await req('POST', `/api/admin/automations/${booked.id}/queue-existing`)).status, 422);
  const mine = owner; owner = null;
  assert.equal((await req('POST', `/api/admin/automations/${off.id}/queue-existing`)).status, 401);
  owner = (await req('POST', '/api/admin/auth/signup', { name: 'Else', email: 'else@queue.test', password: 'password123', business_name: 'Else Co', timezone: 'America/Chicago', accept_terms: true })).cookie;
  assert.equal((await req('POST', `/api/admin/automations/${off.id}/queue-existing`)).status, 404);
  owner = mine;
});
