'use strict';
// The host's phone around a call: "starting soon" before it, "how did it go?" after it.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'availvo-pushhost-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';

const db = require('../src/db');
const { app } = require('../src/server');
const pushLib = require('../src/lib/push');
const PUSH = require('../src/services/push');
const BK = require('../src/services/bookings');
const MSG = require('../src/services/messaging');

// Nothing leaves the machine: every notification lands here instead.
const sent = [];
pushLib.send = async (platform, token, msg) => { sent.push({ platform, token, ...msg }); return { ok: true }; };

let server, base, owner, userId, bizId, seq = 0;
async function req(method, url, body, { cookie } = {}) {
  const res = await fetch(base + url, { method, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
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

const NOON = Date.UTC(2031, 5, 10, 17, 0);   // midday in Chicago: well outside quiet hours
const iso = (ms) => new Date(ms).toISOString();
const sql = (ms) => iso(ms).slice(0, 19).replace('T', ' ');
function booking(startMs, { createdMs = startMs - 86400000, host = userId } = {}) {
  seq += 1;
  return db.run(`INSERT INTO bookings (business_id, host_user_id, token, start_utc, end_utc, invitee_tz, name, email, status, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, bizId, host, `tok-push-${seq}`, iso(startMs), iso(startMs + 30 * 60000), 'America/Chicago', 'Sam Customer', `sam${seq}@x.test`, 'confirmed', sql(createdMs)).lastId;
}

test('set up: an owner with the app on their phone', async () => {
  require('../src/lib/security').resetRateLimits();
  const r = await req('POST', '/api/admin/auth/signup', { name: 'Alex Owner', email: 'alex@pushhost.test', password: 'password123', business_name: 'Push Host Test', timezone: 'America/Chicago', accept_terms: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  owner = r.cookie;
  db.run("UPDATE users SET email_verified = 1, timezone = 'America/Chicago' WHERE email = 'alex@pushhost.test'");
  db.run("UPDATE businesses SET activated = 1, access = 'full' WHERE name = 'Push Host Test'");
  userId = db.get("SELECT id FROM users WHERE email = 'alex@pushhost.test'").id;
  bizId = db.get("SELECT id FROM businesses WHERE name = 'Push Host Test'").id;
  assert.ok(PUSH.register(userId, { platform: 'ios', token: 'a'.repeat(64) }));
  assert.deepEqual(PUSH.prefsOf(db.get('SELECT push_prefs FROM users WHERE id = ?', userId)), { bookings: true, leads: true, replies: true, reminders: true, outcomes: true });
});

test('a call starting within 15 minutes reminds its host once', async () => {
  sent.length = 0;
  const soon = booking(NOON + 12 * 60000);
  const later = booking(NOON + 40 * 60000);
  assert.deepEqual(await BK.sendHostReminders({ now: NOON }), { sent: 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'Call in 12 minutes');
  assert.match(sent[0].body, /Sam Customer/);
  assert.equal(sent[0].url, `/app#/bookings?focus=${soon}`);
  assert.deepEqual(await BK.sendHostReminders({ now: NOON + 60000 }), { sent: 0 });
  assert.equal(db.get('SELECT host_push_reminder_at r FROM bookings WHERE id = ?', later).r, null);
});

test('no reminder on top of "New call booked" for a call booked minutes ago, or with reminders switched off', async () => {
  sent.length = 0;
  booking(NOON + 10 * 60000, { createdMs: NOON - 2 * 60000 });
  assert.deepEqual(await BK.sendHostReminders({ now: NOON }), { sent: 0 });
  PUSH.setPrefs(userId, { reminders: false });
  booking(NOON + 5 * 60000);
  assert.deepEqual(await BK.sendHostReminders({ now: NOON }), { sent: 0 });
  PUSH.setPrefs(userId, { reminders: true });
  assert.equal(sent.length, 0);
});

test('a call that has ended asks its host how it went, once, and the answer is recorded from the app', async () => {
  sent.length = 0;
  db.run('UPDATE bookings SET outcome_push_at = ? WHERE outcome_push_at IS NULL', iso(NOON));   // earlier tests' calls are not this test's business
  const id = booking(NOON - 40 * 60000);                // ended 10 minutes ago
  const running = booking(NOON - 10 * 60000);           // still going
  assert.deepEqual(await MSG.sendOutcomePushes({ now: NOON }), { sent: 1 });
  assert.equal(sent[0].title, 'How did it go?');
  assert.equal(sent[0].url, `/app#/bookings?scope=past&ask=${id}`);
  assert.deepEqual(await MSG.sendOutcomePushes({ now: NOON + 60000 }), { sent: 0 });
  assert.equal(db.get('SELECT outcome_push_at r FROM bookings WHERE id = ?', running).r, null);

  // The app's own routes go by the real clock, so put the call in the real past for them.
  db.run("UPDATE bookings SET start_utc = '2020-06-10T16:20:00.000Z', end_utc = '2020-06-10T16:50:00.000Z' WHERE id = ?", id);
  const ask = await req('GET', `/api/admin/bookings/${id}/outcome`, null, { cookie: owner });
  assert.equal(ask.status, 200, JSON.stringify(ask.data));
  assert.equal(ask.data.name, 'Sam Customer');
  assert.equal(ask.data.outcome, null);
  const set = await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'booked' }, { cookie: owner });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal((await req('GET', `/api/admin/bookings/${id}/outcome`, null, { cookie: owner })).data.outcome, 'booked');
});

test('a call already marked, or one that ended in the night, is not asked about', async () => {
  sent.length = 0;
  const marked = booking(NOON - 60 * 60000);
  db.run("UPDATE bookings SET outcome = 'no_show', status = 'no_show' WHERE id = ?", marked);
  assert.deepEqual(await MSG.sendOutcomePushes({ now: NOON }), { sent: 0 });
  const NIGHT = Date.UTC(2031, 5, 11, 8, 0);            // 3am in Chicago
  const late = booking(NIGHT - 40 * 60000);
  assert.deepEqual(await MSG.sendOutcomePushes({ now: NIGHT }), { sent: 0 });
  assert.equal(db.get('SELECT outcome_push_at r FROM bookings WHERE id = ?', late).r, null);
  assert.equal(sent.length, 0);
});
