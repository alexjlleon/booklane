'use strict';
// Companies never cross: one company's automations, texts, numbers and people stay its own, and
// when a record somehow joins two companies, nothing is sent and the audit says so.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'availvo-isolation-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';

const db = require('../src/db');
const { app } = require('../src/server');
const config = require('../src/lib/config');
const sms = require('../src/lib/sms');
const MSG = require('../src/services/messaging');
const S = require('../src/services/scheduling');
const ISOLATION = require('../src/services/isolation');

let server, base;
async function req(method, url, body, { cookie } = {}) {
  const res = await fetch(base + url, { method, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}

// Twilio, without the network: every request that would have gone out is kept here instead.
const twilio = [];
const realRequest = https.request;
before(async () => {
  server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.BASE_URL = base;
  https.request = (opts, cb) => {
    const out = new EventEmitter();
    let body = '';
    out.write = (c) => { body += c; };
    out.setTimeout = () => {};
    out.destroy = () => {};
    out.end = () => {
      const params = Object.fromEntries(new URLSearchParams(body));
      const account = opts.path.split('/')[3];
      twilio.push({ account, from: params.From, to: params.To, body: params.Body });
      const res = new EventEmitter();
      res.statusCode = 201;
      cb(res);
      res.emit('data', Buffer.from(JSON.stringify({ sid: `SM${String(twilio.length).padStart(32, '0')}`, status: 'queued' })));
      res.emit('end');
    };
    return out;
  };
});
after(() => { https.request = realRequest; server.close(); });

const SID = { venue: 'AC' + 'a'.repeat(32), dj: 'AC' + 'b'.repeat(32) };
const NUM = { venue: '+19365550100', dj: '+18325550200' };
const co = {};

async function company(key, name) {
  require('../src/lib/security').resetRateLimits();
  const email = `owner@${key}.test`;
  const r = await req('POST', '/api/admin/auth/signup', { name: `${name} Owner`, email, password: 'password123', business_name: name, timezone: 'America/Chicago', accept_terms: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  db.run('UPDATE users SET email_verified = 1 WHERE email = ?', email);
  db.run("UPDATE businesses SET activated = 1, access = 'full' WHERE name = ?", name);
  const b = db.get('SELECT id, slug FROM businesses WHERE name = ?', name);
  const ownerId = db.get('SELECT id FROM users WHERE email = ?', email).id;
  config.set('TWILIO_ACCOUNT_SID', SID[key], null, b.id);
  config.set('TWILIO_AUTH_TOKEN', `token_of_${key}`, null, b.id);
  config.set('TWILIO_FROM_NUMBER', NUM[key], null, b.id);
  const page = db.get('SELECT id FROM event_types WHERE business_id = ? ORDER BY id LIMIT 1', b.id)
    || { id: db.run("INSERT INTO event_types (business_id, slug, name) VALUES (?,?,?)", b.id, 'call', 'Call').lastId };
  db.run('INSERT OR IGNORE INTO event_type_hosts (event_type_id, user_id) VALUES (?,?)', page.id, ownerId);
  db.run('DELETE FROM message_automations WHERE business_id = ?', b.id);
  const auto = db.run(`INSERT INTO message_automations (business_id, name, trigger, offset_min, channel, sms_body, active) VALUES (?,?,?,?,?,?,1)`,
    b.id, `${name} reminder`, 'before', 60, 'sms', `Reminder from ${name}.`).lastId;
  return { id: b.id, slug: b.slug, cookie: r.cookie, ownerId, pageId: page.id, autoId: auto, name };
}
// Always around midday Central, a few days out, so a reminder an hour before never meets quiet hours.
function booking(c, phone, daysAhead = 2) {
  const start = new Date(Date.now() + daysAhead * 86400000);
  start.setUTCHours(18, 0, 0, 0);
  return db.run(`INSERT INTO bookings (business_id, event_type_id, host_user_id, token, start_utc, end_utc, invitee_tz, name, email, phone, status)
    VALUES (?,?,?,?,?,?,?,?,?,?,'confirmed')`, c.id, c.pageId, c.ownerId, `tok-${c.id}-${phone.slice(-4)}-${daysAhead}`, start.toISOString(), new Date(+start + 1800000).toISOString(),
  'America/Chicago', 'Lexi Customer', `lexi${phone.slice(-4)}@x.dev`, phone).lastId;
}

test('set up: a venue and a DJ company, each with its own Twilio account and its own reminder', async () => {
  co.venue = await company('venue', 'Bell Venue');
  co.dj = await company('dj', 'Dance Unlimited');
  assert.notEqual(co.venue.id, co.dj.id);
  assert.equal(ISOLATION.audit().clean, true, JSON.stringify(ISOLATION.audit().found));
});

test('each company\'s reminder leaves from its own account and number, in its own words', async () => {
  const v = booking(co.venue, '+13465550001');
  const d = booking(co.dj, '+13465550002');
  for (const [c, id] of [[co.venue, v], [co.dj, d]]) {
    const queued = MSG.scheduleFor(db.get('SELECT * FROM bookings WHERE id = ?', id), 'before');
    assert.equal(queued.queued, 1, JSON.stringify(queued));
    assert.equal(db.get('SELECT business_id FROM scheduled_messages WHERE booking_id = ?', id).business_id, c.id);
  }
  db.run("UPDATE scheduled_messages SET send_after = 0 WHERE status = 'queued'");
  await MSG.processDue();
  const venue = twilio.filter((t) => t.to === '+13465550001');
  const dj = twilio.filter((t) => t.to === '+13465550002');
  assert.equal(venue.length, 1); assert.equal(dj.length, 1);
  assert.deepEqual([venue[0].account, venue[0].from], [SID.venue, NUM.venue]);
  assert.deepEqual([dj[0].account, dj[0].from], [SID.dj, NUM.dj]);
  assert.match(venue[0].body, /Bell Venue/); assert.doesNotMatch(venue[0].body, /Dance Unlimited/);
  assert.match(dj[0].body, /Dance Unlimited/); assert.doesNotMatch(dj[0].body, /Bell Venue/);
});

test('one company\'s automation queued against another company\'s booking is never sent', async () => {
  const d = booking(co.dj, '+13465550003');
  const sentBefore = twilio.length;
  // Each of the three ways the outbox row could join two companies.
  const rows = [
    db.run("INSERT INTO scheduled_messages (business_id, automation_id, booking_id, channel, to_addr, send_after) VALUES (?,?,?,'sms',?,0)", co.venue.id, co.venue.autoId, d, '+13465550003').lastId,
    db.run("INSERT INTO scheduled_messages (business_id, automation_id, booking_id, channel, to_addr, send_after) VALUES (?,?,?,'email',?,0)", co.dj.id, co.venue.autoId, d, 'lexi@x.dev').lastId,
  ];
  const found = ISOLATION.audit();
  assert.equal(found.clean, false);
  assert.ok(found.found.queued_for_another_companys_booking >= 1 && found.found.queued_from_another_companys_automation >= 1, JSON.stringify(found.found));
  const emailsBefore = db.get('SELECT COUNT(*) c FROM email_log').c;
  await MSG.processDue();
  assert.equal(twilio.length, sentBefore, 'no text left');
  assert.equal(db.get('SELECT COUNT(*) c FROM email_log').c, emailsBefore, 'no email left');
  for (const id of rows) {
    const m = db.get('SELECT status, skip_reason FROM scheduled_messages WHERE id = ?', id);
    assert.deepEqual([m.status, m.skip_reason], ['skipped', 'it belongs to another company']);
  }
  db.run('DELETE FROM scheduled_messages WHERE id IN (?,?)', ...rows);
});

test('a booking sitting on another company\'s page gets nothing queued', () => {
  const d = booking(co.dj, '+13465550004');
  db.run('UPDATE bookings SET event_type_id = ? WHERE id = ?', co.venue.pageId, d);
  const r = MSG.scheduleFor(db.get('SELECT * FROM bookings WHERE id = ?', d), 'before');
  assert.equal(r.queued, 0);
  assert.equal(ISOLATION.crossings().bookings_on_another_companys_page, 1);
  db.run('DELETE FROM bookings WHERE id = ?', d);
});

test('the Integrations screen refuses another company\'s Twilio account, number, or both', async () => {
  const put = (b) => req('PUT', '/api/admin/integrations/providers/twilio', b, { cookie: co.dj.cookie });
  assert.equal((await put({ TWILIO_ACCOUNT_SID: SID.venue, TWILIO_AUTH_TOKEN: 'x', TWILIO_FROM_NUMBER: '+18325550299' })).status, 422);
  assert.equal((await put({ TWILIO_ACCOUNT_SID: SID.dj, TWILIO_AUTH_TOKEN: 'x', TWILIO_FROM_NUMBER: '(936) 555-0100' })).status, 422);
  assert.equal(sms.credsOf(co.dj.id).sid, SID.dj, 'nothing changed');
  assert.equal(sms.credsOf(co.dj.id).from, NUM.dj);
});

test('if two companies ever did hold the same number, neither texts from it', async () => {
  const d = booking(co.dj, '+13465550005');
  db.run("UPDATE business_credentials SET value = ? WHERE business_id = ? AND key = 'TWILIO_FROM_NUMBER'", '(936) 555-0100', co.dj.id);
  config.invalidate(co.dj.id);
  assert.deepEqual(sms.sharedWith(co.dj.id), [co.venue.id]);
  assert.deepEqual(sms.sharedWith(co.venue.id), [co.dj.id]);
  assert.equal(ISOLATION.crossings().twilio_shared_between_companies, 1);
  const sentBefore = twilio.length;
  await assert.rejects(() => sms.sendSms({ businessId: co.dj.id, to: '+13465550005', body: 'hello' }), (e) => e.code === 'shared_account');
  await assert.rejects(() => sms.sendSms({ businessId: co.venue.id, to: '+13465550005', body: 'hello' }), (e) => e.code === 'shared_account');
  MSG.scheduleFor(db.get('SELECT * FROM bookings WHERE id = ?', d), 'before');
  db.run("UPDATE scheduled_messages SET send_after = 0 WHERE status = 'queued'");
  await MSG.processDue();
  assert.equal(twilio.length, sentBefore, 'nothing reached Twilio');
  // Put right, texting carries on.
  db.run("UPDATE business_credentials SET value = ? WHERE business_id = ? AND key = 'TWILIO_FROM_NUMBER'", NUM.dj, co.dj.id);
  config.invalidate(co.dj.id);
  db.run("UPDATE scheduled_messages SET send_after = 0, status = 'queued' WHERE booking_id = ?", d);
  await MSG.processDue();
  const last = twilio[twilio.length - 1];
  assert.deepEqual([last.to, last.account, last.from], ['+13465550005', SID.dj, NUM.dj]);
  assert.equal(ISOLATION.audit().clean, true, JSON.stringify(ISOLATION.audit().found));
});

test('a person who is not on a company\'s team is never offered as a host there', () => {
  const before = S.hostsFor(co.venue.pageId).map((h) => h.id);
  assert.ok(before.includes(co.venue.ownerId));
  db.run('INSERT INTO event_type_hosts (event_type_id, user_id) VALUES (?,?)', co.venue.pageId, co.dj.ownerId);
  assert.deepEqual(S.hostsFor(co.venue.pageId).map((h) => h.id), before, 'the other company\'s person is left out');
  assert.equal(ISOLATION.crossings().page_hosts_not_on_the_team, 1);
  // Someone on both teams is a host for each, under each company's own name.
  db.run("INSERT INTO memberships (user_id, business_id, role, status) VALUES (?,?,'host','active')", co.dj.ownerId, co.venue.id);
  assert.ok(S.hostsFor(co.venue.pageId).some((h) => h.id === co.dj.ownerId));
  assert.equal(ISOLATION.crossings().page_hosts_not_on_the_team, 0);
  db.run('DELETE FROM event_type_hosts WHERE event_type_id = ? AND user_id = ?', co.venue.pageId, co.dj.ownerId);
  db.run('DELETE FROM memberships WHERE user_id = ? AND business_id = ?', co.dj.ownerId, co.venue.id);
});

test('a delivery report from one company\'s account never changes another company\'s text', () => {
  db.run("INSERT INTO sms_log (business_id, direction, to_addr, from_addr, body, status, provider_sid) VALUES (?, 'out', '+13465550006', ?, 'hi', 'sent', 'SMcrossreport')", co.dj.id, NUM.dj);
  assert.equal(MSG.recordSmsStatus({ sid: 'SMcrossreport', status: 'undelivered', errorCode: '21610', businessId: co.venue.id }), false);
  assert.equal(db.get("SELECT status FROM sms_log WHERE provider_sid = 'SMcrossreport'").status, 'sent');
  assert.equal(db.get('SELECT COUNT(*) c FROM sms_optouts WHERE phone = ?', '+13465550006').c, 0, 'and opts nobody out');
  assert.equal(MSG.recordSmsStatus({ sid: 'SMcrossreport', status: 'delivered', businessId: co.dj.id }), true);
});

test('STOP sent to one company\'s number leaves the other company\'s texts alone', () => {
  const v = booking(co.venue, '+13465550007', 3);
  const d = booking(co.dj, '+13465550007', 4);
  for (const id of [v, d]) MSG.scheduleFor(db.get('SELECT * FROM bookings WHERE id = ?', id), 'before');
  const r = MSG.handleInboundSms({ from: '+13465550007', to: NUM.venue, body: 'STOP', businessId: co.venue.id });
  assert.equal(r.action, 'opted_out');
  assert.equal(db.get('SELECT status FROM scheduled_messages WHERE booking_id = ?', v).status, 'cancelled');
  assert.equal(db.get('SELECT status FROM scheduled_messages WHERE booking_id = ?', d).status, 'queued');
  assert.deepEqual(db.all('SELECT business_id FROM sms_optouts WHERE phone = ?', '+13465550007').map((x) => x.business_id), [co.venue.id]);
});

test('the audit names texts that went out from a number now belonging to another company', () => {
  assert.deepEqual(ISOLATION.textsFromAnotherCompanysNumber(), []);
  // History from when the platform had one shared account: the DJ company's reminder, sent from
  // what is today the venue's number.
  db.run("INSERT INTO sms_log (business_id, direction, to_addr, from_addr, body, status, provider_sid, created_at) VALUES (?, 'out', '+13465550008', ?, 'Hi Lexi', 'delivered', 'SMold1', '2026-11-30 20:40:00')", co.dj.id, NUM.venue);
  const found = ISOLATION.textsFromAnotherCompanysNumber();
  assert.equal(found.length, 1);
  assert.deepEqual([found[0].sent_by, found[0].from_the_number_of, found[0].texts, found[0].people, found[0].last], ['Dance Unlimited', 'Bell Venue', 1, 1, '2026-11-30 20:40:00']);
  assert.equal(found[0].sender, '...0100');
  const used = ISOLATION.sendersUsed().find((u) => u.business === 'Dance Unlimited');
  assert.ok(used && used.senders.some((x) => x.sender === '...0100' && !x.its_own_today));
  assert.ok(!JSON.stringify(ISOLATION.audit()).includes('3465550008'), 'no customer numbers in the audit');
  assert.ok(ISOLATION.log());
});

test('one company\'s admin cannot read or change the other company\'s automations, bookings or pages', async () => {
  const d = booking(co.dj, '+13465550009', 5);
  const asVenue = { cookie: co.venue.cookie };
  const list = await req('GET', '/api/admin/automations', null, asVenue);
  assert.equal(list.status, 200);
  const all = JSON.stringify(list.data);
  assert.ok(all.includes('Bell Venue reminder') && !all.includes('Dance Unlimited'), 'only its own automations');
  for (const [method, url, body] of [
    ['PUT', `/api/admin/automations/${co.dj.autoId}`, { name: 'Taken over', trigger: 'before', channel: 'sms', sms_body: 'x' }],
    ['PATCH', `/api/admin/automations/${co.dj.autoId}`, { active: false }],
    ['DELETE', `/api/admin/automations/${co.dj.autoId}`],
    ['GET', `/api/admin/bookings/${d}/messages`],
    ['POST', `/api/admin/bookings/${d}/cancel`, { reason: 'x' }],
    ['PATCH', `/api/admin/event-types/${co.dj.pageId}`, { name: 'Taken over' }],
    ['DELETE', `/api/admin/event-types/${co.dj.pageId}`],
  ]) {
    const r = await req(method, url, body, asVenue);
    assert.ok([403, 404, 405].includes(r.status), `${method} ${url} answered ${r.status}`);
  }
  assert.equal(db.get('SELECT name FROM message_automations WHERE id = ?', co.dj.autoId).name, 'Dance Unlimited reminder');
  assert.equal(db.get('SELECT status FROM bookings WHERE id = ?', d).status, 'confirmed');
  assert.equal(db.get('SELECT name FROM event_types WHERE id = ?', co.dj.pageId).name !== 'Taken over', true);
  const bookings = await req('GET', '/api/admin/bookings', null, asVenue);
  assert.ok(!JSON.stringify(bookings.data).includes(`tok-${co.dj.id}-`), 'and sees only its own bookings');
});
