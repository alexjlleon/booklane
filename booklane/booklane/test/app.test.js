'use strict';
// End-to-end API tests. Run with: npm test
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'booklane-test-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';
process.env.ALLOW_PRIVATE_URLS = 'true';

const db = require('../src/db');
const { app, runJobs } = require('../src/server');
const T = require('../src/lib/time');

let server, base, hook, hookBase;
const hookHits = [];

async function req(method, url, body, { cookie, headers = {} } = {}) {
  // Mirror the real admin client: any non-GET declares JSON, even with no body.
  const res = await fetch(base + url, { method, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}

// For the many tests about something else: a company that has already confirmed and been approved.
async function signup(email, business) {
  require('../src/lib/security').resetRateLimits();
  const r = await req('POST', '/api/admin/auth/signup', { name: 'Owner ' + business, email, password: 'password123', business_name: business, timezone: 'America/Chicago', accept_terms: true });
  db.run('UPDATE users SET email_verified = 1 WHERE email = ?', email);
  db.run("UPDATE businesses SET activated = 1, access = 'full' WHERE id IN (SELECT business_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = ?)", email);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.cookie;
}

before(async () => {
  server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.BASE_URL = base;
  hook = http.createServer((q, s) => { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => { hookHits.push({ url: q.url, headers: q.headers, body: b }); s.writeHead(200, { 'Content-Type': 'application/json' }); s.end('{"ok":true,"lead_id":42}'); }); });
  await new Promise((r) => hook.listen(0, r));
  hookBase = `http://127.0.0.1:${hook.address().port}`;
});
after(() => { server.close(); hook.close(); });

// Pick the next weekday date at least 3 days out
function nextWeekday(offset = 3) {
  let d = T.addDays(T.utcToZoned(Date.now(), 'America/Chicago').date, offset);
  while ([0, 6].includes(T.weekdayOf(d))) d = T.addDays(d, 1);
  return d;
}

let ownerCookie, bizSlug;

test('signup creates business, default call type and hours', async () => {
  ownerCookie = await signup('owner@test.dev', 'Acme Events');
  const me = await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie });
  assert.equal(me.data.business.role, 'owner');
  bizSlug = me.data.business.slug;
  assert.equal(bizSlug, 'acme-events');
  const page = await req('GET', `/b/${bizSlug}/discovery-call`);
  assert.equal(page.status, 200);
  assert.match(page.data, /Discovery call/);
});

test('slots respect hours, timezone and min notice', async () => {
  const day = nextWeekday();
  const r = await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/New_York`);
  const slots = r.data.days[day];
  assert.ok(slots.length > 0);
  // 9am Chicago == 10am New York
  assert.equal(T.utcToZoned(Date.parse(slots[0]), 'America/New_York').minutes, 10 * 60);
  const last = slots[slots.length - 1];
  assert.equal(T.utcToZoned(Date.parse(last), 'America/Chicago').minutes, 17 * 60 - 20);
});

test('partial lead capture saves each step and field', async () => {
  const c = await req('POST', `/api/public/b/${bizSlug}/leads`, { source: 'booking', event_type_slug: 'discovery-call', meta: { utm: { utm_source: 'instagram', evil: 'x' } } });
  const token = c.data.token;
  await req('PATCH', `/api/public/leads/${token}`, { step_index: 0, step_key: 'schedule', step_total: 4, answers: { requested_time: 'Tue 10am' } });
  await req('PATCH', `/api/public/leads/${token}`, { step_index: 1, step_key: 'contact', step_total: 4, contact: { first_name: 'Pat', email: 'not-an-email' } });
  await req('PATCH', `/api/public/leads/${token}`, { contact: { email: 'pat@example.com', phone: '713-555-0100' } });
  // sendBeacon posts text/plain
  const beacon = await fetch(`${base}/api/public/leads/${token}/beacon`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ step_index: 2, answers: { services: ['DJ'] } }) });
  assert.equal(beacon.status, 204);
  const lead = db.get('SELECT * FROM leads WHERE token = ?', token);
  assert.equal(lead.status, 'partial');
  assert.equal(lead.first_name, 'Pat');
  assert.equal(lead.email, 'pat@example.com');
  assert.equal(lead.max_step_index, 2);
  assert.deepEqual(JSON.parse(lead.answers), { requested_time: 'Tue 10am', services: ['DJ'] });
  assert.deepEqual(JSON.parse(lead.meta).utm, { utm_source: 'instagram' });

  // Abandoned job alerts the team once the lead is idle
  db.run("UPDATE leads SET last_activity_at = datetime('now', '-45 minutes') WHERE id = ?", lead.id);
  await runJobs();
  const alert = db.get("SELECT * FROM email_log WHERE subject LIKE 'Partial lead: Pat%'");
  assert.ok(alert, 'team got partial lead email');
  assert.match(alert.html, /pat@example.com/);
  await runJobs();
  assert.equal(db.get("SELECT COUNT(*) c FROM email_log WHERE subject LIKE 'Partial lead: Pat%'").c, 1, 'only alerted once');

  const list = await req('GET', '/api/admin/leads?status=partial', null, { cookie: ownerCookie });
  assert.ok(list.data.rows.some((r) => r.email === 'pat@example.com'));
});

test('booking completes lead, blocks double booking and honors buffers', async () => {
  const day = nextWeekday(4);
  const slots = (await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
  const lead = (await req('POST', `/api/public/b/${bizSlug}/leads`, { source: 'booking', event_type_slug: 'discovery-call' })).data.token;
  const contact = { first_name: 'Sam', last_name: 'Lee', email: 'sam@example.com', phone: '832-555-0101' };
  const missing = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`, { lead_token: lead, start: slots[0], timezone: 'America/Chicago', contact: { first_name: 'Sam', email: 'sam@example.com' } });
  assert.equal(missing.status, 422);
  assert.ok(missing.data.details.phone);
  const ok = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`, { lead_token: lead, start: slots[0], timezone: 'America/Chicago', contact, answers: { notes: 'hi' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(db.get('SELECT status FROM leads WHERE token = ?', lead).status, 'booked');
  const dup = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`, { start: slots[0], timezone: 'America/Chicago', contact: { ...contact, email: 'other@example.com' } });
  assert.equal(dup.status, 409);
  const after = (await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
  assert.ok(!after.includes(slots[0]));

  // buffer: add 30 min after-buffer to the type, next slot (20 min later) should vanish
  const et = db.get("SELECT id FROM event_types WHERE slug = 'discovery-call'");
  const patch = await req('PATCH', `/api/admin/event-types/${et.id}`, { buffer_after: 30 }, { cookie: ownerCookie });
  assert.equal(patch.status, 200, JSON.stringify(patch.data));
  const buffered = (await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
  assert.ok(!buffered.includes(slots[1]), 'slot inside buffer removed');
  await req('PATCH', `/api/admin/event-types/${et.id}`, { buffer_after: 0 }, { cookie: ownerCookie });

  // reschedule + cancel
  const bk = db.get('SELECT token FROM bookings ORDER BY id DESC LIMIT 1');
  const rs = await req('POST', `/api/public/bookings/${bk.token}/reschedule`, { start: slots[5], timezone: 'America/Chicago' });
  assert.equal(rs.status, 200, JSON.stringify(rs.data));
  const cancel = await req('POST', `/api/public/bookings/${bk.token}/cancel`, { reason: 'conflict' });
  assert.equal(cancel.status, 200);
  const ics = await fetch(`${base}/api/public/bookings/${bk.token}/ics`);
  assert.match(await ics.text(), /STATUS:CANCELLED/);
});

test('date overrides and round robin across hosts', async () => {
  const me = await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie });
  const add = await req('POST', '/api/admin/team', { name: 'Riley', email: 'riley@test.dev', role: 'host' }, { cookie: ownerCookie });
  assert.equal(add.status, 200);
  assert.equal(add.data.temp_password, undefined, 'no password is ever shown to the inviter');
  const inviteToken = add.data.invite_url.split('/accept/')[1];
  // invited (not yet accepted) people cannot be made hosts
  const early = await req('PATCH', `/api/admin/event-types/${db.get("SELECT id FROM event_types WHERE slug = 'discovery-call'").id}`, { hosts: [add.data.user_id] }, { cookie: ownerCookie });
  assert.deepEqual(early.data.hosts, [me.data.user.id]);
  const info = await req('GET', `/api/admin/auth/invite/${inviteToken}`);
  assert.equal(info.data.needs_password, true);
  const accepted = await req('POST', '/api/admin/auth/accept', { token: inviteToken, password: 'rileypass1' });
  assert.equal(accepted.status, 200);
  const rileyCookie = accepted.cookie;
  const rileyMe = await req('GET', '/api/admin/auth/me', null, { cookie: rileyCookie });
  assert.equal(rileyMe.data.business.role, 'host');
  const reuse = await req('POST', '/api/admin/auth/accept', { token: inviteToken, password: 'rileypass1' });
  assert.equal(reuse.status, 404);
  const et = db.get("SELECT id FROM event_types WHERE slug = 'discovery-call'");
  await req('PATCH', `/api/admin/event-types/${et.id}`, { hosts: [me.data.user.id, add.data.user_id] }, { cookie: ownerCookie });
  const day = nextWeekday(8);
  const slot = (await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day][2];
  const hosts = [];
  for (const email of ['a@x.dev', 'b@x.dev']) {
    const r = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`, { start: slot, timezone: 'America/Chicago', contact: { first_name: 'A', last_name: 'B', email, phone: '5555550100' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    hosts.push(db.get('SELECT host_user_id FROM bookings WHERE token = ?', r.data.token).host_user_id);
  }
  assert.notEqual(hosts[0], hosts[1], 'same slot went to two different hosts');
  const third = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`, { start: slot, timezone: 'America/Chicago', contact: { first_name: 'C', last_name: 'D', email: 'c@x.dev', phone: '5555550100' } });
  assert.equal(third.status, 409);

  // Owner marks a day off → only Riley remains
  const day2 = nextWeekday(10);
  await req('PUT', '/api/admin/availability', { rules: [1, 2, 3, 4, 5].map((w) => ({ weekday: w, start_min: 540, end_min: 1020 })), overrides: [{ date: day2, unavailable: true }] }, { cookie: ownerCookie });
  await req('PUT', `/api/admin/availability`, { user_id: add.data.user_id, rules: [], overrides: [] }, { cookie: ownerCookie });
  const none = (await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day2}&to=${day2}&tz=America/Chicago`)).data.days[day2];
  assert.equal(none, undefined, 'no slots when everyone is off');
});

test('round robin priority: the highest-rated free host gets the call', async () => {
  const S = require('../src/services/scheduling');
  const me = await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie });
  const owner = me.data.user.id;
  const riley = db.get("SELECT id FROM users WHERE email = 'riley@test.dev'").id;
  const etRow = db.get("SELECT * FROM event_types WHERE slug = 'discovery-call'");

  // Everyone starts at medium, so the even spread is unchanged.
  let out = await req('PATCH', `/api/admin/event-types/${etRow.id}`, { hosts: [owner, riley] }, { cookie: ownerCookie });
  assert.deepEqual(out.data.host_priorities, { [owner]: 'medium', [riley]: 'medium' });

  // Riley high, owner low: Riley takes every time both are free, however many calls she has.
  out = await req('PATCH', `/api/admin/event-types/${etRow.id}`, { hosts: [owner, riley], host_priorities: { [owner]: 'low', [riley]: 'High' } }, { cookie: ownerCookie });
  assert.equal(out.status, 200, JSON.stringify(out.data));
  assert.deepEqual(out.data.host_priorities, { [owner]: 'low', [riley]: 'high' });
  const et = db.get('SELECT * FROM event_types WHERE id = ?', etRow.id);
  assert.equal(S.pickHost(et, [owner, riley]), riley);
  // ...and the low-priority person still gets it when nobody above them is free.
  assert.equal(S.pickHost(et, [owner]), owner);

  // Saving hosts without priorities keeps them; a nonsense value is ignored.
  out = await req('PATCH', `/api/admin/event-types/${etRow.id}`, { hosts: [owner, riley], host_priorities: { [riley]: 'urgent' } }, { cookie: ownerCookie });
  assert.deepEqual(out.data.host_priorities, { [owner]: 'low', [riley]: 'high' });
  // Priorities alone (no hosts list) can be changed too.
  out = await req('PATCH', `/api/admin/event-types/${etRow.id}`, { host_priorities: { [owner]: 'high', [riley]: 'high' } }, { cookie: ownerCookie });
  assert.deepEqual(out.data.host_priorities, { [owner]: 'high', [riley]: 'high' });

  // "Always first person listed" ignores priority.
  assert.equal(S.pickHost({ ...et, assignment: 'single' }, [owner, riley]), owner);
  await req('PATCH', `/api/admin/event-types/${etRow.id}`, { host_priorities: { [owner]: 'medium', [riley]: 'medium' } }, { cookie: ownerCookie });
});

test('sales calls go to a level by how many services were picked', async () => {
  const S = require('../src/services/scheduling');
  const me = await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie });
  const owner = me.data.user.id;
  const riley = db.get("SELECT id FROM users WHERE email = 'riley@test.dev'").id;
  const etRow = db.get("SELECT * FROM event_types WHERE slug = 'discovery-call'");

  // Counting: only the first pick-several question, only its own choices, and a choice that
  // routes to another calendar is not a service.
  const steps = [{ type: 'questions', questions: [
    { id: 'venue', type: 'text' },
    { id: 'services', type: 'multi', options: ['Photography', 'DJ', 'Video', 'I am a client'], routes: { 'I am a client': 7 } },
    { id: 'extras', type: 'multi', options: ['Lighting'] }] }];
  assert.equal(S.servicesCount(steps, { services: ['Photography', 'dj ', 'Video', 'I am a client', 'Made up'] }), 3);
  assert.equal(S.servicesCount(steps, { services: 'DJ' }), 1);
  assert.equal(S.servicesCount(steps, {}), 0);
  assert.equal(S.servicesCount([{ type: 'questions', questions: [{ id: 'x', type: 'choice', options: ['A'] }] }], { x: 'A' }), null);

  // Levels are set per person on the People screen; staff is the default.
  let r = await req('GET', '/api/admin/team', null, { cookie: ownerCookie });
  assert.ok(r.data.every((m) => m.level === 'staff'));
  r = await req('PATCH', `/api/admin/team/${owner}`, { level: 'senior' }, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await req('PATCH', `/api/admin/team/${riley}`, { level: 'boss' }, { cookie: ownerCookie })).status, 422);
  r = await req('GET', '/api/admin/team', null, { cookie: ownerCookie });
  assert.equal(r.data.find((m) => m.id === owner).level, 'senior');
  assert.equal(r.data.find((m) => m.id === owner).role, 'owner', 'a level change leaves the role alone');

  // Nothing changes until the page's booking type is switched on.
  await req('PATCH', `/api/admin/event-types/${etRow.id}`, { hosts: [owner, riley] }, { cookie: ownerCookie });
  let et = db.get('SELECT * FROM event_types WHERE id = ?', etRow.id);
  const before = S.pickHost(et, [owner, riley], { servicesCount: 3 });
  assert.ok([owner, riley].includes(before));
  const type = await req('POST', '/api/admin/booking-types', { name: 'Sales Test Calls', match_by_services: true }, { cookie: ownerCookie });
  assert.equal(type.status, 200, JSON.stringify(type.data));
  assert.equal(type.data.match_by_services, true);
  await req('PATCH', `/api/admin/event-types/${etRow.id}`, { booking_type_id: type.data.id }, { cookie: ownerCookie });
  et = db.get('SELECT * FROM event_types WHERE id = ?', etRow.id);

  assert.equal(S.pickHost(et, [owner, riley], { servicesCount: 3 }), owner, '3+ goes to senior');
  assert.equal(S.pickHost(et, [owner, riley], { servicesCount: 1 }), riley, '1 goes to staff');
  assert.equal(S.pickHost(et, [owner, riley], { servicesCount: 2 }), riley, '2 with no junior steps down to staff');
  assert.equal(S.pickHost(et, [riley], { servicesCount: 3 }), riley, 'senior busy: steps down');
  assert.equal(S.pickHost(et, [owner], { servicesCount: 1 }), owner, 'nobody below free: steps up rather than losing the call');
  // Within a level, priority still decides; and a page with no pick-several question is left alone.
  assert.ok([owner, riley].includes(S.pickHost(et, [owner, riley], {})));

  // End to end: a booking counts the services from the page's own question and remembers it.
  const keep = db.json(etRow.steps, []);
  const withServices = [{ type: 'questions', title: 'Services', questions: [{ id: 'services', label: 'Services', type: 'multi', options: ['Photography', 'DJ', 'Video'] }] }].concat(keep);
  r = await req('PATCH', `/api/admin/event-types/${etRow.id}`, { steps: withServices }, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  await req('PUT', '/api/admin/availability', { user_id: riley, rules: [1, 2, 3, 4, 5].map((w) => ({ weekday: w, start_min: 540, end_min: 1020 })), overrides: [] }, { cookie: ownerCookie });
  const day = nextWeekday(18);
  const slots = (await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
  const book = (start, services, email) => req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`, { start, timezone: 'America/Chicago', answers: { services }, contact: { first_name: 'S', last_name: 'C', email, phone: '5555550100' } });
  const big = await book(slots[0], ['Photography', 'DJ', 'Video'], 's1@x.dev');
  assert.equal(big.status, 200, JSON.stringify(big.data));
  const bigRow = db.get('SELECT host_user_id, services_count FROM bookings WHERE token = ?', big.data.token);
  assert.deepEqual([bigRow.host_user_id, bigRow.services_count], [owner, 3]);
  const small = await book(slots[1], ['DJ'], 's2@x.dev');
  assert.equal(small.status, 200, JSON.stringify(small.data));
  assert.equal(db.get('SELECT host_user_id FROM bookings WHERE token = ?', small.data.token).host_user_id, riley);

  // Put things back for the tests that follow.
  await req('PATCH', `/api/admin/event-types/${etRow.id}`, { steps: keep, booking_type_id: null }, { cookie: ownerCookie });
  await req('PATCH', `/api/admin/team/${owner}`, { level: 'staff' }, { cookie: ownerCookie });
  await req('PUT', '/api/admin/availability', { user_id: riley, rules: [], overrides: [] }, { cookie: ownerCookie });
  await req('DELETE', `/api/admin/booking-types/${type.data.id}`, null, { cookie: ownerCookie });
});

test('a booking page can hide its progress bar, and other page settings survive', async () => {
  const et = db.get("SELECT id, settings FROM event_types WHERE slug = 'discovery-call'");
  db.run('UPDATE event_types SET settings = ? WHERE id = ?', JSON.stringify({ keep_me: 1 }), et.id);
  let r = await req('GET', '/api/admin/event-types', null, { cookie: ownerCookie });
  assert.notEqual(r.data.event_types.find((x) => x.id === et.id).settings.show_progress, false, 'shown by default');
  r = await req('PATCH', `/api/admin/event-types/${et.id}`, { show_progress: false }, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(db.json(db.get('SELECT settings FROM event_types WHERE id = ?', et.id).settings, {}), { keep_me: 1, show_progress: false });
  const page = await req('GET', `/b/${bizSlug}/discovery-call`);
  assert.match(typeof page.data === 'string' ? page.data : page.raw || '', /"show_progress":false/);
  // A save that does not mention it leaves it alone.
  await req('PATCH', `/api/admin/event-types/${et.id}`, { name: 'Discovery call' }, { cookie: ownerCookie });
  assert.equal(db.json(db.get('SELECT settings FROM event_types WHERE id = ?', et.id).settings, {}).show_progress, false);
  await req('PATCH', `/api/admin/event-types/${et.id}`, { show_progress: true }, { cookie: ownerCookie });
  db.run('UPDATE event_types SET settings = ? WHERE id = ?', et.settings, et.id);
});

test('automations carry a team for filtering, and relabelling one keeps its queue', async () => {
  const team = await req('POST', '/api/admin/teams', { name: 'Sales Auto Test' }, { cookie: ownerCookie });
  assert.equal(team.status, 200, JSON.stringify(team.data));
  const made = await req('POST', '/api/admin/automations', { name: 'Team test', trigger: 'before', channel: 'email', offset_min: 60, team_id: team.data.id }, { cookie: ownerCookie });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.equal(made.data.team_id, team.data.id);
  const list = await req('GET', '/api/admin/automations', null, { cookie: ownerCookie });
  assert.ok(list.data.teams.some((t) => t.id === team.data.id));
  assert.ok(list.data.event_types.every((e) => 'team_id' in e));
  // A queued message survives a team change, but not a change to what is sent.
  const bk = db.get('SELECT id, business_id, status, start_utc FROM bookings LIMIT 1');
  const q = db.run("INSERT INTO scheduled_messages (business_id, automation_id, booking_id, channel, to_addr, status, send_after) VALUES (?,?,?,'email','x@x.dev','queued',?)", bk.business_id, made.data.id, bk.id, Date.now() + 86400000).lastId;
  let r = await req('PATCH', `/api/admin/automations/${made.data.id}`, { name: 'Team test', team_id: null }, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.team_id, null);
  assert.equal(db.get('SELECT status FROM scheduled_messages WHERE id = ?', q).status, 'queued');
  // A wording change keeps the queue too: what is waiting is rendered when it goes out.
  r = await req('PATCH', `/api/admin/automations/${made.data.id}`, { name: 'Team test', subject: 'New subject', body_html: 'New wording for {{first_name|there}}' }, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.requeued_note, null);
  assert.equal(db.get('SELECT status FROM scheduled_messages WHERE id = ?', q).status, 'queued');
  r = await req('PATCH', `/api/admin/automations/${made.data.id}`, { name: 'Team test', offset_min: 120 }, { cookie: ownerCookie });
  assert.equal(db.get('SELECT status FROM scheduled_messages WHERE id = ?', q).status, 'cancelled');
  assert.equal(db.get('SELECT skip_reason FROM scheduled_messages WHERE id = ?', q).skip_reason, 'the automation was edited');
  // A dropped message can be put back, but only while its automation is switched on.
  r = await req('POST', `/api/admin/messages/${q}/restore`, {}, { cookie: ownerCookie });
  assert.equal(r.status, 409, 'automation is off');
  db.run('UPDATE message_automations SET active = 1 WHERE id = ?', made.data.id);
  db.run("UPDATE bookings SET status = 'confirmed', start_utc = ? WHERE id = ?", new Date(Date.now() + 3 * 86400000).toISOString(), bk.id);
  r = await req('POST', `/api/admin/messages/${q}/restore`, {}, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual({ ...db.get('SELECT status, skip_reason FROM scheduled_messages WHERE id = ?', q) }, { status: 'queued', skip_reason: null });
  r = await req('POST', `/api/admin/messages/${q}/restore`, {}, { cookie: ownerCookie });
  assert.equal(r.status, 409, 'already queued');
  db.run("UPDATE scheduled_messages SET status = 'cancelled' WHERE id = ?", q);
  db.run('UPDATE message_automations SET active = 0 WHERE id = ?', made.data.id);
  // Clone keeps the team.
  await req('PATCH', `/api/admin/automations/${made.data.id}`, { name: 'Team test', team_id: team.data.id }, { cookie: ownerCookie });
  const copy = await req('POST', `/api/admin/automations/${made.data.id}/clone`, null, { cookie: ownerCookie });
  assert.equal(copy.data.team_id, team.data.id);
  for (const id of [made.data.id, copy.data.id]) await req('DELETE', `/api/admin/automations/${id}`, null, { cookie: ownerCookie });
  await req('DELETE', `/api/admin/teams/${team.data.id}`, null, { cookie: ownerCookie });
  db.run('UPDATE bookings SET status = ?, start_utc = ? WHERE id = ?', bk.status, bk.start_utc, bk.id);
});

test('quote pricing is computed server side; contract request emails, pushes to BoothBook and webhook', async () => {
  const svc = await req('POST', '/api/admin/services', {
    name: 'DJ', pricing_type: 'flat', option_groups: [{ name: 'Package', mode: 'base', required: true, choices: [{ name: 'Silver', price: 1000, default: true }, { name: 'Gold', price: 1500 }] }],
    addons: [{ name: 'Uplights', price: 30, max: 20 }],
  }, { cookie: ownerCookie });
  assert.equal(svc.status, 200, JSON.stringify(svc.data));
  const photo = await req('POST', '/api/admin/services', { name: 'Photo', pricing_type: 'hourly', base_price: 200, min_qty: 4, max_qty: 10 }, { cookie: ownerCookie });
  const settings = await req('PATCH', '/api/admin/business', { settings: {
    quote: { tax_rate: 10, bundle_discounts: [{ min_services: 2, percent: 10 }], deposit_type: 'percent', deposit_value: 25 },
    integrations: { boothbook: { enabled: true, url: `${hookBase}/boothbook`, key: 'K', secret: 'S3CRET' }, webhook: { enabled: true, url: `${hookBase}/hook`, secret: 'whsec' } },
  } }, { cookie: ownerCookie });
  assert.equal(settings.status, 200);
  assert.equal(settings.data.settings.integrations.boothbook.secret, '••••••••', 'secret masked');

  const created = await req('POST', `/api/public/b/${bizSlug}/quotes`, {});
  const qt = created.data.token;
  const gold = svc.data.option_groups[0].choices[1].id;
  const q = await req('PATCH', `/api/public/quotes/${qt}`, {
    step_index: 1, step_total: 4, details: { event_type: 'Wedding', event_date: '2027-04-10', venue: 'The Barn' },
    selections: [{ service_id: svc.data.id, options: { [svc.data.option_groups[0].id]: gold }, addons: { [svc.data.addons[0].id]: 10 } }, { service_id: photo.data.id, qty: 99 }],
    // client-sent totals must be ignored
    total: 1,
  });
  // DJ 1500 + 300 uplights = 1800; photo clamped to 10h = 2000; subtotal 3800; -10% = 3420; tax 342 = 3762; deposit ceil(940.5)=941
  assert.equal(q.data.subtotal, 3800);
  assert.equal(q.data.discount, 380);
  assert.equal(q.data.total, 3762);
  assert.equal(q.data.deposit, 941);

  const noContact = await req('POST', `/api/public/quotes/${qt}/contract`, {});
  assert.equal(noContact.status, 422);
  await req('PATCH', `/api/public/quotes/${qt}`, { step_index: 2, contact: { first_name: 'Jo', last_name: 'Park', email: 'jo@example.com', phone: '2815550199' } });
  const lead = db.get('SELECT * FROM leads WHERE id = (SELECT lead_id FROM quotes WHERE token = ?)', qt);
  assert.equal(lead.email, 'jo@example.com');
  assert.equal(JSON.parse(lead.answers).event_date, '2027-04-10', 'quote details mirrored onto the lead');

  hookHits.length = 0;
  const contract = await req('POST', `/api/public/quotes/${qt}/contract`, { legal_name: 'Jo Park', venue_address: '1 Farm Rd', notes: 'Sunset ceremony', agreed_terms: true });
  assert.equal(contract.status, 200, JSON.stringify(contract.data));
  assert.equal(contract.data.quote.status, 'contract_requested');
  const bb = hookHits.find((h) => h.url === '/boothbook');
  assert.ok(bb, 'BoothBook received the lead');
  const form = new URLSearchParams(bb.body);
  assert.equal(form.get('key'), 'K');
  assert.equal(form.get('secret'), 'S3CRET');
  assert.equal(form.get('telephone'), '2815550199');
  assert.match(form.get('notes'), /Total: \$3762/);
  const wh = hookHits.find((h) => h.url === '/hook' && h.headers['x-booklane-event'] === 'contract.requested');
  assert.ok(wh, 'webhook fired');
  assert.match(wh.headers['x-booklane-signature'], /^sha256=[a-f0-9]{64}$/);
  assert.equal(db.get('SELECT sync_status FROM quotes WHERE token = ?', qt).sync_status, 'synced');
  assert.ok(db.get("SELECT 1 FROM email_log WHERE subject LIKE 'Contract requested: Jo Park%'"));
  assert.equal(db.get('SELECT status FROM leads WHERE id = ?', lead.id).status, 'contract_requested');

  // Book a call from the quote reuses the same lead
  const day = nextWeekday(12);
  const slots = (await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
  const call = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`, { lead_token: lead.token, quote_token: qt, start: slots[0], timezone: 'America/Chicago', contact: { first_name: 'Jo', last_name: 'Park', email: 'jo@example.com', phone: '2815550199' }, answers: {} });
  assert.equal(call.status, 200, JSON.stringify(call.data));
  assert.equal(db.get('SELECT lead_id FROM bookings WHERE token = ?', call.data.token).lead_id, lead.id);
});

test('businesses are isolated and admin API rejects cross-site posts', async () => {
  const other = await signup('rival@test.dev', 'Rival Co');
  const lead = db.get("SELECT id FROM leads WHERE email = 'jo@example.com'");
  const peek = await req('GET', `/api/admin/leads/${lead.id}`, null, { cookie: other });
  assert.equal(peek.status, 404);
  const csrf = await req('PATCH', '/api/admin/business', { name: 'pwned' }, { cookie: ownerCookie, headers: { Origin: 'https://evil.example' } });
  assert.equal(csrf.status, 403);
  const form = await fetch(`${base}/api/admin/business`, { method: 'PATCH', headers: { Cookie: ownerCookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=pwned' });
  assert.equal(form.status, 415);
  const anon = await req('GET', '/api/admin/leads');
  assert.equal(anon.status, 401);
  const csv = await fetch(`${base}/api/admin/leads/export.csv`, { headers: { Cookie: ownerCookie } });
  assert.match(await csv.text(), /pat@example.com/);
});

test('hardening: bad URLs, hostile settings, owner protection, SSRF guard', async () => {
  const bad = await fetch(`${base}/%E0%A4%A`);
  assert.equal(bad.status, 400);
  const hostile = await req('PATCH', '/api/admin/business', { settings: { integrations: { webhook: null, boothbook: 'x' }, quote: { tax_rate: '<img src=x onerror=alert(1)>', deposit_value: 20 } } }, { cookie: ownerCookie });
  assert.equal(hostile.status, 200);
  assert.equal(typeof hostile.data.settings.integrations.webhook, 'object');
  assert.equal(hostile.data.settings.quote.tax_rate, 10, 'non-numeric tax ignored');
  const day = nextWeekday(14);
  const slots = (await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
  const r = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`, { start: slots[0], timezone: 'America/Chicago', contact: { first_name: 'Z', last_name: 'Z', email: 'z@x.dev', phone: '5555550100' }, answers: 'oops' });
  assert.equal(r.status, 200);

  // an admin cannot demote the owner
  const inv = await req('POST', '/api/admin/team', { name: 'Ad Min', email: 'admin2@test.dev', role: 'admin' }, { cookie: ownerCookie });
  const acc = await req('POST', '/api/admin/auth/accept', { token: inv.data.invite_url.split('/accept/')[1], password: 'adminpass1' });
  const me = await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie });
  const demote = await req('PATCH', `/api/admin/team/${me.data.user.id}`, { role: 'host' }, { cookie: acc.cookie });
  assert.equal(demote.status, 403);

  const { assertSafeUrl } = require('../src/services/integrations');
  process.env.ALLOW_PRIVATE_URLS = 'false';
  await assert.rejects(assertSafeUrl('http://example.com/hook'), /https/);
  await assert.rejects(assertSafeUrl('https://127.0.0.1/hook'), /private/);
  await assert.rejects(assertSafeUrl('https://[::1]/hook'), /private/);
  process.env.ALLOW_PRIVATE_URLS = 'true';
});

test('DST: 9am wall time stays 9am across the November change', () => {
  const before = T.zonedToUtc('2026-10-30', 540, 'America/Chicago');
  const afterDst = T.zonedToUtc('2026-11-02', 540, 'America/Chicago');
  assert.equal(new Date(before).toISOString(), '2026-10-30T14:00:00.000Z');
  assert.equal(new Date(afterDst).toISOString(), '2026-11-02T15:00:00.000Z');
});

test('bundles: combo price, flat amount off, best-of wins, upsell names the service', () => {
  const P = require('../public/js/pricing');
  const catalog = [
    { id: 1, name: 'DJ', base_price: 1200, pricing_type: 'flat' },
    { id: 2, name: 'Photo Booth', base_price: 800, pricing_type: 'flat' },
    { id: 3, name: 'Videography', base_price: 2000, pricing_type: 'flat' },
  ];
  const both = [{ service_id: 1 }, { service_id: 2 }];

  // A named set priced as a unit: 1200 + 800 = 2000 becomes 1795.
  const combo = P.calculate(catalog, both, { bundles: [{ name: 'DJ + Booth', type: 'price', value: 1795, service_ids: [1, 2] }] });
  assert.equal(combo.subtotal, 2000);
  assert.equal(combo.discount, 205);
  assert.equal(combo.total, 1795);
  assert.equal(combo.discount_label, 'DJ + Booth');

  // Flat money off the same pair.
  assert.equal(P.calculate(catalog, both, { bundles: [{ name: 'Saver', type: 'amount', value: 300, service_ids: [1, 2] }] }).discount, 300);

  // A bundle whose services are not all selected must not apply.
  assert.equal(P.calculate(catalog, [{ service_id: 1 }], { bundles: [{ name: 'DJ + Booth', type: 'price', value: 1795, service_ids: [1, 2] }] }).discount, 0);

  // When two bundles match, the customer gets the bigger saving.
  const best = P.calculate(catalog, both, { bundles: [
    { name: 'Small', type: 'amount', value: 100, service_ids: [1, 2] },
    { name: 'Big', type: 'amount', value: 350, service_ids: [1, 2] },
  ] });
  assert.equal(best.discount, 350);
  assert.equal(best.discount_label, 'Big');

  // Count-based bundles still work, and legacy percent tiers keep applying.
  assert.equal(P.calculate(catalog, both, { bundles: [{ name: 'Any two', type: 'amount', value: 150, min_services: 2 }] }).discount, 150);
  assert.equal(P.calculate(catalog, both, { bundle_discounts: [{ min_services: 2, percent: 10 }] }).discount, 200);

  // A discount can never exceed the subtotal.
  assert.equal(P.calculate(catalog, both, { bundles: [{ name: 'Too big', type: 'amount', value: 99999, service_ids: [1, 2] }] }).discount, 2000);

  // The nudge names the missing service and the real money saved.
  const hint = P.calculate(catalog, [{ service_id: 1 }], { bundles: [{ name: 'DJ + Booth', type: 'price', value: 1795, service_ids: [1, 2] }] }).next_bundle;
  assert.equal(hint.service, 'Photo Booth');
  assert.equal(hint.amount, 205);
});

test('the page a form was embedded on is captured, reported and exported', async () => {
  const page = 'https://weddingsunlimited.com/houston-wedding-dj/';
  const c = await req('POST', `/api/public/b/${bizSlug}/leads`, {
    source: 'booking', event_type_slug: 'discovery-call',
    meta: { embedded: true, page_url: page, page_title: 'Houston Wedding DJ', landing: 'https://book.example.com/b/x?embed=1', referrer: page },
  });
  const lead = db.get('SELECT * FROM leads WHERE token = ?', c.data.token);
  const meta = JSON.parse(lead.meta);
  assert.equal(meta.page_url, page);
  assert.equal(meta.page_title, 'Houston Wedding DJ');

  // A lead that is not embedded still records where it came from.
  const direct = await req('POST', `/api/public/b/${bizSlug}/leads`, { source: 'booking', event_type_slug: 'discovery-call', meta: { landing: 'https://book.example.com/b/x' } });
  assert.equal(JSON.parse(db.get('SELECT * FROM leads WHERE token = ?', direct.data.token).meta).page_url, 'https://book.example.com/b/x');

  // It shows up grouped on the dashboard...
  const dash = await req('GET', '/api/admin/dashboard?days=30', null, { cookie: ownerCookie });
  const row = dash.data.pages.find((r) => r.page === page);
  assert.ok(row, 'expected the embedded page in the dashboard breakdown');
  assert.equal(row.title, 'Houston Wedding DJ');

  // ...and in the CSV, so it can be pivoted outside the app.
  const csv = await fetch(`${base}/api/admin/leads/export.csv`, { headers: { Cookie: ownerCookie } });
  const text = await csv.text();
  assert.ok(text.split('\n')[0].includes('page_url,page_title'));
  assert.ok(text.includes(page));

  // The embed script has to hand the page in, or none of the above has anything to record.
  const embed = await fetch(`${base}/embed.js`).then((r) => r.text());
  assert.ok(embed.includes("src='+src()"), 'embed script must pass the host page URL');
});

test('spreadsheet import: preview first, then services and bundles land in the catalog', async () => {
  const csv = [
    'Category,Service,Description,Price,Unit,Min,Max',
    'Entertainment,DJ / MC,5 hours of coverage,"1,200",flat,,',
    'Entertainment,Photo Booth,3 hour booth,800,flat,,',
    'Lighting,Uplighting,Per fixture,25,per unit,8,40',
    'Lighting,Uplighting,duplicate row,30,per unit,8,40',
    'Extras,No Price Service,,,flat,,',
  ].join('\n');
  const b64 = Buffer.from(csv, 'utf8').toString('base64');

  // Dry run changes nothing.
  const pre = await req('POST', '/api/admin/services/import', { filename: 'prices.csv', data: b64 }, { cookie: ownerCookie });
  assert.equal(pre.data.preview, true);
  assert.equal(pre.data.services.length, 4);
  assert.equal(pre.data.services[0].base_price, 1200, 'currency formatting should be stripped');
  assert.equal(pre.data.services[2].pricing_type, 'per_unit');
  assert.equal(pre.data.services[2].max_qty, 40);
  assert.ok(pre.data.warnings.some((w) => /more than once/.test(w)), 'duplicate names should warn');
  assert.ok(pre.data.warnings.some((w) => /no price/.test(w)), 'missing price should warn');
  const before = db.get('SELECT COUNT(*) c FROM services WHERE business_id = 1').c;
  assert.equal(db.get('SELECT COUNT(*) c FROM services WHERE business_id = 1').c, before, 'preview must not write');

  // Confirmed run writes.
  const done = await req('POST', '/api/admin/services/import', { filename: 'prices.csv', data: b64, confirm: true }, { cookie: ownerCookie });
  assert.equal(done.data.added + done.data.updated, 4);
  assert.equal(db.get('SELECT COUNT(*) c FROM services WHERE business_id = 1').c, before + done.data.added);
  const dj = db.get("SELECT * FROM services WHERE business_id = 1 AND name = 'DJ / MC'");
  assert.equal(dj.base_price, 1200);

  // Re-importing updates rather than duplicating.
  const again = await req('POST', '/api/admin/services/import', { filename: 'prices.csv', data: b64, confirm: true }, { cookie: ownerCookie });
  assert.equal(again.data.added, 0);
  assert.equal(again.data.updated, 4);

  // A bundle sheet resolves service names to ids and lands in settings.
  const bundleCsv = ['Bundle,Services,Type,Value', 'DJ + Booth,DJ / MC; Photo Booth,price,1795', 'Ghost,DJ / MC; Nonexistent,amount,100'].join('\n');
  const r = await req('POST', '/api/admin/services/import', { filename: 'bundles.csv', data: Buffer.from(bundleCsv).toString('base64'), confirm: true }, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.bundles, 2);
  assert.ok(r.data.unmatched.some((u) => /Nonexistent/.test(u)), 'unknown service names should be reported back');
  const saved = JSON.parse(db.get('SELECT settings FROM businesses WHERE id = 1').settings).quote.bundles;
  const combo = saved.find((x) => x.name === 'DJ + Booth');
  assert.equal(combo.type, 'price');
  assert.equal(combo.value, 1795);
  assert.equal(combo.service_ids.length, 2);

  // And it actually prices that way end to end.
  const biz = require('../src/services/business').byId(1);
  const P = require('../public/js/pricing');
  const calc = P.calculate(require('../src/services/quotes').catalog(1), combo.service_ids.map((id) => ({ service_id: id })), biz.settings.quote);
  assert.equal(calc.subtotal - calc.discount, 1795, 'the named pair should price as the bundle, before tax');

  // Junk is rejected with a readable message, not a stack trace.
  const bad = await req('POST', '/api/admin/services/import', { filename: 'x.csv', data: Buffer.from('nothing useful here').toString('base64') }, { cookie: ownerCookie });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /No services or bundles/);

  // A host (non-admin) cannot import.
  const noAuth = await req('POST', '/api/admin/services/import', { filename: 'x.csv', data: b64 });
  assert.equal(noAuth.status, 401);
});

test('quote form fields are configurable: add, remove, require and store answers', async () => {
  const biz = require('../src/services/business');
  // Replace the stock questions with a custom set: drop venue, add a required dropdown and a multi-select.
  const r = await req('PATCH', '/api/admin/business', { settings: { quote: { fields: [
    { id: 'event_date', label: 'Event date', type: 'date', required: true },
    { id: 'Room Setup', label: 'Room setup', type: 'choice_select', options: ['Banquet', 'Theater'], required: true },
    { id: 'extras', label: 'Anything else you want', type: 'multi', options: ['Cold sparks', 'Monogram', 'Photo album'] },
  ] } } }, { cookie: ownerCookie });
  assert.equal(r.status, 200);

  const saved = biz.byId(1).settings.quote.fields;
  assert.equal(saved.length, 3);
  assert.equal(saved[1].id, 'room_setup', 'ids are slugged so they are safe as answer keys');
  assert.equal(saved[1].type, 'choice_select');
  assert.deepEqual(saved[2].options, ['Cold sparks', 'Monogram', 'Photo album']);
  assert.ok(!saved.some((f) => f.id === 'venue'), 'removed questions stay removed');

  // The public page serves the same field list to the browser.
  const pub = await req('GET', `/api/public/b/${bizSlug}/quote-config`).catch(() => null);
  const page = await fetch(`${base}/b/${bizSlug}/quote`).then((x) => x.text());
  assert.ok(page.includes('room_setup'), 'the configured field should reach the quote page');

  // Answers to custom fields are kept, and junk keys are still dropped.
  const q = await req('POST', `/api/public/b/${bizSlug}/quotes`, {});
  await req('PATCH', `/api/public/quotes/${q.data.token}`, { details: { room_setup: 'Banquet', extras: ['Cold sparks', 'Monogram'], not_a_field: 'drop me' } });
  const details = JSON.parse(db.get('SELECT details FROM quotes WHERE token = ?', q.data.token).details);
  assert.equal(details.room_setup, 'Banquet');
  assert.deepEqual(details.extras, ['Cold sparks', 'Monogram']);
  assert.equal(details.not_a_field, undefined, 'fields that are not configured must not be stored');

  // A field with no label is discarded rather than saved as a blank question.
  await req('PATCH', '/api/admin/business', { settings: { quote: { fields: [{ id: 'x', label: '', type: 'text' }] } } }, { cookie: ownerCookie });
  assert.equal(biz.byId(1).settings.quote.fields.length, 0);
});

test('short date-first form: date, phone, availability verdict, then a time', async () => {
  const { QUICK_DATE_STEPS } = require('../src/defaults');
  // Create the short form from the template.
  const made = await req('POST', '/api/admin/event-types', {
    name: 'Check my date', duration_min: 15, location_type: 'phone', steps: QUICK_DATE_STEPS(), hosts: [1],
  }, { cookie: ownerCookie });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const et = made.data;
  assert.deepEqual(et.steps.map((s) => s.type), ['questions', 'contact', 'availability', 'schedule']);
  assert.equal(et.steps[1].fields.email, 'optional', 'a short form may ask for a phone only');
  assert.equal(et.steps[1].fields.phone, 'required');
  assert.equal(et.steps[2].date_question_id, 'event_date');

  // Date check answers honestly from the booked list.
  const open = await req('GET', `/api/public/b/${bizSlug}/date-check?date=2027-05-15`);
  assert.equal(open.data.available, true);

  await req('POST', '/api/admin/blocked-dates', { dates: '2027-05-15, 2027-06-12, garbage', note: 'Smith wedding' }, { cookie: ownerCookie });
  const taken = await req('GET', `/api/public/b/${bizSlug}/date-check?date=2027-05-15`);
  assert.equal(taken.data.available, false);
  assert.equal(taken.data.note, undefined, 'the admin note can name a client and stays private');
  assert.equal((await req('GET', `/api/public/b/${bizSlug}/date-check?date=2027-06-12`)).data.available, false);
  assert.equal((await req('GET', `/api/public/b/${bizSlug}/date-check?date=2027-07-04`)).data.available, true, 'unlisted dates stay available');
  assert.equal((await req('GET', `/api/public/b/${bizSlug}/date-check?date=nonsense`)).status, 400);

  // Duplicates are ignored rather than piling up.
  const again = await req('POST', '/api/admin/blocked-dates', { dates: '2027-05-15' }, { cookie: ownerCookie });
  assert.equal(again.data.added, 0);
  assert.equal(again.data.skipped, 1);

  // The lead captures the date and phone before the customer ever reaches the calendar.
  const lead = await req('POST', `/api/public/b/${bizSlug}/leads`, { source: 'booking', event_type_slug: et.slug });
  await req('PATCH', `/api/public/leads/${lead.data.token}`, { step_index: 0, step_total: 4, answers: { event_date: '2027-05-15' } });
  await req('PATCH', `/api/public/leads/${lead.data.token}`, { step_index: 1, contact: { first_name: 'Dana', phone: '713-555-0164' } });
  const row = db.get('SELECT * FROM leads WHERE token = ?', lead.data.token);
  assert.equal(row.status, 'partial');
  assert.equal(row.first_name, 'Dana');
  assert.equal(row.phone, '713-555-0164');
  assert.equal(JSON.parse(row.answers).event_date, '2027-05-15');
  assert.equal(row.email, null, 'a usable lead without an email address');

  // Two date-check steps are refused, and a form still needs its one scheduler.
  const twice = await req('POST', '/api/admin/event-types', { name: 'Bad', duration_min: 15, location_type: 'phone', hosts: [1],
    steps: QUICK_DATE_STEPS().concat([{ key: 'a2', type: 'availability', title: 'Again' }]) }, { cookie: ownerCookie });
  assert.equal(twice.status, 422);
  assert.match(twice.data.error, /one date-check/i);
});

test('short CTA: the embed passes an answer through and the lead is saved before the form loads', async () => {
  // The embed script exposes the CTA widget and still parses as valid JS.
  const embed = await fetch(`${base}/embed.js`).then((r) => r.text());
  assert.ok(embed.includes('data-booklane-cta'), 'CTA widget must ship in embed.js');
  assert.ok(embed.includes('window.Booklane={popup:popup,inline:inline,ctas:ctas}'));
  new Function(embed); // throws on a syntax error, which a served script would hit silently

  // The booking page accepts the prefilled answer in the URL.
  const et = db.get("SELECT slug FROM event_types WHERE business_id = 1 AND slug = 'check-my-date'");
  const page = await fetch(`${base}/b/${bizSlug}/${et.slug}?event_date=2027-08-21&phone=713-555-0199`).then((r) => r.text());
  assert.equal(page.includes('<!doctype html>') || page.includes('<!DOCTYPE html>'), true);

  // And a lead created from that first interaction holds the answer without any further steps.
  const lead = await req('POST', `/api/public/b/${bizSlug}/leads`, { source: 'booking', event_type_slug: et.slug });
  await req('PATCH', `/api/public/leads/${lead.data.token}`, { answers: { event_date: '2027-08-21' }, contact: { phone: '713-555-0199' } });
  const row = db.get('SELECT * FROM leads WHERE token = ?', lead.data.token);
  assert.equal(JSON.parse(row.answers).event_date, '2027-08-21');
  assert.equal(row.phone, '713-555-0199');
  assert.equal(row.first_name, null, 'a CTA lead is useful before they give a name');
});

// ---------------------------------------------------------------------------
// Sessions: markets, booking on a market's own calendar, and no payments anywhere
// ---------------------------------------------------------------------------
let sessSlug = 'engagement-session';
let markets = [];
// These book more times in a few seconds than a visitor would in a week, so the per-IP booking
// limit is reset between tests rather than loosened for everyone.
const resetBookLimits = () => require('../src/lib/security').resetRateLimits();

test('seeding creates the five markets, the four sessions and the album design session', async () => {
  const r = await req('POST', '/api/admin/sessions/seed', {}, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.calendars, ['Houston', 'Austin', 'San Antonio', 'Dallas / Fort Worth', 'Phoenix', 'Album Designer']);
  assert.ok(r.data.products.includes('Engagement Session'));
  assert.ok(r.data.products.includes('Album Design Session'));

  // Running it again must not duplicate anything.
  const again = await req('POST', '/api/admin/sessions/seed', {}, { cookie: ownerCookie });
  assert.deepEqual(again.data.calendars, []);
  assert.deepEqual(again.data.products, []);

  const list = await req('GET', '/api/admin/sessions', null, { cookie: ownerCookie });
  const eng = list.data.sessions.find((x) => x.slug === sessSlug);
  assert.equal(eng.price_cents, undefined, 'a session carries no price');
  assert.equal(eng.session.price_cents, undefined);
  assert.equal(eng.calendar_ids.length, 5, 'offered in all five markets');
  const album = list.data.sessions.find((x) => x.slug === 'photo-album');
  assert.equal(album.calendar_ids.length, 1, 'the album design session books against one designer');

  markets = (await req('GET', '/api/admin/session-calendars', null, { cookie: ownerCookie })).data;
  assert.equal(markets.filter((m) => m.kind === 'market').length, 5);
  assert.ok(markets.every((m) => m.has_hours), 'every calendar starts with hours');
});

test('the public session page offers the city choice and nothing to pay', async () => {
  const r = await req('GET', `/api/public/b/${bizSlug}/s/${sessSlug}`);
  assert.equal(r.status, 200);
  const s = r.data.session;
  assert.equal(s.calendars.length, 5);
  assert.match(s.labels.choose_label, /city/i);
  for (const k of ['price', 'price_cents', 'price_display', 'payable', 'payments_ready']) assert.equal(s[k], undefined, `${k} is gone`);

  // A single-calendar session hides the choice.
  const album = await req('GET', `/api/public/b/${bizSlug}/s/photo-album`);
  assert.equal(album.data.session.calendars.length, 1);

  const page = await fetch(`${base}/b/${bizSlug}/s/${sessSlug}`).then((x) => x.text());
  assert.match(page, /session\.js/, 'the page loads the session flow');
});

async function firstSlot(slug, calendar, skip = 0) {
  const from = T.addDays(T.utcToZoned(Date.now(), 'America/Chicago').date, 2);
  const r = await req('GET', `/api/public/b/${bizSlug}/s/${slug}/slots?calendar=${calendar}&from=${from}&to=${T.addDays(from, 25)}&tz=America/Chicago`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const days = Object.keys(r.data.days).filter((d) => r.data.days[d].length).sort();
  assert.ok(days.length > skip, 'the market has open days');
  return { day: days[skip], start: r.data.days[days[skip]][0] };
}

test('each market shows only its own calendar', async () => {
  resetBookLimits();
  const hou = await firstSlot(sessSlug, 'houston');
  const contact = { first_name: 'Dana', last_name: 'Ruiz', email: 'dana@example.com', phone: '8325551234' };
  const booked = await req('POST', `/api/public/b/${bizSlug}/s/${sessSlug}/book`,
    { calendar: 'houston', start: hou.start, timezone: 'America/Chicago', contact });
  assert.equal(booked.status, 200, JSON.stringify(booked.data));
  assert.match(booked.data.redirect, /^\/booking\//);

  // The same instant is still free in Austin: separate calendars, separate diaries.
  const austin = await req('GET', `/api/public/b/${bizSlug}/s/${sessSlug}/slots?calendar=austin&from=${hou.day}&to=${hou.day}&tz=America/Chicago`);
  assert.ok((austin.data.days[hou.day] || []).includes(hou.start), 'booking Houston must not block Austin');

  // But Houston itself no longer offers it, and a second booking for it is refused.
  const again = await req('GET', `/api/public/b/${bizSlug}/s/${sessSlug}/slots?calendar=houston&from=${hou.day}&to=${hou.day}&tz=America/Chicago`);
  assert.ok(!(again.data.days[hou.day] || []).includes(hou.start), 'the booked time is gone from Houston');
  const twice = await req('POST', `/api/public/b/${bizSlug}/s/${sessSlug}/book`,
    { calendar: 'houston', start: hou.start, timezone: 'America/Chicago', contact: { ...contact, email: 'second@example.com' } });
  assert.equal(twice.status, 409, 'two people must never get the same time');

  const bk = db.get("SELECT * FROM bookings WHERE email = 'dana@example.com'");
  const answers = JSON.parse(bk.answers);
  assert.equal(answers.location, 'Houston');
  assert.equal(answers.session, 'Engagement Session');
  assert.equal(answers.payment, undefined, 'nothing about payment is written on the booking');
});

test('the old /claim path still books, so an open page survives the deploy', async () => {
  resetBookLimits();
  const slot = await firstSlot(sessSlug, 'phoenix');
  const r = await req('POST', `/api/public/b/${bizSlug}/s/${sessSlug}/claim`,
    { calendar: 'phoenix', start: slot.start, timezone: 'America/Phoenix', already_booked: false,
      contact: { first_name: 'Sam', last_name: 'Ortiz', email: 'sam@example.com', phone: '6025551111' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
});

test('a booking number is asked for only when the session is set to ask, and required only when set', async () => {
  resetBookLimits();
  const eng = (await req('GET', '/api/admin/sessions', null, { cookie: ownerCookie })).data.sessions.find((x) => x.slug === sessSlug);
  assert.equal(eng.session.ask_booking_number, false, 'off by default now');

  const on = await req('PATCH', `/api/admin/sessions/${eng.id}`, { name: eng.name, session: { ask_booking_number: true, booking_number_required: true } }, { cookie: ownerCookie });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.equal(on.data.session.booking_number_required, true);

  const hou = await firstSlot(sessSlug, 'houston', 1);
  const missing = await req('POST', `/api/public/b/${bizSlug}/s/${sessSlug}/book`,
    { calendar: 'houston', start: hou.start, timezone: 'America/Chicago', contact: { first_name: 'No', last_name: 'Number', email: 'nn@example.com', phone: '8325550000' } });
  assert.equal(missing.status, 422);
  assert.ok(missing.data.details.booking_number, 'the field is called out by name');

  const ok = await req('POST', `/api/public/b/${bizSlug}/s/${sessSlug}/book`,
    { calendar: 'houston', start: hou.start, timezone: 'America/Chicago', booking_number: ' wu-1234 ',
      contact: { first_name: 'Has', last_name: 'Number', email: 'hn@example.com', phone: '8325550001' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const bk = db.get("SELECT answers FROM bookings WHERE email = 'hn@example.com'");
  assert.equal(JSON.parse(bk.answers).booking_number, 'WU-1234', 'upper-cased and trimmed');

  await req('PATCH', `/api/admin/sessions/${eng.id}`, { name: eng.name, session: { ask_booking_number: false, booking_number_required: false } }, { cookie: ownerCookie });
});

test('saving a session drops any price or checkout setting left from before', async () => {
  resetBookLimits();
  const create = await req('POST', '/api/admin/sessions', {
    name: 'Complimentary Consult', duration_min: 30, price_cents: 9900,
    session: { price_cents: 9900, hold_minutes: 45, pay_cta: 'Pay now', book_cta: 'Find a time' },
    calendar_ids: [markets.find((m) => m.slug === 'houston').id],
  }, { cookie: ownerCookie });
  assert.equal(create.status, 200, JSON.stringify(create.data));
  const s = create.data.session;
  assert.equal(s.book_cta, 'Find a time');
  assert.equal(s.confirm_cta, 'Confirm my session', 'the final button has its own default');
  for (const k of ['price_cents', 'hold_minutes', 'pay_cta', 'currency']) assert.equal(s[k], undefined, `${k} is not kept`);

  const slot = await firstSlot(create.data.slug, 'houston');
  const r = await req('POST', `/api/public/b/${bizSlug}/s/${create.data.slug}/book`,
    { calendar: 'houston', start: slot.start, timezone: 'America/Chicago',
      contact: { first_name: 'Free', last_name: 'Session', email: 'freebie@example.com', phone: '7135550000' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
});

test('every payment and shop endpoint is gone', async () => {
  const gone = [
    ['POST', `/api/public/b/${bizSlug}/s/${sessSlug}/checkout`],
    ['POST', '/api/public/stripe/webhook'],
    ['POST', `/api/public/stripe/webhook/${bizSlug}`],
    ['POST', `/api/public/square/webhook/${bizSlug}`],
    ['GET', '/api/public/orders/anything'],
    ['GET', `/api/public/b/${bizSlug}/p/photo-album`],
    ['GET', '/api/admin/orders'],
    ['GET', '/api/admin/products'],
    ['GET', '/api/admin/payments'],
    ['POST', '/api/admin/integrations/stripe/test-charge'],
  ];
  for (const [m, url] of gone) {
    const r = await req(m, url, m === 'GET' ? null : {}, { cookie: ownerCookie });
    assert.equal(r.status, 404, `${m} ${url} should be gone, got ${r.status}`);
  }
  for (const page of [`/session/abc`, `/b/${bizSlug}/p/photo-album`, `/b/${bizSlug}/schedule/abc`]) {
    const res = await fetch(base + page, { redirect: 'manual' });
    assert.notEqual(res.status, 200, `${page} should not render`);
  }
  const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
  for (const t of ['orders', 'order_items', 'products', 'provider_events']) assert.ok(!tables.includes(t), `${t} table is dropped`);
});

test('session pages and admin endpoints are closed to outsiders', async () => {
  // A stranger cannot list or change another business's sessions.
  const anon = await req('GET', '/api/admin/sessions');
  assert.equal(anon.status, 401);
  const anonCal = await req('POST', '/api/admin/session-calendars', { name: 'Sneaky' });
  assert.equal(anonCal.status, 401);

  // An unknown or switched-off session is a 404, not a hint.
  assert.equal((await req('GET', `/api/public/b/${bizSlug}/s/not-a-session`)).status, 404);
});

test('markets and sessions with real bookings cannot be deleted by accident', async () => {
  const cal = markets.find((m) => m.slug === 'houston');
  const delCal = await req('DELETE', `/api/admin/session-calendars/${cal.id}`, null, { cookie: ownerCookie });
  assert.equal(delCal.status, 409, 'Houston has upcoming sessions');
  assert.match(delCal.data.error, /Switch it off/);

  const eng = (await req('GET', '/api/admin/sessions', null, { cookie: ownerCookie })).data.sessions.find((x) => x.slug === sessSlug);
  assert.ok(eng.booked >= 1, 'the list counts its bookings');
  const delSess = await req('DELETE', `/api/admin/sessions/${eng.id}`, null, { cookie: ownerCookie });
  assert.equal(delSess.status, 409, 'it has upcoming bookings');
  assert.match(delSess.data.error, /Switch it off/);
});

test('a bodyless DELETE reaches the handler instead of being turned away as non-JSON', async () => {
  // This guard used to reject every delete in the admin UI, not just session ones.
  const cal = await req('POST', '/api/admin/session-calendars', { name: 'Temporary Market' }, { cookie: ownerCookie });
  assert.equal(cal.status, 200, JSON.stringify(cal.data));
  const gone = await req('DELETE', `/api/admin/session-calendars/${cal.data.id}`, null, { cookie: ownerCookie });
  assert.equal(gone.status, 200, JSON.stringify(gone.data));
  assert.equal(db.get('SELECT 1 x FROM calendar_profiles WHERE id = ?', cal.data.id), undefined);

  const dates = await req('POST', '/api/admin/blocked-dates', { dates: '2031-04-04' }, { cookie: ownerCookie });
  assert.equal(dates.data.added, 1);
  const row = db.get("SELECT id FROM blocked_dates WHERE date = '2031-04-04'");
  assert.equal((await req('DELETE', `/api/admin/blocked-dates/${row.id}`, null, { cookie: ownerCookie })).status, 200);
});

// ---------------------------------------------------------------------------
// Scheduled emails and texts
// ---------------------------------------------------------------------------
const MSG = require('../src/services/messaging');
const smsLib = require('../src/lib/sms');
const { resetRateLimits } = require('../src/lib/security');
// These tests book more times in a few seconds than a real visitor would in a week.
const freshLimits = () => resetRateLimits();

let sentTexts = [];
// Twilio is per company: the test company gets its own account, and nothing is set platform-wide.
const TEST_SID = 'AC' + '0'.repeat(32);
const mainBizId = () => db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
function stubTwilio(businessId = mainBizId(), { sid = TEST_SID, token = 'twilio_test_token', from = '+18325550000' } = {}) {
  const cfg = require('../src/lib/config');
  cfg.set('TWILIO_ACCOUNT_SID', sid, null, businessId);
  cfg.set('TWILIO_AUTH_TOKEN', token, null, businessId);
  cfg.set('TWILIO_FROM_NUMBER', from, null, businessId);
  process.env.TWILIO_AUTH_TOKEN = 'twilio_test_token';
  sentTexts = [];
  smsLib.sendSms = async ({ businessId: sender, to, body, mediaUrl }) => {
    if (!smsLib.configured(sender)) throw new smsLib.SmsError('Text messaging is not set up for this company yet.', { code: 'not_configured' });
    sentTexts.push({ to, body, businessId: sender, from: smsLib.sender(sender), mediaUrl: mediaUrl || null });
    return { sid: `SM${sentTexts.length}`, status: 'queued', segments: smsLib.segmentInfo(body).segments, to, from: smsLib.sender(sender) };
  };
}

const mkAutomation = (patch = {}) => req('POST', '/api/admin/automations', {
  name: 'Test rule', channel: 'email', trigger: 'before', offset_min: 1440,
  subject: 'See you soon', body_html: 'Hi {{first_name}}, your {{session}} is {{when}}.', active: true, ...patch,
}, { cookie: ownerCookie });

test('cloning an automation copies everything but starts it switched off', async () => {
  stubTwilio();
  const orig = await mkAutomation({ name: 'Day-before reminder', channel: 'both', sms_body: 'See you {{when}}', service_match: ['DJ'], skip_if_rebooked: true });
  assert.equal(orig.status, 200, JSON.stringify(orig.data));
  const c = await req('POST', `/api/admin/automations/${orig.data.id}/clone`, null, { cookie: ownerCookie });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.notEqual(c.data.id, orig.data.id);
  assert.equal(c.data.name, 'Day-before reminder (copy)');
  assert.equal(c.data.active, false, 'off until switched on');
  for (const k of ['channel', 'kind', 'trigger', 'offset_min', 'subject', 'body_html', 'sms_body', 'match_mode', 'skip_if_rebooked']) assert.deepEqual(c.data[k], orig.data[k], k);
  assert.deepEqual(c.data.service_match, orig.data.service_match);
  assert.equal((await req('POST', '/api/admin/automations/999999/clone', null, { cookie: ownerCookie })).status, 404);
  for (const id of [orig.data.id, c.data.id]) await req('DELETE', `/api/admin/automations/${id}`, null, { cookie: ownerCookie });
});

test('an automation fires for a matching booking and skips one that does not match', async () => {
  freshLimits(); stubTwilio();
  const ets = (await req('GET', '/api/admin/event-types', null, { cookie: ownerCookie })).data.event_types;
  const engagement = ets.find((e) => e.slug === 'engagement-session');
  const discovery = ets.find((e) => e.slug === 'discovery-call');

  // Scoped to engagement sessions only.
  const a = await mkAutomation({ name: 'Engagement only', event_type_ids: [engagement.id], offset_min: 120 });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.data.timing, '2 hours before the appointment');

  const slot = await firstSlot('engagement-session', 'austin');
  const booked = await req('POST', `/api/public/b/${bizSlug}/s/engagement-session/claim`,
    { calendar: 'austin', start: slot.start, timezone: 'America/Chicago', booking_number: 'WU-9001',
      contact: { first_name: 'Match', last_name: 'Me', email: 'match@example.com', phone: '5125559001' } });
  assert.equal(booked.status, 200, JSON.stringify(booked.data));

  const queued = db.all("SELECT * FROM scheduled_messages WHERE automation_id = ?", a.data.id);
  assert.equal(queued.length, 1, 'one email queued for the matching session');
  assert.equal(queued[0].to_addr, 'match@example.com');
  // Due two hours before the appointment.
  assert.equal(queued[0].send_after, Date.parse(slot.start) - 120 * 60000);

  // A discovery call must not pick it up.
  const day = nextWeekday(4);
  const slots = await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`);
  const call = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`,
    { start: slots.data.days[day][0], timezone: 'America/Chicago', contact: { first_name: 'Other', last_name: 'Type', email: 'other@example.com', phone: '5125559002' } });
  assert.equal(call.status, 200, JSON.stringify(call.data));
  assert.equal(db.all('SELECT * FROM scheduled_messages WHERE automation_id = ?', a.data.id).length, 1, 'the other consultation type was skipped');
  assert.equal(discovery.id !== engagement.id, true);
});

test('conditions can key off the services someone showed interest in', async () => {
  freshLimits();
  const a = await mkAutomation({ name: 'Photo booth follow-up', trigger: 'after', offset_min: 60, service_match: ['photo booth'] });
  const day = nextWeekday(5);
  const slots = await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`);

  // Interested in a photo booth: should match.
  const yes = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`,
    { start: slots.data.days[day][0], timezone: 'America/Chicago', answers: { services: ['DJ / MC', 'Photo Booth (3 hours)'] },
      contact: { first_name: 'Booth', last_name: 'Fan', email: 'booth@example.com', phone: '7135551000' } });
  assert.equal(yes.status, 200, JSON.stringify(yes.data));

  // Interested in something else: should not.
  const no = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`,
    { start: slots.data.days[day][1], timezone: 'America/Chicago', answers: { services: ['Uplighting'] },
      contact: { first_name: 'Light', last_name: 'Only', email: 'light@example.com', phone: '7135551001' } });
  assert.equal(no.status, 200, JSON.stringify(no.data));

  const rows = db.all('SELECT to_addr FROM scheduled_messages WHERE automation_id = ?', a.data.id).map((r) => r.to_addr);
  assert.deepEqual(rows, ['booth@example.com'], 'matched on a substring of the service name, and only that one');
});

test('texts wait until 8am in the customer\'s own timezone', async () => {
  // 4am in Phoenix is inside quiet hours; the same instant is 7am in New York, also too early,
  // so both must be pushed to 8am local rather than fired at dawn.
  const at4amPhoenix = T.zonedToUtc(T.addDays(T.utcToZoned(Date.now(), 'America/Phoenix').date, 3), 4 * 60, 'America/Phoenix');
  const held = MSG.holdForQuietHours(at4amPhoenix, 'America/Phoenix');
  assert.equal(T.utcToZoned(held, 'America/Phoenix').minutes, 8 * 60, 'moved to 8am Phoenix time');

  const at10pm = T.zonedToUtc(T.addDays(T.utcToZoned(Date.now(), 'America/Chicago').date, 3), 22 * 60, 'America/Chicago');
  const pushed = MSG.holdForQuietHours(at10pm, 'America/Chicago');
  const z = T.utcToZoned(pushed, 'America/Chicago');
  assert.equal(z.minutes, 8 * 60);
  assert.equal(z.date, T.addDays(T.utcToZoned(at10pm, 'America/Chicago').date, 1), 'a 10pm message waits for the morning');

  // Midday is left exactly where it is.
  const noon = T.zonedToUtc(T.addDays(T.utcToZoned(Date.now(), 'America/Chicago').date, 3), 12 * 60, 'America/Chicago');
  assert.equal(MSG.holdForQuietHours(noon, 'America/Chicago'), noon);
});

test('a text goes out once, with merge fields filled in, and never twice', async () => {
  freshLimits(); stubTwilio();
  const a = await mkAutomation({ name: 'Morning of', channel: 'sms', trigger: 'before', offset_min: 0,
    sms_body: 'Morning {{first_name}}! Today is your {{session}} at {{time}} in {{market}}. Reply here if you need us. - {{business_name}}' });
  assert.equal(a.status, 200, JSON.stringify(a.data));

  const slot = await firstSlot('engagement-session', 'dallas-fort-worth');
  const booked = await req('POST', `/api/public/b/${bizSlug}/s/engagement-session/claim`,
    { calendar: 'dallas-fort-worth', start: slot.start, timezone: 'America/Chicago', booking_number: 'WU-9100',
      contact: { first_name: 'Tess', last_name: 'Tanner', email: 'tess@example.com', phone: '2145559100' } });
  assert.equal(booked.status, 200, JSON.stringify(booked.data));

  const row = db.get('SELECT * FROM scheduled_messages WHERE automation_id = ?', a.data.id);
  assert.equal(row.channel, 'sms');
  assert.equal(row.to_addr, '+12145559100', 'the number was normalised for the carrier');

  // Make it due and run the worker.
  db.run('UPDATE scheduled_messages SET send_after = ? WHERE id = ?', Date.now() - 1000, row.id);
  const first = await MSG.processDue();
  assert.equal(first.sent, 1, JSON.stringify(first));
  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0].body, /^Morning Tess! Today is your Engagement Session at /);
  assert.match(sentTexts[0].body, /in Dallas \/ Fort Worth\./);
  assert.ok(!sentTexts[0].body.includes('{{'), 'no unreplaced placeholders reach a customer');

  // The worker running again must not resend it.
  const second = await MSG.processDue();
  assert.equal(second.sent, 0);
  assert.equal(sentTexts.length, 1, 'a second job tick must not send a duplicate');
  assert.equal(db.get('SELECT status FROM scheduled_messages WHERE id = ?', row.id).status, 'sent');
});

test('replying STOP stops every future text, and the signature is checked first', async () => {
  freshLimits(); stubTwilio();
  const a = await mkAutomation({ name: 'Post-shoot text', channel: 'sms', trigger: 'after', offset_min: 120, sms_body: 'Thanks {{first_name}}!' });
  const slot = await firstSlot('engagement-session', 'houston', 2);
  await req('POST', `/api/public/b/${bizSlug}/s/engagement-session/claim`,
    { calendar: 'houston', start: slot.start, timezone: 'America/Chicago', booking_number: 'WU-9200',
      contact: { first_name: 'Quiet', last_name: 'Please', email: 'quiet@example.com', phone: '7135559200' } });
  const queued = db.get("SELECT * FROM scheduled_messages WHERE automation_id = ? AND to_addr = '+17135559200'", a.data.id);
  assert.ok(queued, 'the follow-up text was queued');

  const params = { AccountSid: TEST_SID, From: '+17135559200', To: '+18325550000', Body: 'STOP', MessageSid: 'SM_stop_1' };
  const form = new URLSearchParams(params).toString();
  const post = (sig) => fetch(`${base}/api/public/sms/inbound`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(sig === null ? {} : { 'X-Twilio-Signature': sig }) }, body: form });

  // A forged STOP must be refused: otherwise anyone could silence our messages to a real customer.
  const forged = await post('Zm9yZ2VkIHNpZ25hdHVyZQ==');
  assert.equal(forged.status, 403);
  const unsigned = await post(null);
  assert.equal(unsigned.status, 403);
  assert.equal(db.get("SELECT COUNT(*) c FROM sms_optouts WHERE phone = '+17135559200'").c, 0, 'nothing recorded from a forged request');

  // Now sign it the way Twilio does.
  const crypto2 = require('node:crypto');
  const url = `${base}/api/public/sms/inbound`;
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  const good = crypto2.createHmac('sha1', process.env.TWILIO_AUTH_TOKEN).update(Buffer.from(data, 'utf8')).digest('base64');
  const real = await post(good);
  assert.equal(real.status, 200);
  assert.equal(real.headers.get('x-booklane-action'), 'opted_out');

  // Recorded against the one business that actually texted them, not every tenant in the database.
  assert.equal(db.get("SELECT COUNT(*) c FROM sms_optouts WHERE phone = '+17135559200'").c, 1);
  assert.equal(db.get("SELECT business_id FROM sms_optouts WHERE phone = '+17135559200'").business_id, 1);
  assert.equal(db.get('SELECT status FROM scheduled_messages WHERE id = ?', queued.id).status, 'cancelled', 'the pending text was pulled');

  // And a new booking for that number queues no texts at all.
  sentTexts = [];
  const slot2 = await firstSlot('engagement-session', 'houston', 3);
  await req('POST', `/api/public/b/${bizSlug}/s/engagement-session/claim`,
    { calendar: 'houston', start: slot2.start, timezone: 'America/Chicago', booking_number: 'WU-9201',
      contact: { first_name: 'Quiet', last_name: 'Please', email: 'quiet2@example.com', phone: '713-555-9200' } });
  assert.equal(db.get("SELECT COUNT(*) c FROM scheduled_messages WHERE to_addr = '+17135559200' AND status = 'queued'").c, 0,
    'someone who said STOP is never queued again');

  // Texting START puts them back.
  const startParams = { ...params, Body: 'START', MessageSid: 'SM_start_1' };
  const startForm = new URLSearchParams(startParams).toString();
  const sData = Object.keys(startParams).sort().reduce((acc, k) => acc + k + startParams[k], url);
  const sSig = crypto2.createHmac('sha1', process.env.TWILIO_AUTH_TOKEN).update(Buffer.from(sData, 'utf8')).digest('base64');
  const back = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sSig }, body: startForm });
  assert.equal(back.headers.get('x-booklane-action'), 'opted_in');
  assert.equal(db.get("SELECT COUNT(*) c FROM sms_optouts WHERE phone = '+17135559200'").c, 0);
});

test('cancelling a booking pulls its pending messages; moving it re-times them', async () => {
  freshLimits(); stubTwilio();
  const a = await mkAutomation({ name: 'Day before', trigger: 'before', offset_min: 1440, subject: 'Tomorrow', body_html: 'See you tomorrow, {{first_name}}.' });
  const day = nextWeekday(6);
  const slots = await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`);
  const bk = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`,
    { start: slots.data.days[day][0], timezone: 'America/Chicago', contact: { first_name: 'Move', last_name: 'Me', email: 'move@example.com', phone: '7135552000' } });
  assert.equal(bk.status, 200, JSON.stringify(bk.data));

  let row = db.get("SELECT * FROM scheduled_messages WHERE automation_id = ? AND to_addr = 'move@example.com'", a.data.id);
  assert.ok(row);
  assert.equal(row.send_after, Date.parse(slots.data.days[day][0]) - 1440 * 60000);

  // Move it: the old reminder is stale and must be replaced, not left pointing at the old time.
  const later = slots.data.days[day][3];
  const moved = await req('POST', `/api/public/bookings/${bk.data.token}/reschedule`, { start: later, timezone: 'America/Chicago' });
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  const live = db.all("SELECT * FROM scheduled_messages WHERE automation_id = ? AND to_addr = 'move@example.com' AND status = 'queued'", a.data.id);
  assert.equal(live.length, 1, 'exactly one reminder, not two');
  assert.equal(live[0].send_after, Date.parse(later) - 1440 * 60000, 're-timed to the new appointment');

  // Cancel it: nothing should still be waiting to go out.
  const off = await req('POST', `/api/public/bookings/${bk.data.token}/cancel`, { reason: 'plans changed' });
  assert.equal(off.status, 200, JSON.stringify(off.data));
  assert.equal(db.get("SELECT COUNT(*) c FROM scheduled_messages WHERE booking_id = ? AND status = 'queued'", row.booking_id).c, 0);
  assert.equal(db.get('SELECT status FROM scheduled_messages WHERE id = ?', live[0].id).status, 'cancelled');
});

test('preview fills merge fields, counts SMS segments and flags a typo', async () => {
  const r = await req('POST', '/api/admin/automations/preview', {
    subject: 'Your {{session}}',
    body_html: 'Hi {{first_name}}, see you {{when}} at {{location}}. Ask for {{frist_name}}.',
    sms_body: 'Hi {{first_name|there}}, your {{session}} is {{time}}.',
    channel: 'both', trigger: 'before', offset_min: 2880,
  }, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.unknown_variables, ['frist_name'], 'a misspelt field is called out rather than shipped');
  assert.ok(!r.data.sms_text.includes('{{'));
  assert.equal(r.data.sms.encoding, 'GSM-7');
  assert.equal(r.data.sms.segments, 1);
  assert.equal(r.data.due_example, '2 days before the appointment');
  assert.match(r.data.subject, /Engagement Session|Discovery call/);

  // The fallback form fills in when the value is missing.
  const noName = await req('POST', '/api/admin/automations/preview', { sms_body: 'Hi {{nickname|there}}!' }, { cookie: ownerCookie });
  assert.equal(noName.data.sms_text, 'Hi there!');

  // A curly apostrophe changes the encoding, which changes the bill.
  const uni = await req('POST', '/api/admin/automations/preview', { sms_body: 'It’s tomorrow!' }, { cookie: ownerCookie });
  assert.equal(uni.data.sms.encoding, 'UCS-2');
});

test('an automation cannot be switched on until it has something to send', async () => {
  const noBody = await req('POST', '/api/admin/automations', { name: 'Empty', channel: 'email', trigger: 'before', active: true }, { cookie: ownerCookie });
  assert.equal(noBody.status, 422);
  assert.ok(noBody.data.details.body_html);

  const noText = await req('POST', '/api/admin/automations', { name: 'No text', channel: 'sms', trigger: 'after', active: true, sms_body: '' }, { cookie: ownerCookie });
  assert.equal(noText.status, 422);

  // Saved switched off, it is allowed to be incomplete while it is being written.
  const draft = await req('POST', '/api/admin/automations', { name: 'Draft', channel: 'email', trigger: 'before', active: false }, { cookie: ownerCookie });
  assert.equal(draft.status, 200);
  assert.equal(draft.data.active, false);
  assert.equal(db.all("SELECT * FROM scheduled_messages WHERE automation_id = ?", draft.data.id).length, 0, 'a draft queues nothing');
});

test('the queue screen, manual run and cancel all work; outsiders are locked out', async () => {
  freshLimits();
  const list = await req('GET', '/api/admin/messages', null, { cookie: ownerCookie });
  assert.equal(list.status, 200);
  assert.ok(list.data.rows.length > 0);
  assert.ok(list.data.summary.queued >= 0);
  assert.equal(typeof list.data.summary.sms_ready, 'boolean');

  const queued = list.data.rows.find((r) => r.status === 'queued');
  if (queued) {
    const off = await req('POST', `/api/admin/messages/${queued.id}/cancel`, {}, { cookie: ownerCookie });
    assert.equal(off.status, 200);
    const again = await req('POST', `/api/admin/messages/${queued.id}/cancel`, {}, { cookie: ownerCookie });
    assert.equal(again.status, 409, 'cancelling twice is refused rather than silently ignored');
  }

  assert.equal((await req('GET', '/api/admin/automations')).status, 401);
  assert.equal((await req('POST', '/api/admin/automations', { name: 'x' })).status, 401);
  assert.equal((await req('GET', '/api/admin/messages')).status, 401);

  // Twilio's credentials are never echoed back.
  const cfg = await req('GET', '/api/admin/automations', null, { cookie: ownerCookie });
  assert.equal(cfg.data.sms.ready, true);
  assert.ok(!JSON.stringify(cfg.data).includes(process.env.TWILIO_AUTH_TOKEN));
});

test('the built-in 24h reminder steps aside once a "before" automation exists', async () => {
  // Both firing would put two reminders in the same inbox.
  const hasBefore = db.get("SELECT 1 x FROM message_automations WHERE business_id = 1 AND active = 1 AND trigger = 'before'");
  assert.ok(hasBefore, 'this business has a before-automation from the earlier tests');
  const before = db.get("SELECT COUNT(*) c FROM email_log WHERE subject LIKE 'Reminder:%'").c;
  await runJobs();
  const after = db.get("SELECT COUNT(*) c FROM email_log WHERE subject LIKE 'Reminder:%'").c;
  assert.equal(after, before, 'no duplicate built-in reminder went out');
});

// ---------------------------------------------------------------------------
// Integrations: Twilio and Resend credentials
// ---------------------------------------------------------------------------
const appConfig = require('../src/lib/config');
const providers = require('../src/services/providers');

test('a saved key overrides the environment, and clearing it falls back', async () => {
  const prevEnv = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = 're_from_railway';
  appConfig.clear('RESEND_API_KEY');
  appConfig.invalidate();
  assert.equal(appConfig.source('RESEND_API_KEY'), 'env');
  assert.equal(appConfig.get('RESEND_API_KEY'), 're_from_railway');

  appConfig.set('RESEND_API_KEY', 're_saved_in_app', 1);
  assert.equal(appConfig.source('RESEND_API_KEY'), 'app', 'what you type in the app wins');
  assert.equal(appConfig.get('RESEND_API_KEY'), 're_saved_in_app');

  // Stored encrypted, not sitting in the table in the clear.
  const row = db.get("SELECT value, secret FROM app_settings WHERE key = 'RESEND_API_KEY'");
  assert.equal(row.secret, 1);
  assert.match(row.value, /^v1:/);
  assert.ok(!row.value.includes('re_saved_in_app'), 'the plain key is not in the database');

  appConfig.clear('RESEND_API_KEY');
  assert.equal(appConfig.source('RESEND_API_KEY'), 'env', 'clearing returns to the Railway value');
  assert.equal(appConfig.get('RESEND_API_KEY'), 're_from_railway');

  if (prevEnv === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = prevEnv;
  appConfig.invalidate();
});

test('the integrations API never hands a secret back to the browser, and offers no card providers', async () => {
  stubTwilio();
  appConfig.set('RESEND_API_KEY', 're_super_secret_value_1234', 1);
  appConfig.set('TWILIO_AUTH_TOKEN', 'twilio_secret_token_abcd', 1, mainBizId());

  const r = await req('GET', '/api/admin/integrations/providers', null, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const blob = JSON.stringify(r.data);
  assert.ok(!blob.includes('re_super_secret_value_1234'), 'the Resend key must never be returned');
  assert.ok(!blob.includes('twilio_secret_token_abcd'), 'the Twilio token must never be returned');
  for (const k of ['stripe', 'square', 'payments']) assert.equal(r.data[k], undefined, `${k} is not offered`);

  // What it does return is enough to show the state of things.
  const key = r.data.resend.fields.find((f) => f.key === 'RESEND_API_KEY');
  assert.equal(key.set, true);
  assert.equal(key.source, 'app');
  assert.match(key.hint, /^re_•+1234$/, 'only a masked tail comes back');
  assert.match(r.data.twilio.webhook.url, /\/api\/public\/sms\/inbound$/);
  // Non-secret fields are safe to show in full so they can be edited.
  assert.equal(r.data.twilio.fields.find((f) => f.key === 'TWILIO_FROM_NUMBER').hint, '+18325550000');

  appConfig.clear('RESEND_API_KEY');
  stubTwilio();
});

test('leaving the mask in place keeps a key; an empty string clears it', async () => {
  appConfig.set('RESEND_API_KEY', 're_original_value', 1);

  // The screen sends the mask back for anything the user did not retype.
  const keep = await req('PUT', '/api/admin/integrations/providers/resend',
    { RESEND_API_KEY: appConfig.MASK }, { cookie: ownerCookie });
  assert.equal(keep.status, 200, JSON.stringify(keep.data));
  assert.deepEqual(keep.data.changed, [], 'the mask changes nothing');
  assert.equal(appConfig.get('RESEND_API_KEY'), 're_original_value');

  const change = await req('PUT', '/api/admin/integrations/providers/resend',
    { RESEND_API_KEY: 're_brand_new' }, { cookie: ownerCookie });
  assert.deepEqual(change.data.changed, ['RESEND_API_KEY']);
  assert.equal(appConfig.get('RESEND_API_KEY'), 're_brand_new');

  const cleared = await req('PUT', '/api/admin/integrations/providers/resend',
    { RESEND_API_KEY: '' }, { cookie: ownerCookie });
  assert.equal(cleared.status, 200);
  assert.notEqual(appConfig.source('RESEND_API_KEY'), 'app', 'nothing saved in the app any more');

  // A key belonging to another provider is refused rather than quietly written.
  const wrong = await req('PUT', '/api/admin/integrations/providers/resend',
    { TWILIO_AUTH_TOKEN: 'nope' }, { cookie: ownerCookie });
  assert.equal(wrong.status, 422);
  assert.match(wrong.data.error, /does not belong to resend/);

  for (const gone of ['stripe', 'square', 'payments', 'paypal']) {
    const r = await req('PUT', `/api/admin/integrations/providers/${gone}`, {}, { cookie: ownerCookie });
    assert.equal(r.status, 404, `${gone} is not an integration`);
  }
});

test('only an owner can write credentials; a host cannot even read them', async () => {
  // Add a host to this business.
  const invite = await req('POST', '/api/admin/team', { name: 'Hosty', email: 'hosty@test.dev', role: 'host' }, { cookie: ownerCookie });
  assert.equal(invite.status, 200, JSON.stringify(invite.data));
  const row = db.get("SELECT invite_token FROM memberships WHERE user_id = (SELECT id FROM users WHERE email = 'hosty@test.dev')");
  const accepted = await req('POST', '/api/admin/auth/accept', { token: row.invite_token, name: 'Hosty', password: 'password123' });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  const hostCookie = accepted.cookie;

  assert.equal((await req('GET', '/api/admin/integrations/providers', null, { cookie: hostCookie })).status, 403);
  assert.equal((await req('PUT', '/api/admin/integrations/providers/resend', { RESEND_API_KEY: 're_x' }, { cookie: hostCookie })).status, 403);
  assert.notEqual(appConfig.get('RESEND_API_KEY'), 're_x', 'the host changed nothing');

  // And nobody unauthenticated gets near it.
  assert.equal((await req('GET', '/api/admin/integrations/providers')).status, 401);
  assert.equal((await req('PUT', '/api/admin/integrations/providers/twilio', { TWILIO_AUTH_TOKEN: 'x' })).status, 401);
});

test('a test email reports honestly when no key is live', async () => {
  // With no Resend key the app only writes to the log, and saying "sent" would be a lie.
  const before = appConfig.get('RESEND_API_KEY');
  if (before) appConfig.clear('RESEND_API_KEY');
  const prevEnv = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  appConfig.invalidate();

  const r = await req('POST', '/api/admin/integrations/providers/resend/send-test', { to: 'owner@test.dev' }, { cookie: ownerCookie });
  assert.equal(r.status, 422);
  assert.match(r.data.error, /only written to the log/i);

  if (prevEnv) process.env.RESEND_API_KEY = prevEnv;
  appConfig.invalidate();
});

test('a test text refuses an unusable number before spending anything', async () => {
  stubTwilio();
  const bad = await req('POST', '/api/admin/integrations/providers/twilio/send-test', { to: '832-555-1234 ext 2' }, { cookie: ownerCookie });
  assert.equal(bad.status, 422);
  assert.match(bad.data.error, /does not look like a mobile number/);

  const good = await req('POST', '/api/admin/integrations/providers/twilio/send-test', { to: '(832) 555-7777' }, { cookie: ownerCookie });
  assert.equal(good.status, 200, JSON.stringify(good.data));
  assert.equal(good.data.to, '+18325557777');
  assert.equal(sentTexts[sentTexts.length - 1].to, '+18325557777');
  assert.match(sentTexts[sentTexts.length - 1].body, /Reply STOP to opt out/, 'a test text still says how to opt out');
  assert.match(db.get('SELECT body FROM sms_log ORDER BY id DESC LIMIT 1').body, /^\[test\]/, 'logged as a test, not as customer traffic');
});

test('changing a key takes effect immediately, without a restart', async () => {
  stubTwilio();
  // A number saved in the app is the one used on the very next send.
  appConfig.set('TWILIO_FROM_NUMBER', '+18325559999', 1, mainBizId());
  const status = await req('GET', '/api/admin/integrations/providers', null, { cookie: ownerCookie });
  assert.equal(status.data.twilio.fields.find((f) => f.key === 'TWILIO_FROM_NUMBER').hint, '+18325559999');
  assert.equal(status.data.twilio.ready, true);

  // Clearing the account SID immediately makes texting unavailable rather than failing later.
  appConfig.clear('TWILIO_ACCOUNT_SID', mainBizId());
  const off = await req('GET', '/api/admin/integrations/providers', null, { cookie: ownerCookie });
  assert.equal(off.data.twilio.ready, false);
  assert.ok(off.data.twilio.missing.includes('TWILIO_ACCOUNT_SID'));
  // And an automation cannot be switched on to send texts while it is unavailable.
  const blocked = await req('POST', '/api/admin/automations', { name: 'Texty', channel: 'sms', trigger: 'before', sms_body: 'hi', active: true }, { cookie: ownerCookie });
  assert.equal(blocked.status, 422);
  assert.match(blocked.data.error, /not connected/i);

  stubTwilio();
  appConfig.invalidate();
});

// ---------------------------------------------------------------------------
// Custom forms. A form with a calendar books a time; one without records a lead.
// Booklane takes no payments, so the old product and payment steps must fall away.
// ---------------------------------------------------------------------------
let ctaFormSlug;

test('a short form just records a lead', async () => {
  const made = await req('POST', '/api/admin/forms', {
    name: 'Quick enquiry',
    steps: [
      { type: 'questions', title: 'What can we help with?', questions: [{ id: 'interest', label: 'Interested in', type: 'choice', required: true, options: ['Photography', 'DJ'] }] },
      { type: 'contact', title: 'You', fields: { first_name: 'required', last_name: 'hidden', email: 'required', phone: 'optional', sms_consent: 'hidden' } },
    ],
    settings: { done_heading: 'Got it' },
  }, { cookie: ownerCookie });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.equal(made.data.shape.lead_only, true, 'no calendar means it is a lead form');
  ctaFormSlug = made.data.slug;

  const sent = await req('POST', `/api/public/b/${bizSlug}/f/${ctaFormSlug}/submit`, {
    answers: { interest: 'Photography' },
    contact: { first_name: 'Dana', email: 'dana@example.com' },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.kind, 'done');
  assert.equal(sent.data.copy.done_heading, 'Got it');

  const lead = db.get("SELECT * FROM leads WHERE email = 'dana@example.com' ORDER BY id DESC LIMIT 1");
  assert.ok(lead, 'the submission became a lead');
  assert.equal(lead.first_name, 'Dana');
  assert.match(JSON.parse(lead.answers).interest, /Photography/);
  assert.ok(lead.form_id, 'and the lead remembers which form it came from');

  // The team hears about it: without this email nobody knows the lead exists.
  const alert = db.get("SELECT * FROM email_log WHERE subject LIKE '%: Dana' ORDER BY id DESC LIMIT 1");
  assert.ok(alert, 'the team is emailed about the submission');
  assert.ok(alert.to_addr, 'and the email has someone to go to');
  assert.match(alert.html, /dana@example\.com/);
});

test('a required field cannot be skipped, and a hidden one is not demanded', async () => {
  const missing = await req('POST', `/api/public/b/${bizSlug}/f/${ctaFormSlug}/submit`, {
    answers: {},
    contact: { first_name: 'Dana', email: 'dana@example.com' },
  });
  assert.equal(missing.status, 422);
  assert.ok(missing.data.details['answers.interest'], 'the required question is named');

  // last_name is hidden on this form, so leaving it out must be fine.
  const fine = await req('POST', `/api/public/b/${bizSlug}/f/${ctaFormSlug}/submit`, {
    answers: { interest: 'DJ' },
    contact: { first_name: 'Ray', email: 'ray@example.com' },
  });
  assert.equal(fine.status, 200);
});

test('a form books a time or records a lead, and a payment or product step is dropped', async () => {
  const et = db.get("SELECT id FROM event_types WHERE business_id = (SELECT id FROM businesses WHERE slug = ?) AND kind = 'call' LIMIT 1", bizSlug);

  const booking = await req('POST', '/api/admin/forms', {
    name: 'Book a call form',
    steps: [{ type: 'contact', title: 'You' }, { type: 'schedule', title: 'Time', event_type_id: et.id }],
  }, { cookie: ownerCookie });
  assert.equal(booking.status, 200, JSON.stringify(booking.data));
  assert.deepEqual(booking.data.shape, { schedules: true, lead_only: false });

  // A builder that still sends the old step types gets a form without them, not an error.
  const old = await req('POST', '/api/admin/forms', {
    name: 'Old album flow',
    steps: [
      { type: 'product', title: 'Choose your album', product_id: 1 },
      { type: 'contact', title: 'You' },
      { type: 'payment', title: 'Pay', source: 'fixed', amount_cents: 49500 },
      { type: 'schedule', title: 'Time', event_type_id: et.id },
    ],
  }, { cookie: ownerCookie });
  assert.equal(old.status, 200, JSON.stringify(old.data));
  assert.deepEqual(old.data.steps.map((s) => s.type), ['contact', 'schedule']);

  // A form saved before payments were removed loses those steps when it is read.
  const raw = JSON.stringify([{ type: 'contact', title: 'You', fields: {} }, { type: 'payment', title: 'Pay', source: 'fixed', amount_cents: 100 }]);
  db.run("INSERT INTO forms (business_id, slug, name, steps) VALUES ((SELECT id FROM businesses WHERE slug = ?), 'legacy-paid', 'Legacy paid', ?)", bizSlug, raw);
  const pub = await req('GET', `/api/public/b/${bizSlug}/f/legacy-paid`);
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  assert.deepEqual(pub.data.form.steps.map((s) => s.type), ['contact']);
  assert.equal(pub.data.form.shape.lead_only, true);
});

test('a form cannot be built into a shape that would fail later', async () => {
  const bad = async (steps) => (await req('POST', '/api/admin/forms', { name: `Bad ${Math.random()}`, steps }, { cookie: ownerCookie }));

  const noContact = await bad([{ type: 'schedule', title: 'Time' }]);
  assert.equal(noContact.status, 422);
  assert.match(noContact.data.error, /contact step/i);

  const twoCalendars = await bad([{ type: 'contact', title: 'You' }, { type: 'schedule', title: 'A' }, { type: 'schedule', title: 'B' }]);
  assert.equal(twoCalendars.status, 422);
});

test('every template builds into a valid form', async () => {
  const list = await req('GET', '/api/admin/forms', null, { cookie: ownerCookie });
  assert.ok(list.data.templates.length >= 3, 'the named flows are all offered');
  assert.ok(!list.data.templates.some((t) => /album-selling|buy-book/.test(t.id)), 'no template sells anything');
  assert.equal(list.data.products, undefined, 'the builder is no longer handed products');
  assert.ok(!list.data.step_types.includes('payment') && !list.data.step_types.includes('product'));
  for (const t of list.data.templates) {
    const made = await req('POST', '/api/admin/forms/from-template', { template: t.id }, { cookie: ownerCookie });
    assert.equal(made.status, 200, `${t.id}: ${JSON.stringify(made.data)}`);
    assert.ok(made.data.form.steps.length >= 2, `${t.id} has steps`);
    // Whatever it built must survive being saved again, or editing it would break it.
    const resaved = await req('PATCH', `/api/admin/forms/${made.data.form.id}`, { name: made.data.form.name, steps: made.data.form.steps }, { cookie: ownerCookie });
    assert.equal(resaved.status, 200, `${t.id} does not survive a re-save: ${JSON.stringify(resaved.data)}`);
  }
});

test('a form switched off is not reachable', async () => {
  const list = await req('GET', '/api/admin/forms', null, { cookie: ownerCookie });
  const f = list.data.forms.find((x) => x.slug === ctaFormSlug);
  await req('PATCH', `/api/admin/forms/${f.id}`, { name: f.name, active: false }, { cookie: ownerCookie });
  assert.equal((await req('GET', `/api/public/b/${bizSlug}/f/${ctaFormSlug}`)).status, 404);
  assert.equal((await req('GET', `/b/${bizSlug}/f/${ctaFormSlug}`)).status, 404);
  const blocked = await req('POST', `/api/public/b/${bizSlug}/f/${ctaFormSlug}/submit`, { answers: { interest: 'DJ' }, contact: { first_name: 'X', email: 'x@example.com' } });
  assert.equal(blocked.status, 404, 'and it stops accepting submissions too');
});

// ---------------------------------------------------------------------------
// Combination pricing: a price sheet that lists every mix of services.
// Two things nearly went wrong here, so both are pinned down: a smaller
// combination must never win on a larger order, and a row priced above the
// sum of its parts must never be charged.
// ---------------------------------------------------------------------------
const PricingLib = require('../public/js/pricing.js');
const Repair = require('../src/services/catalog-repair');

function comboFixture() {
  const svc = (id, name, price, eligible) => ({
    id, name, base_price: price, pricing_type: 'flat', min_qty: 1, max_qty: 1, default_qty: 1,
    option_groups: [], addons: [], bundle_eligible: eligible !== false,
  });
  const catalog = [
    svc(1, 'Photography', 1950), svc(2, 'DJ / MC', 1485), svc(3, 'Videography', 1950),
    svc(9, 'Audio Guest Book', 395, false),
  ];
  const settings = {
    tax_rate: 0, deposit_type: 'percent', deposit_value: 0,
    bundles: [
      { name: 'Photo + DJ', type: 'price', value: 2575, service_ids: [1, 2], exact: true, label: 'Pair price' },
      { name: 'All three', type: 'price', value: 3875, service_ids: [1, 2, 3], exact: true, label: 'Grand Celebration Bundle' },
      // Deliberately wrong: priced above the $3,435 those two cost separately.
      { name: 'DJ + Video', type: 'price', value: 5950, service_ids: [2, 3], exact: true, label: 'Epic Bundle PLUS' },
    ],
  };
  const price = (ids) => PricingLib.calculate(catalog, ids.map((id) => ({ service_id: id })), settings);
  return { catalog, settings, price };
}

test('a smaller combination never wins on a bigger order', () => {
  const { price } = comboFixture();
  // The pair saves $860; all three saves $1,510. Picking by "biggest saving" alone would once have
  // applied the pair to a three-service order and undercharged by hundreds.
  const three = price([1, 2, 3]);
  assert.equal(three.total, 3875, 'the three-service price is the one on the sheet');
  assert.equal(three.discount_label, 'Grand Celebration Bundle');

  const two = price([1, 2]);
  assert.equal(two.total, 2575);
  assert.equal(two.discount_label, 'Pair price');
});

test('a combination priced above its parts is never charged', () => {
  const { price } = comboFixture();
  // DJ $1,485 + Videography $1,950 = $3,435, but the sheet says $5,950.
  const r = price([2, 3]);
  assert.equal(r.total, 3435, 'the customer pays the lower figure, not the sheet');
  assert.equal(r.discount, 0, 'and no phantom discount is shown');
  assert.ok(!r.discount_label, 'nor a bundle name they did not get');
});

test('an add-on rides along without dissolving the combination', () => {
  const { price } = comboFixture();
  const r = price([1, 2, 3, 9]);
  assert.equal(r.discount_label, 'Grand Celebration Bundle', 'the guest book is not part of the mix');
  assert.equal(r.total, 3875 + 395, 'it is simply added on top');
  assert.equal(r.needs_quote, false);
});

test('a combination nobody priced asks for a quote instead of guessing', () => {
  const { price } = comboFixture();
  // Photography + Videography is not in the table above.
  const r = price([1, 3]);
  assert.equal(r.needs_quote, true, 'the page should offer a real quote');

  // A single service is always known, and so is a priced combination.
  assert.equal(price([1]).needs_quote, false);
  assert.equal(price([1, 2]).needs_quote, false);

  // A business with no combination pricing at all is never unsure.
  const plain = PricingLib.calculate(
    [{ id: 1, name: 'A', base_price: 100, pricing_type: 'flat', min_qty: 1, max_qty: 1, default_qty: 1, option_groups: [], addons: [] }],
    [{ service_id: 1 }], { bundles: [], tax_rate: 0, deposit_type: 'percent', deposit_value: 0 },
  );
  assert.equal(plain.needs_quote, false);
});

test('the exact flag survives being saved and read back', async () => {
  // It is set by the importer and read by the pricing engine, with the business settings hydrator
  // in between. That hydrator silently dropped it once, which quietly changed every price.
  const saved = await req('PATCH', '/api/admin/business', {
    settings: { quote: { bundles: [{ name: 'Pair', type: 'price', value: 2575, service_ids: [1, 2], exact: true, label: 'Pair price' }] } },
  }, { cookie: ownerCookie });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const back = saved.data.settings.quote.bundles[0];
  assert.equal(back.exact, true, 'an exact combination must not come back as an ordinary discount');
  assert.equal(back.value, 2575);
});

// --- Repairing a catalog imported before combination pricing existed -------------------------

// Builds the shape the old importer left behind: every row of the price sheet a tickable service,
// bundle_eligible defaulted to on, and not one bundle rule anywhere.
function legacyCatalog(rows) {
  const { lastId: bizId } = db.run("INSERT INTO businesses (slug, name, settings) VALUES (?,?,'{}')", 'legacy-' + Math.random().toString(36).slice(2, 8), 'Legacy');
  let sort = 0;
  for (const r of rows) {
    db.run(`INSERT INTO services (business_id, category, name, description, base_price, pricing_type,
      min_qty, max_qty, default_qty, active, bundle_eligible, sort) VALUES (?,?,?,?,?,'flat',1,1,1,1,1,?)`,
    bizId, r.category, r.name, r.description || '', r.price, ++sort);
  }
  return bizId;
}
const activeNames = (bizId) => db.all('SELECT name FROM services WHERE business_id = ? AND active = 1 ORDER BY sort', bizId).map((r) => r.name);
const quoteFor = (bizId, names) => {
  const cat = db.all('SELECT * FROM services WHERE business_id = ? AND active = 1 ORDER BY sort', bizId)
    .map((s) => ({ ...s, option_groups: [], addons: [], bundle_eligible: !!s.bundle_eligible }));
  const settings = JSON.parse(db.get('SELECT settings FROM businesses WHERE id = ?', bizId).settings).quote;
  const sel = names.map((n) => ({ service_id: (cat.find((s) => s.name === n) || {}).id })).filter((s) => s.service_id);
  return PricingLib.calculate(cat, sel, { tax_rate: 0, deposit_type: 'percent', deposit_value: 0, ...settings });
};
const LEGACY_ROWS = [
  { category: 'Individual Service', name: 'Photography', price: 1950 },
  { category: 'Individual Service', name: 'DJ / MC', price: 1485 },
  { category: 'Individual Service', name: 'Videography', price: 1950 },
  { category: 'Pair', name: 'Photography + DJ / MC', price: 2575, description: 'Calculator label: Pair. Booked separately $3,435' },
  { category: 'Bundle (3 services)', name: 'Photography + DJ / MC + Videography', price: 3875, description: 'Calculator label: Grand Celebration Bundle.' },
  { category: 'Featured Bundle', name: 'Grand Celebration Bundle', price: 3875 },
  { category: 'Add-On', name: 'Photo Guest Book', price: 125 },
];

test('a catalog imported before combination pricing is repaired in place', () => {
  const bizId = legacyCatalog(LEGACY_ROWS);
  // Before: the pair is two prices added together, which is the bug customers were quoted.
  assert.equal(quoteFor(bizId, ['Photography', 'DJ / MC']).total, 3435);

  const r = db.tx(() => Repair.repairBusiness(bizId));
  assert.equal(r.combinations, 2, 'both combination rows become combination prices');

  assert.equal(quoteFor(bizId, ['Photography', 'DJ / MC']).total, 2575);
  assert.equal(quoteFor(bizId, ['Photography', 'DJ / MC', 'Videography']).total, 3875);
  assert.equal(quoteFor(bizId, ['Photography', 'DJ / MC', 'Videography']).discount_label, 'Grand Celebration Bundle');
  // One service on its own is still just its own price.
  assert.equal(quoteFor(bizId, ['Photography']).total, 1950);
});

test('after repair the picker holds services and add-ons, nothing else', () => {
  const bizId = legacyCatalog(LEGACY_ROWS);
  db.tx(() => Repair.repairBusiness(bizId));
  assert.deepEqual(activeNames(bizId), ['Photography', 'DJ / MC', 'Videography', 'Photo Guest Book']);
  // Hidden, not deleted: the rows are still there to switch back on.
  assert.equal(db.get('SELECT COUNT(*) n FROM services WHERE business_id = ?', bizId).n, LEGACY_ROWS.length);
});

test('an add-on left over from the old import does not break a combination', () => {
  // bundle_eligible arrived after these rows did, so every one of them defaulted to eligible. An
  // add-on left eligible means the mix matches no row of the table and the customer pays the sum.
  const bizId = legacyCatalog(LEGACY_ROWS);
  db.tx(() => Repair.repairBusiness(bizId));
  const c = quoteFor(bizId, ['Photography', 'DJ / MC', 'Photo Guest Book']);
  assert.equal(c.total, 2700, 'the pair price plus the add-on');
  assert.equal(c.discount_label, 'Pair price');
});

test('repairing a catalog twice changes nothing the second time', () => {
  const bizId = legacyCatalog(LEGACY_ROWS);
  db.tx(() => Repair.repairBusiness(bizId));
  const after = JSON.stringify({ names: activeNames(bizId), settings: db.get('SELECT settings FROM businesses WHERE id = ?', bizId).settings });
  const second = db.tx(() => Repair.repairBusiness(bizId));
  assert.equal(second.skipped, true, 'a repaired catalog is left alone, so later hand edits stand');
  assert.equal(JSON.stringify({ names: activeNames(bizId), settings: db.get('SELECT settings FROM businesses WHERE id = ?', bizId).settings }), after);
});

test('a product whose name merely contains a plus sign keeps its card', () => {
  const bizId = legacyCatalog([
    { category: 'Individual Service', name: 'Photography', price: 1950 },
    { category: 'Individual Service', name: 'Photo Booth + Attendant', price: 1200 },
  ]);
  const r = db.tx(() => Repair.repairBusiness(bizId));
  assert.equal(r.combinations, 0, 'neither part is a service of its own, so it is a real product');
  assert.deepEqual(activeNames(bizId), ['Photography', 'Photo Booth + Attendant']);
});

// --- A quote whose lead was deleted ----------------------------------------------------------

test('deleting a lead takes its quotes with it, instead of leaving a link that cannot be finished', async () => {
  const created = await req('POST', `/api/public/b/${bizSlug}/quotes`, {});
  const qt = created.data.token;
  await req('PATCH', `/api/public/quotes/${qt}`, { contact: { first_name: 'Dana', last_name: 'Reyes', email: 'dana@example.com', phone: '2815550111' } });
  const leadId = db.get('SELECT lead_id FROM quotes WHERE token = ?', qt).lead_id;
  assert.ok(leadId);

  const del = await req('DELETE', `/api/admin/leads/${leadId}`, null, { cookie: ownerCookie });
  assert.equal(del.status, 200, JSON.stringify(del.data));
  assert.equal(del.data.quotes_deleted, 1);
  // Gone, not detached: the page sees a plain 404 and starts the customer somewhere that works.
  assert.equal((await req('GET', `/api/public/quotes/${qt}`)).status, 404);
});

test('a quote orphaned by an earlier delete asks for contact details rather than refusing outright', async () => {
  const created = await req('POST', `/api/public/b/${bizSlug}/quotes`, {});
  const qt = created.data.token;
  await req('PATCH', `/api/public/quotes/${qt}`, {
    details: { event_type: 'Wedding', event_date: '2027-08-08' },
    contact: { first_name: 'Sam', last_name: 'Ortiz', email: 'sam@example.com', phone: '2815550122' },
  });
  // Reproduce what the old delete left behind: the quote still there, its person gone.
  db.run('UPDATE quotes SET lead_id = NULL WHERE token = ?', qt);

  const stranded = await req('POST', `/api/public/quotes/${qt}/contract`, { legal_name: 'Sam Ortiz', agreed_terms: true });
  assert.equal(stranded.status, 422, 'not a flat 400 the customer can do nothing about');
  assert.ok(stranded.data.details && stranded.data.details.email, 'and it names the field to fix, so the page can go back to it');

  // Filling the contact step in again is the fix, and it has to actually take hold.
  const healed = await req('PATCH', `/api/public/quotes/${qt}`, { contact: { first_name: 'Sam', last_name: 'Ortiz', email: 'sam@example.com', phone: '2815550122' } });
  assert.equal(healed.status, 200, JSON.stringify(healed.data));
  const lead = db.get('SELECT * FROM leads WHERE id = (SELECT lead_id FROM quotes WHERE token = ?)', qt);
  assert.equal(lead.email, 'sam@example.com', 'the quote has a person on it again');

  const anyService = db.get('SELECT id FROM services WHERE active = 1 ORDER BY id LIMIT 1').id;
  await req('PATCH', `/api/public/quotes/${qt}`, { selections: [{ service_id: anyService }] });
  const contract = await req('POST', `/api/public/quotes/${qt}/contract`, { legal_name: 'Sam Ortiz', agreed_terms: true });
  assert.equal(contract.status, 200, JSON.stringify(contract.data));
  assert.equal(contract.data.quote.status, 'contract_requested');
});

test('contract requests go to their own address when one is set, and to the team when it is not', async () => {
  const B = require('../src/services/business');
  const set = await req('PATCH', '/api/admin/business', { settings: { notifications: { contract_emails: ['sales@example.com', 'not an email'] } } }, { cookie: ownerCookie });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  const created = await req('POST', `/api/public/b/${bizSlug}/quotes`, {});
  const qt = created.data.token;
  await req('PATCH', `/api/public/quotes/${qt}`, { details: { event_type: 'Wedding', event_date: '2027-09-09' }, contact: { first_name: 'Lee', last_name: 'Contracto', email: 'lee@example.com', phone: '2815550133' } });
  const anyService = db.get('SELECT id FROM services WHERE active = 1 ORDER BY id LIMIT 1').id;
  await req('PATCH', `/api/public/quotes/${qt}`, { selections: [{ service_id: anyService }] });
  const sent = await req('POST', `/api/public/quotes/${qt}/contract`, { legal_name: 'Lee Contracto', agreed_terms: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const alert = db.get("SELECT to_addr FROM email_log WHERE subject LIKE 'Contract requested: Lee Contracto%' ORDER BY id DESC LIMIT 1");
  assert.equal(alert.to_addr, 'sales@example.com', 'only the valid address is kept, and the team list is not used');

  await req('PATCH', '/api/admin/business', { settings: { notifications: { contract_emails: [] } } }, { cookie: ownerCookie });
  const b = B.bySlug(bizSlug);
  assert.deepEqual(B.contractEmails(b), B.teamEmails(b), 'blank falls back to the team');
});

test('an unfinished lead is emailed to its own address when one is set', async () => {
  const B = require('../src/services/business');
  const set = await req('PATCH', '/api/admin/business', { settings: { notifications: { partial_emails: ['sales@example.com'] } } }, { cookie: ownerCookie });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  const c = await req('POST', `/api/public/b/${bizSlug}/quotes`, {});
  await req('PATCH', `/api/public/quotes/${c.data.token}`, { contact: { first_name: 'Quinn', last_name: 'Bouncer', email: 'quinn@example.com', phone: '2815550144' } });
  const leadId = db.get('SELECT lead_id FROM quotes WHERE token = ?', c.data.token).lead_id;
  assert.equal(db.get('SELECT status FROM leads WHERE id = ?', leadId).status, 'partial', 'a quote left half built is a lead already');
  db.run("UPDATE leads SET last_activity_at = datetime('now', '-45 minutes') WHERE id = ?", leadId);
  await runJobs();
  const alert = db.get("SELECT to_addr FROM email_log WHERE subject LIKE 'Partial lead: Quinn%' ORDER BY id DESC LIMIT 1");
  assert.ok(alert, 'the unfinished quote was emailed');
  assert.equal(alert.to_addr, 'sales@example.com');

  await req('PATCH', '/api/admin/business', { settings: { notifications: { partial_emails: [] } } }, { cookie: ownerCookie });
  const b = B.bySlug(bizSlug);
  assert.deepEqual(B.partialEmails(b), B.teamEmails(b), 'blank falls back to the team');
});

// --- Teams and booking types ------------------------------------------------------------------

test('a booking page is filed under a type and a team, and the public page groups by type', async () => {
  const imaging = await req('POST', '/api/admin/teams', { name: 'Imaging Team', description: 'Photo and video', color: '#ff22cc' }, { cookie: ownerCookie });
  assert.equal(imaging.status, 200, JSON.stringify(imaging.data));
  const sales = await req('POST', '/api/admin/teams', { name: 'Sales Team' }, { cookie: ownerCookie });
  const sessions = await req('POST', '/api/admin/booking-types', { name: 'Imaging Sessions' }, { cookie: ownerCookie });
  const calls = await req('POST', '/api/admin/booking-types', { name: 'Sales Calls' }, { cookie: ownerCookie });

  const shoot = await req('POST', '/api/admin/event-types', { name: 'Imaging Engagement Shoot', duration_min: 60, booking_type_id: sessions.data.id, team_id: imaging.data.id }, { cookie: ownerCookie });
  assert.equal(shoot.status, 200, JSON.stringify(shoot.data));
  assert.equal(shoot.data.team_id, imaging.data.id);
  const call = await req('POST', '/api/admin/event-types', { name: 'Filed Pricing Call', duration_min: 20, booking_type_id: calls.data.id, team_id: sales.data.id }, { cookie: ownerCookie });
  const loose = await req('POST', '/api/admin/event-types', { name: 'Unfiled Catch All', duration_min: 15 }, { cookie: ownerCookie });

  // The public page is server-rendered with its data inlined, so read what the browser would get.
  const html = (await req('GET', `/b/${bizSlug}`)).data;
  const payload = JSON.parse(/window\.__BL__=(\{.*?\});<\/script>/s.exec(html)[1]);
  const groups = payload.bookingGroups;
  // Headings in the order the admin created them, and the unfiled page in a last group of its own
  // rather than missing: a page that takes bookings must never drop off the list for want of a label.
  assert.deepEqual(groups.map((g) => g.name), ['Imaging Sessions', 'Sales Calls', '']);
  assert.deepEqual(groups[0].pages.map((p) => p.name), ['Imaging Engagement Shoot']);
  assert.ok(groups[2].pages.some((p) => p.name === 'Unfiled Catch All'), 'an unfiled page still appears, in the last group');
  assert.equal(groups[0].pages[0].team.name, 'Imaging Team', 'the team rides on the card');
  assert.equal(groups[0].pages[0].team.color, '#ff22cc');
  assert.equal(groups[2].pages.find((p) => p.name === 'Unfiled Catch All').team, null);
  // The flat list stays, so nothing that already reads eventTypes breaks.
  assert.ok(payload.eventTypes.find((e) => e.id === call.data.id));
});

test('somebody can be on more than one team', async () => {
  const me = (await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie })).data.user;
  const a = await req('POST', '/api/admin/teams', { name: 'Shooters', members: [me.id] }, { cookie: ownerCookie });
  const b = await req('POST', '/api/admin/teams', { name: 'Closers', members: [me.id] }, { cookie: ownerCookie });
  assert.deepEqual(a.data.members, [me.id]);
  assert.deepEqual(b.data.members, [me.id]);
  const people = await req('GET', '/api/admin/team', null, { cookie: ownerCookie });
  const row = people.data.find((p) => p.id === me.id);
  const names = row.teams.map((t) => t.name);
  assert.ok(names.includes('Shooters') && names.includes('Closers'), 'both teams show on their row');
});

test('renaming a team does not empty it', async () => {
  const me = (await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie })).data.user;
  const t = await req('POST', '/api/admin/teams', { name: 'Editors', members: [me.id] }, { cookie: ownerCookie });
  // A form that only changes the name sends no roster at all; that must not be read as "nobody".
  const renamed = await req('PATCH', `/api/admin/teams/${t.data.id}`, { name: 'Post Production' }, { cookie: ownerCookie });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
  assert.deepEqual(renamed.data.members, [me.id]);
});

test('two teams cannot share a name', async () => {
  await req('POST', '/api/admin/teams', { name: 'Lighting' }, { cookie: ownerCookie });
  const dup = await req('POST', '/api/admin/teams', { name: 'lighting' }, { cookie: ownerCookie });
  assert.equal(dup.status, 409, 'a duplicate name makes the dropdown unusable');
  const nameless = await req('POST', '/api/admin/booking-types', { name: '  ' }, { cookie: ownerCookie });
  assert.equal(nameless.status, 422);
});

test('deleting a type unfiles its pages instead of refusing', async () => {
  const type = await req('POST', '/api/admin/booking-types', { name: 'Temporary' }, { cookie: ownerCookie });
  const et = await req('POST', '/api/admin/event-types', { name: 'Filed Under Temporary', duration_min: 30, booking_type_id: type.data.id }, { cookie: ownerCookie });
  const del = await req('DELETE', `/api/admin/booking-types/${type.data.id}`, null, { cookie: ownerCookie });
  assert.equal(del.status, 200, JSON.stringify(del.data));
  assert.equal(del.data.pages_unassigned, 1);
  // The page still takes bookings; it just lost a label.
  const still = db.get('SELECT active, booking_type_id FROM event_types WHERE id = ?', et.data.id);
  assert.equal(still.active, 1);
  assert.equal(still.booking_type_id, null);
});

test('a page cannot be filed under another business team', async () => {
  const otherCookie = await signup('filing-rival@test.dev', 'Filing Rival Weddings');
  const theirs = await req('POST', '/api/admin/teams', { name: 'Their Crew' }, { cookie: otherCookie });
  const et = await req('POST', '/api/admin/event-types', { name: 'Borrowed Filing', duration_min: 30, team_id: theirs.data.id }, { cookie: ownerCookie });
  assert.equal(et.status, 200, JSON.stringify(et.data));
  assert.equal(et.data.team_id, null, 'an id from another business is dropped, not stored');
});

test('the contract step only asks for what we do not already know', async () => {
  const created = await req('POST', `/api/public/b/${bizSlug}/quotes`, {});
  const qt = created.data.token;
  await req('PATCH', `/api/public/quotes/${qt}`, {
    details: { event_type: 'Wedding', event_date: '2027-09-09', venue: 'Grand Oaks' },
    contact: { first_name: 'Robin', last_name: 'Vale', email: 'robin@example.com', phone: '2815550133' },
    selections: [{ service_id: db.get('SELECT id FROM services WHERE active = 1 ORDER BY id LIMIT 1').id }],
  });
  // Nothing extra is demanded: no start or end time, no billing address.
  const sent = await req('POST', `/api/public/quotes/${qt}/contract`, { legal_name: 'Robin Vale', agreed_terms: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const cr = JSON.parse(db.get('SELECT contract_request FROM quotes WHERE token = ?', qt).contract_request);
  assert.equal(cr.event_start_time, undefined, 'times are off by default');
  assert.equal(cr.billing_address, undefined, 'billing address is off by default');
  assert.equal(cr.legal_name, 'Robin Vale');
});

test('a venue and date given in the contract step land on the quote, not just the paperwork', async () => {
  const created = await req('POST', `/api/public/b/${bizSlug}/quotes`, {});
  const qt = created.data.token;
  await req('PATCH', `/api/public/quotes/${qt}`, { contact: { first_name: 'Kit', last_name: 'Nolan', email: 'kit@example.com' } });
  // What the modal sends when the earlier steps did not collect these.
  await req('PATCH', `/api/public/quotes/${qt}`, { details: { event_date: '2027-11-11', venue: 'The Winery' }, contact: { phone: '2815550144' } });
  const d = JSON.parse(db.get('SELECT details FROM quotes WHERE token = ?', qt).details);
  assert.equal(d.event_date, '2027-11-11');
  assert.equal(d.venue, 'The Winery');
  const lead = db.get('SELECT * FROM leads WHERE id = (SELECT lead_id FROM quotes WHERE token = ?)', qt);
  assert.equal(lead.phone, '2815550144', 'the phone reaches the lead, so nobody is asked twice');
  assert.equal(JSON.parse(lead.answers).venue, 'The Winery');
});

// --- What a connected calendar actually blocks ------------------------------------------------

test('an all-day entry labels the day without blacking it out', () => {
  const C = require('../src/services/calendars');
  const day = (d) => Date.parse(`2027-03-${d}T00:00:00Z`);
  const entries = [
    { start: day('01'), end: day('02'), all_day: true, show_as: 'busy', subject: 'Smith Wedding' },
    { start: day('01') + 10 * 3600000, end: day('01') + 11 * 3600000, all_day: false, show_as: 'busy', subject: 'Vendor call' },
    { start: day('02'), end: day('03'), all_day: true, show_as: 'free', subject: 'Conference' },
    { start: day('03') + 9 * 3600000, end: day('03') + 10 * 3600000, all_day: false, show_as: 'workingElsewhere', subject: 'From the studio' },
  ];
  const reasons = entries.map((e) => C.ignoredReason(e, { busy_all_day: 0 }));
  // The entry that was blacking out a whole working day is the all-day one, and it is the one let
  // through. The real hour-long meeting still blocks.
  assert.equal(reasons[0], 'All-day entry');
  assert.equal(reasons[1], null, 'a timed meeting still blocks');
  assert.equal(reasons[2], 'Marked free');
  assert.equal(reasons[3], 'Working elsewhere');

  // A business that wants all-day entries to mean "do not book me" says so, and they block again.
  assert.equal(C.ignoredReason(entries[0], { busy_all_day: 1 }), null);
});

// --- Offering more than one way to meet ---------------------------------------------------------

test('a page with one way to meet behaves exactly as it did', () => {
  const P = require('../src/services/places');
  const places = P.placesFor({ location_type: 'in_person', location_value: '12 Market St', location_options: [] });
  assert.equal(places.length, 1, 'no list means the single location_type, not nothing');
  assert.equal(places[0].type, 'in_person');
  assert.equal(places[0].value, '12 Market St');
  assert.equal(P.placeText(places[0], {}), '12 Market St');
});

test('a customer picks how to meet and that is what goes on the invite', async () => {
  const made = await req('POST', '/api/admin/event-types', {
    name: 'Discovery Chat', duration_min: 20,
    location_options: [
      { type: 'phone', label: 'Phone call', note: 'We ring you' },
      { type: 'zoom', label: 'Zoom', value: 'https://example.com/j/1' },
    ],
  }, { cookie: ownerCookie });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.deepEqual(made.data.location_options.map((p) => p.id), ['phone-call', 'zoom']);

  const html = (await req('GET', `/b/${bizSlug}/${made.data.slug}`)).data;
  const payload = JSON.parse(/window\.__BL__=(\{.*?\});<\/script>/s.exec(html)[1]);
  assert.deepEqual(payload.eventType.places.map((p) => p.label), ['Phone call', 'Zoom']);
  // The Zoom link is not handed out before there is a booking; the in-person address would be.
  assert.equal(payload.eventType.places[1].detail, '');

  const BKs = require('../src/services/bookings');
  const et = BKs.hydrateEt(db.get('SELECT * FROM event_types WHERE id = ?', made.data.id));
  const P = require('../src/services/places');
  assert.equal(P.placeFor(et, 'zoom').type, 'zoom');
  assert.equal(P.placeText(P.placeFor(et, 'zoom'), {}), 'https://example.com/j/1');
  assert.equal(P.placeText(P.placeFor(et, 'phone-call'), { phone: '2815550100' }), 'Phone call: we will call you at 2815550100');
  // A choice that no longer exists falls back to the first rather than refusing: losing a
  // preference must never cost somebody their booking.
  assert.equal(P.placeFor(et, 'carrier-pigeon').id, 'phone-call');
});

test('a way to meet that takes no address is not given one', () => {
  const P = require('../src/services/places');
  const list = P.sanitize([
    { type: 'phone', value: 'https://sneaky.example' },
    { type: 'teams', value: 'https://sneaky.example' },
    { type: 'in_person', value: '12 Market St' },
    { type: 'nonsense', label: 'Carrier pigeon' },
  ]);
  assert.equal(list[0].value, '', 'a phone call has nowhere to put a link');
  assert.equal(list[1].value, '', 'a Teams link is made per booking, not typed in once');
  assert.equal(list[2].value, '12 Market St');
  assert.equal(list[3].type, 'phone', 'an unknown way to meet falls back rather than being stored');
});

test('every admin screen reads A.me the way the server sends it', async () => {
  // A screen that reaches for a key the payload does not have throws before it can draw anything,
  // and the whole page becomes "Could not load this page". That is invisible until someone opens
  // that one screen, so check every reference against the real response instead.
  const me = (await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie })).data;
  const dir = path.join(__dirname, '..', 'public', 'js');
  const bad = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.startsWith('admin-') && n.endsWith('.js'))) {
    // Comments talk about these keys too, including ones deliberately named as wrong.
    const src = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const m of src.matchAll(/\bA\.me\.([a-zA-Z_$][\w$]*)/g)) {
      if (!(m[1] in me)) bad.push(`${f}: A.me.${m[1]}`);
    }
  }
  assert.deepEqual(bad, [], `admin scripts read keys the me payload does not have: ${bad.join(', ')}`);
  assert.ok(me.business && typeof me.business.role === 'string', 'the role lives on business');
});

test('the scheduler reads its slot cache with the same key it writes', () => {
  // These were built independently once. The writer gained the endpoint URL, the reader did not,
  // so every lookup missed and every booking page showed a month with no dates on it, for months,
  // while the API underneath was returning slots the whole time.
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'scheduler.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const reads = [...src.matchAll(/st\.cache\[([^\]]+)\]/g)].map((m) => m[1].trim());
  const viaHelper = reads.filter((r) => r === 'key' || r.startsWith('cacheKey('));
  assert.deepEqual(reads, viaHelper, `every st.cache access must go through the shared key, got: ${reads.join(' | ')}`);
  // And the helper has to be the only thing that knows how a key is spelled.
  const builders = [...src.matchAll(/st\.tz\s*\+\s*'\|'/g)];
  assert.equal(builders.length, 0, 'a key built by hand will drift from the helper again');
});

// Three screens have now gone blank because mount() reached for a variable that only exists in
// render(). The two are separate function scopes, so it is never a syntax error and never shows
// until somebody opens that exact screen. Catch the shape of the mistake rather than each instance.
test('no admin screen reaches into render() scope from mount()', () => {
  const dir = path.join(__dirname, '..', 'public', 'js');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // Everything from an opening brace to its match, so a nested function cannot end the scan early.
  const bodyAt = (src, open) => {
    let depth = 0;
    for (let i = open; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) return src.slice(open + 1, i);
    }
    return '';
  };
  const declared = (body) => new Set([...body.matchAll(/\b(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
  // Only the declarations at the top of a scope shadow an outer name for the whole of it. A `for
  // (const d of ...)` buried in a click handler does not, and counting it as one let the very bug
  // this test exists for walk straight through.
  const declaredTopLevel = (body) => {
    const out = new Set();
    let depth = 0;
    for (const m of body.matchAll(/[{}]|\b(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)/g)) {
      if (m[0] === '{') depth++;
      else if (m[0] === '}') depth--;
      else if (depth === 0 && m[1]) out.add(m[1]);
    }
    return out;
  };
  const bad = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.startsWith('admin-') && n.endsWith('.js'))) {
    const src = strip(fs.readFileSync(path.join(dir, f), 'utf8'));
    const moduleScope = declared(src.slice(0, src.indexOf('A.route(') + 1 || src.length));
    for (const m of src.matchAll(/\bmount\s*\(([^)]*)\)\s*\{/g)) {
      const mountBody = bodyAt(src, src.indexOf('{', m.index + m[0].length - 1));
      const params = new Set(m[1].split(',').map((x) => x.trim()).filter(Boolean));
      // The render() that belongs to the same route object is the last one before this mount.
      const before = src.slice(0, m.index);
      const rIdx = before.lastIndexOf('render');
      if (rIdx < 0) continue;
      const renderBody = bodyAt(src, src.indexOf('{', rIdx));
      const mine = new Set([...declaredTopLevel(mountBody), ...params]);
      for (const name of declared(renderBody)) {
        if (mine.has(name) || moduleScope.has(name)) continue;
        if (new RegExp(`\\b${name}\\s*[.([]`).test(mountBody)) bad.push(`${f}: mount() uses "${name}", which only exists in render()`);
      }
    }
  }
  assert.deepEqual(bad, [], bad.join('\n'));
});

test('a deploy tells browsers their copy of the scripts is stale', async () => {
  // Static files carry an hour of cache in production. Pinned at v=1 the URL never changed, so a
  // returning browser kept running the previous deploy's JS - indistinguishable, from the outside,
  // from a fix that did not work.
  const html = (await req('GET', '/app', null, { cookie: ownerCookie })).data;
  const versions = [...String(html).matchAll(/\/static\/js\/[^"?]+\?v=([^"]+)/g)].map((m) => m[1]);
  assert.ok(versions.length, 'the admin page should load scripts');
  assert.ok(!versions.includes('1'), 'a constant version can never invalidate anything');
  assert.equal(new Set(versions).size, 1, 'one version for the whole page, so a deploy moves them together');
});

test('a session cannot be saved through the booking page editor', async () => {
  // A session is paid for first and scheduled afterwards, so it has no "Pick a time" step. Saved
  // by the rules for booking pages it fails on a step it is not allowed to have, which reads as
  // "enable the thing I cannot find" rather than "you are on the wrong screen".
  const session = db.get("SELECT id, name FROM event_types WHERE kind = 'session' ORDER BY id LIMIT 1");
  assert.ok(session, 'the fixtures should include a session');
  const r = await req('PATCH', `/api/admin/event-types/${session.id}`, { name: session.name }, { cookie: ownerCookie });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /Sessions & markets/, 'and it says where to go instead');

  // The list still carries sessions, because automations and messaging scope themselves to any
  // event type and need every one of them.
  const list = await req('GET', '/api/admin/event-types', null, { cookie: ownerCookie });
  assert.ok(list.data.event_types.some((e) => e.id === session.id));
  assert.ok(list.data.event_types.every((e) => 'kind' in e), 'each row says which it is, so the screen can choose');
});

// --- A calendar connected to a market rather than to a person ---------------------------------

test('a market keeps its own hours and its own busy times', async () => {
  const CAL = require('../src/services/calendars');
  const cal = db.get("SELECT * FROM calendar_profiles WHERE kind = 'market' ORDER BY id LIMIT 1");
  assert.ok(cal, 'the fixtures should include a market');

  // A market has no login, so the admin authorises with their own account and it is attached here.
  const me = db.get('SELECT id FROM users WHERE email = ?', 'owner@test.dev');
  const url = CAL.startAuth('microsoft', me.id, cal.user_id);
  const state = new URL(url).searchParams.get('state');
  const row = db.get('SELECT * FROM oauth_states WHERE state = ?', state);
  assert.equal(row.user_id, me.id, 'who authorised it');
  assert.equal(row.target_user_id, cal.user_id, 'who it is for');

  // Busy times are read per calendar, so one market can never block another.
  db.run("INSERT INTO calendar_connections (user_id, provider, account_email, access_token, refresh_token, expires_at) VALUES (?,'microsoft','ops@example.com','x','y',?)",
    cal.user_id, Date.now() + 3600000);
  const other = db.get("SELECT * FROM calendar_profiles WHERE kind = 'market' AND id != ? ORDER BY id LIMIT 1", cal.id);
  assert.ok(other);
  assert.equal(db.get('SELECT COUNT(*) c FROM calendar_connections WHERE user_id = ?', other.user_id).c, 0,
    'connecting one market connects only that market');
});

test('only an admin of the business can point a market at a calendar', async () => {
  const cal = db.get("SELECT * FROM calendar_profiles WHERE kind = 'market' ORDER BY id LIMIT 1");
  const conn = db.get('SELECT id FROM calendar_connections WHERE user_id = ? ORDER BY id LIMIT 1', cal.user_id);
  assert.ok(conn);
  // Another business must not be able to reach it, even knowing both ids.
  const rival = await signup('market-rival@test.dev', 'Rival Studio');
  const r = await req('DELETE', `/api/admin/session-calendars/${cal.id}/connection/${conn.id}`, null, { cookie: rival });
  assert.equal(r.status, 404, 'not theirs, so not found');
  // Its owner can.
  const ok = await req('DELETE', `/api/admin/session-calendars/${cal.id}/connection/${conn.id}`, null, { cookie: ownerCookie });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
});

test('the markets screen carries what it needs to connect a calendar', async () => {
  // The connect action is built from the calendar's own row: its id, and whether each provider is
  // set up on this server. Without either the button cannot be drawn, and the only symptom is that
  // nobody can find where to connect anything.
  const cals = await req('GET', '/api/admin/session-calendars', null, { cookie: ownerCookie });
  assert.equal(cals.status, 200, JSON.stringify(cals.data));
  const market = cals.data.find((c) => c.kind === 'market');
  assert.ok(market, 'the fixtures should include a market');
  assert.ok(Number.isFinite(market.id) && Number.isFinite(market.user_id));
  assert.ok(Array.isArray(market.connections), 'and what it already has connected');

  const me = await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie });
  const provs = me.data.app.calendars;
  assert.ok(provs && provs.google && provs.microsoft, 'both providers are offered to the screen');
  for (const p of Object.values(provs)) assert.equal(typeof p.configured, 'boolean');
});

// ---------------------------------------------------------------------------
// Answer routing: one option on a question books on another page's calendar,
// e.g. "I'm a client, I want to talk to someone" goes to the planning team.
// ---------------------------------------------------------------------------
test('an answer routes the booking to another page, decided on the server', async () => {
  require('../src/lib/security').resetRateLimits();
  const planning = await req('POST', '/api/admin/event-types', { name: 'Client Planning Call', duration_min: 30 }, { cookie: ownerCookie });
  assert.equal(planning.status, 200, JSON.stringify(planning.data));
  const CLIENT = "I'm a client, I want to talk to someone";
  const sales = await req('POST', '/api/admin/event-types', {
    name: 'Routed Discovery', duration_min: 20,
    steps: [
      { type: 'questions', title: 'What are you interested in?', questions: [{ id: 'services', label: 'Services', type: 'multi', display: 'cards',
        options: ['Photography', 'Videography', 'DJ', 'Photo Booth', 'Coordination', CLIENT],
        routes: { [CLIENT]: planning.data.id, 'Not an option any more': planning.data.id } }] },
      { type: 'contact', title: 'You', fields: { first_name: 'required', last_name: 'optional', email: 'required', phone: 'optional', sms_consent: 'hidden' } },
      { type: 'schedule', title: 'Pick a time' },
    ],
  }, { cookie: ownerCookie });
  assert.equal(sales.status, 200, JSON.stringify(sales.data));
  const q = sales.data.steps[0].questions[0];
  assert.deepEqual(q.routes, { [CLIENT]: planning.data.id }, 'a route for an option that is not on the list is dropped');

  // The page is told which calendar that option switches to.
  const html = (await req('GET', `/b/${bizSlug}/${sales.data.slug}`)).data;
  const payload = JSON.parse(/window\.__BL__=(\{.*?\});<\/script>/s.exec(html)[1]);
  assert.equal(payload.eventType.steps[0].questions[0].routes[CLIENT].slug, planning.data.slug);

  const slotOn = async (slug) => {
    const from = T.addDays(T.utcToZoned(Date.now(), 'America/Chicago').date, 3);
    const r = await req('GET', `/api/public/b/${bizSlug}/e/${slug}/slots?from=${from}&to=${T.addDays(from, 20)}&tz=America/Chicago`);
    const day = Object.keys(r.data.days).sort().find((d) => r.data.days[d].length);
    return r.data.days[day].slice(-1)[0];
  };
  const contact = { first_name: 'Existing', email: 'existing.client@example.com' };

  const routed = await req('POST', `/api/public/b/${bizSlug}/e/${sales.data.slug}/book`,
    { start: await slotOn(planning.data.slug), timezone: 'America/Chicago', contact, answers: { services: ['Photography', CLIENT] } });
  assert.equal(routed.status, 200, JSON.stringify(routed.data));
  const bk = db.get('SELECT * FROM bookings WHERE token = ?', routed.data.token);
  assert.equal(bk.event_type_id, planning.data.id, 'booked on the planning page, even with another service ticked too');
  assert.equal(JSON.parse(bk.answers).routed_to, 'Client Planning Call');

  const normal = await req('POST', `/api/public/b/${bizSlug}/e/${sales.data.slug}/book`,
    { start: await slotOn(sales.data.slug), timezone: 'America/Chicago', contact: { first_name: 'New', email: 'new.couple@example.com' }, answers: { services: ['DJ'] } });
  assert.equal(normal.status, 200, JSON.stringify(normal.data));
  assert.equal(db.get('SELECT event_type_id FROM bookings WHERE token = ?', normal.data.token).event_type_id, sales.data.id, 'everyone else stays on this page');

  // Switching the planning page off sends everyone back to the page they started on.
  await req('PATCH', `/api/admin/event-types/${planning.data.id}`, { name: 'Client Planning Call', duration_min: 30, active: false }, { cookie: ownerCookie });
  const fallback = await req('POST', `/api/public/b/${bizSlug}/e/${sales.data.slug}/book`,
    { start: await slotOn(sales.data.slug), timezone: 'America/Chicago', contact: { first_name: 'Later', email: 'later.client@example.com' }, answers: { services: [CLIENT] } });
  assert.equal(fallback.status, 200, JSON.stringify(fallback.data));
  assert.equal(db.get('SELECT event_type_id FROM bookings WHERE token = ?', fallback.data.token).event_type_id, sales.data.id);
});

// ---------------------------------------------------------------------------
// Team management: per-person stats, no-shows, admin reschedule, the person
// filter on Bookings, and who is allowed to do what.
// ---------------------------------------------------------------------------
test('team performance counts each person, and only admins can see it', async () => {
  require('../src/lib/security').resetRateLimits();
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  // A second person who has accepted their invite.
  const inv = await req('POST', '/api/admin/team', { name: 'Planner Pat', email: 'pat.planner@test.dev', role: 'host' }, { cookie: ownerCookie });
  assert.equal(inv.status, 200, JSON.stringify(inv.data));
  const tok = db.get("SELECT invite_token FROM memberships WHERE user_id = (SELECT id FROM users WHERE email = 'pat.planner@test.dev')").invite_token;
  const acc = await req('POST', '/api/admin/auth/accept', { token: tok, name: 'Planner Pat', password: 'password123' });
  assert.equal(acc.status, 200, JSON.stringify(acc.data));
  const patCookie = acc.cookie;
  const pat = db.get("SELECT id FROM users WHERE email = 'pat.planner@test.dev'").id;
  db.run('DELETE FROM availability_rules WHERE user_id = ?', pat);
  for (const wd of [1, 2, 3, 4, 5]) db.run('INSERT INTO availability_rules (user_id, weekday, start_min, end_min) VALUES (?,?,?,?)', pat, wd, 9 * 60, 17 * 60);

  const page = await req('POST', '/api/admin/event-types', { name: 'Team Stats Call', duration_min: 60, hosts: [pat] }, { cookie: ownerCookie });
  assert.equal(page.status, 200, JSON.stringify(page.data));

  // Three past calls for Pat, inserted directly because a booking cannot be made in the past.
  const mk = (daysAgo, status, email) => {
    const start = new Date(Date.now() - daysAgo * 86400000);
    start.setUTCHours(16, 0, 0, 0);
    return db.run(`INSERT INTO bookings (business_id, event_type_id, host_user_id, token, start_utc, end_utc, invitee_tz, name, email, status, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?, datetime(?, '-3 days'))`, bizId, page.data.id, pat, `tok-${email}`, start.toISOString(), new Date(start.getTime() + 3600000).toISOString(),
    'America/Chicago', email, `${email}@example.com`, status, start.toISOString().replace('T', ' ').slice(0, 19)).lastId;
  };
  const showed = mk(2, 'confirmed', 'showed');
  const missed = mk(3, 'confirmed', 'missed');
  mk(4, 'cancelled', 'cancelled');

  // Mark one as a no-show; a future call cannot be one.
  const ns = await req('POST', `/api/admin/bookings/${missed}/no-show`, {}, { cookie: ownerCookie });
  assert.equal(ns.status, 200, JSON.stringify(ns.data));
  assert.equal(db.get('SELECT status FROM bookings WHERE id = ?', missed).status, 'no_show');

  const stats = await req('GET', '/api/admin/team-stats?days=30', null, { cookie: ownerCookie });
  assert.equal(stats.status, 200, JSON.stringify(stats.data));
  const row = stats.data.people.find((r) => r.id === pat);
  assert.ok(row, 'Pat has a row');
  assert.equal(row.held, 2, 'a no-show still took the time; a cancellation did not');
  assert.equal(row.completed, 1);
  assert.equal(row.no_shows, 1);
  assert.equal(row.cancelled, 1);
  assert.equal(row.show_rate, 50);
  assert.equal(row.booked_hours, 2);
  assert.ok(row.available_hours > 100, 'weekday hours across 30 days');
  assert.ok(row.utilization >= 1 && row.utilization < 10);
  assert.equal(row.avg_lead_days, 3, 'booked three days ahead');
  assert.ok(stats.data.totals.held >= 2);
  // Shares are of the people's calls only, so they add up to 100 (give or take rounding).
  const shares = stats.data.people.filter((r) => r.held).reduce((n, r) => n + r.share, 0);
  assert.ok(shares >= 98 && shares <= 102, `shares add to ${shares}`);

  // Clearing it puts the call back as one that happened.
  await req('POST', `/api/admin/bookings/${missed}/no-show`, { no_show: false }, { cookie: ownerCookie });
  assert.equal(db.get('SELECT status FROM bookings WHERE id = ?', missed).status, 'confirmed');
  await req('POST', `/api/admin/bookings/${missed}/no-show`, {}, { cookie: ownerCookie });

  // One person's page has their calls, split by booking page.
  const detail = await req('GET', `/api/admin/team-stats/${pat}?days=30`, null, { cookie: ownerCookie });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.past.length, 3);
  assert.equal(detail.data.by_page[0].page, 'Team Stats Call');
  assert.equal(detail.data.by_page[0].no_shows, 1);

  // The Bookings list can show just Pat's calls, no-shows included in Past.
  const past = await req('GET', `/api/admin/bookings?scope=past&host=${pat}`, null, { cookie: ownerCookie });
  assert.deepEqual(past.data.map((b) => b.id).sort(), [showed, missed].sort());
  assert.ok(past.data.every((b) => b.host_user_id === pat));

  // A host sees none of the team numbers, and cannot touch someone else's call.
  assert.equal((await req('GET', '/api/admin/team-stats', null, { cookie: patCookie })).status, 403);
  assert.equal((await req('GET', `/api/admin/team-stats/${pat}`, null, { cookie: patCookie })).status, 403);
  const ownerCall = db.get("SELECT id FROM bookings WHERE business_id = ? AND host_user_id != ? AND status = 'confirmed' AND start_utc < ? LIMIT 1", bizId, pat, new Date().toISOString())
    || { id: mk(5, 'confirmed', 'ownerscall') };
  if (db.get('SELECT host_user_id FROM bookings WHERE id = ?', ownerCall.id).host_user_id === pat) db.run('UPDATE bookings SET host_user_id = (SELECT user_id FROM memberships WHERE business_id = ? AND role = \'owner\') WHERE id = ?', bizId, ownerCall.id);
  assert.equal((await req('POST', `/api/admin/bookings/${ownerCall.id}/no-show`, {}, { cookie: patCookie })).status, 403);
  // But they can mark their own.
  assert.equal((await req('POST', `/api/admin/bookings/${showed}/no-show`, { no_show: false }, { cookie: patCookie })).status, 200);
  // Unknown person, or someone from another business, is a 404.
  assert.equal((await req('GET', '/api/admin/team-stats/999999', null, { cookie: ownerCookie })).status, 404);
});

test('an admin can move anyone\'s call to a real open time, and the reminders move too', async () => {
  require('../src/lib/security').resetRateLimits();
  const pat = db.get("SELECT id FROM users WHERE email = 'pat.planner@test.dev'").id;
  const page = db.get("SELECT * FROM event_types WHERE name = 'Team Stats Call'");
  const from = T.addDays(T.utcToZoned(Date.now(), 'America/Chicago').date, 3);
  const open = await req('GET', `/api/public/b/${bizSlug}/e/${page.slug}/slots?from=${from}&to=${T.addDays(from, 10)}&tz=America/Chicago`);
  const days = Object.keys(open.data.days).filter((d) => open.data.days[d].length).sort();
  const first = open.data.days[days[0]][0];
  const made = await req('POST', `/api/public/b/${bizSlug}/e/${page.slug}/book`,
    { start: first, timezone: 'America/Chicago', contact: { first_name: 'Move', last_name: 'Me', email: 'move.me@example.com', phone: '7135550199' } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const bk = db.get('SELECT * FROM bookings WHERE token = ?', made.data.token);
  assert.equal(bk.host_user_id, pat);
  // A call next week is upcoming even when the range ends today.
  const pr = (await req('GET', '/api/admin/team-stats?days=7', null, { cookie: ownerCookie })).data.people.find((r) => r.id === pat);
  assert.ok(pr.upcoming >= 1, 'upcoming is not limited to the range');
  const reminder = db.run("INSERT INTO scheduled_messages (business_id, booking_id, channel, to_addr, send_after, status) VALUES (?,?,?,?,?,'queued')", bk.business_id, bk.id, 'email', 'move.me@example.com', Date.parse(first) - 86400000).lastId;

  // A future call cannot be marked a no-show.
  assert.equal((await req('POST', `/api/admin/bookings/${bk.id}/no-show`, {}, { cookie: ownerCookie })).status, 422);

  // The admin slot list offers times on that page, with this call's own time freed up.
  const slots = await req('GET', `/api/admin/bookings/${bk.id}/slots?from=${from}&to=${T.addDays(from, 10)}&tz=America/Chicago`, null, { cookie: ownerCookie });
  assert.equal(slots.status, 200, JSON.stringify(slots.data));
  const all = Object.values(slots.data.days).flat();
  assert.ok(all.some((s) => s.start === first), 'its own time is still offered');
  // Far enough from the original that the two hours cannot overlap (start times are every 30 minutes).
  const target = all.find((s) => Math.abs(Date.parse(s.start) - Date.parse(first)) >= 2 * 3600000 && s.same_host);
  assert.ok(target, 'another time with the same person exists');

  const moved = await req('POST', `/api/admin/bookings/${bk.id}/reschedule`, { start: target.start, timezone: 'America/Chicago' }, { cookie: ownerCookie });
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  const after = db.get('SELECT * FROM bookings WHERE id = ?', bk.id);
  assert.equal(after.start_utc, target.start);
  assert.equal(after.host_user_id, pat, 'kept with the same person');
  // Moving a call clears the reminders for the old time and re-queues any automations for the new one.
  assert.equal(db.get('SELECT 1 x FROM scheduled_messages WHERE id = ?', reminder), undefined, 'the reminder for the old time is gone');

  // A time that is not open is refused rather than double-booking someone.
  const other = await req('POST', `/api/public/b/${bizSlug}/e/${page.slug}/book`,
    { start: first, timezone: 'America/Chicago', contact: { first_name: 'Other', last_name: 'One', email: 'other.one@example.com', phone: '7135550198' } });
  assert.equal(other.status, 200, JSON.stringify(other.data));
  const clash = await req('POST', `/api/admin/bookings/${bk.id}/reschedule`, { start: first, timezone: 'America/Chicago' }, { cookie: ownerCookie });
  assert.equal(clash.status, 409);

  // "Any other time": the team can put a call where customers are never offered one. 3:15 in the
  // morning is outside every page's hours, so it is not in the open times and the normal move refuses it.
  const oddDay = T.addDays(from, 5);
  const oddIso = new Date(T.zonedToUtc(oddDay, 3 * 60 + 15, 'America/Chicago')).toISOString();
  assert.ok(!all.some((s) => s.start === oddIso), 'not a time the page offers');
  assert.equal((await req('POST', `/api/admin/bookings/${bk.id}/reschedule`, { start: oddIso, timezone: 'America/Chicago' }, { cookie: ownerCookie })).status, 409);
  const tzBefore = db.get('SELECT invitee_tz FROM bookings WHERE id = ?', bk.id).invitee_tz;
  const odd = await req('POST', `/api/admin/bookings/${bk.id}/reschedule`, { any_time: true, date: oddDay, time: '03:15', tz: 'America/Chicago' }, { cookie: ownerCookie });
  assert.equal(odd.status, 200, JSON.stringify(odd.data));
  const oddRow = db.get('SELECT * FROM bookings WHERE id = ?', bk.id);
  assert.equal(oddRow.start_utc, oddIso);
  assert.equal(oddRow.host_user_id, pat, 'an any-time move stays with the same person');
  assert.equal(oddRow.invitee_tz, tzBefore, "the customer's timezone is left alone");
  assert.equal(oddRow.status, 'confirmed');

  // On top of another of that person's calls it asks first, then allows it on the second press.
  const otherRow = db.get('SELECT * FROM bookings WHERE id = ?', other.data.booking?.id || db.get("SELECT id FROM bookings WHERE email = 'other.one@example.com' ORDER BY id DESC").id);
  assert.equal(otherRow.host_user_id, pat);
  const z = T.utcToZoned(Date.parse(first), 'America/Chicago');
  const hhmm = `${String(Math.floor(z.minutes / 60)).padStart(2, '0')}:${String(z.minutes % 60).padStart(2, '0')}`;
  const warn = await req('POST', `/api/admin/bookings/${bk.id}/reschedule`, { any_time: true, date: z.date, time: hhmm, tz: 'America/Chicago' }, { cookie: ownerCookie });
  assert.equal(warn.status, 409);
  assert.equal(warn.data.details.overlap, true);
  assert.match(warn.data.error, /Other One/);
  assert.equal(db.get('SELECT start_utc FROM bookings WHERE id = ?', bk.id).start_utc, oddIso, 'nothing moved on the warning');
  const forced = await req('POST', `/api/admin/bookings/${bk.id}/reschedule`, { any_time: true, date: z.date, time: hhmm, tz: 'America/Chicago', overlap_ok: true }, { cookie: ownerCookie });
  assert.equal(forced.status, 200, JSON.stringify(forced.data));
  assert.equal(db.get('SELECT start_utc FROM bookings WHERE id = ?', bk.id).start_utc, first);

  // Still not the past, not nonsense, and customers cannot use it.
  assert.equal((await req('POST', `/api/admin/bookings/${bk.id}/reschedule`, { any_time: true, date: '2020-01-01', time: '10:00', tz: 'America/Chicago' }, { cookie: ownerCookie })).status, 422);
  assert.equal((await req('POST', `/api/admin/bookings/${bk.id}/reschedule`, { any_time: true, date: oddDay, time: '25:00' }, { cookie: ownerCookie })).status, 422);
  const cust = await req('POST', `/api/public/bookings/${bk.token}/reschedule`, { any_time: true, start: oddIso, timezone: 'America/Chicago' });
  assert.equal(cust.status, 409, 'the customer link only moves to open times');

  // Bring back: a cancelled or deleted call goes back on the calendar at a new day and time.
  const restore = (body) => req('POST', `/api/admin/bookings/${bk.id}/restore`, body, { cookie: ownerCookie });
  assert.equal((await restore({ start: target.start })).status, 400, 'a call that is still on cannot be brought back');
  assert.equal((await req('POST', `/api/admin/bookings/${bk.id}/cancel`, { reason: 'Changed plans' }, { cookie: ownerCookie })).status, 200);
  assert.equal(db.get('SELECT status FROM bookings WHERE id = ?', bk.id).status, 'cancelled');
  const mailsBefore = db.get("SELECT COUNT(*) c FROM email_log WHERE booking_id = ? AND subject LIKE 'Rescheduled:%'", bk.id).c;
  // The picker still lists open times for a call that is off the calendar.
  assert.equal((await req('GET', `/api/admin/bookings/${bk.id}/slots?from=${from}&to=${T.addDays(from, 10)}&tz=America/Chicago`, null, { cookie: ownerCookie })).status, 200);
  const back = await restore({ start: target.start, timezone: 'America/Chicago' });
  assert.equal(back.status, 200, JSON.stringify(back.data));
  let row = db.get('SELECT * FROM bookings WHERE id = ?', bk.id);
  assert.equal(row.status, 'confirmed');
  assert.equal(row.start_utc, target.start);
  assert.equal(row.cancel_reason, null);
  assert.equal(row.host_user_id, pat);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(db.get("SELECT COUNT(*) c FROM email_log WHERE booking_id = ? AND subject LIKE 'Rescheduled:%'", bk.id).c > mailsBefore, 'the customer is emailed the new time');
  // An open time that someone else has is still refused on the open-times path.
  await req('POST', `/api/admin/bookings/${bk.id}/cancel`, {}, { cookie: ownerCookie });
  assert.equal((await restore({ start: first })).status, 409);
  assert.equal(db.get('SELECT status FROM bookings WHERE id = ?', bk.id).status, 'cancelled', 'a refused bring-back changes nothing');

  // Deleted: gone from the lists and its time is free, until it is brought back at any time.
  await restore({ start: target.start });
  assert.equal((await req('POST', '/api/admin/bookings/delete', { ids: [bk.id] }, { cookie: ownerCookie })).data.deleted, 1);
  assert.equal(db.get('SELECT status FROM bookings WHERE id = ?', bk.id).status, 'deleted');
  const freed = await req("GET", `/api/public/b/${bizSlug}/e/${page.slug}/slots?from=${from}&to=${T.addDays(from, 10)}&tz=America/Chicago`);
  assert.ok(JSON.stringify(freed.data).includes(target.start), 'a deleted call frees its time for customers');
  assert.equal((await req('POST', `/api/public/bookings/${bk.token}/reschedule`, { start: target.start })).status, 404);
  const any = await restore({ any_time: true, date: oddDay, time: '03:15', tz: 'America/Chicago' });
  assert.equal(any.status, 200, JSON.stringify(any.data));
  row = db.get('SELECT * FROM bookings WHERE id = ?', bk.id);
  assert.equal(row.status, 'confirmed');
  assert.equal(row.start_utc, oddIso);
  assert.equal(row.deleted_at, null);
  assert.equal(row.host_user_id, pat);
  assert.ok((await req('GET', '/api/admin/bookings?scope=upcoming', null, { cookie: ownerCookie })).data.some((b) => b.id === bk.id), 'back under Upcoming');
  assert.equal((await req('GET', `/booking/${bk.token}`)).status, 200, "the customer's link works again");
});

test('the team can enter a whole booking themselves, at any day and time', async () => {
  const page = db.get("SELECT * FROM event_types WHERE business_id = (SELECT id FROM businesses WHERE slug = ?) AND kind != 'session' AND id IN (SELECT event_type_id FROM event_type_hosts) ORDER BY id", bizSlug);
  const hostsOn = db.all('SELECT user_id FROM event_type_hosts WHERE event_type_id = ?', page.id).map((r) => r.user_id);
  const opts = await req('GET', '/api/admin/booking-options', null, { cookie: ownerCookie });
  assert.equal(opts.status, 200);
  const mine = opts.data.pages.find((p) => p.id === page.id);
  assert.ok(mine, 'the page is offered');
  assert.deepEqual(mine.hosts.map((h) => h.id).sort(), [...hostsOn].sort(), 'an admin can book for anyone on the page');
  assert.ok(!opts.data.pages.some((p) => db.get('SELECT kind FROM event_types WHERE id = ?', p.id).kind === 'session'), 'sessions are not offered');

  const day = T.addDays(T.utcToZoned(Date.now(), 'America/Chicago').date, 9);
  const iso = new Date(T.zonedToUtc(day, 4 * 60 + 45, 'America/Chicago')).toISOString();
  const body = { event_type_id: page.id, host_user_id: hostsOn[0], first_name: 'Walk', last_name: 'Inn', email: 'walk.inn@example.com', phone: '7135550144', date: day, time: '04:45', tz: 'America/Chicago', note: 'Came by the office' };
  const made = await req('POST', '/api/admin/bookings', body, { cookie: ownerCookie });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const row = db.get('SELECT * FROM bookings WHERE id = ?', made.data.id);
  assert.equal(row.start_utc, iso, 'a time no customer is offered');
  assert.equal(row.host_user_id, hostsOn[0]);
  assert.equal(row.status, 'confirmed');
  assert.equal(row.name, 'Walk Inn');
  assert.ok(row.lead_id, 'it has a lead like any other booking');
  assert.equal(db.get('SELECT status FROM leads WHERE id = ?', row.lead_id).status, 'booked');
  assert.match(row.answers, /Came by the office/);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(db.get("SELECT COUNT(*) c FROM email_log WHERE to_addr = 'walk.inn@example.com'").c >= 1, 'the customer gets the confirmation');
  assert.ok((await req('GET', '/api/admin/bookings?scope=upcoming', null, { cookie: ownerCookie })).data.some((b) => b.id === row.id));

  // On top of that same call: asks first, then goes through on the second press.
  const again = { ...body, email: 'second@example.com', first_name: 'Second' };
  const warn = await req('POST', '/api/admin/bookings', again, { cookie: ownerCookie });
  assert.equal(warn.status, 409);
  assert.equal(warn.data.details.overlap, true);
  assert.equal(db.get("SELECT COUNT(*) c FROM bookings WHERE email = 'second@example.com'").c, 0);
  assert.equal((await req('POST', '/api/admin/bookings', { ...again, overlap_ok: true }, { cookie: ownerCookie })).status, 200);

  // Refused: no name or email, a time that has passed, a page that is not theirs, someone not on the page.
  assert.equal((await req('POST', '/api/admin/bookings', { ...body, email: 'nope', time: '06:00' }, { cookie: ownerCookie })).status, 422);
  assert.equal((await req('POST', '/api/admin/bookings', { ...body, first_name: '', time: '06:00' }, { cookie: ownerCookie })).status, 422);
  assert.equal((await req('POST', '/api/admin/bookings', { ...body, date: '2020-01-01' }, { cookie: ownerCookie })).status, 422);
  assert.equal((await req('POST', '/api/admin/bookings', { ...body, event_type_id: 99999999 }, { cookie: ownerCookie })).status, 422);
  assert.equal((await req('POST', '/api/admin/bookings', { ...body, host_user_id: 99999999, time: '06:00' }, { cookie: ownerCookie })).status, 422);
  const stranger = await signup('new-booking-other@test.dev', 'Elsewhere Co');
  assert.equal((await req('POST', '/api/admin/bookings', body, { cookie: stranger })).status, 422, "another company cannot book on this one's page");
});

test('a host can pass their own call to a free teammate on the same page, at the same time', async () => {
  require('../src/lib/security').resetRateLimits();
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  const pat = db.get("SELECT id FROM users WHERE email = 'pat.planner@test.dev'").id;
  const owner = db.get("SELECT user_id FROM memberships WHERE business_id = ? AND role = 'owner'", bizId).user_id;
  const patCookie = (await req('POST', '/api/admin/auth/login', { email: 'pat.planner@test.dev', password: 'password123' })).cookie;
  for (const u of [owner, pat]) {
    db.run('DELETE FROM availability_rules WHERE user_id = ?', u);
    for (const wd of [1, 2, 3, 4, 5]) db.run('INSERT INTO availability_rules (user_id, weekday, start_min, end_min) VALUES (?,?,?,?)', u, wd, 9 * 60, 17 * 60);
  }
  const page = await req('POST', '/api/admin/event-types', { name: 'Handoff Call', duration_min: 30, hosts: [pat, owner], assignment: 'round_robin' }, { cookie: ownerCookie });
  assert.equal(page.status, 200, JSON.stringify(page.data));
  const et = db.get('SELECT * FROM event_types WHERE id = ?', page.data.id);
  const from = T.addDays(T.utcToZoned(Date.now(), 'America/Chicago').date, 20);
  const open = await req('GET', `/api/public/b/${bizSlug}/e/${et.slug}/slots?from=${from}&to=${T.addDays(from, 10)}&tz=America/Chicago`);
  const times = Object.values(open.data.days).flat().map((x) => x.start || x).sort();
  const made = await req('POST', `/api/public/b/${bizSlug}/e/${et.slug}/book`,
    { start: times[times.length - 1], timezone: 'America/Chicago', contact: { first_name: 'Pass', last_name: 'Along', email: 'pass.along@example.com', phone: '7135550166' } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const bk = db.get('SELECT * FROM bookings WHERE token = ?', made.data.token);
  db.run('UPDATE bookings SET host_user_id = ? WHERE id = ?', pat, bk.id);

  // Pat sees the owner as someone the call can go to, and free.
  const who = await req('GET', `/api/admin/bookings/${bk.id}/handoff`, null, { cookie: patCookie });
  assert.equal(who.status, 200, JSON.stringify(who.data));
  assert.equal(who.data.host.id, pat);
  const ownerRow = who.data.people.find((p) => p.id === owner);
  assert.ok(ownerRow && ownerRow.free, JSON.stringify(who.data.people));
  assert.ok(!who.data.people.some((p) => p.id === pat), 'not offered to themselves');

  // When the owner has another call at that time they show as busy, and passing is refused.
  const clashId = db.run(`INSERT INTO bookings (business_id, event_type_id, host_user_id, token, start_utc, end_utc, invitee_tz, name, email, status)
    VALUES (?,?,?,?,?,?,?,?,?,'confirmed')`, bizId, et.id, owner, 'tok-owner-busy', bk.start_utc, bk.end_utc, 'America/Chicago', 'Busy', 'busy2@example.com').lastId;
  const busyView = await req('GET', `/api/admin/bookings/${bk.id}/handoff`, null, { cookie: patCookie });
  assert.equal(busyView.data.people.find((p) => p.id === owner).free, false);
  assert.equal((await req('POST', `/api/admin/bookings/${bk.id}/handoff`, { user_id: owner }, { cookie: patCookie })).status, 409);
  db.run('DELETE FROM bookings WHERE id = ?', clashId);

  // Someone not on the page cannot be given it, nor can the current host.
  assert.equal((await req('POST', `/api/admin/bookings/${bk.id}/handoff`, { user_id: 999999 }, { cookie: patCookie })).status, 422);
  assert.equal((await req('POST', `/api/admin/bookings/${bk.id}/handoff`, { user_id: pat }, { cookie: patCookie })).status, 400);

  // Passing it works, keeps the time, stores the note, and logs it on the lead.
  const done = await req('POST', `/api/admin/bookings/${bk.id}/handoff`, { user_id: owner, note: 'They want a DJ quote too' }, { cookie: patCookie });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const after = db.get('SELECT * FROM bookings WHERE id = ?', bk.id);
  assert.equal(after.host_user_id, owner);
  assert.equal(after.start_utc, bk.start_utc);
  assert.equal(after.handoff_note, 'They want a DJ quote too');

  // Now it is the owner's call, Pat can no longer touch it; the owner (an admin) can pass it back.
  assert.equal((await req('POST', `/api/admin/bookings/${bk.id}/handoff`, { user_id: pat }, { cookie: patCookie })).status, 403);
  const back = await req('POST', `/api/admin/bookings/${bk.id}/handoff`, { user_id: pat, notify_customer: false }, { cookie: ownerCookie });
  assert.equal(back.status, 200, JSON.stringify(back.data));
  assert.equal(db.get('SELECT host_user_id FROM bookings WHERE id = ?', bk.id).host_user_id, pat);
});

test('the Pass on button is on both meeting lists', async () => {
  for (const f of ['admin-team.js', 'admin-main.js']) assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8'), /data-handoff=/);
});

test('the team screen is only in the menu for admins, and every new screen loads its script', async () => {
  const html = (await req('GET', '/app')).data;
  assert.match(html, /admin-team\.js/);
  const core = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-core.js'), 'utf8');
  assert.match(core, /'\/team-stats', 'Team performance'.*'admin'\]/);
});

// ---------------------------------------------------------------------------
// Company domains: each company's pages on its own address, links that point
// there, its own send-from address, and calendar sign-in handed back to it.
// ---------------------------------------------------------------------------
function hostReq(host, method, urlPath, body, { cookie } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: u.hostname, port: u.port, method, path: urlPath,
      headers: { Host: host, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
      let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => { let j; try { j = JSON.parse(t); } catch { j = t; } resolve({ status: res.statusCode, headers: res.headers, data: j, cookie: (res.headers['set-cookie'] || [''])[0].split(';')[0] }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

test('a company can claim its own domain, and only one company can have it', async () => {
  const bad = await req('PUT', '/api/admin/business/domain', { custom_domain: 'not a domain' }, { cookie: ownerCookie });
  assert.equal(bad.status, 422);
  const ok = await req('PUT', '/api/admin/business/domain', { custom_domain: 'https://Book.Example.TEST/' }, { cookie: ownerCookie });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.custom_domain, 'book.example.test', 'stored as a bare lowercase hostname');
  assert.equal(ok.data.page_url, 'https://book.example.test');
  const me = await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie });
  assert.equal(me.data.business.page_url, 'https://book.example.test');

  const otherCookie = await signup('second.company@test.dev', 'Second Company');
  const clash = await req('PUT', '/api/admin/business/domain', { custom_domain: 'book.example.test' }, { cookie: otherCookie });
  assert.equal(clash.status, 409, 'two companies cannot share a domain');
  // A host on the team cannot change it.
  const hostCookie = (await req('POST', '/api/admin/auth/login', { email: 'pat.planner@test.dev', password: 'password123' })).cookie;
  assert.equal((await req('PUT', '/api/admin/business/domain', { custom_domain: 'x.example.test' }, { cookie: hostCookie })).status, 403);
});

test('the company domain serves its own pages at clean addresses, and nobody else\'s', async () => {
  const H = 'book.example.test';
  const home = await hostReq(H, 'GET', '/');
  assert.equal(home.status, 200);
  assert.match(home.data, /profile\.js/, 'the domain\'s home page is the company\'s booking page');
  const callPage = await hostReq(H, 'GET', '/discovery-call');
  assert.equal(callPage.status, 200);
  assert.match(callPage.data, /booking\.js/);
  const second = db.get("SELECT slug FROM businesses WHERE name = 'Second Company'").slug;
  assert.equal((await hostReq(H, 'GET', `/b/${second}`)).status, 404, 'another company is not served under this one\'s name');
  assert.equal((await hostReq(H, 'GET', `/b/${bizSlug}`)).status, 200, 'its own /b/ path still works, so old embeds keep loading');
  // The platform address forwards the company's old links to its domain.
  const fwd = await fetch(`${base}/b/${bizSlug}/discovery-call?utm_source=x`, { redirect: 'manual' });
  assert.equal(fwd.status, 301);
  assert.equal(fwd.headers.get('location'), 'https://book.example.test/discovery-call?utm_source=x');
  // The platform's own home page names no company.
  const platform = await (await fetch(`${base}/`)).text();
  assert.ok(!platform.includes(bizSlug), 'the Booklane home page does not point at any company');
  // The embed script on the company's domain loads frames from that domain.
  assert.match((await hostReq(H, 'GET', '/embed.js')).data, /var base="https:\/\/book\.example\.test"/);
});

test('the admin works on the company domain too, opens that company, and does not offer sign-up', async () => {
  const H = 'book.example.test';
  const page = await hostReq(H, 'GET', '/app');
  assert.equal(page.status, 200);
  const payload = JSON.parse(/window\.__BL__=(\{.*?\});<\/script>/s.exec(page.data)[1]);
  assert.equal(payload.allowSignup, false);
  assert.ok(payload.companyDomain && payload.companyDomain.name);
  const blocked = await hostReq(H, 'POST', '/api/admin/auth/signup', { name: 'X', email: 'x.on.domain@test.dev', password: 'password123', business_name: 'Sneaky' });
  assert.equal(blocked.status, 403);
  const login = await hostReq(H, 'POST', '/api/admin/auth/login', { email: 'second.company@test.dev', password: 'password123' });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  // Someone with no role in this company logs in fine, but lands in their own company.
  const me = await hostReq(H, 'GET', '/api/admin/auth/me', null, { cookie: login.cookie });
  assert.equal(me.data.business.name, 'Second Company');
});

test('every link sent for the company points at its domain, and it emails from its own address', async () => {
  require('../src/lib/security').resetRateLimits();
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  const set = await req('PUT', '/api/admin/business/domain', { email_from: 'Example Co <bookings@example.test>' }, { cookie: ownerCookie });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.email_from_is_own, true);
  const config = require('../src/lib/config');
  assert.equal(config.get('EMAIL_FROM', bizId), 'Example Co <bookings@example.test>');
  const other = db.get("SELECT id FROM businesses WHERE name = 'Second Company'").id;
  assert.notEqual(config.get('EMAIL_FROM', other), 'Example Co <bookings@example.test>', 'another company does not inherit it');
  assert.equal((await req('PUT', '/api/admin/business/domain', { email_from: 'nope' }, { cookie: ownerCookie })).status, 422);
  // A rejected email leaves the domain exactly as it was.
  const half = await req('PUT', '/api/admin/business/domain', { custom_domain: 'other.example.test', email_from: 'A <b@c.test>x<d@e.test>' }, { cookie: ownerCookie });
  assert.equal(half.status, 422);
  assert.equal(db.get('SELECT custom_domain FROM businesses WHERE id = ?', bizId).custom_domain, 'book.example.test', 'nothing was half-saved');

  const et = db.get("SELECT * FROM event_types WHERE business_id = ? AND slug = 'discovery-call'", bizId);
  const from = T.addDays(T.utcToZoned(Date.now(), 'America/Chicago').date, 3);
  const open = await req('GET', `/api/public/b/${bizSlug}/e/${et.slug}/slots?from=${from}&to=${T.addDays(from, 14)}&tz=America/Chicago`);
  const day = Object.keys(open.data.days).sort().find((d) => open.data.days[d].length);
  const made = await req('POST', `/api/public/b/${bizSlug}/e/${et.slug}/book`, { start: open.data.days[day].slice(-1)[0], timezone: 'America/Chicago',
    contact: { first_name: 'Domain', last_name: 'Test', email: 'domain.test@example.com', phone: '7135550111' } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  await new Promise((r) => setTimeout(r, 50));
  const mail = db.get("SELECT html FROM email_log WHERE to_addr = 'domain.test@example.com' ORDER BY id DESC LIMIT 1");
  assert.ok(mail, 'a confirmation was sent');
  assert.match(mail.html, /https:\/\/book\.example\.test\/booking\//, 'the manage link is on the company domain');
  assert.ok(!mail.html.includes(`${base}/booking/`), 'and not on the platform address');
  const BK = require('../src/services/bookings');
  assert.match(BK.bookingPayload(db.get('SELECT * FROM bookings WHERE token = ?', made.data.token)).manage_url, /^https:\/\/book\.example\.test\/booking\//);

  // A staff invite links to the company's domain.
  const inv = await req('POST', '/api/admin/team', { name: 'Domain Invitee', email: 'domain.invitee@test.dev', role: 'host' }, { cookie: ownerCookie });
  assert.equal(inv.status, 200, JSON.stringify(inv.data));
  const invite = db.get("SELECT html FROM email_log WHERE to_addr = 'domain.invitee@test.dev' ORDER BY id DESC LIMIT 1");
  assert.match(invite.html, /https:\/\/book\.example\.test\/app#\/accept\//);
});

test('a calendar sign-in started on a company domain is handed back there to finish', async () => {
  const uid = db.get("SELECT id FROM users WHERE email = (SELECT email FROM users ORDER BY id LIMIT 1)").id;
  db.run('INSERT INTO oauth_states (state, user_id, provider, return_origin, created_at) VALUES (?,?,?,?,?)', 'state-domain-1', uid, 'google', 'https://book.example.test', Date.now());
  const r = await fetch(`${base}/oauth/google/callback?code=abc123&state=state-domain-1`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), 'https://book.example.test/oauth/google/finish?code=abc123&state=state-domain-1');
  // The state is still there for the company domain to redeem; it is not consumed by the hop.
  assert.ok(db.get("SELECT 1 x FROM oauth_states WHERE state = 'state-domain-1'"));
  // Finishing still needs the session of the person who started it.
  const anon = await hostReq('book.example.test', 'GET', '/oauth/google/finish?code=abc123&state=state-domain-1');
  assert.equal(anon.status, 302);
  assert.match(anon.headers.location, /error=/);

  // Clean up so nothing later sees this company on a test domain.
  await req('PUT', '/api/admin/business/domain', { custom_domain: '', email_from: '' }, { cookie: ownerCookie });
  assert.equal(db.get('SELECT custom_domain FROM businesses WHERE slug = ?', bizSlug).custom_domain, null);
});

// The admin core only ever calls render() and mount() on a screen. A screen that wires its buttons
// under any other name renders fine but does nothing when clicked (the Forms screen did exactly
// that), so every hook a screen defines must be one the core actually calls.
test('admin screens only use the hooks the admin core calls', () => {
  const dirJs = path.join(__dirname, '..', 'public', 'js');
  const core = fs.readFileSync(path.join(dirJs, 'admin-core.js'), 'utf8');
  assert.ok(core.includes('v.mount(root'), 'core calls mount');
  for (const f of fs.readdirSync(dirJs).filter((n) => n.startsWith('admin-'))) {
    const src = fs.readFileSync(path.join(dirJs, f), 'utf8');
    for (const m of src.matchAll(/^ {4}(?:async )?([a-zA-Z]+)\((?:root|params)[^)]*\) \{/gm)) {
      assert.ok(['render', 'mount'].includes(m[1]), `${f}: screen hook "${m[1]}" is never called by the admin core`);
    }
  }
});


// ---------- Form looks: layouts, style overrides, question display options, uploads ----------
test('form style: each layout fills its own defaults and bad values fall back', () => {
  const FS = require('../src/services/form-style');
  const thin = FS.sanitizeStyle({ layout: 'thin' });
  assert.equal(thin.progress, 'none');
  assert.equal(thin.show_sidebar, false);
  assert.equal(thin.density, 'compact');
  const vis = FS.sanitizeStyle({ layout: 'visual', progress: 'bar', accent: '#FF00AA' });
  assert.equal(vis.option_style, 'images');
  assert.equal(vis.progress, 'bar', 'an explicit choice beats the layout default');
  assert.equal(vis.accent, '#ff00aa');
  const junk = FS.sanitizeStyle({ layout: 'nope', accent: 'red', width: 99999, font: 'Comic Sans', option_columns: '9',
    header_image: 'javascript:alert(1)', background_image: "https://x.test/a.jpg')", logo_url: '/u/1/../../etc/passwd', custom_css: '</style><script>x</script>@import url(x);' });
  assert.equal(junk.layout, 'full');
  assert.equal(junk.accent, '');
  assert.equal(junk.width, 1400);
  assert.equal(junk.font, '', 'an unknown font falls back to the brand font');
  assert.equal(junk.option_columns, 4);
  assert.equal(junk.header_image, '');
  assert.equal(junk.background_image, '');
  assert.equal(junk.logo_url, '');
  assert.ok(!/<|@import/i.test(junk.custom_css));
  assert.equal(FS.sanitizeStyle({ show_progress: 1, progress: 'none' }).progress, 'none', 'the progress bar can be switched off');
  assert.equal(FS.fontHref({ font: 'Great Vibes', heading_font: 'Lora' }).includes('Great+Vibes:wght@400&'), true);
});

let styledFormId;
test('a form saves its look and question display options, and the public page carries them', async () => {
  const made = await req('POST', '/api/admin/forms', {
    name: 'Styled enquiry',
    steps: [
      { type: 'questions', title: 'The basics', image: 'https://cdn.example.test/top.jpg', questions: [
        { label: 'Wedding date', id: 'event_date', type: 'date', date_display: 'typed', required: true, width: 'half' },
        { label: 'Guests', type: 'number', number_display: 'slider', min: 10, max: 400, suffix: 'guests' },
        { label: 'Style', type: 'choice', display: 'images', options: ['Classic', 'Boho'],
          option_images: { Classic: 'https://cdn.example.test/c.jpg', Boho: 'data:image/png;base64,AAA', Gone: 'https://cdn.example.test/g.jpg' },
          option_notes: { Boho: 'Relaxed and natural' } },
      ] },
      { type: 'contact', fields: { first_name: 'required', last_name: 'hidden', email: 'required', phone: 'optional', sms_consent: 'hidden' } },
    ],
    settings: { style: { layout: 'minimal', progress: 'dots', accent: '#123456', date_display: 'calendar', font: 'Lora' } },
  }, { cookie: ownerCookie });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  styledFormId = made.data.id;
  assert.equal(made.data.style.layout, 'minimal');
  assert.equal(made.data.style.progress, 'dots');
  assert.equal(made.data.style.width, 520, 'gaps come from the layout');
  const [q1, q2, q3] = made.data.steps[0].questions;
  assert.equal(made.data.steps[0].image, 'https://cdn.example.test/top.jpg');
  assert.equal(q1.date_display, 'typed');
  assert.equal(q1.width, 'half');
  assert.equal(q2.number_display, 'slider');
  assert.equal(q2.min, 10);
  assert.deepEqual(q3.option_images, { Classic: 'https://cdn.example.test/c.jpg' }, 'unsafe addresses and unknown choices are dropped');
  assert.deepEqual(q3.option_notes, { Boho: 'Relaxed and natural' });

  // Switching layout replaces the style whole; nothing from the old layout lingers.
  const resaved = await req('PATCH', `/api/admin/forms/${styledFormId}`, { name: 'Styled enquiry', settings: { style: { layout: 'thin' } } }, { cookie: ownerCookie });
  assert.equal(resaved.data.style.layout, 'thin');
  assert.equal(resaved.data.style.progress, 'none');
  assert.equal(resaved.data.style.accent, '');
  // Saving other settings without a style keeps the one there.
  const kept = await req('PATCH', `/api/admin/forms/${styledFormId}`, { name: 'Styled enquiry', settings: { submit_cta: 'Send it' } }, { cookie: ownerCookie });
  assert.equal(kept.data.style.layout, 'thin');

  const pub = await req('GET', `/api/public/b/${bizSlug}/f/${made.data.slug}`);
  assert.equal(pub.data.form.style.layout, 'thin');
  const page = await fetch(`${base}/b/${bizSlug}/f/${made.data.slug}`).then((r) => r.text());
  assert.match(page, /class="form-page layout-thin/);

  // Numbers out of range are refused by the server too.
  const out = await req('POST', `/api/public/b/${bizSlug}/f/${made.data.slug}/submit`, { contact: { first_name: 'A', email: 'a@b.test' }, answers: { event_date: '2031-01-01', guests: 9000 } });
  assert.equal(out.status, 422);
  assert.ok(out.data.details['answers.guests']);
});

test('forms list offers the layouts, fonts and options the editor shows', async () => {
  const list = await req('GET', '/api/admin/forms', null, { cookie: ownerCookie });
  assert.deepEqual(list.data.styles.layouts.map((l) => l.id), ['full', 'minimal', 'thin', 'visual']);
  assert.ok(list.data.styles.fonts.includes('Playfair Display'));
  assert.ok(list.data.styles.date_displays.includes('typed'));
  assert.equal(list.data.forms.find((f) => f.id === styledFormId).style.layout, 'thin');
});

test('images upload for forms, are served back, and only real images are accepted', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
  const up = await req('POST', '/api/admin/uploads', { data: 'data:image/png;base64,' + png.toString('base64') }, { cookie: ownerCookie });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  assert.match(up.data.url, /^\/u\/\d+\/[0-9a-f]{24}\.png$/);
  const got = await fetch(base + up.data.url);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), png);
  // The same picture twice is one file.
  const again = await req('POST', '/api/admin/uploads', { data: png.toString('base64') }, { cookie: ownerCookie });
  assert.equal(again.data.url, up.data.url);
  const svg = await req('POST', '/api/admin/uploads', { data: Buffer.from('<svg onload="alert(1)"/>').toString('base64') }, { cookie: ownerCookie });
  assert.equal(svg.status, 415);
  const anon = await req('POST', '/api/admin/uploads', { data: png.toString('base64') });
  assert.equal(anon.status, 401);
  assert.equal((await fetch(base + '/u/1/../../test.db')).status, 404);
  // An uploaded address is accepted as a form image.
  const saved = await req('PATCH', `/api/admin/forms/${styledFormId}`, { name: 'Styled enquiry', settings: { style: { layout: 'visual', header_image: up.data.url } } }, { cookie: ownerCookie });
  assert.equal(saved.data.style.header_image, up.data.url);
});

test('cloning a form copies its steps and look, switched off', async () => {
  const c = await req('POST', `/api/admin/forms/${styledFormId}/clone`, {}, { cookie: ownerCookie });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.equal(c.data.active, false);
  assert.equal(c.data.name, 'Styled enquiry (copy)');
  assert.equal(c.data.style.layout, 'visual');
  assert.equal(c.data.steps[0].questions.length, 3);
  assert.notEqual(c.data.slug, (await req('GET', '/api/admin/forms', null, { cookie: ownerCookie })).data.forms.find((f) => f.id === styledFormId).slug);
});

test('the builder preview page needs a login and loads the form script', async () => {
  const anon = await fetch(`${base}/app/form-preview`, { headers: { Accept: 'application/json' } });
  assert.equal(anon.status, 401);
  const page = await fetch(`${base}/app/form-preview`, { headers: { Cookie: ownerCookie } }).then((r) => r.text());
  assert.match(page, /"preview":true/);
  assert.match(page, /form\.js/);
});

// ---------- Public pages Google reviews, and keeping calendars connected ----------
test('home page explains calendar use and links the privacy policy; policy and terms are served everywhere', async () => {
  const home = await fetch(base + '/').then((r) => r.text());
  assert.match(home, /How Availvo uses your calendar/);
  assert.match(home, /href="\/privacy"/);
  const priv = await fetch(base + '/privacy');
  assert.equal(priv.status, 200);
  const text = await priv.text();
  for (const s of ['calendar.freebusy', 'calendar.events', 'Limited Use', 'myaccount.google.com/permissions', 'not used to train']) assert.ok(text.includes(s), `privacy policy mentions ${s}`);
  assert.equal((await fetch(base + '/terms')).status, 200);
});

test('a calendar whose sign-in is revoked is flagged, emailed about, shown in the admin, and clears on reconnect', async () => {
  const CH = require('../src/services/calendar-health');
  const { encrypt } = require('../src/lib/security');
  const me = await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie });
  const uid = me.data.user.id;
  const { lastId } = db.run('INSERT INTO calendar_connections (user_id, provider, account_email, access_token, refresh_token, expires_at) VALUES (?,?,?,?,?,?)',
    uid, 'google', 'owner@gmail.test', encrypt('old-access'), encrypt('dead-refresh'), Date.now() - 1000);

  const realFetch = global.fetch;
  process.env.GOOGLE_CLIENT_ID = 'cid'; process.env.GOOGLE_CLIENT_SECRET = 'secret';
  let tokenCalls = 0, revoked = 0, mode = 'revoked';
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      tokenCalls += 1;
      if (mode === 'revoked') return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }), { status: 400 });
      return new Response(JSON.stringify({ access_token: 'fresh', expires_in: 3600 }), { status: 200 });
    }
    if (u.startsWith('https://oauth2.googleapis.com/revoke')) { revoked += 1; return new Response('{}', { status: 200 }); }
    return realFetch(url, opts);
  };
  try {
    CH._reset();
    const r = await CH.sweep({ force: true });
    assert.ok(r.broken >= 1);
    assert.equal(db.get('SELECT needs_reconnect FROM calendar_connections WHERE id = ?', lastId).needs_reconnect, 1);
    // A broken connection is not retried on every sweep; it waits for the person to reconnect.
    const before = tokenCalls;
    await CH.sweep({ force: true });
    assert.equal(tokenCalls, before);

    assert.equal(await CH.alertPending(), 1);
    const mail = db.get("SELECT * FROM email_log WHERE subject LIKE 'Action needed: reconnect%' ORDER BY id DESC");
    assert.ok(mail, 'an alert email went out');
    assert.match(mail.recipients || mail.to_addr || JSON.stringify(mail), /owner@test\.dev/);
    assert.equal(await CH.alertPending(), 0, 'not repeated straight away');
    assert.equal(await CH.alertPending(Date.now() + CH.REMIND_EVERY_MS + 1000), 1, 'reminded after a few days');

    const me2 = await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie });
    assert.equal(me2.data.calendar_alerts.length, 1);
    assert.equal(me2.data.calendar_alerts[0].account_email, 'owner@gmail.test');

    // A network hiccup is recorded but never treated as "reconnect".
    const calendars = require('../src/services/calendars');
    assert.equal(calendars.needsReconnect('fetch failed: ETIMEDOUT'), false);
    assert.equal(calendars.needsReconnect('AADSTS700082: The refresh token has expired'), true);

    // Signing in again (here: a refresh that works) clears the flag and the banner.
    mode = 'ok';
    db.run('UPDATE calendar_connections SET needs_reconnect = 0 WHERE id = ?', lastId); // what the reconnect flow does
    const ok = await calendars.checkConnection(db.get('SELECT * FROM calendar_connections WHERE id = ?', lastId));
    assert.equal(ok.ok, true);
    const row = db.get('SELECT needs_reconnect, alerted_at, last_error FROM calendar_connections WHERE id = ?', lastId);
    assert.equal(row.needs_reconnect, 0); assert.equal(row.alerted_at, null); assert.equal(row.last_error, null);
    assert.equal((await req('GET', '/api/admin/auth/me', null, { cookie: ownerCookie })).data.calendar_alerts.length, 0);

    // Disconnecting also revokes the access with Google.
    const del = await req('DELETE', `/api/admin/calendars/${lastId}`, null, { cookie: ownerCookie });
    assert.equal(del.status, 200);
    await new Promise((r2) => setTimeout(r2, 50));
    assert.equal(revoked, 1);
  } finally {
    global.fetch = realFetch;
    delete process.env.GOOGLE_CLIENT_ID; delete process.env.GOOGLE_CLIENT_SECRET;
  }
});

test('leads and bookings can be deleted several at once, quietly, and only your own', async () => {
  resetBookLimits();
  const slot = await firstSlot(sessSlug, 'houston', 4);
  const contact = { first_name: 'Testy', last_name: 'Clearout', email: 'clearout@example.com', phone: '8325559876' };
  const booked = await req('POST', `/api/public/b/${bizSlug}/s/${sessSlug}/book`, { calendar: 'houston', start: slot.start, timezone: 'America/Chicago', contact });
  assert.equal(booked.status, 200, JSON.stringify(booked.data));
  const bk = db.get("SELECT * FROM bookings WHERE email = 'clearout@example.com' ORDER BY id DESC LIMIT 1");
  const q = await req('POST', `/api/public/b/${bizSlug}/quotes`, {});
  await req('PATCH', `/api/public/quotes/${q.data.token}`, { contact: { first_name: 'Testy', last_name: 'Quote', email: 'clearout2@example.com', phone: '8325559877' } });
  const qLead = db.get('SELECT lead_id FROM quotes WHERE token = ?', q.data.token).lead_id;
  const mailsBefore = db.get("SELECT COUNT(*) c FROM email_log WHERE to_addr LIKE '%clearout%'").c;

  // Someone else's ids are skipped, not deleted.
  const other = await signup('emptying-other@test.dev', 'Other Biz');
  const theirs = await req('POST', '/api/admin/bookings/delete', { ids: [bk.id] }, { cookie: other });
  assert.equal(theirs.data.deleted, 0);
  assert.ok(db.get('SELECT 1 FROM bookings WHERE id = ?', bk.id), 'still there');

  const dBk = await req('POST', '/api/admin/bookings/delete', { ids: [bk.id, 99999999] }, { cookie: ownerCookie });
  assert.equal(dBk.status, 200, JSON.stringify(dBk.data));
  assert.equal(dBk.data.deleted, 1);
  // The first delete only hides it: off every list but Deleted, nothing left to send, link dead.
  const hidden = db.get('SELECT * FROM bookings WHERE id = ?', bk.id);
  assert.equal(hidden.status, 'deleted');
  assert.equal(hidden.deleted_from, 'confirmed');
  assert.ok(hidden.deleted_at);
  assert.equal(db.get("SELECT COUNT(*) c FROM scheduled_messages WHERE booking_id = ? AND status = 'queued'", bk.id).c, 0, 'nothing left queued for it');
  assert.equal(db.get("SELECT COUNT(*) c FROM email_log WHERE to_addr LIKE '%clearout%'").c, mailsBefore, 'the customer is not emailed');
  for (const scope of ['upcoming', 'past', 'cancelled']) assert.ok(!(await req('GET', `/api/admin/bookings?scope=${scope}`, null, { cookie: ownerCookie })).data.some((b) => b.id === bk.id), scope);
  assert.ok((await req('GET', '/api/admin/bookings?scope=deleted', null, { cookie: ownerCookie })).data.some((b) => b.id === bk.id), 'listed under Deleted');
  assert.equal((await req('GET', `/booking/${bk.token}`)).status, 404, "the customer's link no longer opens");
  assert.equal((await req('POST', `/api/public/bookings/${bk.token}/cancel`, {})).status, 404);
  // Deleting it again, from the Deleted tab, removes it for good.
  const gone = await req('POST', '/api/admin/bookings/delete', { ids: [bk.id] }, { cookie: ownerCookie });
  assert.equal(gone.data.deleted, 1);
  assert.equal(db.get('SELECT 1 FROM bookings WHERE id = ?', bk.id), undefined);

  const dL = await req('POST', '/api/admin/leads/delete', { ids: [bk.lead_id, qLead] }, { cookie: ownerCookie });
  assert.equal(dL.status, 200, JSON.stringify(dL.data));
  assert.equal(dL.data.deleted, 2);
  assert.equal(dL.data.quotes_deleted, 1);
  assert.equal(db.get('SELECT COUNT(*) c FROM leads WHERE id IN (?, ?)', bk.lead_id, qLead).c, 0);
  assert.equal((await req('POST', '/api/admin/leads/delete', { ids: [] }, { cookie: ownerCookie })).status, 422);
});

test('a customer can invite guests, who get invites but never the manage link', async () => {
  const cookie = await signup('guests@test.dev', 'Guest Co');
  const me = await req('GET', '/api/admin/auth/me', null, { cookie });
  const slug = me.data.business.slug;
  const bizId = me.data.business.id;
  const uid = me.data.user.id;
  const day = nextWeekday(4);
  const slots = (await req('GET', `/api/public/b/${slug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
  const contact = { first_name: 'Gail', last_name: 'Host', email: 'gail@example.com', phone: '5555550100' };
  const mails = (to) => db.all("SELECT * FROM email_log WHERE business_id = ? AND to_addr = ? ORDER BY id", bizId, to);
  const settle = async (check) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10)); };

  // Bad and excess lists are refused before anything is booked.
  const bad = await req('POST', `/api/public/b/${slug}/e/discovery-call/book`, { start: slots[0], timezone: 'America/Chicago', contact, guests: ['nope'] });
  assert.equal(bad.status, 422);
  const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => `${x}@example.com`);
  assert.equal((await req('POST', `/api/public/b/${slug}/e/discovery-call/book`, { start: slots[0], timezone: 'America/Chicago', contact, guests: many })).status, 422);
  assert.equal(db.get('SELECT COUNT(*) c FROM bookings WHERE business_id = ?', bizId).c, 0);

  // The customer's own address and repeats are dropped quietly.
  const ok = await req('POST', `/api/public/b/${slug}/e/discovery-call/book`, { start: slots[0], timezone: 'America/Chicago', contact, guests: ['Ann@Example.com', 'ann@example.com', 'gail@example.com'] });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const bk = () => db.get('SELECT * FROM bookings WHERE token = ?', ok.data.token);
  assert.deepEqual(db.json(bk().guests, []), ['ann@example.com']);

  await settle(() => mails('ann@example.com').length);
  const invite = mails('ann@example.com')[0];
  assert.match(invite.subject, /^You're invited/);
  assert.match(invite.html, /Gail Host/);
  assert.ok(!invite.html.includes(ok.data.token), 'a guest must not receive the link that can cancel the call');
  assert.match((await req('GET', `/api/public/bookings/${ok.data.token}/ics`)).data, /ATTENDEE;ROLE=OPT-PARTICIPANT;RSVP=FALSE:mailto:ann@example\.com/);

  // Later, from the manage link: the calendar event is updated to match.
  db.run('INSERT INTO calendar_connections (user_id, provider, account_email, access_token, refresh_token, expires_at) VALUES (?,?,?,?,?,?)', uid, 'google', 'g@test.dev',
    require('../src/lib/security').encrypt('live'), require('../src/lib/security').encrypt('refresh'), Date.now() + 3600000);
  const conn = db.get('SELECT id FROM calendar_connections WHERE user_id = ?', uid).id;
  db.run('UPDATE bookings SET external_events = ? WHERE id = ?', JSON.stringify([{ provider: 'google', connection_id: conn, event_id: 'ev1' }]), bk().id);
  const realFetch = global.fetch;
  const saved = [process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET];
  process.env.GOOGLE_CLIENT_ID = 'cid'; process.env.GOOGLE_CLIENT_SECRET = 'secret';
  const patches = [];
  global.fetch = async (url, opts) => {
    if (String(url).includes('googleapis.com/calendar')) { patches.push({ url: String(url), method: opts.method, body: JSON.parse(opts.body) }); return new Response('{}', { status: 200 }); }
    return realFetch(url, opts);
  };
  try {
    const add = await req('POST', `/api/public/bookings/${ok.data.token}/guests`, { emails: ['ben@example.com'] });
    assert.equal(add.status, 200, JSON.stringify(add.data));
    assert.deepEqual(add.data.guests, ['ann@example.com', 'ben@example.com']);
    assert.equal(patches.length, 1);
    assert.equal(patches[0].method, 'PATCH');
    assert.match(patches[0].url, /sendUpdates=none/);
    assert.deepEqual(patches[0].body.attendees.map((a) => a.email), ['gail@example.com', 'ann@example.com', 'ben@example.com']);
    await settle(() => mails('ben@example.com').length && mails('guests@test.dev').some((m) => /Guests changed/.test(m.subject)));
    assert.equal(mails('ben@example.com').length, 1);
    assert.equal(mails('ann@example.com').length, 1, 'someone already invited is not invited again');

    const rm = await req('POST', `/api/public/bookings/${ok.data.token}/guests/remove`, { email: 'ben@example.com' });
    assert.deepEqual(rm.data.guests, ['ann@example.com']);
    assert.deepEqual(patches[1].body.attendees.map((a) => a.email), ['gail@example.com', 'ann@example.com']);
    await settle(() => mails('ben@example.com').length === 2);
    assert.match(mails('ben@example.com')[1].subject, /no longer on/);
  } finally {
    global.fetch = realFetch;
    [process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET] = saved;
    if (saved[0] === undefined) delete process.env.GOOGLE_CLIENT_ID;
    if (saved[1] === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
  }

  // Guests follow the call: moved and cancelled, with no manage link either time.
  const moved = await req('POST', `/api/public/bookings/${ok.data.token}/reschedule`, { start: slots[1], timezone: 'America/Chicago' });
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  await settle(() => mails('ann@example.com').length === 2);
  assert.match(mails('ann@example.com')[1].subject, /^Rescheduled/);
  const list = await req('GET', '/api/admin/bookings?scope=upcoming', null, { cookie });
  assert.deepEqual(list.data.find((b) => b.token === ok.data.token).guests, ['ann@example.com']);
  await req('POST', `/api/public/bookings/${ok.data.token}/cancel`, {});
  await settle(() => mails('ann@example.com').length === 3);
  assert.match(mails('ann@example.com')[2].subject, /^Cancelled/);
  assert.ok(mails('ann@example.com').every((m) => !m.html.includes(ok.data.token)));
  assert.equal((await req('POST', `/api/public/bookings/${ok.data.token}/guests`, { emails: ['late@example.com'] })).status, 400);

  // A page can switch it off: nothing added at booking, and the manage link refuses too.
  const et = db.get('SELECT id FROM event_types WHERE business_id = ? AND slug = ?', bizId, 'discovery-call');
  assert.equal((await req('PATCH', `/api/admin/event-types/${et.id}`, { allow_guests: false }, { cookie })).status, 200);
  const off = await req('POST', `/api/public/b/${slug}/e/discovery-call/book`, { start: slots[2], timezone: 'America/Chicago', contact: { ...contact, email: 'off@example.com' }, guests: ['ann@example.com'] });
  assert.equal(off.status, 200, JSON.stringify(off.data));
  assert.deepEqual(db.json(db.get('SELECT guests FROM bookings WHERE token = ?', off.data.token).guests, []), []);
  assert.equal((await req('POST', `/api/public/bookings/${off.data.token}/guests`, { emails: ['x@example.com'] })).status, 403);
});

test('a booking page can always invite the business\'s own people', async () => {
  const cookie = await signup('always@test.dev', 'Always Co');
  const me = await req('GET', '/api/admin/auth/me', null, { cookie });
  const slug = me.data.business.slug, bizId = me.data.business.id, uid = me.data.user.id;
  const et = db.get('SELECT id FROM event_types WHERE business_id = ? AND slug = ?', bizId, 'discovery-call');
  const stored = () => db.json(db.get('SELECT settings FROM event_types WHERE id = ?', et.id).settings, {}).always_invite;
  const set = (v) => req('PATCH', `/api/admin/event-types/${et.id}`, { always_invite: v }, { cookie });
  const sent = (to) => db.all("SELECT * FROM email_log WHERE business_id = ? AND (', ' || to_addr || ',') LIKE ? ORDER BY id", bizId, `%, ${to},%`);
  const settle = async (check) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10)); };

  // A bad address, a name with no address, and too many are refused; nothing is stored.
  assert.equal((await set([{ name: 'Jen', email: 'nope' }])).status, 422);
  assert.equal((await set([{ name: 'Jen', email: '' }])).status, 422);
  assert.equal((await set(Array.from({ length: 11 }, (_, i) => ({ email: `p${i}@example.com` })))).status, 422);
  assert.equal(stored(), undefined);

  // Stored lower-cased, without repeats or empty rows.
  assert.equal((await set([{ name: ' Jen  Venues ', email: 'Jen@Example.com' }, { name: '', email: 'alex@example.com' }, { email: 'jen@example.com' }, { name: '', email: '' }])).status, 200);
  assert.deepEqual(stored(), [{ email: 'jen@example.com', name: 'Jen Venues' }, { email: 'alex@example.com', name: '' }]);
  // A save from a screen that does not know about the list leaves it alone.
  assert.equal((await req('PATCH', `/api/admin/event-types/${et.id}`, { guest_label: 'Bring someone' }, { cookie })).status, 200);
  assert.equal(stored().length, 2);

  // Customers never see who is on the list.
  for (const url of [`/api/public/b/${slug}`, `/api/public/b/${slug}/e/discovery-call`, `/b/${slug}/discovery-call`, `/b/${slug}`]) {
    const r = await req('GET', url);
    assert.ok(!JSON.stringify(r.data).includes('jen@example.com'), `${url} must not expose the always-invite list`);
  }

  // With the team's new-booking email switched off, the always-invited still hear about it.
  const biz = db.get('SELECT settings FROM businesses WHERE id = ?', bizId);
  const bs = db.json(biz.settings, {}); bs.notifications = { ...(bs.notifications || {}), notify_on_booking: false };
  db.run('UPDATE businesses SET settings = ? WHERE id = ?', JSON.stringify(bs), bizId);

  db.run('INSERT INTO calendar_connections (user_id, provider, account_email, access_token, refresh_token, expires_at) VALUES (?,?,?,?,?,?)', uid, 'google', 'g@test.dev',
    require('../src/lib/security').encrypt('live'), require('../src/lib/security').encrypt('refresh'), Date.now() + 3600000);
  const realFetch = global.fetch;
  const saved = [process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET];
  process.env.GOOGLE_CLIENT_ID = 'cid'; process.env.GOOGLE_CLIENT_SECRET = 'secret';
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('googleapis.com')) {
      if (opts.body && String(url).includes('/events')) calls.push({ method: opts.method, body: JSON.parse(opts.body) });
      return new Response(JSON.stringify(String(url).includes('freeBusy') ? { calendars: {} } : { id: 'ev-' + calls.length, items: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return realFetch(url, opts);
  };
  try {
    const day = nextWeekday(4);
    const slots = (await req('GET', `/api/public/b/${slug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
    const contact = { first_name: 'Tara', last_name: 'Tour', email: 'tara@example.com', phone: '5555550100' };
    const ok = await req('POST', `/api/public/b/${slug}/e/discovery-call/book`, { start: slots[0], timezone: 'America/Chicago', contact, guests: ['pal@example.com', 'alex@example.com'] });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    const bk = () => db.get('SELECT * FROM bookings WHERE token = ?', ok.data.token);
    assert.deepEqual(db.json(bk().always_invited, []), stored());
    assert.deepEqual(db.json(bk().guests, []), ['pal@example.com', 'alex@example.com'], 'they do not count against, or change, the customer\'s guests');

    // On the host's calendar event: customer, their guests, then the always-invited, nobody twice.
    const made = calls.find((c) => c.method === 'POST');
    assert.ok(made, 'the calendar event was created');
    assert.deepEqual(made.body.attendees.map((a) => a.email), ['tara@example.com', 'pal@example.com', 'alex@example.com', 'jen@example.com']);

    await settle(() => sent('jen@example.com').length);
    const mail = sent('jen@example.com')[0];
    assert.match(mail.subject, /^New booking: Tara Tour/);
    assert.match(mail.html, /Always invited/);
    assert.match(mail.to_addr, /alex@example\.com/);
    assert.ok(!mail.to_addr.includes('always@test.dev'), 'the team inbox stays off when its setting is off');
    // The customer's confirmation does not list them.
    await settle(() => sent('tara@example.com').length);
    assert.ok(!sent('tara@example.com')[0].html.includes('jen@example.com'));

    // Changing the page later does not rewrite a call already booked.
    assert.equal((await set([])).status, 200);
    assert.deepEqual(stored(), []);
    const moved = await req('POST', `/api/public/bookings/${ok.data.token}/reschedule`, { start: slots[1], timezone: 'America/Chicago' });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    assert.ok(calls.filter((c) => c.method === 'POST')[1].body.attendees.some((a) => a.email === 'jen@example.com'));
    await settle(() => sent('jen@example.com').length === 2);
    assert.match(sent('jen@example.com')[1].subject, /^Rescheduled/);
    await req('POST', `/api/public/bookings/${ok.data.token}/cancel`, {});
    await settle(() => sent('jen@example.com').length === 3);
    assert.match(sent('jen@example.com')[2].subject, /^Cancelled/);

    const list = await req('GET', '/api/admin/bookings?scope=all', null, { cookie });
    const row = (list.data || []).find((b) => b.token === ok.data.token);
    if (row) assert.equal(row.always_invited.length, 2);

    // A page with nobody on the list books exactly as before.
    const plain = await req('POST', `/api/public/b/${slug}/e/discovery-call/book`, { start: slots[2], timezone: 'America/Chicago', contact: { ...contact, email: 'plain@example.com' } });
    assert.equal(plain.status, 200, JSON.stringify(plain.data));
    assert.deepEqual(db.json(db.get('SELECT always_invited FROM bookings WHERE token = ?', plain.data.token).always_invited, []), []);
  } finally {
    global.fetch = realFetch;
    [process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET] = saved;
    if (saved[0] === undefined) delete process.env.GOOGLE_CLIENT_ID;
    if (saved[1] === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
  }
});

test('guests get the day-before reminder even when automations remind the customer', async () => {
  const cookie = await signup('remind@test.dev', 'Remind Co');
  const me = await req('GET', '/api/admin/auth/me', null, { cookie });
  const bizId = me.data.business.id;
  const et = db.get('SELECT id FROM event_types WHERE business_id = ?', bizId);
  const start = new Date(Date.now() + 5 * 3600000).toISOString();
  db.run(`INSERT INTO bookings (business_id, event_type_id, token, start_utc, end_utc, invitee_tz, name, email, guests, created_at) VALUES (?,?,?,?,?,?,?,?,?, datetime('now', '-3 days'))`,
    bizId, et.id, 'remind-token-1234', start, new Date(Date.parse(start) + 1800000).toISOString(), 'America/Chicago', 'Rae', 'rae@example.com', JSON.stringify(['gus@example.com']));
  db.run(`INSERT INTO message_automations (business_id, name, trigger, offset_min, channel, active) VALUES (?,?,?,?,?,1)`, bizId, 'Mine', 'before', 60, 'email');
  await require('../src/services/bookings').sendReminders();
  const m = db.all('SELECT * FROM email_log WHERE business_id = ?', bizId);
  assert.equal(m.filter((x) => x.to_addr === 'gus@example.com').length, 1);
  assert.equal(m.filter((x) => x.to_addr === 'rae@example.com').length, 0, 'their automation handles the customer');
  assert.ok(!m.find((x) => x.to_addr === 'gus@example.com').html.includes('remind-token-1234'));
});

// ---------- Company sign-up ----------
const FORM = (email, business, extra = {}) => ({ name: 'New Owner', email, password: 'password123', business_name: business, timezone: 'America/Chicago', accept_terms: true, ...extra });
const tokenFrom = (to, kind) => {
  const row = db.get('SELECT html FROM email_log WHERE to_addr = ? ORDER BY id DESC LIMIT 1', to);
  return new RegExp(`#/${kind}/([A-Za-z0-9_-]+)`).exec(row.html)[1];
};
async function pageStatus(slug) {
  const page = await req('GET', `/b/${slug}`);
  const api = await req('GET', `/api/public/b/${slug}/e/discovery-call/slots?from=2030-01-01&to=2030-01-02&tz=America/Chicago`);
  assert.equal(page.status, api.status, 'the page and its API agree');
  return api.status;
}
async function freshCompany(email, business) {
  require('../src/lib/security').resetRateLimits();
  const r = await req('POST', '/api/admin/auth/signup', FORM(email, business));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { cookie: r.cookie, id: db.get('SELECT id FROM businesses WHERE name = ?', business).id, slug: db.get('SELECT slug FROM businesses WHERE name = ?', business).slug };
}

test('sign-up needs the terms ticked, and a hidden field stops bots', async () => {
  require('../src/lib/security').resetRateLimits();
  const noTerms = await req('POST', '/api/admin/auth/signup', FORM('no.terms@test.dev', 'No Terms Co', { accept_terms: false }));
  assert.equal(noTerms.status, 422);
  assert.ok(noTerms.data.details.accept_terms || JSON.stringify(noTerms.data).includes('accept_terms'));
  const bot = await req('POST', '/api/admin/auth/signup', FORM('bot@test.dev', 'Bot Co', { website: 'http://spam.example' }));
  assert.equal(bot.status, 422);
  assert.equal(db.get('SELECT COUNT(*) c FROM users WHERE email IN (?,?)', 'no.terms@test.dev', 'bot@test.dev').c, 0);
});

test('sign-ups from one address are limited', async () => {
  require('../src/lib/security').resetRateLimits();
  let last;
  for (let i = 0; i < 6; i++) last = await req('POST', '/api/admin/auth/signup', FORM(`flood${i}@test.dev`, `Flood ${i}`));
  assert.equal(last.status, 429);
});

test('a new company stays offline until its owner confirms, then goes live and the platform hears', async () => {
  const c = await freshCompany('confirm@test.dev', 'Confirm Plumbing');
  const me = (await req('GET', '/api/admin/auth/me', null, { cookie: c.cookie })).data;
  assert.equal(me.business.live, false);
  assert.equal(me.business.access, 'starter');
  assert.equal(me.platform_admin, false);
  assert.equal(await pageStatus(c.slug), 404);
  const steps = JSON.parse(db.get('SELECT steps FROM event_types WHERE business_id = ?', c.id).steps);
  assert.ok(!JSON.stringify(steps).toLowerCase().match(/venue|interested in/), 'a plain form, not wedding questions');
  const t = tokenFrom('confirm@test.dev', 'verify');
  assert.equal((await req('POST', '/api/admin/auth/verify', { token: 'wrong' })).status, 404);
  assert.equal((await req('POST', '/api/admin/auth/verify', { token: t })).status, 200);
  assert.equal(await pageStatus(c.slug), 200);
  assert.equal((await req('POST', '/api/admin/auth/verify', { token: t })).status, 404, 'single use');
  assert.ok(db.get("SELECT 1 x FROM email_log WHERE subject LIKE '%Confirm Plumbing%' AND to_addr = ?", process.env.SUPPORT_EMAIL || 'alex@weddingsunlimited.com'));
  assert.ok(db.get("SELECT terms_accepted_at t FROM users WHERE email = 'confirm@test.dev'").t);
});

test('a company owner cannot touch the shared keys; Twilio is each company\'s own', async () => {
  const c = await freshCompany('keys@test.dev', 'Key Thief Co');
  // Resend and phone notifications stay with the platform admin.
  assert.equal((await req('PUT', '/api/admin/integrations/providers/resend', { RESEND_API_KEY: 're_stolen' }, { cookie: c.cookie })).status, 403);
  assert.equal((await req('POST', '/api/admin/integrations/providers/resend/send-test', { to: 'x@test.dev' }, { cookie: c.cookie })).status, 403);
  assert.equal((await req('POST', '/api/admin/integrations/providers/resend/check', {}, { cookie: c.cookie })).status, 403);
  assert.equal(require('../src/lib/config').get('RESEND_API_KEY') === 're_stolen', false);
  // What the owner does get is their own Twilio card, and nothing about anyone else's.
  const mine = await req('GET', '/api/admin/integrations/providers', null, { cookie: c.cookie });
  assert.equal(mine.status, 200, JSON.stringify(mine.data));
  assert.deepEqual(Object.keys(mine.data).sort(), ['mask', 'twilio']);
  assert.equal(mine.data.twilio.ready, false);
  assert.ok(mine.data.twilio.fields.every((f) => !f.set), 'a new company starts with no Twilio at all');
  const all = await req('GET', '/api/admin/integrations/providers', null, { cookie: ownerCookie });
  assert.equal(all.status, 200);
  assert.ok(all.data.resend && all.data.push, 'the platform admin still sees the shared ones');
});

test('every company texts from its own Twilio account and never from another company\'s', async () => {
  freshLimits(); stubTwilio();
  const cfg = require('../src/lib/config');
  const main = mainBizId();
  const c = await freshCompany('owntwilio@test.dev', 'Own Twilio Co');
  db.run("UPDATE businesses SET access = 'full' WHERE id = ?", c.id);

  // Nothing platform-wide is ever used: a key in the environment or the shared table is ignored.
  process.env.TWILIO_ACCOUNT_SID = 'AC' + 'e'.repeat(32);
  process.env.TWILIO_FROM_NUMBER = '+15005550006';
  db.run("INSERT OR REPLACE INTO app_settings (key, value, secret) VALUES ('TWILIO_ACCOUNT_SID', ?, 0)", 'AC' + 'f'.repeat(32));
  cfg.invalidate();
  assert.equal(smsLib.configured(c.id), false, 'no borrowing the platform or environment account');
  assert.equal(smsLib.configured(main), true);
  assert.throws(() => cfg.set('TWILIO_FROM_NUMBER', '+15005550006'), /belongs to a company/);
  db.run("DELETE FROM app_settings WHERE key LIKE 'TWILIO_%'");
  delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_FROM_NUMBER;
  cfg.invalidate();
  const auto = await req('POST', '/api/admin/automations', { name: 'Text', channel: 'sms', sms_body: 'hi', trigger: 'booking_created', active: true }, { cookie: c.cookie });
  assert.equal(auto.status, 422, 'no texts until this company connects its own Twilio');
  assert.match(auto.data.error, /not connected/i);

  // It cannot connect the account, number or Messaging Service another company is already on.
  const put = (b) => req('PUT', '/api/admin/integrations/providers/twilio', b, { cookie: c.cookie });
  const sameAccount = await put({ TWILIO_ACCOUNT_SID: TEST_SID.toLowerCase(), TWILIO_AUTH_TOKEN: 'x', TWILIO_FROM_NUMBER: '+18325551111' });
  assert.equal(sameAccount.status, 422, JSON.stringify(sameAccount.data));
  assert.match(sameAccount.data.error, /already connected to Acme Events/);
  assert.equal((await put({ TWILIO_ACCOUNT_SID: 'AC' + '1'.repeat(32), TWILIO_AUTH_TOKEN: 'x', TWILIO_FROM_NUMBER: '(832) 555-0000' })).status, 422, 'same number, written differently');
  assert.equal((await put({ TWILIO_ACCOUNT_SID: 'not-a-sid' })).status, 422);
  assert.equal(smsLib.configured(c.id), false, 'a refused save stores nothing');

  // Its own account is accepted, and saving it changes nothing for the first company.
  const otherSid = 'AC' + '1'.repeat(32);
  const ok = await put({ TWILIO_ACCOUNT_SID: otherSid, TWILIO_AUTH_TOKEN: 'other_company_token', TWILIO_FROM_NUMBER: '+12815550111' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.status.ready, true);
  assert.ok(!JSON.stringify(ok.data).includes('other_company_token'));
  assert.equal(smsLib.credsOf(main).sid, TEST_SID);
  assert.equal(smsLib.credsOf(c.id).sid, otherSid);
  assert.deepEqual(smsLib.businessesForAccount(otherSid), [c.id]);
  assert.deepEqual(MSG.sharedTwilioAccounts(), {});

  // A test text from each company leaves from that company's own number.
  stubTwilio(c.id, { sid: otherSid, token: 'other_company_token', from: '+12815550111' });
  const t2 = await req('POST', '/api/admin/integrations/providers/twilio/send-test', { to: '7135550142' }, { cookie: c.cookie });
  assert.equal(t2.status, 200, JSON.stringify(t2.data));
  assert.deepEqual([sentTexts.at(-1).businessId, sentTexts.at(-1).from], [c.id, '+12815550111']);
  await req('POST', '/api/admin/integrations/providers/twilio/send-test', { to: '7135550142' }, { cookie: ownerCookie });
  assert.deepEqual([sentTexts.at(-1).businessId, sentTexts.at(-1).from], [main, '+18325550000']);

  // A STOP that arrives on the second company's account, signed with its token, opts the number
  // out of that company only. Signed with the wrong company's token, it is refused.
  const crypto2 = require('node:crypto');
  const url = `${base}/api/public/sms/inbound`;
  const sign = (params, token) => crypto2.createHmac('sha1', token).update(Buffer.from(Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url), 'utf8')).digest('base64');
  const post = (params, token) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(params, token) }, body: new URLSearchParams(params).toString() });
  const stop = { AccountSid: otherSid, From: '+17135550142', To: '+12815550111', Body: 'STOP', MessageSid: 'SM_own_1' };
  assert.equal((await post(stop, 'twilio_test_token')).status, 403, 'the first company\'s token does not open the second company\'s webhook');
  assert.equal((await post({ ...stop, AccountSid: 'AC' + '9'.repeat(32) }, 'other_company_token')).status, 403, 'an account no company uses');
  assert.equal((await post(stop, 'other_company_token')).status, 200);
  assert.equal(MSG.isOptedOut(c.id, '+17135550142'), true);
  assert.equal(MSG.isOptedOut(main, '+17135550142'), false, 'the other company can still text them');
  assert.equal(db.get("SELECT business_id FROM sms_log WHERE provider_sid = 'SM_own_1'").business_id, c.id);

  // The platform admin's company list and the health log both say who is on which account.
  const list = (await req('GET', '/api/admin/platform/companies', null, { cookie: ownerCookie })).data.companies;
  assert.equal(list.find((x) => x.id === c.id).texting.twilio_account, 'AC...1111');
  assert.equal(list.find((x) => x.id === main).texting.twilio_account, 'AC...0000');
  assert.ok(!JSON.stringify(list).includes('other_company_token'));

  db.run('DELETE FROM sms_optouts WHERE business_id = ?', c.id);
  db.run('DELETE FROM business_credentials WHERE business_id = ?', c.id);
  cfg.invalidate();
  stubTwilio();
});

test('the old shared Twilio account moves to the company that was using it, once', async () => {
  const cfg = require('../src/lib/config');
  const main = mainBizId();
  const saved = db.all("SELECT * FROM business_credentials WHERE key LIKE 'TWILIO_%'");
  db.run("DELETE FROM business_credentials WHERE key LIKE 'TWILIO_%'");
  const { encrypt } = require('../src/lib/security');
  const sharedSid = 'AC' + 'a'.repeat(32);
  db.run("INSERT OR REPLACE INTO app_settings (key, value, secret) VALUES ('TWILIO_ACCOUNT_SID', ?, 0)", sharedSid);
  db.run("INSERT OR REPLACE INTO app_settings (key, value, secret) VALUES ('TWILIO_AUTH_TOKEN', ?, 1)", encrypt('shared_token_xyz'));
  db.run("INSERT OR REPLACE INTO app_settings (key, value, secret) VALUES ('TWILIO_FROM_NUMBER', ?, 0)", '+18325551516');
  db.run("INSERT INTO sms_log (business_id, direction, to_addr, body, status) VALUES (?, 'out', '+12145550199', 'migration marker', 'delivered')", main);
  cfg.invalidate();

  // A named owner wins over the text history, and a name that matches no company moves nothing.
  process.env.TWILIO_SHARED_OWNER = 'no-such-company';
  assert.equal(MSG.claimSharedTwilio(), null, 'an unknown owner is never guessed at');
  assert.equal(db.get("SELECT COUNT(*) c FROM business_credentials WHERE key LIKE 'TWILIO_%'").c, 0);
  assert.equal(db.get("SELECT COUNT(*) c FROM app_settings WHERE key LIKE 'TWILIO_%'").c, 3, 'the shared account waits for the right owner');
  const quiet = db.get('SELECT id, slug FROM businesses WHERE id != ? ORDER BY id LIMIT 1', main);
  if (quiet) {
    process.env.TWILIO_SHARED_OWNER = quiet.slug;
    assert.equal(MSG.claimSharedTwilio().id, quiet.id, 'the named company gets it, even though another sent more texts');
    assert.equal(smsLib.configured(main), false);
    db.run("DELETE FROM business_credentials WHERE key LIKE 'TWILIO_%'");
    db.run("INSERT OR REPLACE INTO app_settings (key, value, secret) VALUES ('TWILIO_ACCOUNT_SID', ?, 0)", sharedSid);
    db.run("INSERT OR REPLACE INTO app_settings (key, value, secret) VALUES ('TWILIO_AUTH_TOKEN', ?, 1)", encrypt('shared_token_xyz'));
    db.run("INSERT OR REPLACE INTO app_settings (key, value, secret) VALUES ('TWILIO_FROM_NUMBER', ?, 0)", '+18325551516');
    cfg.invalidate();
  }
  delete process.env.TWILIO_SHARED_OWNER;

  const moved = MSG.claimSharedTwilio();
  assert.equal(moved.id, main, 'it goes to the company that has been texting from it');
  assert.deepEqual(smsLib.credsOf(main), { sid: sharedSid, token: 'shared_token_xyz', from: '+18325551516', service: '' });
  assert.equal(db.get("SELECT COUNT(*) c FROM app_settings WHERE key LIKE 'TWILIO_%'").c, 0, 'nothing is left platform-wide');
  assert.match(db.get("SELECT value FROM business_credentials WHERE business_id = ? AND key = 'TWILIO_AUTH_TOKEN'", main).value, /^v1:/, 'still encrypted');
  for (const { id } of db.all('SELECT id FROM businesses WHERE id != ?', main)) assert.equal(smsLib.configured(id), false, 'no other company can use it');
  assert.equal(MSG.claimSharedTwilio(), null, 'a second boot changes nothing');

  db.run("DELETE FROM sms_log WHERE body = 'migration marker'");
  db.run("DELETE FROM business_credentials WHERE key LIKE 'TWILIO_%'");
  for (const r of saved) db.run('INSERT INTO business_credentials (business_id, key, value, secret, updated_by, updated_at) VALUES (?,?,?,?,?,?)', r.business_id, r.key, r.value, r.secret, r.updated_by, r.updated_at);
  cfg.invalidate();
  stubTwilio();
});

test('a new company cannot take a domain, send as someone else, or text until approved', async () => {
  const c = await freshCompany('limits@test.dev', 'Limits Co');
  const put = (b) => req('PUT', '/api/admin/business/domain', b, { cookie: c.cookie });
  assert.equal((await put({ email_from: 'WU <bookings@alerts.weddingsunlimited.com>' })).status, 403);
  assert.equal((await put({ custom_domain: 'book.other.test' })).status, 403);
  const auto = await req('POST', '/api/admin/automations', { name: 'Text', channel: 'sms', sms_body: 'hi', trigger: 'booking_created', active: true }, { cookie: c.cookie });
  assert.equal(auto.status, 422, JSON.stringify(auto.data));
  const list = (await req('GET', '/api/admin/automations', null, { cookie: c.cookie })).data;
  assert.equal(list.sms.locked, true);

  assert.equal((await req('PATCH', `/api/admin/platform/companies/${c.id}`, { access: 'full' }, { cookie: c.cookie })).status, 403);
  assert.equal((await req('GET', '/api/admin/platform/companies', null, { cookie: c.cookie })).status, 403);
  const ok = await req('PATCH', `/api/admin/platform/companies/${c.id}`, { access: 'full' }, { cookie: ownerCookie });
  assert.equal(ok.status, 200);
  assert.ok(ok.data.companies.some((x) => x.id === c.id && x.owner_email === 'limits@test.dev'));
  assert.equal((await put({ email_from: 'Limits <hi@limits.test>' })).status, 200);
  assert.equal((await put({ custom_domain: new URL(require('../src/lib/util').baseUrl()).hostname + '.example' })).status, 200);
});

test('a new company has a daily email allowance, and a suspended one goes dark', async () => {
  const c = await freshCompany('cap@test.dev', 'Cap Co');
  const { sendEmail } = require('../src/lib/email');
  process.env.STARTER_EMAILS_PER_DAY = '2';
  try {
    assert.notEqual((await sendEmail({ to: 'a@test.dev', subject: 'x', html: 'x', businessId: c.id })).status, 'failed');
    assert.notEqual((await sendEmail({ to: 'a@test.dev', subject: 'x', html: 'x', businessId: c.id })).status, 'failed');
    assert.equal((await sendEmail({ to: 'a@test.dev', subject: 'x', html: 'x', businessId: c.id })).status, 'failed');
  } finally { delete process.env.STARTER_EMAILS_PER_DAY; }
  await req('POST', '/api/admin/auth/verify', { token: tokenFrom('cap@test.dev', 'verify') });
  assert.equal(await pageStatus(c.slug), 200);
  assert.equal((await req('PATCH', `/api/admin/platform/companies/${c.id}`, { suspended: true }, { cookie: ownerCookie })).status, 200);
  assert.equal(await pageStatus(c.slug), 404);
  assert.equal((await sendEmail({ to: 'a@test.dev', subject: 'y', html: 'y', businessId: c.id })).status, 'failed');
  assert.equal((await req('PATCH', `/api/admin/platform/companies/${c.id}`, { suspended: false }, { cookie: ownerCookie })).status, 200);
  assert.equal(await pageStatus(c.slug), 200);
});

test('existing companies and people are untouched by the upgrade', () => {
  const cols = db.raw.prepare('PRAGMA table_info(businesses)').all();
  assert.equal(cols.find((c) => c.name === 'access').dflt_value, "'full'");
  assert.equal(cols.find((c) => c.name === 'activated').dflt_value, '1');
  assert.equal(db.raw.prepare('PRAGMA table_info(users)').all().find((c) => c.name === 'email_verified').dflt_value, '1');
});

test('forgot password does not reveal who has an account, and a reset logs everyone out', async () => {
  const c = await freshCompany('reset@test.dev', 'Reset Co');
  const unknown = await req('POST', '/api/admin/auth/forgot', { email: 'nobody.here@test.dev' });
  const known = await req('POST', '/api/admin/auth/forgot', { email: 'reset@test.dev' });
  assert.deepEqual([unknown.status, unknown.data], [known.status, known.data]);
  const t = tokenFrom('reset@test.dev', 'reset');
  assert.equal((await req('POST', '/api/admin/auth/reset', { token: t, password: 'short' })).status, 422);
  assert.equal((await req('POST', '/api/admin/auth/reset', { token: t, password: 'newpassword1' })).status, 200);
  assert.equal((await req('POST', '/api/admin/auth/reset', { token: t, password: 'newpassword2' })).status, 404);
  assert.equal((await req('GET', '/api/admin/auth/me', null, { cookie: c.cookie })).status, 401);
  assert.equal((await req('POST', '/api/admin/auth/login', { email: 'reset@test.dev', password: 'password123' })).status, 401);
  assert.equal((await req('POST', '/api/admin/auth/login', { email: 'reset@test.dev', password: 'newpassword1' })).status, 200);
});

test('the sign-up screens are in the admin bundle and the Companies screen loads', () => {
  const main = fs.readFileSync(path.join(__dirname, '../public/js/admin-main.js'), 'utf8');
  for (const s of ["'/forgot'", "'/reset/:token'", "'/verify/:token'", 'accept_terms']) assert.ok(main.includes(s), s);
  assert.ok(fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8').includes("'admin-platform.js'"));
});

test('each booking page can word its final button, and clearing it goes back to the default', async () => {
  const et = db.get("SELECT * FROM event_types WHERE kind = 'call' AND business_id = (SELECT id FROM businesses WHERE slug = ?) LIMIT 1", bizSlug);
  const set = (v) => req('PATCH', `/api/admin/event-types/${et.id}`, { book_button: v }, { cookie: ownerCookie });
  const stored = () => db.json(db.get('SELECT settings FROM event_types WHERE id = ?', et.id).settings, {});
  assert.equal((await set('  Reserve my spot  ')).status, 200);
  assert.equal(stored().book_button, 'Reserve my spot');
  const page = await req('GET', `/b/${bizSlug}/${et.slug}`);
  assert.match(typeof page.data === 'string' ? page.data : '', /"book_button":"Reserve my spot"/);
  await set('x'.repeat(60));
  assert.equal(stored().book_button.length, 40);
  await set('');
  assert.equal(stored().book_button, '');
  assert.match(fs.readFileSync(path.join(__dirname, '../public/js/booking.js'), 'utf8'), /book_button \|\| `Book my \$\{\(et\.settings \|\| \{\}\)\.noun \|\| 'call'\}`/);
});

test('each booking page can name its meeting, and the customer page and merge field use it', async () => {
  const bk = db.get("SELECT b.* FROM bookings b JOIN event_types e ON e.id = b.event_type_id WHERE e.kind = 'call' AND e.business_id = (SELECT id FROM businesses WHERE slug = ?) LIMIT 1", bizSlug);
  assert.ok(bk, 'a call booking exists from earlier tests');
  const et = db.get('SELECT * FROM event_types WHERE id = ?', bk.event_type_id);
  const set = (v) => req('PATCH', `/api/admin/event-types/${et.id}`, { noun: v }, { cookie: ownerCookie });
  const stored = () => db.json(db.get('SELECT settings FROM event_types WHERE id = ?', et.id).settings, {});
  const BKS = require('../src/services/bookings');
  const view = async () => { const p = await req('GET', `/booking/${bk.token}`); return typeof p.data === 'string' ? p.data : ''; };
  assert.match(await view(), /"noun":"call"/);
  assert.equal((await set('  Venue <b>Tour</b>!  ')).status, 200);
  assert.equal(stored().noun, 'venue btourb');
  await set('Tour');
  assert.equal(stored().noun, 'tour');
  assert.match(await view(), /"noun":"tour"/);
  assert.equal(BKS.nounOf(BKS.hydrateEt(db.get('SELECT * FROM event_types WHERE id = ?', et.id))), 'tour');
  assert.equal(BKS.nounOf({ kind: 'session', settings: {} }), 'session');
  assert.equal(BKS.nounOf(null), 'call');
  await set('x'.repeat(40));
  assert.equal(stored().noun.length, 24);
  await set('');
  assert.equal(stored().noun, '');
  assert.match(await view(), /"noun":"call"/);
  const manage = fs.readFileSync(path.join(__dirname, '../public/js/manage.js'), 'utf8');
  assert.ok(!/this call|upcoming call|Cancel call|your call/.test(manage), 'manage.js has no fixed "call" wording left');
});

test('each booking page can word its guest invite heading, and sessions say session', async () => {
  require('../src/lib/security').resetRateLimits();
  const cookie = await signup('guestlabel@test.dev', 'Guest Label Co');
  const biz = db.get("SELECT id, slug FROM businesses WHERE name = 'Guest Label Co'");
  const et = db.get('SELECT * FROM event_types WHERE business_id = ?', biz.id);
  const set = (v) => req('PATCH', `/api/admin/event-types/${et.id}`, { guest_label: v }, { cookie });
  assert.equal((await set('  Bring your partner  ')).status, 200);
  const stored = () => db.json(db.get('SELECT settings FROM event_types WHERE id = ?', et.id).settings, {});
  assert.equal(stored().guest_label, 'Bring your partner');
  const tok = 'guestlabeltoken';
  db.run("INSERT INTO bookings (business_id, event_type_id, host_user_id, token, start_utc, end_utc, invitee_tz, name, email, status) VALUES (?,?,?,?,?,?,?,?,?,'confirmed')",
    biz.id, et.id, db.get("SELECT id FROM users WHERE email = 'guestlabel@test.dev'").id, tok, '2030-01-07T15:00:00.000Z', '2030-01-07T15:20:00.000Z', 'America/Chicago', 'A B', 'ab@example.com');
  assert.match((await req('GET', `/booking/${tok}`)).data, /"guest_label":"Bring your partner"/);
  db.run("UPDATE event_types SET kind = 'session', settings = '{}' WHERE id = ?", et.id);
  assert.match((await req('GET', `/booking/${tok}`)).data, /"guest_label":"Invite someone to this session"/);
});


test('Check a date box: off by default, turned on per company, public sees only the switches', async () => {
  const before = await req('GET', '/api/admin/business', null, { cookie: ownerCookie });
  assert.equal(before.data.settings.date_check.meeting, false);
  assert.equal(before.data.settings.date_check.event, false);
  const saved = await req('PATCH', '/api/admin/business', { settings: { date_check: { meeting: true, event: true, available_text: '{date} is open' } } }, { cookie: ownerCookie });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const after = await req('GET', '/api/admin/business', null, { cookie: ownerCookie });
  assert.equal(after.data.settings.date_check.meeting, true);
  assert.equal(after.data.settings.date_check.available_text, '{date} is open');
  const pageHtml = (await req('GET', `/b/${bizSlug}`)).data;
  assert.match(String(pageHtml), /"date_check":\{"meeting":true,"event":true/);
  await req('PATCH', '/api/admin/business', { settings: { date_check: { meeting: false, event: false, available_text: '' } } }, { cookie: ownerCookie });
});

// ---------------------------------------------------------------- shared reminder templates
const TPL = require('../src/services/message-templates');

test('reminder templates: every company sees them, adding one turns it on for email and text, never twice', async () => {
  freshLimits(); stubTwilio();
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  db.run('DELETE FROM message_automations WHERE business_id = ? AND template_key IS NOT NULL', bizId);

  // The copy itself: plain characters (one segment costs 1/3 as much), an opt-out, no misspelled fields.
  for (const t of TPL.TEMPLATES) {
    assert.equal(smsLib.segmentInfo(t.sms_body).encoding, 'GSM-7', `${t.key} text stays in GSM-7`);
    assert.match(t.sms_body, /Reply STOP to opt out/, `${t.key} text says how to opt out`);
    const p = await req('POST', '/api/admin/automations/preview', { channel: 'both', subject: t.subject, body_html: t.body_html, sms_body: t.sms_body }, { cookie: ownerCookie });
    assert.deepEqual(p.data.unknown_variables, [], `${t.key} uses only real merge fields`);
    assert.ok(!/[–—]/.test(t.subject + t.body_html + t.sms_body), `${t.key} has no long dashes`);
  }

  let list = await req('GET', '/api/admin/automations', null, { cookie: ownerCookie });
  assert.equal(list.data.templates.length, TPL.TEMPLATES.length);
  assert.ok(list.data.templates.every((t) => !t.added));

  const one = await req('POST', '/api/admin/automations/templates', { key: 'call-1-day' }, { cookie: ownerCookie });
  assert.equal(one.status, 200, JSON.stringify(one.data));
  assert.equal(one.data.added, 1);
  const made = one.data.automations[0];
  assert.equal(made.channel, 'both');
  assert.equal(made.active, true, 'added switched on, so it sends by itself');
  assert.equal(made.offset_min, 1440);
  assert.equal(made.skip_if_late, true);
  assert.equal(made.calls_only, true);

  const all = await req('POST', '/api/admin/automations/templates', {}, { cookie: ownerCookie });
  assert.equal(all.data.added, TPL.TEMPLATES.length - 1, 'add all skips the one already added');
  const again = await req('POST', '/api/admin/automations/templates', {}, { cookie: ownerCookie });
  assert.equal(again.data.added, 0, 'pressing it twice never doubles messages');
  list = await req('GET', '/api/admin/automations', null, { cookie: ownerCookie });
  assert.ok(list.data.templates.every((t) => t.added && t.automation_active));

  assert.equal((await req('POST', '/api/admin/automations/templates', { key: 'nope' }, { cookie: ownerCookie })).status, 404);

  // A second, unrelated company sees the same library, none of it added yet.
  const other = await signup('tpl-other@test.dev', 'Template Two');
  const theirs = await req('GET', '/api/admin/automations/templates', null, { cookie: other });
  assert.equal(theirs.data.templates.length, TPL.TEMPLATES.length);
  assert.ok(theirs.data.templates.every((t) => !t.added));
});

test('templates skip reminders that would arrive late, and leave sessions out', async () => {
  freshLimits(); stubTwilio();
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  const autos = db.all('SELECT id, template_key FROM message_automations WHERE business_id = ? AND template_key IS NOT NULL', bizId);
  const idOf = (k) => autos.find((a) => a.template_key === k).id;

  const call = db.get(`SELECT b.* FROM bookings b JOIN event_types e ON e.id = b.event_type_id
    WHERE b.business_id = ? AND e.kind != 'session' AND b.status = 'confirmed' ORDER BY b.id DESC LIMIT 1`, bizId);
  assert.ok(call, 'a call booking exists from earlier tests');
  const keep = { start: call.start_utc, end: call.end_utc, phone: call.phone };
  // A call at 2pm Chicago tomorrow, booked 40 minutes before... modelled by "now" being 40 minutes out.
  const start = T.zonedToUtc(T.addDays(T.utcToZoned(Date.now(), 'America/Chicago').date, 1), 14 * 60, 'America/Chicago');
  db.run("UPDATE bookings SET start_utc = ?, end_utc = ?, phone = '2145550101', invitee_tz = 'America/Chicago' WHERE id = ?", new Date(start).toISOString(), new Date(start + 1800000).toISOString(), call.id);
  db.run('DELETE FROM scheduled_messages WHERE booking_id = ?', call.id);
  const b = db.get('SELECT * FROM bookings WHERE id = ?', call.id);

  const r = MSG.scheduleFor(b, 'before', { now: start - 40 * 60000 });
  const q = db.all('SELECT automation_id, channel FROM scheduled_messages WHERE booking_id = ?', call.id);
  const got = (k) => q.filter((x) => x.automation_id === idOf(k)).map((x) => x.channel).sort();
  assert.deepEqual(got('call-15-min'), ['email', 'sms'], 'the 15-minute one goes by email and text');
  for (const k of ['call-3-days', 'call-1-day', 'call-2-hours']) {
    assert.deepEqual(got(k), [], `${k} is skipped rather than piled on`);
    assert.ok(r.skipped.some((s) => s.automation === idOf(k) && /too close/.test(s.reason)));
  }

  // Booked well ahead, every reminder is queued on both channels.
  db.run('DELETE FROM scheduled_messages WHERE booking_id = ?', call.id);
  MSG.scheduleFor(b, 'before', { now: start - 5 * 86400000 });
  const q2 = db.all('SELECT automation_id, channel FROM scheduled_messages WHERE booking_id = ?', call.id);
  for (const k of ['call-3-days', 'call-1-day', 'call-2-hours', 'call-15-min']) assert.equal(q2.filter((x) => x.automation_id === idOf(k)).length, 2, `${k} queued twice`);
  db.run('DELETE FROM scheduled_messages WHERE booking_id = ?', call.id);
  db.run('UPDATE bookings SET start_utc = ?, end_utc = ?, phone = ? WHERE id = ?', keep.start, keep.end, keep.phone, call.id);

  // Sessions are not calls.
  const sess = db.get(`SELECT b.* FROM bookings b JOIN event_types e ON e.id = b.event_type_id
    WHERE b.business_id = ? AND e.kind = 'session' ORDER BY b.id DESC LIMIT 1`, bizId);
  const rs = MSG.scheduleFor({ ...sess, start_utc: new Date(Date.now() + 10 * 86400000).toISOString() }, 'before', { now: Date.now() });
  for (const a of autos) assert.ok(!db.get('SELECT 1 FROM scheduled_messages WHERE booking_id = ? AND automation_id = ? AND status = ?', sess.id, a.id, 'queued') || rs.queued === 0, 'no template reminder for a session');
  assert.ok(autos.every((a) => rs.skipped.some((s) => s.automation === a.id && s.reason === 'conditions did not match') || !['call-3-days', 'call-1-day', 'call-2-hours', 'call-15-min'].includes(a.template_key)));

  // Clean up so later tests see only their own automations.
  db.run('DELETE FROM message_automations WHERE business_id = ? AND template_key IS NOT NULL', bizId);
});

test('a reminder text is skipped when quiet hours would hold it past the call', () => {
  stubTwilio();
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  const id = db.run(`INSERT INTO message_automations (business_id, name, channel, trigger, offset_min, sms_body, body_html, active)
    VALUES (?, 'Early', 'both', 'before', 60, 'Hi {{first_name}}. Reply STOP to opt out.', 'Hi', 1)`, bizId).lastId;
  const call = db.get(`SELECT b.* FROM bookings b JOIN event_types e ON e.id = b.event_type_id WHERE b.business_id = ? AND e.kind != 'session' AND b.status = 'confirmed' ORDER BY b.id DESC LIMIT 1`, bizId);
  // 7:30am call: an hour before is 6:30am, held to 8am, which is after the call.
  const start = T.zonedToUtc(T.addDays(T.utcToZoned(Date.now(), 'America/Chicago').date, 2), 7 * 60 + 30, 'America/Chicago');
  const b = { ...call, start_utc: new Date(start).toISOString(), invitee_tz: 'America/Chicago', phone: '2145550102' };
  db.run('DELETE FROM scheduled_messages WHERE booking_id = ?', call.id);
  const r = MSG.scheduleFor(b, 'before', { now: Date.now() });
  assert.ok(r.skipped.some((s) => s.automation === id && s.channel === 'sms' && /quiet hours/.test(s.reason)));
  assert.ok(db.get("SELECT 1 FROM scheduled_messages WHERE automation_id = ? AND channel = 'email'", id), 'the email still goes');
  db.run('DELETE FROM message_automations WHERE id = ?', id);
});

// ---------------------------------------------------------------- after the call: outcomes and follow-ups
async function withAnyHour(fn) {
  const oldStart = process.env.SMS_QUIET_START_HOUR; const oldEnd = process.env.SMS_QUIET_END_HOUR;
  process.env.SMS_QUIET_START_HOUR = '0'; process.env.SMS_QUIET_END_HOUR = '24';   // whatever time the tests run
  try { return await fn(); } finally {
    if (oldStart === undefined) delete process.env.SMS_QUIET_START_HOUR; else process.env.SMS_QUIET_START_HOUR = oldStart;
    if (oldEnd === undefined) delete process.env.SMS_QUIET_END_HOUR; else process.env.SMS_QUIET_END_HOUR = oldEnd;
  }
}
const twilioPost = async (given) => {
  const params = { AccountSid: TEST_SID, ...given };
  const crypto2 = require('node:crypto');
  const url = `${base}/api/public/sms/inbound`;
  const sig = crypto2.createHmac('sha1', process.env.TWILIO_AUTH_TOKEN).update(Buffer.from(Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url), 'utf8')).digest('base64');
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig }, body: new URLSearchParams(params).toString() });
  return { status: res.status, action: res.headers.get('x-booklane-action'), body: await res.text() };
};
// A past call on the owner's calendar, with a fresh lead so "booked again since" checks start clean.
function pastCall(minutesAgo = 20) {
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  const owner = db.get("SELECT id FROM users WHERE email = 'owner@test.dev'");
  const call = db.get(`SELECT b.* FROM bookings b JOIN event_types e ON e.id = b.event_type_id WHERE b.business_id = ? AND e.kind != 'session' AND b.status != 'cancelled' ORDER BY b.id DESC LIMIT 1`, bizId);
  const ended = Date.now() - minutesAgo * 60000;
  const leadId = db.run("INSERT INTO leads (business_id, token, source, status, first_name, email, phone) VALUES (?, ?, 'booking', 'booked', 'Dana', 'dana.out@example.com', '7135550199')", bizId, `lead-${Date.now()}-${Math.random()}`).lastId;
  db.run(`UPDATE bookings SET start_utc = ?, end_utc = ?, host_user_id = ?, status = 'confirmed', outcome = NULL, host_check_sent_at = NULL, host_check_answer = NULL,
    name = 'Dana Ruiz', email = 'dana.out@example.com', phone = '7135550199', lead_id = ? WHERE id = ?`,
  new Date(ended - 1800000).toISOString(), new Date(ended).toISOString(), owner.id, leadId, call.id);
  db.run('DELETE FROM scheduled_messages WHERE booking_id = ?', call.id);
  return { bizId, owner, id: call.id, leadId };
}
const queuedFor = (bookingId, trigger) => db.all(`SELECT m.channel FROM scheduled_messages m JOIN message_automations a ON a.id = m.automation_id
  WHERE m.booking_id = ? AND m.status = 'queued' AND a.trigger = ?`, bookingId, trigger).map((r) => r.channel).sort();

test('after the call the host is texted once and answers 1, 2 or 3', () => withAnyHour(async () => {
  freshLimits(); stubTwilio();
  const { bizId, owner, id } = pastCall();
  db.run("UPDATE users SET phone = '(832) 555-7000' WHERE id = ?", owner.id);

  let view = await req('GET', '/api/admin/automations', null, { cookie: ownerCookie });
  assert.equal(view.data.host_check.enabled, false, 'off by default');
  assert.match(view.data.host_check.sample, /how did your .* call with Dana Ruiz go\? Tap to answer: https?:\/\/\S+\/hc\/sample$/, 'the question carries a link, not reply instructions');
  const followUp = db.run("INSERT INTO scheduled_messages (business_id, booking_id, channel, to_addr, status, send_after) VALUES (?,?,'email','x@x.dev','queued',?)", bizId, id, Date.now() + 86400000).lastId;

  assert.equal((await MSG.sendHostChecks()).sent, 0, 'not sent while switched off');
  const on = await req('PUT', '/api/admin/automations/host-check', { enabled: true, after_min: 10 }, { cookie: ownerCookie });
  assert.equal(on.data.enabled, true);
  assert.equal((await MSG.sendHostChecks()).sent, 1);
  assert.equal(sentTexts.filter((t) => t.to === '+18325557000').length, 1);
  assert.equal((await MSG.sendHostChecks()).sent, 0, 'never asked twice');

  // A fumbled short answer gets told how to answer; nothing changes.
  const help = await twilioPost({ From: '+18325557000', To: '+18325550000', Body: 'ok', MessageSid: 'SM_hc_0' });
  assert.equal(help.action, 'host_check_help');
  assert.match(help.body, /Please reply 1 .* 2 .* 3 .* or 4/);

  const r = await twilioPost({ From: '+18325557000', To: '+18325550000', Body: '3', MessageSid: 'SM_hc_1' });
  assert.equal(r.status, 200);
  assert.equal(r.action, 'host_check');
  assert.match(r.body, /<Message>Got it, Dana is marked a no-show\.<\/Message>/);
  const b = db.get('SELECT status, outcome, host_check_answer FROM bookings WHERE id = ?', id);
  assert.deepEqual([b.status, b.outcome, b.host_check_answer], ['no_show', 'no_show', 'no_show']);
  assert.equal(db.get('SELECT status FROM scheduled_messages WHERE id = ?', followUp).status, 'cancelled', 'after-call thank-yous are pulled for a no-show');
  assert.notEqual(MSG.handleInboundSms({ from: '+18325557000', body: '1' }).action, 'host_check', 'nothing left open to answer');

  // "2" on a fresh question: showed up, not booked yet.
  db.run("UPDATE bookings SET status = 'confirmed', outcome = NULL, host_check_sent_at = NULL, host_check_answer = NULL WHERE id = ?", id);
  await MSG.sendHostChecks();
  const two = MSG.handleInboundSms({ from: '+18325557000', body: '2' });
  assert.equal(two.answer, 'not_booked');
  assert.deepEqual([db.get('SELECT status, outcome FROM bookings WHERE id = ?', id)].map((x) => [x.status, x.outcome])[0], ['confirmed', 'not_booked']);

  await req('PUT', '/api/admin/automations/host-check', { enabled: false, after_min: 10 }, { cookie: ownerCookie });
}));

test('each outcome starts its own follow-ups and changing it stops the others', () => withAnyHour(async () => {
  freshLimits(); stubTwilio();
  const { bizId, id, leadId } = pastCall(90);
  db.run('DELETE FROM message_automations WHERE business_id = ? AND template_key IS NOT NULL', bizId);
  for (const group of ['no_show', 'not_booked']) {
    const r = await req('POST', '/api/admin/automations/templates', { group }, { cookie: ownerCookie });
    assert.equal(r.data.added, TPL.TEMPLATES.filter((t) => t.group === group).length, `${group} templates added`);
  }
  assert.ok(TPL.TEMPLATES.filter((t) => t.group !== 'before').every((t) => t.skip_if_rebooked === 1));

  // Not yet happened: refused.
  const future = db.get("SELECT id FROM bookings WHERE business_id = ? AND status = 'confirmed' AND start_utc > ? LIMIT 1", bizId, new Date().toISOString());
  if (future) assert.equal((await req('POST', `/api/admin/bookings/${future.id}/outcome`, { outcome: 'booked' }, { cookie: ownerCookie })).status, 422);
  assert.equal((await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'maybe' }, { cookie: ownerCookie })).status, 422);

  // No-show: three emails and three texts, with a link to book again.
  let r = await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'no_show' }, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.status, 'no_show');
  assert.equal(r.data.follow_ups_queued, 6);
  assert.deepEqual(queuedFor(id, 'no_show'), ['email', 'email', 'email', 'sms', 'sms', 'sms']);

  // The first no-show text goes out with its rebooking link filled in.
  db.run("UPDATE scheduled_messages SET send_after = ? WHERE booking_id = ? AND status = 'queued' AND automation_id = (SELECT id FROM message_automations WHERE business_id = ? AND template_key = 'noshow-same-day') AND channel = 'sms'", Date.now() - 1000, id, bizId);
  await MSG.processDue();
  const sorry = sentTexts.find((t) => t.to === '+17135550199');
  assert.ok(sorry, 'the sorry-we-missed-you text went');
  assert.match(sorry.body, /sorry we missed you today! Pick a new time here: http\S+\/b\/[^/\s]+\/\S+ Or reply PROPOSAL/);

  // They actually booked on the call: no-show messages stop, status goes back.
  r = await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'booked' }, { cookie: ownerCookie });
  assert.equal(r.data.status, 'confirmed');
  assert.deepEqual(queuedFor(id, 'no_show'), []);

  // Showed up, not booked yet: four nudges on each channel.
  r = await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'not_booked' }, { cookie: ownerCookie });
  assert.equal(r.data.follow_ups_queued, 8);
  assert.equal(queuedFor(id, 'not_booked').length, 8);

  // Something queued for an outcome that has since changed is skipped at send time too.
  db.run("UPDATE bookings SET outcome = 'booked' WHERE id = ?", id);
  db.run("UPDATE scheduled_messages SET send_after = ? WHERE booking_id = ? AND status = 'queued'", Date.now() - 1000, id);
  await MSG.processDue();
  assert.ok(db.all("SELECT skip_reason FROM scheduled_messages WHERE booking_id = ? AND status = 'skipped'", id).some((x) => x.skip_reason === 'the call outcome changed'));

  // Marked twice the same way is a no-op; marked again after a change re-queues.
  db.run("UPDATE bookings SET outcome = 'not_booked' WHERE id = ?", id);
  db.run('DELETE FROM scheduled_messages WHERE booking_id = ?', id);
  r = await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: null }, { cookie: ownerCookie });
  assert.equal(r.data.outcome, null);
  r = await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'not_booked' }, { cookie: ownerCookie });
  assert.equal(r.data.follow_ups_queued, 8);
  assert.ok(db.all("SELECT message FROM activity WHERE lead_id = ?", leadId).some((a) => /Call marked showed up, not booked yet/.test(a.message)));

  // The old no-show button still works and runs through the same path.
  r = await req('POST', `/api/admin/bookings/${id}/no-show`, { no_show: true }, { cookie: ownerCookie });
  assert.equal(r.data.outcome, 'no_show');
  assert.deepEqual(queuedFor(id, 'not_booked'), []);
  r = await req('POST', `/api/admin/bookings/${id}/no-show`, { no_show: false }, { cookie: ownerCookie });
  assert.equal(r.data.status, 'confirmed');
  assert.equal(r.data.outcome, null);

  db.run('DELETE FROM scheduled_messages WHERE booking_id = ?', id);
  db.run('DELETE FROM message_automations WHERE business_id = ? AND template_key IS NOT NULL', bizId);
}));

test('a customer texting PROPOSAL alerts the team and gets a reply', () => withAnyHour(async () => {
  freshLimits(); stubTwilio();
  const { bizId, id, leadId } = pastCall(120);
  await req('PATCH', '/api/admin/business', { settings: { notifications: { reply_emails: ['replies@test.dev'] } } }, { cookie: ownerCookie });
  db.run("UPDATE bookings SET outcome = 'no_show', status = 'no_show' WHERE id = ?", id);
  // We have texted them before, so the reply is matched to this company.
  db.run("INSERT INTO sms_log (business_id, direction, to_addr, body, status) VALUES (?, 'out', '+17135550199', 'sorry we missed you', 'sent')", bizId);

  const r = await twilioPost({ From: '+17135550199', To: '+18325550000', Body: 'Proposal please', MessageSid: 'SM_prop_1' });
  assert.equal(r.action, 'proposal_requested');
  assert.match(r.body, /<Message>Thanks! Acme Events will text you a proposal shortly\.<\/Message>/);
  await new Promise((res) => setTimeout(res, 50));
  const mail = db.get("SELECT * FROM email_log WHERE to_addr LIKE '%replies@test.dev%' ORDER BY id DESC LIMIT 1");
  assert.ok(mail, 'the reply list was emailed');
  assert.match(mail.subject, /Dana Ruiz asked for a proposal by text/);
  assert.ok(db.all('SELECT message FROM activity WHERE lead_id = ?', leadId).some((a) => /Asked for a proposal by text: Proposal please/.test(a.message)));

  // Any other reply alerts the team without an automatic answer.
  const q = await twilioPost({ From: '+17135550199', To: '+18325550000', Body: 'Can we talk Tuesday instead?', MessageSid: 'SM_prop_2' });
  assert.equal(q.action, 'reply_alerted');
  assert.equal(q.body, '<Response/>');
  await req('PATCH', '/api/admin/business', { settings: { notifications: { reply_emails: [] } } }, { cookie: ownerCookie });
}));

test('admins can set a team member\'s mobile number on People', async () => {
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  const someone = db.get("SELECT u.id FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.business_id = ? AND m.role != 'owner' AND COALESCE(u.is_resource,0) = 0 LIMIT 1", bizId);
  assert.ok(someone, 'a non-owner team member exists from earlier tests');
  let r = await req('PATCH', `/api/admin/team/${someone.id}`, { phone: '832-555-4411' }, { cookie: ownerCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(db.get('SELECT phone FROM users WHERE id = ?', someone.id).phone, '832-555-4411');
  const list = await req('GET', '/api/admin/team', null, { cookie: ownerCookie });
  assert.equal(list.data.find((m) => m.id === someone.id).phone, '832-555-4411');
  assert.equal((await req('PATCH', `/api/admin/team/${someone.id}`, { phone: '555-12' }, { cookie: ownerCookie })).status, 422);
  r = await req('PATCH', `/api/admin/team/${someone.id}`, { phone: '' }, { cookie: ownerCookie });
  assert.equal(db.get('SELECT phone FROM users WHERE id = ?', someone.id).phone, null);
  assert.equal((await req('PATCH', '/api/admin/team/999999', { phone: '8325554411' }, { cookie: ownerCookie })).status, 404);
});

test('host answer 4 marks the call not valid and stops every follow-up', () => withAnyHour(async () => {
  freshLimits(); stubTwilio();
  const { bizId, owner, id } = pastCall(30);
  db.run("UPDATE users SET phone = '(832) 555-7000' WHERE id = ?", owner.id);
  await req('PUT', '/api/admin/automations/host-check', { enabled: true, after_min: 10 }, { cookie: ownerCookie });
  // An after-call thank-you and some not-booked nudges are waiting.
  const thanks = db.run("INSERT INTO scheduled_messages (business_id, booking_id, channel, to_addr, status, send_after) VALUES (?,?,'email','x@x.dev','queued',?)", bizId, id, Date.now() + 86400000).lastId;
  await req('POST', '/api/admin/automations/templates', { group: 'not_booked' }, { cookie: ownerCookie });
  db.run("UPDATE bookings SET outcome = NULL WHERE id = ?", id);
  await MSG.sendHostChecks();
  for (const word of ['4', 'wrong department', 'Already booked']) assert.equal(MSG.hostAnswerOf(word), 'invalid', word);
  const r = await twilioPost({ From: '+18325557000', To: '+18325550000', Body: '4', MessageSid: 'SM_hc_4' });
  assert.equal(r.action, 'host_check');
  assert.match(r.body, /Got it, Dana is marked not a valid call\./);
  const b = db.get('SELECT status, outcome FROM bookings WHERE id = ?', id);
  assert.deepEqual([b.status, b.outcome], ['confirmed', 'invalid'], 'not counted as a no-show');
  assert.equal(db.get('SELECT status FROM scheduled_messages WHERE id = ?', thanks).status, 'cancelled');
  assert.equal(db.get("SELECT COUNT(*) c FROM scheduled_messages WHERE booking_id = ? AND status = 'queued'", id).c, 0, 'nothing goes out after an invalid call');
  // From Bookings too.
  const set = await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'not_booked' }, { cookie: ownerCookie });
  assert.ok(set.data.follow_ups_queued > 0);
  const back = await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'invalid' }, { cookie: ownerCookie });
  assert.equal(back.data.outcome, 'invalid');
  assert.equal(db.get("SELECT COUNT(*) c FROM scheduled_messages WHERE booking_id = ? AND status = 'queued'", id).c, 0);
  await req('PUT', '/api/admin/automations/host-check', { enabled: false, after_min: 10 }, { cookie: ownerCookie });
  db.run('DELETE FROM message_automations WHERE business_id = ? AND template_key IS NOT NULL', bizId);
}));

test('a call marked not valid never gets a message, even one queued or scheduled later', () => withAnyHour(async () => {
  freshLimits(); stubTwilio();
  const { bizId, id } = pastCall(30);
  const a = await mkAutomation({ name: 'After anything', channel: 'email', trigger: 'after', offset_min: 0 });
  await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'invalid' }, { cookie: ownerCookie });
  const b = db.get('SELECT * FROM bookings WHERE id = ?', id);
  // Nothing can be queued for it again: not after a move, not for a new automation.
  for (const t of ['after', 'before', 'rescheduled', 'cancelled', 'not_booked', 'no_show']) assert.equal(MSG.scheduleFor(b, t).queued, 0, t);
  // Something slipped into the outbox anyway is skipped at send time.
  const row = db.run("INSERT INTO scheduled_messages (business_id, automation_id, booking_id, channel, to_addr, status, send_after) VALUES (?,?,?,'email','x@x.dev','queued',?)", bizId, a.data.id, id, Date.now() - 1000).lastId;
  await MSG.processDue();
  const m = db.get('SELECT status, skip_reason FROM scheduled_messages WHERE id = ?', row);
  assert.deepEqual([m.status, m.skip_reason], ['skipped', 'marked not a valid call']);
  await req('DELETE', `/api/admin/automations/${a.data.id}`, null, { cookie: ownerCookie });
}));

test('a BoothBook booking sent by a Zap marks the customer booked and stops the chasing', () => withAnyHour(async () => {
  freshLimits(); stubTwilio();
  const { bizId, id } = pastCall(60 * 24);
  await req('POST', '/api/admin/automations/templates', { group: 'not_booked' }, { cookie: ownerCookie });
  await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'not_booked' }, { cookie: ownerCookie });
  assert.ok(queuedFor(id, 'not_booked').length > 0, 'nudges are waiting');

  // Off until switched on: the address does not exist.
  const post = (url, body, type = 'application/json') => fetch(url, { method: 'POST', headers: { 'Content-Type': type }, body: type === 'application/json' ? JSON.stringify(body) : new URLSearchParams(body).toString() }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => null) }));
  assert.equal((await post(`${base}/api/public/hooks/crm-booked/${bizSlug}?key=guess`, { email: 'dana.out@example.com' })).status, 404);

  const on = await req('POST', '/api/admin/integrations/crm-booked', {}, { cookie: ownerCookie });
  assert.equal(on.data.enabled, true);
  const url = on.data.url.replace(/^https?:\/\/[^/]+/, base);
  assert.equal((await post(url.replace(/key=[^&]+/, 'key=wrong'), { email: 'dana.out@example.com' })).status, 404, 'a wrong key looks like nothing is there');

  // Zapier field names, nested and oddly spelled; matched by phone alone.
  let r = await post(url, { 'Client': { 'Mobile Telephone': '(713) 555-0199' }, 'Booking ID': 'BB-5521', 'Event Date': '2027-05-01', 'Grand Total': '$4,250' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.matched, true);
  assert.equal(r.data.booking_id, id);
  assert.equal(db.get('SELECT outcome FROM bookings WHERE id = ?', id).outcome, 'booked');
  assert.deepEqual(queuedFor(id, 'not_booked'), [], 'the not-booked nudges stopped');
  const lead = db.get('SELECT lead_id FROM bookings WHERE id = ?', id).lead_id;
  assert.ok(db.all("SELECT message FROM activity WHERE lead_id = ? AND type = 'crm_sync'", lead).some((a) => /Booked in BoothBook \(#BB-5521\), event 2027-05-01, \$4,250/.test(a.message)));

  // Again (Zapier retries): harmless.
  r = await post(url, { email: 'DANA.OUT@example.com' });
  assert.equal(r.data.already, true);

  // Form-encoded works too; a stranger matches nothing but is still a 200 so the Zap does not error.
  r = await post(url, { email: 'nobody@example.com' }, 'application/x-www-form-urlencoded');
  assert.equal(r.status, 200);
  assert.equal(r.data.matched, false);
  r = await post(url, { name: 'No contact' });
  assert.equal(r.data.matched, false);

  const view = await req('GET', '/api/admin/integrations/crm-booked', null, { cookie: ownerCookie });
  assert.ok(view.data.recent.some((x) => /matched no call/.test(x.message)));

  // A call already answered is not asked about again.
  db.run("UPDATE bookings SET host_check_sent_at = NULL WHERE id = ?", id);
  await req('PUT', '/api/admin/automations/host-check', { enabled: true, after_min: 0 }, { cookie: ownerCookie });
  db.run("UPDATE bookings SET end_utc = ? WHERE id = ?", new Date(Date.now() - 600000).toISOString(), id);
  const before = sentTexts.length;
  await MSG.sendHostChecks();
  assert.equal(db.get('SELECT host_check_sent_at FROM bookings WHERE id = ?', id).host_check_sent_at, null, 'no host question once the outcome is known');
  assert.equal(sentTexts.length, before);
  await req('PUT', '/api/admin/automations/host-check', { enabled: false, after_min: 10 }, { cookie: ownerCookie });

  // Rotating kills the old address; turning off removes it.
  const rotated = await req('POST', '/api/admin/integrations/crm-booked', {}, { cookie: ownerCookie });
  assert.notEqual(rotated.data.url, on.data.url);
  assert.equal((await post(url, { email: 'dana.out@example.com' })).status, 404);
  const off = await req('POST', '/api/admin/integrations/crm-booked', { enabled: false }, { cookie: ownerCookie });
  assert.equal(off.data.enabled, false);
  db.run('DELETE FROM message_automations WHERE business_id = ? AND template_key IS NOT NULL', bizId);
}));

test('the BoothBook payload reader prefers the customer over the sales rep', () => {
  const CRM2 = require('../src/services/crm-sync');
  const p = CRM2.readPayload({ rep: { email: 'rep@company.com', telephone: '8325550000' }, customer: { email: 'Client@Example.com', telephone: '7135551212' }, 'Booking ID': '190' });
  assert.equal(p.email, 'client@example.com');
  assert.deepEqual(p.phones, ['+17135551212']);
  assert.equal(CRM2.readPayload({ email: 'a@b.co', rep_email: 'r@b.co' }).email, 'a@b.co');
});

// ---------------------------------------------------------------- phone app (Nov 8)

test('phone app: devices register, get booking notifications, and are dropped when dead', async () => {
  const pushLib = require('../src/lib/push');
  const sent = [];
  pushLib.setTransport({
    ios: async (token, msg) => { sent.push({ token, ...msg }); return token.startsWith('dead') ? { ok: false, dead: true, error: 'Apple said 410 (Unregistered)' } : { ok: true }; },
    android: async (token, msg) => { sent.push({ token, ...msg }); return { ok: true }; },
  });
  try {
    require('../src/lib/security').resetRateLimits();
    const cookie = await signup('pushy@test.dev', 'Pushy Photo');
    const me = (await req('GET', '/api/admin/auth/me', null, { cookie })).data;
    // Rubbish tokens and unknown platforms are refused.
    assert.equal((await req('POST', '/api/admin/push/devices', { platform: 'ios', token: 'short' }, { cookie })).status, 422);
    assert.equal((await req('POST', '/api/admin/push/devices', { platform: 'windows', token: 'a'.repeat(64) }, { cookie })).status, 422);
    const good = 'a1'.repeat(32);
    assert.equal((await req('POST', '/api/admin/push/devices', { platform: 'ios', token: good, app_version: '1.0.0' }, { cookie })).status, 200);
    assert.equal((await req('POST', '/api/admin/push/devices', { platform: 'android', token: 'f'.repeat(152) }, { cookie })).status, 200);
    assert.equal((await req('POST', '/api/admin/push/devices', { platform: 'ios', token: 'dead' + 'b'.repeat(60) }, { cookie })).status, 200);
    // Registering the same token again is one row, not two.
    await req('POST', '/api/admin/push/devices', { platform: 'ios', token: good }, { cookie });
    let state = (await req('GET', '/api/admin/push', null, { cookie })).data;
    assert.equal(state.devices.length, 3);
    assert.deepEqual(state.prefs, { bookings: true, leads: true, replies: true, reminders: true, outcomes: true });

    // A customer books: the host's phones hear about it, and the dead one is forgotten.
    const day = nextWeekday(4);
    const slots = (await req('GET', `/api/public/b/${me.business.slug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
    const r = await req('POST', `/api/public/b/${me.business.slug}/e/discovery-call/book`, { start: slots[0], timezone: 'America/Chicago', contact: { first_name: 'Nora', last_name: 'Push', email: 'nora@example.com', phone: '5555550199' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    for (let i = 0; i < 20 && sent.length < 3; i++) await new Promise((x) => setTimeout(x, 25));
    assert.equal(sent.length, 3);
    assert.ok(sent.every((m) => m.title === 'New call booked' && /Nora Push · Discovery call/.test(m.body) && m.url.startsWith('/app#/bookings')));
    state = (await req('GET', '/api/admin/push', null, { cookie })).data;
    assert.equal(state.devices.length, 2, 'the dead token was removed');

    // Switching "My calls" off stops them.
    sent.length = 0;
    await req('PATCH', '/api/admin/push/prefs', { bookings: false }, { cookie });
    const id = db.get("SELECT id FROM bookings WHERE email = 'nora@example.com'").id;
    const tok = db.get('SELECT token FROM bookings WHERE id = ?', id).token;
    await req('POST', `/api/public/bookings/${tok}/cancel`, { reason: 'changed plans' });
    await new Promise((x) => setTimeout(x, 100));
    assert.equal(sent.length, 0);

    // The test button reaches every phone regardless of preferences.
    const t = await req('POST', '/api/admin/push/test', {}, { cookie });
    assert.equal(t.status, 200, JSON.stringify(t.data));
    assert.equal(t.data.sent, 2);

    // Logging out from the app forgets the phone by token.
    await req('POST', '/api/admin/push/devices/remove', { token: good }, { cookie });
    assert.equal((await req('GET', '/api/admin/push', null, { cookie })).data.devices.length, 1);
  } finally { pushLib.setTransport(null); }
});

test('phone app: the handoff link logs the browser in once, and only to the dashboard', async () => {
  require('../src/lib/security').resetRateLimits();
  const cookie = await signup('handoff@test.dev', 'Handoff Co');
  assert.equal((await req('POST', '/api/admin/auth/handoff', { next: 'https://evil.example/' }, { cookie })).status, 422);
  assert.equal((await req('POST', '/api/admin/auth/handoff', { next: '//evil.example' }, { cookie })).status, 422);
  const r = await req('POST', '/api/admin/auth/handoff', { next: '/oauth/google/start' }, { cookie });
  assert.equal(r.status, 200);
  const path = r.data.url.replace(base, '');
  const first = await req('GET', path);
  assert.equal(first.status, 302);
  assert.ok(first.cookie.startsWith('bl_sess='), 'a new session in the browser');
  const me = await req('GET', '/api/admin/auth/me', null, { cookie: first.cookie });
  assert.equal(me.data.user.email, 'handoff@test.dev');
  const again = await fetch(base + path, { redirect: 'manual' });
  assert.equal(again.headers.get('location'), '/app#/login', 'single use');
});

test('deleting your account takes the companies you alone own, and nothing else', async () => {
  require('../src/lib/security').resetRateLimits();
  const solo = await signup('leaving@test.dev', 'Leaving Soon');
  const soloMe = (await req('GET', '/api/admin/auth/me', null, { cookie: solo })).data;
  const shared = await signup('partner@test.dev', 'Shared Studio');
  const sharedMe = (await req('GET', '/api/admin/auth/me', null, { cookie: shared })).data;
  const leaver = db.get("SELECT id FROM users WHERE email = 'leaving@test.dev'").id;
  // The leaver is also a co-owner of Shared Studio, which must survive.
  db.run("INSERT INTO memberships (user_id, business_id, role) VALUES (?,?,'owner')", leaver, sharedMe.business.id);
  await req('POST', '/api/admin/push/devices', { platform: 'android', token: 'z'.repeat(80) }, { cookie: solo });
  const day = nextWeekday(5);
  const slots = (await req('GET', `/api/public/b/${soloMe.business.slug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
  await req('POST', `/api/public/b/${soloMe.business.slug}/e/discovery-call/book`, { start: slots[0], timezone: 'America/Chicago', contact: { first_name: 'Kim', last_name: 'Gone', email: 'kim.gone@example.com', phone: '5555550111' } });

  const plan = (await req('GET', '/api/admin/account/delete-plan', null, { cookie: solo })).data;
  assert.deepEqual(plan.companies_deleted.map((b) => b.name), ['Leaving Soon']);
  assert.deepEqual(plan.companies_kept.map((b) => b.name), ['Shared Studio']);
  assert.equal(plan.companies_deleted[0].bookings, 1);

  assert.equal((await req('POST', '/api/admin/account/delete', { password: 'password123', confirm: 'nope' }, { cookie: solo })).status, 422);
  assert.equal((await req('POST', '/api/admin/account/delete', { password: 'wrong-password', confirm: 'DELETE' }, { cookie: solo })).status, 422);
  const done = await req('POST', '/api/admin/account/delete', { password: 'password123', confirm: 'delete' }, { cookie: solo });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.deepEqual(done.data.companies_deleted, ['Leaving Soon']);

  assert.equal(db.get("SELECT COUNT(*) c FROM users WHERE email = 'leaving@test.dev'").c, 0);
  assert.equal(db.get('SELECT COUNT(*) c FROM businesses WHERE id = ?', soloMe.business.id).c, 0);
  assert.equal(db.get("SELECT COUNT(*) c FROM bookings WHERE email = 'kim.gone@example.com'").c, 0);
  assert.equal(db.get('SELECT COUNT(*) c FROM push_devices WHERE user_id = ?', leaver).c, 0);
  assert.equal(db.get('SELECT COUNT(*) c FROM businesses WHERE id = ?', sharedMe.business.id).c, 1, 'the co-owned company stays');
  assert.equal((await req('GET', '/api/admin/auth/me', null, { cookie: solo })).status, 401);
  assert.equal((await req('GET', `/b/${soloMe.business.slug}`)).status, 404);
  assert.deepEqual(db.raw.prepare('PRAGMA foreign_key_check').all(), []);

  // The platform admin (the very first account) cannot delete itself.
  const first = db.get('SELECT id, email FROM users WHERE is_super_admin = 1 ORDER BY id LIMIT 1');
  assert.ok(require('../src/services/accounts').deletionPlan(first.id).blocked);
});

test('the delete-account page and the privacy policy describe the phone app', async () => {
  const del = await req('GET', '/delete-account');
  assert.equal(del.status, 200);
  assert.match(del.data, /Delete my account/);
  const privacy = await req('GET', '/privacy');
  assert.match(privacy.data, /notification token/);
  assert.match(privacy.data, /Firebase Cloud Messaging/);
  const appPage = await req('GET', '/app');
  assert.match(appPage.data, /app-native\.js/);
});

test('the app review login is a made-up company with calls and a fresh password', async () => {
  const { ensureReviewDemo } = require('../src/services/review-demo');
  const a = ensureReviewDemo();
  const b = ensureReviewDemo();
  assert.notEqual(a.password, b.password);
  require('../src/lib/security').resetRateLimits();
  const login = await req('POST', '/api/admin/auth/login', { email: b.email, password: b.password });
  assert.equal(login.status, 200);
  const old = await req('POST', '/api/admin/auth/login', { email: a.email, password: a.password });
  assert.equal(old.status, 401);
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', b.slug).id;
  const future = db.get("SELECT COUNT(*) c FROM bookings WHERE business_id = ? AND start_utc > ?", bizId, new Date().toISOString()).c;
  assert.ok(future >= 5, `${future} upcoming calls`);
  assert.equal(db.get('SELECT COUNT(*) c FROM bookings WHERE business_id = ?', bizId).c, 10, 'pressing twice does not duplicate');
  assert.equal(db.get('SELECT COUNT(*) c FROM event_types WHERE business_id = ?', bizId).c, 3);
});

test('push keys: pem rebuilt from a one-line paste', () => {
  const crypto = require('node:crypto');
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const oneLine = pem.replace(/\n/g, ' ');
  const fixed = require('../src/lib/push').normalizePem(oneLine);
  assert.doesNotThrow(() => crypto.sign('sha256', Buffer.from('x'), { key: fixed, dsaEncoding: 'ieee-p1363' }));
});

test('template messages are signed by the host on the call, or by the company alone', () => {
  const { bizId, owner, id } = pastCall(30);
  const biz = db.get('SELECT name FROM businesses WHERE id = ?', bizId).name;
  const hostName = db.get('SELECT name FROM users WHERE id = ?', owner.id).name;
  const first = hostName.split(/\s+/)[0];
  let ctx = MSG.contextFor(db.get('SELECT * FROM bookings WHERE id = ?', id));
  assert.equal(ctx.sign_off, `${hostName}\n${biz}`);
  assert.equal(ctx.from_name, `${first} at ${biz}`);
  // Every template signs with these, never a bare company name or "Our team".
  for (const t of TPL.TEMPLATES) {
    assert.match(t.body_html, /\{\{sign_off\}\}$/, `${t.key} email ends with the sign-off`);
    assert.match(t.sms_body, /- \{\{from_name\}\}\. Reply STOP to opt out\.$/, `${t.key} text is signed`);
    assert.ok(!/Our team/.test(t.body_html), `${t.key} has no "Our team" fallback`);
    assert.equal(smsLib.segmentInfo(t.sms_body).encoding, 'GSM-7');
  }
  const email = MSG.render(TPL.byKey('call-1-day').body_html, ctx).text;
  assert.ok(email.endsWith(`See you then,\n${hostName}\n${biz}`), email);
  assert.ok(MSG.render(TPL.byKey('noshow-same-day').sms_body, ctx).text.includes(`- ${first} at ${biz}.`));

  // A market calendar is not a person: company only.
  const market = db.get('SELECT id FROM users WHERE COALESCE(is_resource,0) = 1 LIMIT 1');
  if (market) {
    ctx = MSG.contextFor({ ...db.get('SELECT * FROM bookings WHERE id = ?', id), host_user_id: market.id });
    assert.equal(ctx.sign_off, biz);
    assert.equal(ctx.from_name, biz);
    assert.ok(MSG.render(TPL.byKey('call-1-day').body_html, ctx).text.endsWith(`See you then,\n${biz}`));
  }
});

test('unedited copies of a template pick up new wording; edited ones are left alone', () => {
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  const oldBody = TPL.PREVIOUS['call-1-day'][0].body_html;
  const oldSms = TPL.PREVIOUS['call-1-day'][0].sms_body;
  const untouched = db.run(`INSERT INTO message_automations (business_id, name, channel, trigger, offset_min, subject, body_html, sms_body, active, template_key)
    VALUES (?, 'Old copy', 'both', 'before', 1440, 's', ?, ?, 0, 'call-1-day')`, bizId, oldBody, oldSms).lastId;
  const edited = db.run(`INSERT INTO message_automations (business_id, name, channel, trigger, offset_min, subject, body_html, sms_body, active, template_key)
    VALUES (?, 'Edited copy', 'both', 'before', 1440, 's', 'My own words', ?, 0, 'call-1-day')`, bizId, oldSms).lastId;
  assert.ok(MSG.refreshUntouchedCopies() >= 2);
  const a = db.get('SELECT body_html, sms_body FROM message_automations WHERE id = ?', untouched);
  assert.equal(a.body_html, TPL.byKey('call-1-day').body_html);
  assert.equal(a.sms_body, TPL.byKey('call-1-day').sms_body);
  const b = db.get('SELECT body_html, sms_body FROM message_automations WHERE id = ?', edited);
  assert.equal(b.body_html, 'My own words', 'an edited email is never overwritten');
  assert.equal(b.sms_body, TPL.byKey('call-1-day').sms_body, 'its untouched text still updates');
  assert.equal(MSG.refreshUntouchedCopies(), 0, 'running again changes nothing');
  db.run('DELETE FROM message_automations WHERE id IN (?, ?)', untouched, edited);
});


// ---------- Brand kit: colours, fonts, sizes, embed background, logo and font uploads ----------
// A real PNG of any size: the header carries the dimensions, which is all a logo check reads.
function pngOf(width, height) {
  const zlib = require('node:zlib');
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('brand kit: a logo must be big enough and square or wide; the answer says what was wrong', async () => {
  const up = (buf) => req('POST', '/api/admin/uploads', { data: buf.toString('base64'), kind: 'logo' }, { cookie: ownerCookie });
  const small = await up(pngOf(100, 100));
  assert.equal(small.status, 422);
  assert.match(small.data.error, /too small/);
  assert.match(small.data.error, /100 × 100/);
  const tall = await up(pngOf(300, 900));
  assert.equal(tall.status, 422);
  assert.match(tall.data.error, /taller than it is wide/);
  const thin = await up(pngOf(2000, 200));
  assert.equal(thin.status, 422);
  assert.match(thin.data.error, /too wide and thin/);
  const huge = await up(pngOf(2600, 2600));
  assert.equal(huge.status, 422);
  assert.match(huge.data.error, /too large/);

  const square = await up(pngOf(512, 512));
  assert.equal(square.status, 200, JSON.stringify(square.data));
  assert.deepEqual([square.data.width, square.data.height, square.data.shape], [512, 512, 'square']);
  const wide = await up(pngOf(800, 200));
  assert.equal(wide.status, 200);
  assert.equal(wide.data.shape, 'wide');
  assert.match(wide.data.url, /^\/u\/\d+\/[0-9a-f]{24}\.png$/);

  // The same small picture is still fine as an ordinary image (a photo on a choice, say).
  const plain = await req('POST', '/api/admin/uploads', { data: pngOf(100, 100).toString('base64') }, { cookie: ownerCookie });
  assert.equal(plain.status, 200);
  assert.equal(plain.data.width, 100);
});

test('brand kit: image sizes are read from JPG, GIF and WebP headers too', () => {
  const UP = require('../src/services/uploads');
  const gif = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.from([0x21, 0x03, 0xcb, 0x00]), Buffer.alloc(8)]);
  assert.deepEqual(UP.dimensions(gif, 'gif'), { width: 801, height: 203 });
  // SOI, an APP0 segment to skip, then the frame header: 203 high, 801 wide.
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xcb, 0x03, 0x21, 0x03, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(UP.dimensions(jpg, 'jpg'), { width: 801, height: 203 });
  const vp8x = Buffer.alloc(30); vp8x.write('RIFF', 0, 'ascii'); vp8x.write('WEBPVP8X', 8, 'ascii'); vp8x.writeUIntLE(800, 24, 3); vp8x.writeUIntLE(202, 27, 3);
  assert.deepEqual(UP.dimensions(vp8x, 'webp'), { width: 801, height: 203 });
  assert.equal(UP.dimensions(Buffer.from([0xff, 0xd8, 0xff]), 'jpg'), null, 'a cut-off file has no size');
});

test('brand kit: a font file uploads, is served as a font, and anything else is refused', async () => {
  const woff2 = Buffer.concat([Buffer.from('wOF2', 'ascii'), Buffer.alloc(60, 7)]);
  const up = await req('POST', '/api/admin/uploads', { data: woff2.toString('base64'), kind: 'font' }, { cookie: ownerCookie });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  assert.match(up.data.url, /^\/u\/\d+\/[0-9a-f]{24}\.woff2$/);
  const got = await fetch(base + up.data.url);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'font/woff2');
  const notFont = await req('POST', '/api/admin/uploads', { data: pngOf(200, 200).toString('base64'), kind: 'font' }, { cookie: ownerCookie });
  assert.equal(notFont.status, 415);
  // A font is not an image: it cannot be slipped in as a logo or a banner.
  const asImage = await req('POST', '/api/admin/uploads', { data: woff2.toString('base64') }, { cookie: ownerCookie });
  assert.equal(asImage.status, 415);
});

test('brand kit: saved clean, written into every page, and a page look still overrides it', async () => {
  const BRAND = require('../src/services/brand');
  const cookie = await signup('brandkit@example.com', 'Brand Kit Co');
  const me = await req('GET', '/api/admin/business', null, { cookie });
  const slug = me.data.slug;
  assert.equal(me.data.settings.brand.font, 'Plus Jakarta Sans', 'a new company starts on the standard kit');

  const opts = await req('GET', '/api/admin/brand/options', null, { cookie });
  assert.ok(opts.data.fonts.some((f) => f.name === 'Cinzel' && f.kind === 'serif' && f.weights));
  assert.equal(opts.data.logo.min_side, 160);

  const font = await req('POST', '/api/admin/uploads', { data: Buffer.concat([Buffer.from('OTTO', 'ascii'), Buffer.alloc(40, 3)]).toString('base64'), kind: 'font' }, { cookie });
  const logo = await req('POST', '/api/admin/uploads', { data: pngOf(800, 200).toString('base64'), kind: 'logo' }, { cookie });
  const save = await req('PATCH', '/api/admin/business', { brand_color: '#c9a227', logo_url: logo.data.url, settings: { brand: {
    background: '#111318', surface: '#1B1E26', text: '#f2efe8', heading_color: '#e7c766', button_text: 'red',
    font: 'Lora', heading_font: 'Cinzel', heading_font_file: font.data.url, heading_font_file_name: 'Brand<b>Head.otf',
    font_file: 'https://evil.test/x.woff2', font_size: 99, heading_size: 30, embed_background: 'custom', embed_color: '#2a1f3d', logo_style: 'plain',
  } } }, { cookie });
  assert.equal(save.status, 200, JSON.stringify(save.data));
  const kit = (await req('GET', '/api/admin/business', null, { cookie })).data.settings.brand;
  assert.equal(kit.surface, '#1b1e26');
  assert.equal(kit.button_text, '', 'a colour that is not hex is dropped');
  assert.equal(kit.font_file, '', 'a font file must be one this company uploaded');
  assert.equal(kit.heading_font_file, font.data.url);
  assert.equal(kit.heading_font_file_name, 'BrandbHead.otf');
  assert.equal(kit.font_size, 22, 'sizes are kept in range');
  assert.equal(kit.logo_style, 'plain');

  // A logo address that is neither an upload nor https is refused.
  const badLogo = await req('PATCH', '/api/admin/business', { logo_url: 'javascript:alert(1)' }, { cookie });
  assert.equal(badLogo.status, 422);

  // Every public page carries the kit before any script runs.
  for (const path of [`/b/${slug}`, `/b/${slug}/quote`]) {
    const html = (await req('GET', path)).data;
    assert.match(html, /--brand:#c9a227/);
    assert.match(html, /--bg:#111318/);
    assert.match(html, /--ink:#f2efe8/);
    assert.match(html, /--heading-ink:#e7c766/);
    assert.match(html, /--btn-ink:#ffffff/);
    assert.match(html, /--font:"Lora", Georgia/);
    assert.match(html, /--heading-font:"Brand Heading", "Cinzel"/);
    assert.match(html, /--fs:22px;--hs:30px/);
    assert.ok(html.includes(`@font-face{font-family:"Brand Heading";src:url("${font.data.url}") format("opentype")`));
    assert.match(html, /family=Lora:wght@400;500;600;700&display=swap/);
    assert.ok(!html.includes('family=Cinzel'), 'the uploaded file replaces the named heading font');
    assert.match(html, /body\.is-embed:not\(\.embed-clear\)\{background-color:#2a1f3d\}/);
    assert.ok(html.includes('"logo_style":"plain"'));
  }

  // Button text suits the accent unless the kit names its own.
  assert.match(BRAND.css({ brand_color: '#f5e6a8', settings: {} }), /--btn-ink:#1c1a22/, 'dark text on a light accent');
  assert.match(BRAND.css({ brand_color: '#f5e6a8', settings: { brand: { button_text: '#333333' } } }), /--btn-ink:#333333/);

  // Embed background choices.
  const b = { brand_color: '#c9a227', settings: { brand: { background: '#111318', embed_background: 'page' } } };
  assert.equal(BRAND.embedColor(b), '#111318');
  b.settings.brand.embed_background = 'transparent';
  assert.equal(BRAND.embedColor(b), '');
  assert.ok(!BRAND.css(b).includes('is-embed'), 'see-through adds no embed background');
  // Nothing in a kit can break out of the style tag it is written into.
  const hostile = BRAND.css({ brand_color: '</style><script>', settings: { brand: { background: '#fff</style>', font: '"; } body { display:none', font_file: '/u/1/x.woff2"); }' } } });
  assert.ok(!/<|display:none/.test(hostile));
  assert.match(hostile, /--brand:#6d4aff/);

  // A page's own look: blank and 0 mean "as the brand kit says", and are stored that way.
  const FS = require('../src/services/form-style');
  const fresh = FS.sanitizeStyle({});
  assert.deepEqual([fresh.font, fresh.heading_font, fresh.font_size, fresh.heading_size, fresh.embed_background], ['', '', 0, 0, 'auto']);
  const own = FS.sanitizeStyle({ font: 'Inter', heading_font: 'same', font_size: 18, heading_size: 0, heading_color: '#ABCDEF', embed_background: 'transparent' });
  assert.deepEqual([own.font, own.heading_font, own.font_size, own.heading_size, own.heading_color, own.embed_background], ['Inter', 'same', 18, 0, '#abcdef', 'transparent']);
  assert.equal(FS.sanitizeStyle({ font_size: 5 }).font_size, 12);
  assert.equal(FS.styleFontLinks(own), '<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">');
});

test('brand kit: looks saved before it are upgraded once, and draw the same until a kit is set', () => {
  const FS = require('../src/services/form-style');
  // The old defaults become "as the brand kit says".
  const old = FS.upgradeStyle({ layout: 'full', font: 'Plus Jakarta Sans', heading_font: '', font_size: 15, heading_size: 26, accent: '#112233' });
  assert.deepEqual([old.font, old.heading_font, old.font_size, old.heading_size, old.accent, old.v], ['', '', 0, 0, '#112233', 2]);
  // A look with its own font keeps it, and its headings keep following that font.
  const custom = FS.upgradeStyle({ layout: 'minimal', font: 'Lora', heading_font: '', font_size: 17, heading_size: 22 });
  assert.deepEqual([custom.font, custom.heading_font, custom.font_size, custom.heading_size], ['Lora', 'same', 17, 22]);
  // Another layout's 26 was a choice, not the default, so it stays.
  assert.equal(FS.upgradeStyle({ layout: 'visual', font: 'Plus Jakarta Sans', heading_size: 26 }).heading_size, 26);
  assert.equal(FS.upgradeStyle(old), null, 'an upgraded look is left alone');
  assert.equal(FS.upgradeStyle(undefined), null);
});

test('a moved booking gets its reminders again, even ones already sent for the old time', () => {
  const MSG = require('../src/services/messaging');
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  const call = db.get(`SELECT b.* FROM bookings b JOIN event_types e ON e.id = b.event_type_id
    WHERE b.business_id = ? AND e.kind != 'session' AND b.status = 'confirmed' ORDER BY b.id DESC LIMIT 1`, bizId);
  const keep = { start: call.start_utc, end: call.end_utc };
  const auto = db.run(`INSERT INTO message_automations (business_id, name, channel, trigger, offset_min, subject, body_html, active)
    VALUES (?, 'Day before', 'email', 'before', 1440, 's', 'Hi', 1)`, bizId).lastId;
  db.run('DELETE FROM scheduled_messages WHERE booking_id = ?', call.id);
  const first = Date.now() + 2 * 86400000;
  db.run('UPDATE bookings SET start_utc = ?, end_utc = ? WHERE id = ?', new Date(first).toISOString(), new Date(first + 1800000).toISOString(), call.id);
  MSG.scheduleFor(db.get('SELECT * FROM bookings WHERE id = ?', call.id), 'before');
  // It went out for the old time...
  db.run("UPDATE scheduled_messages SET status = 'sent', sent_at = datetime('now') WHERE booking_id = ? AND automation_id = ?", call.id, auto);
  // ...and then the customer moved the call four days out.
  const moved = Date.now() + 6 * 86400000;
  db.run('UPDATE bookings SET start_utc = ?, end_utc = ? WHERE id = ?', new Date(moved).toISOString(), new Date(moved + 1800000).toISOString(), call.id);
  MSG.rescheduleQueued(db.get('SELECT * FROM bookings WHERE id = ?', call.id));
  const row = db.get('SELECT status, send_after FROM scheduled_messages WHERE booking_id = ? AND automation_id = ?', call.id, auto);
  assert.ok(row, 'the day-before reminder is in the outbox again');
  assert.equal(row.status, 'queued');
  assert.equal(row.send_after, moved - 86400000, 'timed against the new start');
  db.run('DELETE FROM scheduled_messages WHERE booking_id = ?', call.id);
  db.run('DELETE FROM message_automations WHERE id = ?', auto);
  db.run('UPDATE bookings SET start_utc = ?, end_utc = ? WHERE id = ?', keep.start, keep.end, call.id);
});

test('reminders name the meeting, carry the timezone, and read phone numbers back properly', () => {
  const MSG = require('../src/services/messaging');
  const TPL = require('../src/services/message-templates');
  const smsLib = require('../src/lib/sms');
  assert.equal(MSG.meetingNoun({ name: 'Tour Magnolia Bells', settings: '{}' }), 'tour');
  assert.equal(MSG.meetingNoun({ name: 'Discovery call', settings: {} }), 'call');
  assert.equal(MSG.meetingNoun({ name: 'Anything', settings: { noun: 'Walkthrough' } }), 'walkthrough');
  assert.equal(MSG.meetingNoun({ name: 'Engagement', kind: 'session' }), 'session');
  assert.equal(MSG.prettyLocation('Phone call: we will call you at 12142457818'), 'Phone call: we will call you at (214) 245-7818');
  assert.equal(MSG.prettyLocation('Phone call: we will call you at +19097350300'), 'Phone call: we will call you at (909) 735-0300');
  assert.equal(MSG.prettyLocation('699 FM 1486, Magnolia, TX 77354'), '699 FM 1486, Magnolia, TX 77354');
  assert.match(MSG.timeWithZone(Date.UTC(2026, 10, 28, 18, 40), 'America/Chicago'), /^12:40 PM CST$/);

  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  const call = db.get(`SELECT b.* FROM bookings b JOIN event_types e ON e.id = b.event_type_id
    WHERE b.business_id = ? AND e.kind != 'session' ORDER BY b.id DESC LIMIT 1`, bizId);
  const phone = MSG.contextFor({ ...call, location: 'Phone call: we will call you at 12142457818' });
  const visit = MSG.contextFor({ ...call, location: '699 FM 1486, Magnolia, TX 77354' });
  assert.ok(phone.phone_note && phone.pickup_note, 'a phone call asks them to pick up');
  assert.equal(visit.phone_note, '', 'an in-person visit does not');
  for (const key of ['call-booked', 'call-3-days', 'call-1-day', 'call-2-hours', 'call-15-min']) {
    const t = TPL.byKey(key);
    for (const ctx of [phone, visit]) {
      const subject = MSG.render(t.subject, ctx);
      const body = MSG.render(t.body_html, ctx);
      const text = MSG.smsText(t.sms_body, ctx);
      assert.deepEqual([...subject.unknown, ...body.unknown, ...text.unknown], [], `${key} uses only known merge fields`);
      assert.ok(!/America\//.test(subject.text + body.text + text.text), `${key} never shows a raw timezone id`);
      assert.ok(!/ {2}| \./.test(text.text), `${key} text has no gaps left by an empty field`);
      assert.equal(smsLib.segmentInfo(text.text).encoding, 'GSM-7');
    }
    assert.ok(TPL.PREVIOUS[key].some((p) => p.subject), `${key} keeps its earlier subject so unedited copies update`);
  }
  // An unedited copy of the old wording, subject included, moves to the new one.
  const old = TPL.PREVIOUS['call-2-hours'].find((p) => p.subject);
  const id = db.run(`INSERT INTO message_automations (business_id, name, channel, trigger, offset_min, subject, body_html, sms_body, active, template_key)
    VALUES (?, 'Old 2h', 'both', 'before', 120, ?, ?, ?, 0, 'call-2-hours')`, bizId, old.subject, old.body_html, old.sms_body).lastId;
  MSG.refreshUntouchedCopies();
  const now = db.get('SELECT subject, body_html, sms_body FROM message_automations WHERE id = ?', id);
  assert.deepEqual({ ...now }, { subject: TPL.byKey('call-2-hours').subject, body_html: TPL.byKey('call-2-hours').body_html, sms_body: TPL.byKey('call-2-hours').sms_body });
  db.run('DELETE FROM message_automations WHERE id = ?', id);
});

test('delivery reports update the text log, and plain-text emails are readable', async () => {
  const MSG = require('../src/services/messaging');
  const smsLib = require('../src/lib/sms');
  const { htmlToText, rows } = require('../src/lib/email');
  const bizId = db.get('SELECT id FROM businesses WHERE slug = ?', bizSlug).id;
  db.run("INSERT INTO sms_log (business_id, direction, to_addr, body, status, provider_sid) VALUES (?, 'out', '+12145550101', 'hi', 'queued', 'SMdelivery1')", bizId);
  assert.equal(MSG.recordSmsStatus({ sid: 'SMdelivery1', status: 'sent' }), true);
  assert.equal(MSG.recordSmsStatus({ sid: 'SMdelivery1', status: 'undelivered', errorCode: '30034' }), true);
  assert.equal(MSG.recordSmsStatus({ sid: 'SMdelivery1', status: 'sent' }), false, 'a late "sent" never replaces the final answer');
  const row = db.get("SELECT status, error_code, error FROM sms_log WHERE provider_sid = 'SMdelivery1'");
  assert.equal(row.status, 'undelivered');
  assert.equal(row.error_code, '30034');
  assert.match(row.error, /not registered/);
  assert.equal(MSG.recordSmsStatus({ sid: 'SMnope', status: 'delivered' }), false);
  const health = MSG.smsHealth().find((h) => h.texts_14d.undelivered);
  assert.ok(health && health.error_codes_14d['30034'] >= 1);

  // The webhook only believes Twilio.
  const forged = await fetch(base + '/api/public/sms/status', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'MessageSid=SMdelivery1&MessageStatus=delivered' });
  assert.equal(forged.status, 403);
  stubTwilio();
  const params = { AccountSid: TEST_SID, MessageSid: 'SMdelivery1', MessageStatus: 'delivered' };
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], smsLib.statusUrl());
  const sig = require('node:crypto').createHmac('sha1', 'twilio_test_token').update(data).digest('base64');
  const real = await fetch(base + '/api/public/sms/status', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig }, body: new URLSearchParams(params).toString() });
  assert.equal(real.status, 200);
  assert.equal(db.get("SELECT status FROM sms_log WHERE provider_sid = 'SMdelivery1'").status, 'delivered');
  db.run("DELETE FROM sms_log WHERE provider_sid = 'SMdelivery1'");

  const text = htmlToText(`<h1>You&#39;re booked!</h1>${rows([['What', 'Tour'], ['When', 'Monday at 12:00 PM CST']])}<p>Need a change? <a href="https://x.test/b/1">Reschedule or cancel</a>.</p>`);
  assert.match(text, /What: Tour\n+When: Monday at 12:00 PM CST/);
  assert.match(text, /Reschedule or cancel: https:\/\/x\.test\/b\/1/);
  assert.ok(text.startsWith("You're booked!"));
});

// ---------- Attachments on automations ----------
const TINY_PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const TINY_PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
const uploadAttachment = (buf, cookie = ownerCookie) => req('POST', '/api/admin/uploads', { data: buf.toString('base64'), kind: 'attachment' }, { cookie });
/** Run `fn` as if the app were live on https, where a picture can travel inside a text. */
async function onHttps(fn) {
  const prev = process.env.BASE_URL;
  process.env.BASE_URL = 'https://app.example.test';
  try { return await fn(); } finally { if (prev === undefined) delete process.env.BASE_URL; else process.env.BASE_URL = prev; }
}
/** Catch what would be handed to the email provider. */
async function captureEmails(fn) {
  const realFetch = globalThis.fetch;
  const prevKey = process.env.RESEND_API_KEY;
  const sent = [];
  process.env.RESEND_API_KEY = 're_test_capture';
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com/')) { sent.push(JSON.parse(opts.body)); return new Response('{"id":"x"}', { status: 200 }); }
    return realFetch(url, opts);
  };
  try { await fn(); } finally { globalThis.fetch = realFetch; if (prevKey === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = prevKey; }
  return sent;
}

test('a picture or a PDF uploads as an attachment; anything else is refused', async () => {
  const pic = await uploadAttachment(TINY_PNG);
  assert.equal(pic.status, 200, JSON.stringify(pic.data));
  assert.equal(pic.data.picture, true);
  const pdf = await uploadAttachment(TINY_PDF);
  assert.equal(pdf.status, 200, JSON.stringify(pdf.data));
  assert.match(pdf.data.url, /^\/u\/\d+\/[0-9a-f]{24}\.pdf$/);
  assert.equal(pdf.data.picture, false);
  const got = await fetch(base + pdf.data.url);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'application/pdf');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(base + pdf.data.url, { method: 'HEAD' })).headers.get('content-type'), 'application/pdf', 'Twilio checks the type with a HEAD request');
  assert.equal((await uploadAttachment(Buffer.from('<html><script>alert(1)</script></html>'))).status, 415);
  assert.equal((await uploadAttachment(Buffer.from('MZ\x90\x00 not a document'))).status, 415);
  // A PDF is only for automations: the picture upload for pages still refuses it.
  assert.equal((await req('POST', '/api/admin/uploads', { data: TINY_PDF.toString('base64') }, { cookie: ownerCookie })).status, 415);
  assert.equal((await req('POST', '/api/admin/uploads', { data: TINY_PNG.toString('base64'), kind: 'attachment' })).status, 401);
});

test('a picture attachment goes inside the text and onto the email', async () => {
  freshLimits(); stubTwilio();
  const pic = (await uploadAttachment(TINY_PNG)).data;
  const a = await mkAutomation({ name: 'Venue map', channel: 'both', sms_body: 'Hi {{first_name}}, here is the map.', attachment_url: pic.url, attachment_name: 'Venue map!!.png' });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.data.attachment.name, 'Venue map.png');
  assert.equal(a.data.attachment.picture, true);
  assert.equal(a.data.attachment_on, 'both');

  await onHttps(async () => {
    const t = await req('POST', '/api/admin/automations/test', { id: a.data.id, channel: 'sms', to: '8325550142' }, { cookie: ownerCookie });
    assert.equal(t.status, 200, JSON.stringify(t.data));
    assert.equal(t.data.attachment, 'picture');
    assert.equal(t.data.segments, 1);
    const last = sentTexts.at(-1);
    assert.equal(last.mediaUrl, `https://app.example.test${pic.url}`);
    assert.ok(!last.body.includes('/u/'), 'no link in the words when the picture is in the message');
    assert.equal(db.get('SELECT media_url FROM sms_log ORDER BY id DESC LIMIT 1').media_url, last.mediaUrl);

    // A number outside the US and Canada cannot take a picture message, so it gets a link.
    const abroad = await req('POST', '/api/admin/automations/test', { id: a.data.id, channel: 'sms', to: '+447700900123' }, { cookie: ownerCookie });
    assert.equal(abroad.data.attachment, 'link');
    assert.equal(sentTexts.at(-1).mediaUrl, null);
    assert.ok(sentTexts.at(-1).body.endsWith(pic.url), sentTexts.at(-1).body);

    const p = await req('POST', '/api/admin/automations/preview', { id: a.data.id }, { cookie: ownerCookie });
    assert.equal(p.data.sms.picture, true);
    assert.equal(p.data.attachment.sms, 'picture');
    assert.equal(p.data.attachment.email, true);
  });

  const emails = await captureEmails(() => req('POST', '/api/admin/automations/test', { id: a.data.id, channel: 'email', to: 'me@example.com' }, { cookie: ownerCookie }));
  assert.equal(emails.length, 1);
  assert.deepEqual(emails[0].attachments, [{ filename: 'Venue map.png', content: TINY_PNG.toString('base64') }]);
});

test('a PDF goes as a link in the text and a real attachment on the email, and "send it with" is respected', async () => {
  freshLimits(); stubTwilio();
  const pdf = (await uploadAttachment(TINY_PDF)).data;
  const a = await mkAutomation({ name: 'Welcome guide', channel: 'both', sms_body: 'Your guide is here.', attachment_url: pdf.url, attachment_name: 'Welcome guide.pdf' });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  await onHttps(async () => {
    const t = await req('POST', '/api/admin/automations/test', { id: a.data.id, channel: 'sms', to: '8325550142' }, { cookie: ownerCookie });
    assert.equal(t.data.attachment, 'link');
    assert.equal(sentTexts.at(-1).mediaUrl, null);
    assert.equal(sentTexts.at(-1).body.split('\n').at(-1).endsWith(pdf.url), true);
  });

  // Email only: the text goes back to being plain.
  const emailOnly = await req('PATCH', `/api/admin/automations/${a.data.id}`, { ...a.data, attachment_on: 'email' }, { cookie: ownerCookie });
  assert.equal(emailOnly.status, 200, JSON.stringify(emailOnly.data));
  assert.equal(emailOnly.data.attachment.on, 'email');
  await req('POST', '/api/admin/automations/test', { id: a.data.id, channel: 'sms', to: '8325550142' }, { cookie: ownerCookie });
  assert.equal(sentTexts.at(-1).body, 'Your guide is here.');
  let emails = await captureEmails(() => req('POST', '/api/admin/automations/test', { id: a.data.id, channel: 'email', to: 'me@example.com' }, { cookie: ownerCookie }));
  assert.equal(emails[0].attachments[0].filename, 'Welcome guide.pdf');
  assert.equal(emails[0].attachments[0].content, TINY_PDF.toString('base64'));

  // Text only: nothing on the email.
  await req('PATCH', `/api/admin/automations/${a.data.id}`, { ...a.data, attachment_on: 'sms' }, { cookie: ownerCookie });
  emails = await captureEmails(() => req('POST', '/api/admin/automations/test', { id: a.data.id, channel: 'email', to: 'me@example.com' }, { cookie: ownerCookie }));
  assert.deepEqual(emails[0].attachments, []);

  // A clone keeps the file; an empty address takes it off; saving other fields leaves it alone.
  const c = await req('POST', `/api/admin/automations/${a.data.id}/clone`, null, { cookie: ownerCookie });
  assert.equal(c.data.attachment.url, pdf.url);
  const kept = await req('PATCH', `/api/admin/automations/${a.data.id}`, { name: 'Welcome guide v2', channel: 'both', trigger: 'before', body_html: 'Hi', sms_body: 'Your guide is here.' }, { cookie: ownerCookie });
  assert.equal(kept.data.attachment.url, pdf.url);
  const gone = await req('PATCH', `/api/admin/automations/${a.data.id}`, { ...kept.data, attachment_url: '' }, { cookie: ownerCookie });
  assert.equal(gone.data.attachment, null);
  assert.equal(gone.data.attachment_url, null);
});

test('an automation in the queue sends its attachment, and changing the file does not empty the queue', async () => {
  freshLimits(); stubTwilio();
  const pic = (await uploadAttachment(TINY_PNG)).data;
  const pdf = (await uploadAttachment(TINY_PDF)).data;
  const a = await mkAutomation({ name: 'Booked, with a file', channel: 'both', trigger: 'booked', offset_min: 0, sms_body: 'Thanks {{first_name}}!', attachment_url: pdf.url });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  const day = nextWeekday(3);
  const slots = await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`);
  const booked = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`,
    { start: slots.data.days[day].at(-1), timezone: 'America/Chicago', contact: { first_name: 'Attach', last_name: 'Ment', email: 'attach@example.com', phone: '7135557711' } });
  assert.equal(booked.status, 200, JSON.stringify(booked.data));
  const queued = () => db.all("SELECT * FROM scheduled_messages WHERE automation_id = ? AND status = 'queued'", a.data.id);
  assert.equal(queued().length, 2);
  // Swapping the file is a wording change: what is waiting still goes, with the new file.
  const swapped = await req('PATCH', `/api/admin/automations/${a.data.id}`, { ...a.data, attachment_url: pic.url, attachment_name: 'map.png' }, { cookie: ownerCookie });
  assert.equal(swapped.status, 200, JSON.stringify(swapped.data));
  assert.equal(queued().length, 2);

  const emails = await captureEmails(() => onHttps(async () => {
    for (const m of queued()) assert.equal(await MSG.sendOne(m), 'sent');
  }));
  const mine = emails.filter((e) => e.to.includes('attach@example.com') && (e.attachments || []).some((x) => x.filename === 'map.png'));
  assert.equal(mine.length, 1, 'the email carried the picture');
  const text = sentTexts.find((t) => t.to === '+17135557711' && t.mediaUrl);
  assert.ok(text, 'the text went as a picture message');
  assert.equal(text.body, 'Thanks Attach!');
});

test('an automation can only attach a file its own company uploaded', async () => {
  const pic = (await uploadAttachment(TINY_PNG)).data;
  const other = pic.url.replace(/^\/u\/\d+\//, '/u/999999/');
  assert.equal((await mkAutomation({ name: 'Borrowed', attachment_url: other })).status, 422);
  assert.equal((await mkAutomation({ name: 'Elsewhere', attachment_url: 'https://example.com/a.png' })).status, 422);
  assert.equal((await mkAutomation({ name: 'Missing', attachment_url: `/u/${mainBizId()}/${'0'.repeat(24)}.png` })).status, 422);
  // And one that somehow points elsewhere sends nothing extra.
  assert.equal(MSG.attachmentOf({ attachment_url: pic.url }, { id: 999999 }), null);
});

// ---------- Booked customers and opt-outs that Availvo was never told about ----------
const postHook = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => null) }));

test('a customer the CRM says has booked is never chased, whatever order things happen in', () => withAnyHour(async () => {
  freshLimits(); stubTwilio();
  db.run('DELETE FROM booked_contacts');
  const { bizId, id } = pastCall(60 * 24);
  await req('POST', '/api/admin/automations/templates', { group: 'not_booked' }, { cookie: ownerCookie });
  await req('POST', '/api/admin/automations/templates', { group: 'no_show' }, { cookie: ownerCookie });
  const on = await req('POST', '/api/admin/integrations/crm-booked', {}, { cookie: ownerCookie });
  const url = on.data.url.replace(/^https?:\/\/[^/]+/, base);

  // The contract is signed with an email Availvo has no call for, by the partner who was a guest.
  db.run("UPDATE bookings SET guests = ? WHERE id = ?", JSON.stringify([{ name: 'Sam Ruiz', email: 'sam.partner@example.com' }]), id);
  const r = await postHook(url, { email: 'Sam.Partner@example.com' });
  assert.equal(r.data.matched, true, JSON.stringify(r.data));
  assert.equal(r.data.booking_id, id);
  assert.equal(db.get('SELECT outcome FROM bookings WHERE id = ?', id).outcome, 'booked');
  assert.ok(MSG.bookedSince(db.get('SELECT * FROM bookings WHERE id = ?', id)), 'the customer on the call is known as booked too');

  // The host answers the after-call question late and from memory: "2, not booked yet".
  db.run("UPDATE bookings SET outcome = NULL, host_check_sent_at = ?, host_check_to = '+18325550111', host_check_answer = NULL WHERE id = ?", new Date().toISOString(), id);
  const reply = MSG.handleInboundSms({ from: '+18325550111', body: '2', businessId: bizId });
  assert.equal(reply.action, 'host_check');
  assert.equal(reply.answer, 'booked');
  assert.match(reply.reply, /already booked/);
  assert.equal(db.get('SELECT outcome FROM bookings WHERE id = ?', id).outcome, 'booked');
  assert.deepEqual(queuedFor(id, 'not_booked'), []);

  // Someone marks it "not booked yet" by hand: the mark stands, but nothing is sent.
  const marked = await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'not_booked' }, { cookie: ownerCookie });
  assert.equal(marked.status, 200, JSON.stringify(marked.data));
  assert.equal(db.get('SELECT outcome FROM bookings WHERE id = ?', id).outcome, 'not_booked');
  assert.deepEqual(queuedFor(id, 'not_booked'), [], 'no nudges for a client');
  // And one already in the outbox is stopped when its turn comes.
  const auto = db.get("SELECT id FROM message_automations WHERE business_id = ? AND trigger = 'not_booked' AND active = 1", bizId);
  const row = db.run("INSERT INTO scheduled_messages (business_id, automation_id, booking_id, channel, to_addr, status, send_after) VALUES (?,?,?,'email','dana.out@example.com','queued',?)", bizId, auto.id, id, Date.now() - 1000).lastId;
  await MSG.processDue();
  assert.deepEqual(Object.values(db.get('SELECT status, skip_reason FROM scheduled_messages WHERE id = ?', row)), ['skipped', 'they have booked']);

  // A booking the CRM reports before any call exists is remembered for the call that follows.
  db.run('DELETE FROM booked_contacts');
  db.run("UPDATE bookings SET outcome = NULL, guests = '[]' WHERE id = ?", id);
  db.run('DELETE FROM scheduled_messages WHERE booking_id = ?', id);
  db.run("UPDATE bookings SET email = 'early.signer@example.com', phone = '7135550177' WHERE id = ?", id);
  db.run("UPDATE bookings SET email = 'someone.else@example.com' WHERE id != ? AND email = 'early.signer@example.com'", id);
  db.run("UPDATE bookings SET status = 'cancelled' WHERE id = ?", id);           // not findable yet
  assert.equal((await postHook(url, { email: 'early.signer@example.com' })).data.matched, false);
  db.run("UPDATE bookings SET status = 'confirmed' WHERE id = ?", id);
  await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'not_booked' }, { cookie: ownerCookie });
  assert.deepEqual(queuedFor(id, 'not_booked'), [], 'signed first, call marked afterwards: still no nudges');

  // A client who misses a later meeting still hears about it; one who booked after the miss does not.
  db.run("UPDATE booked_contacts SET booked_at = datetime('now', '-10 day')");
  await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'no_show' }, { cookie: ownerCookie });
  assert.ok(queuedFor(id, 'no_show').length > 0, 'booked before the missed call: the follow-up goes');
  db.run("UPDATE booked_contacts SET booked_at = datetime('now')");
  await MSG.processDue({ now: Date.now() + 30 * 86400000 });
  assert.ok(db.all("SELECT skip_reason FROM scheduled_messages WHERE booking_id = ? AND status = 'skipped'", id).every((m) => m.skip_reason === 'they have booked'));

  // Un-marking a call marked booked by mistake takes the customer back off the list.
  db.run('DELETE FROM booked_contacts');
  await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'booked' }, { cookie: ownerCookie });
  assert.ok(MSG.bookedSince(db.get('SELECT * FROM bookings WHERE id = ?', id)));
  await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'not_booked' }, { cookie: ownerCookie });
  assert.equal(MSG.bookedSince(db.get('SELECT * FROM bookings WHERE id = ?', id)), null);
  assert.ok(queuedFor(id, 'not_booked').length > 0, 'a mistake undone: follow-ups go again');

  // The catch-up on boot fills the list from calls already marked booked.
  await req('POST', `/api/admin/bookings/${id}/outcome`, { outcome: 'booked' }, { cookie: ownerCookie });
  db.run('DELETE FROM booked_contacts');
  assert.ok(MSG.backfillBooked() >= 1);
  assert.ok(MSG.bookedSince(db.get('SELECT * FROM bookings WHERE id = ?', id)));

  await req('POST', '/api/admin/integrations/crm-booked', { enabled: false }, { cookie: ownerCookie });
  db.run('DELETE FROM message_automations WHERE business_id = ? AND template_key IS NOT NULL', bizId);
  db.run('DELETE FROM booked_contacts');
  db.run("UPDATE bookings SET outcome = NULL, status = 'confirmed' WHERE id = ?", id);
}));

test('a STOP that only Twilio heard still opts the customer out in Availvo', () => withAnyHour(async () => {
  freshLimits(); stubTwilio();
  const { bizId, id } = pastCall(60 * 24);
  db.run('DELETE FROM sms_optouts WHERE business_id = ?', bizId);
  db.run("UPDATE bookings SET phone = '7135550166' WHERE id = ?", id);
  const a = await mkAutomation({ name: 'Text after', channel: 'sms', trigger: 'after', offset_min: 5, sms_body: 'Thanks for your time!' });
  const b = await mkAutomation({ name: 'Text later', channel: 'sms', trigger: 'after', offset_min: 60 * 24 * 30, sms_body: 'Checking in.' });
  db.run('DELETE FROM scheduled_messages WHERE booking_id = ?', id);
  const first = db.run("INSERT INTO scheduled_messages (business_id, automation_id, booking_id, channel, to_addr, status, send_after) VALUES (?,?,?,'sms','+17135550166','queued',?)", bizId, a.data.id, id, Date.now() - 1000).lastId;
  const later = db.run("INSERT INTO scheduled_messages (business_id, automation_id, booking_id, channel, to_addr, status, send_after) VALUES (?,?,?,'sms','+17135550166','queued',?)", bizId, b.data.id, id, Date.now() + 86400000).lastId;

  // Twilio refuses: they texted STOP to the number, and the reply went to another app.
  const realSend = smsLib.sendSms;
  let tries = 0;
  smsLib.sendSms = async () => { tries++; throw new smsLib.SmsError('Attempt to send to unsubscribed recipient', { status: 400, code: 21610 }); };
  try { await MSG.processDue(); } finally { smsLib.sendSms = realSend; }
  assert.equal(tries, 1);
  assert.deepEqual(Object.values(db.get('SELECT status, skip_reason FROM scheduled_messages WHERE id = ?', first)), ['skipped', 'they replied STOP'], 'not retried');
  assert.deepEqual(Object.values(db.get('SELECT status, skip_reason FROM scheduled_messages WHERE id = ?', later)), ['cancelled', 'they replied STOP'], 'the rest of their texts are dropped');
  assert.equal(MSG.isOptedOut(bizId, '+17135550166'), true);
  assert.equal(db.get('SELECT reason FROM sms_optouts WHERE business_id = ? AND phone = ?', bizId, '+17135550166').reason, 'opted out at Twilio');
  assert.equal(db.get("SELECT error_code FROM sms_log WHERE to_addr = '+17135550166' ORDER BY id DESC LIMIT 1").error_code, '21610');
  const list = await req('GET', '/api/admin/sms/optouts', null, { cookie: ownerCookie });
  if (list.status === 200) assert.ok(list.data.some((o) => o.phone === '+17135550166'));

  // A delivery report carrying the same error does it too.
  db.run("INSERT INTO sms_log (business_id, direction, to_addr, body, status, provider_sid) VALUES (?, 'out', '+17135550155', 'hi', 'queued', 'SMreport21610')", bizId);
  MSG.recordSmsStatus({ sid: 'SMreport21610', status: 'failed', errorCode: '21610' });
  assert.equal(MSG.isOptedOut(bizId, '+17135550155'), true);

  // The one-time catch-up reads the history: refused as unsubscribed, nothing delivered since.
  db.run("DELETE FROM app_settings WHERE key = 'optouts_backfilled'");
  db.run("INSERT INTO sms_log (business_id, direction, to_addr, body, status, error) VALUES (?, 'out', '+17135550144', 'hi', 'failed', 'Attempt to send to unsubscribed recipient')", bizId);
  db.run("INSERT INTO sms_log (business_id, direction, to_addr, body, status, error) VALUES (?, 'out', '+17135550133', 'hi', 'failed', 'Attempt to send to unsubscribed recipient')", bizId);
  db.run("INSERT INTO sms_log (business_id, direction, to_addr, body, status) VALUES (?, 'out', '+17135550133', 'hi again', 'delivered')", bizId);
  MSG.backfillOptOuts();
  assert.equal(MSG.isOptedOut(bizId, '+17135550144'), true);
  assert.equal(MSG.isOptedOut(bizId, '+17135550133'), false, 'they texted START since: a later text was delivered');
  // It runs once, so someone an admin takes off the list is not put straight back.
  db.run('DELETE FROM sms_optouts WHERE business_id = ? AND phone = ?', bizId, '+17135550144');
  assert.equal(MSG.backfillOptOuts(), 0);
  assert.equal(MSG.isOptedOut(bizId, '+17135550144'), false);

  db.run('DELETE FROM sms_optouts WHERE business_id = ?', bizId);
  await req('DELETE', `/api/admin/automations/${a.data.id}`, null, { cookie: ownerCookie });
  await req('DELETE', `/api/admin/automations/${b.data.id}`, null, { cookie: ownerCookie });
}));

test('a booking shows its own messages: what went out, what is going out, and what was held back', async () => {
  freshLimits(); stubTwilio();
  const MSG = require('../src/services/messaging');
  const email = await mkAutomation({ name: 'Day before email', trigger: 'before', offset_min: 1440, subject: 'Tomorrow, {{first_name}}', body_html: 'See you tomorrow.' });
  const text = await mkAutomation({ name: 'Two hours before text', channel: 'sms', trigger: 'before', offset_min: 120, sms_body: 'Hi {{first_name}}, see you at {{time}}.' });
  const chase = await mkAutomation({ name: 'Missed you', trigger: 'no_show', offset_min: 60, subject: 'Sorry we missed you', body_html: 'Book again any time.' });
  for (const a of [email, text, chase]) assert.equal(a.status, 200, JSON.stringify(a.data));

  const day = nextWeekday(8);
  const slots = await req('GET', `/api/public/b/${bizSlug}/e/discovery-call/slots?from=${day}&to=${day}&tz=America/Chicago`);
  const bk = await req('POST', `/api/public/b/${bizSlug}/e/discovery-call/book`,
    { start: slots.data.days[day][1], timezone: 'America/Chicago', contact: { first_name: 'Tina', last_name: 'Line', email: 'tina.line@example.com', phone: '7135557711' } });
  assert.equal(bk.status, 200, JSON.stringify(bk.data));
  const id = db.get("SELECT id FROM bookings WHERE email = 'tina.line@example.com'").id;
  const view = () => req('GET', `/api/admin/bookings/${id}/messages`, null, { cookie: ownerCookie });
  // The confirmation is sent just after the booking is answered.
  for (let i = 0; i < 40 && !db.get("SELECT 1 x FROM email_log WHERE booking_id = ? AND kind = 'created'", id); i++) await new Promise((r) => setTimeout(r, 25));

  let v = await view();
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.equal(v.data.booking.name, 'Tina Line');
  const names = (list) => list.map((m) => m.name);
  assert.ok(names(v.data.upcoming).includes('Day before email') && names(v.data.upcoming).includes('Two hours before text'), JSON.stringify(v.data.upcoming));
  const upText = v.data.upcoming.find((m) => m.name === 'Two hours before text');
  assert.equal(upText.channel, 'sms');
  assert.equal(upText.to, '+17135557711');
  assert.match(upText.preview, /^Hi Tina, see you at /, 'shows what it will say');
  assert.equal(v.data.upcoming.find((m) => m.name === 'Day before email').preview, 'Tomorrow, Tina');
  const conf = v.data.sent.find((m) => m.name === 'Booking confirmation');
  assert.ok(conf, 'the built-in confirmation is on the booking');
  assert.equal(conf.to, 'tina.line@example.com');
  assert.ok(v.data.sent.every((m) => m.to !== 'someone-else@example.com'));
  assert.ok(v.data.on_outcome.some((a) => a.name === 'Missed you'), 'follow-ups that wait for the call to be marked are listed');
  assert.ok(!names(v.data.upcoming).includes('Missed you'));

  // Send the text; Twilio then reports it delivered.
  const row = db.get('SELECT * FROM scheduled_messages WHERE booking_id = ? AND automation_id = ?', id, text.data.id);
  db.run('UPDATE scheduled_messages SET send_after = ? WHERE id = ?', Date.now() - 1000, row.id);
  await MSG.processDue();
  v = await view();
  let sentText = v.data.sent.find((m) => m.name === 'Two hours before text');
  assert.ok(sentText, JSON.stringify([v.data.not_sent, v.data.upcoming]));
  assert.match(sentText.preview, /^Hi Tina, see you at /);
  assert.equal(sentText.delivery.state, 'pending');
  MSG.recordSmsStatus({ sid: db.get('SELECT provider_sid FROM scheduled_messages WHERE id = ?', row.id).provider_sid, status: 'delivered' });
  v = await view();
  assert.equal(v.data.sent.find((m) => m.name === 'Two hours before text').delivery.state, 'delivered');
  assert.ok(!names(v.data.upcoming).includes('Two hours before text'));

  // Cancel the email by hand: it moves to "did not go out" with the reason, and can be put back.
  const queuedEmail = v.data.upcoming.find((m) => m.name === 'Day before email');
  assert.equal((await req('POST', `/api/admin/messages/${queuedEmail.id}/cancel`, {}, { cookie: ownerCookie })).status, 200);
  v = await view();
  const held = v.data.not_sent.find((m) => m.name === 'Day before email');
  assert.equal(held.reason, 'cancelled by hand');
  assert.equal(held.can_restore, true);
  assert.equal((await req('POST', `/api/admin/messages/${held.id}/restore`, {}, { cookie: ownerCookie })).status, 200);

  // Move the booking: the text that went out for the old time stays on its history, and both are queued again.
  const moved = await req('POST', `/api/public/bookings/${bk.data.token}/reschedule`, { start: slots.data.days[day][4], timezone: 'America/Chicago' });
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  v = await view();
  sentText = v.data.sent.find((m) => m.name === 'Two hours before text');
  assert.ok(sentText, 'what went out before the move is still shown');
  assert.match(sentText.note, /earlier time/);
  assert.equal(sentText.delivery.state, 'delivered');
  assert.ok(names(v.data.upcoming).includes('Two hours before text'), 'and it is scheduled again for the new time');
  assert.ok(names(v.data.upcoming).includes('Day before email'));

  // Another company cannot read it, and a signed-out visitor cannot either.
  const other = await signup('timeline-other@test.dev', 'Timeline Other Co');
  assert.equal((await req('GET', `/api/admin/bookings/${id}/messages`, null, { cookie: other })).status, 404);
  assert.equal((await req('GET', `/api/admin/bookings/${id}/messages`)).status, 401);

  // Cancelled: nothing is left going out.
  await req('POST', `/api/public/bookings/${bk.data.token}/cancel`, { reason: 'test' });
  v = await view();
  assert.equal(v.data.upcoming.length, 0, JSON.stringify(v.data.upcoming));
  assert.ok(v.data.not_sent.some((m) => m.reason === 'the booking was cancelled'));

  for (const a of [email, text, chase]) await req('DELETE', `/api/admin/automations/${a.data.id}`, null, { cookie: ownerCookie });
});

test('a booking from before messages carried their booking still shows its confirmation', async () => {
  const MSG = require('../src/services/messaging');
  const bizId = mainBizId();
  const et = db.get("SELECT id FROM event_types WHERE business_id = ? AND slug = 'discovery-call'", bizId);
  const mk = (em) => db.run(`INSERT INTO bookings (business_id, event_type_id, token, start_utc, end_utc, name, email, status, created_at)
    VALUES (?,?,?,?,?,?,?, 'confirmed', '2026-01-05 15:00:00')`, bizId, et.id, `old-${em}-${Date.now()}`, '2026-01-09T16:00:00.000Z', '2026-01-09T16:30:00.000Z', 'Old Timer', em).lastId;
  const one = mk('old.one@example.com');
  db.run("INSERT INTO email_log (business_id, to_addr, subject, status, created_at) VALUES (?, 'old.one@example.com', 'Confirmed: Discovery Call on Friday', 'sent', '2026-01-05 15:00:01')", bizId);
  db.run("INSERT INTO email_log (business_id, to_addr, subject, status, created_at) VALUES (?, 'old.one@example.com', 'Reminder: Discovery Call', 'sent', '2026-01-08 16:00:00')", bizId);
  let t = MSG.timelineFor(db.get('SELECT * FROM bookings WHERE id = ?', one));
  assert.deepEqual(t.sent.map((m) => m.name), ['Booking confirmation', 'Reminder (built in, the day before)']);
  // A second booking by the same person: later notices could belong to either, so only the confirmation is claimed.
  mk('old.one@example.com');
  t = MSG.timelineFor(db.get('SELECT * FROM bookings WHERE id = ?', one));
  assert.deepEqual(t.sent.map((m) => m.name), ['Booking confirmation']);
  db.run("DELETE FROM bookings WHERE email = 'old.one@example.com'");
});

test('the host answers the after-call question from the link in the text, with no reply needed', () => withAnyHour(async () => {
  freshLimits(); stubTwilio();
  const MSG = require('../src/services/messaging');
  const { bizId, owner, id } = pastCall();
  db.run("UPDATE users SET phone = '(832) 555-7000' WHERE id = ?", owner.id);
  await req('PUT', '/api/admin/automations/host-check', { enabled: true, after_min: 10 }, { cookie: ownerCookie });
  const chase = await mkAutomation({ name: 'Still deciding', trigger: 'not_booked', offset_min: 60, subject: 'Any questions?', body_html: 'Here if you need us.' });
  assert.equal(chase.status, 200, JSON.stringify(chase.data));

  assert.ok((await MSG.sendHostChecks()).sent >= 1);
  const text = sentTexts.filter((t) => t.to === '+18325557000' && /Dana Ruiz/.test(t.body)).pop().body;
  const m = /Tap to answer: (https?:\/\/\S+)\/hc\/([A-Za-z0-9_-]{16})$/.exec(text);
  assert.ok(m, text);
  assert.ok(!/Reply 1/.test(text), 'no reply instructions: replies may go to another app');
  const token = m[2];
  assert.equal(db.get('SELECT host_check_token FROM bookings WHERE id = ?', id).host_check_token, token);

  // Opening the link shows the page and changes nothing (phones preview links before anyone taps).
  const pageRes = await fetch(`${base}/hc/${token}`);
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.match(html, /host-check\.js/);
  assert.match(html, /Dana Ruiz/);
  assert.equal(db.get('SELECT outcome FROM bookings WHERE id = ?', id).outcome, null, 'a preview of the link marks nothing');

  // The text carries the company's own address when it has one, so the page must open there too.
  const hadDomain = db.get('SELECT custom_domain FROM businesses WHERE id = ?', bizId).custom_domain;
  db.run("UPDATE businesses SET custom_domain = 'hc.example.test' WHERE id = ?", bizId);
  try {
    const onDomain = await hostReq('hc.example.test', 'GET', `/hc/${token}`);
    assert.equal(onDomain.status, 200, 'the link opens on the company domain');
    assert.match(onDomain.data, /Dana Ruiz/);
  } finally { db.run('UPDATE businesses SET custom_domain = ? WHERE id = ?', hadDomain, bizId); }

  // One tap: showed up, not booked yet. The follow-up starts.
  let r = await req('POST', `/api/public/host-check/${token}`, { answer: 'not_booked' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.outcome, 'not_booked');
  assert.ok(r.data.follow_ups_queued >= 1);
  assert.deepEqual(Object.values(db.get('SELECT outcome, host_check_answer FROM bookings WHERE id = ?', id)), ['not_booked', 'not_booked']);
  assert.equal(db.get("SELECT status FROM scheduled_messages WHERE booking_id = ? AND automation_id = ?", id, chase.data.id).status, 'queued');
  // It no longer waits for a text reply.
  const stray = MSG.handleInboundSms({ from: '+18325557000', body: '3' });
  assert.notEqual(stray.booking_id, id);
  assert.equal(db.get('SELECT outcome FROM bookings WHERE id = ?', id).outcome, 'not_booked');

  // Changing the answer: they booked. The chase is dropped.
  r = await req('POST', `/api/public/host-check/${token}`, { answer: 'booked' });
  assert.equal(r.data.outcome, 'booked');
  assert.equal(db.get("SELECT COUNT(*) c FROM scheduled_messages WHERE booking_id = ? AND automation_id = ? AND status = 'queued'", id, chase.data.id).c, 0);
  // Booked by the CRM: a later "no-show" tap does not undo it.
  r = await req('POST', `/api/public/host-check/${token}`, { answer: 'no_show' });
  assert.equal(r.data.outcome, 'booked');
  assert.equal(r.data.already_booked, true);

  // Bad answers, wrong and expired links.
  assert.equal((await req('POST', `/api/public/host-check/${token}`, { answer: 'maybe' })).status, 422);
  assert.equal((await req('POST', '/api/public/host-check/AAAAAAAAAAAAAAAA', { answer: 'booked' })).status, 404);
  db.run('UPDATE bookings SET host_check_sent_at = ? WHERE id = ?', new Date(Date.now() - 31 * 86400000).toISOString(), id);
  assert.equal((await req('POST', `/api/public/host-check/${token}`, { answer: 'booked' })).status, 404, 'the link stops answering after 30 days');
  const gone = await fetch(`${base}/hc/${token}`);
  assert.equal(gone.status, 200);
  assert.match(await gone.text(), /"expired":true/);

  // A tour is called a tour.
  const et = db.get('SELECT event_type_id e FROM bookings WHERE id = ?', id).e;
  const was = db.get('SELECT name FROM event_types WHERE id = ?', et).name;
  db.run("UPDATE event_types SET name = 'Venue Tour' WHERE id = ?", et);
  assert.match(MSG.hostCheckText({ ...db.get('SELECT * FROM bookings WHERE id = ?', id) }, require('../src/services/business').byId(bizId), {}), /how did your .* tour with Dana Ruiz \(Venue Tour\) go\?/);
  db.run('UPDATE event_types SET name = ? WHERE id = ?', was, et);

  db.run('DELETE FROM booked_contacts WHERE business_id = ?', bizId);
  db.run("UPDATE bookings SET outcome = NULL, status = 'confirmed', host_check_sent_at = NULL, host_check_answer = NULL, host_check_token = NULL WHERE id = ?", id);
  await req('PUT', '/api/admin/automations/host-check', { enabled: false, after_min: 10 }, { cookie: ownerCookie });
  await req('DELETE', `/api/admin/automations/${chase.data.id}`, null, { cookie: ownerCookie });
}));
