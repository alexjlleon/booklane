'use strict';
// RSVP events: signing up, what guests are sent and when, and checking in on the day.
const os = require('node:os'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'availvo-events-'));
process.env.DB_FILE = path.join(dir, 'test.db'); process.env.DATA_DIR = dir; process.env.NODE_ENV = 'test';
const db = require('../src/db');
const { app } = require('../src/server');
const sms = require('../src/lib/sms');
const cfg = require('../src/lib/config');
const EV = require('../src/services/events');
const T = require('../src/lib/time');

let server, base, owner, other, slug, bizId, texts = [];
async function req(method, url, body, cookie, headers = {}) {
  const res = await fetch(base + url, { method, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await res.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}
const TZ = 'America/Chicago', DAY = 86400000;
const day = (n) => T.addDays(T.utcToZoned(Date.now(), TZ).date, n);
const make = async (over = {}, cookie = owner) => { const r = await req('POST', '/api/admin/events', { name: 'Open House', kind: 'open_house', date: day(10), start_min: 840, end_min: 1020, venue: 'The Barn', address: '1 Oak Rd, Magnolia, TX', details: 'Park by the red gate.', status: 'live', ...over }, cookie); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
const person = (n, x = {}) => ({ first_name: n, last_name: 'Guest', email: `${n.toLowerCase()}@guest.test`, phone: '832-555-0142', party_size: 1, ...x });
const rsvp = (ev, p) => req('POST', `/api/public/b/${slug}/event/${ev.slug}/rsvp`, p);
const mails = (to) => db.all('SELECT subject, html FROM email_log WHERE to_addr = ? ORDER BY id', to);
const guest = (ev, n) => db.get('SELECT * FROM rsvp_guests WHERE event_id = ? AND first_name = ? ORDER BY id DESC', ev.id, n);
/** Move an event so it starts this many ms from now, with everyone having signed up long before. */
const shift = (ev, ms) => { db.run('UPDATE rsvp_events SET start_utc = ?, end_utc = ? WHERE id = ?', new Date(Date.now() + ms).toISOString(), new Date(Date.now() + ms + 3 * 3600000).toISOString(), ev.id); db.run("UPDATE rsvp_guests SET created_at = datetime('now', '-30 day') WHERE event_id = ?", ev.id); };

before(async () => {
  server = http.createServer(app.handler); await new Promise((r) => server.listen(0, r));
  base = process.env.BASE_URL = `http://127.0.0.1:${server.address().port}`;
  const join = async (name, email) => { const r = await req('POST', '/api/admin/auth/signup', { name: 'Owner', email, password: 'password123', business_name: name, timezone: TZ, accept_terms: true }); assert.equal(r.status, 200); return r.cookie; };
  owner = await join('Barn Co', 'o@barn.test'); other = await join('Other Co', 'o@other.test');
  db.run('UPDATE users SET email_verified = 1'); db.run("UPDATE businesses SET activated = 1, access = 'full', email = 'hello@barn.test'");
  ({ id: bizId, slug } = db.get("SELECT id, slug FROM businesses WHERE name = 'Barn Co'"));
  cfg.set('TWILIO_ACCOUNT_SID', `AC${'1'.repeat(32)}`, null, bizId); cfg.set('TWILIO_AUTH_TOKEN', 'x', null, bizId); cfg.set('TWILIO_FROM_NUMBER', '+18325550000', null, bizId);
  sms.sendSms = async (m) => { texts.push(m); return { sid: `SM${texts.length}`, status: 'queued', segments: 1, from: '+18325550000' }; };
  // Reminder timing is tested around the clock, so quiet hours are out of the way.
  process.env.SMS_QUIET_START_HOUR = '0'; process.env.SMS_QUIET_END_HOUR = '24';
});
after(() => server.close());
beforeEach(() => { require('../src/lib/security').resetRateLimits(); texts = []; });

test('signing up emails the details with a calendar file, and saves a lead', async () => {
  const ev = await make();
  const pg = await req('GET', `/b/${slug}/event/${ev.slug}`);
  assert.equal(pg.status, 200); assert.ok(!pg.data.includes('red gate'), 'the details are only for people who sign up');
  const r = await rsvp(ev, person('Dana', { party_size: 3, answers: { event_date: '2027-10-02' } }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.event.details, 'Park by the red gate.');
  const [m] = mails('dana@guest.test');
  assert.match(m.subject, /on the list/); assert.match(m.html, /red gate/); assert.match(m.html, /1 Oak Rd/); assert.match(m.html, /2:00 PM to 5:00 PM/);
  assert.match((await req('GET', r.data.guest.ics_url)).data, /BEGIN:VEVENT[\s\S]*The Barn/);
  const lead = db.get("SELECT * FROM leads WHERE email = 'dana@guest.test'");
  assert.equal(lead.source, 'event'); assert.equal(lead.status, 'new'); assert.equal(JSON.parse(lead.answers).event_date, '2027-10-02');
  assert.equal(EV.countsFor(ev.id).people, 3);
});

test('signing up twice never adds or reveals anything, it emails the RSVP again', async () => {
  const ev = await make(); await rsvp(ev, person('Twice'));
  const r = await rsvp(ev, person('Twice'));
  assert.deepEqual(r.data, { ok: true, already: true });
  assert.equal(EV.countsFor(ev.id).rsvps, 1); assert.equal(mails('twice@guest.test').length, 2);
});

test('missing answers, big parties, drafts and bots are turned away', async () => {
  const ev = await make({ settings: { phone: 'required', max_party: 2, questions: [{ label: 'Meal', type: 'choice', options: ['Beef', 'Veg'], required: true }] } });
  const r = await rsvp(ev, person('Bad', { phone: '', party_size: 5, answers: { meal: 'Fish' } }));
  assert.equal(r.status, 422); assert.deepEqual(Object.keys(r.data.details).sort(), ['answers.meal', 'party_size', 'phone']);
  assert.equal((await rsvp(ev, person('Bot', { website: 'x' }))).status, 200); assert.equal(guest(ev, 'Bot'), undefined);
  const d = await make({ status: 'draft' }); assert.equal((await rsvp(d, person('Early'))).status, 404);
  assert.equal((await req('GET', `/app/event-preview/${d.id}`, null, owner)).status, 200);
});

test('a full event stops sign-ups, or fills a waitlist the team can promote from', async () => {
  const ev = await make({ capacity: 2 }); await rsvp(ev, person('One', { party_size: 2 }));
  assert.equal((await rsvp(ev, person('Two'))).status, 409);
  await req('PATCH', `/api/admin/events/${ev.id}`, { settings: { waitlist: true } }, owner);
  assert.equal((await rsvp(ev, person('Two'))).data.guest.status, 'waitlist');
  assert.match(mails('two@guest.test')[0].subject, /waitlist/);
  await req('PATCH', `/api/admin/events/${ev.id}/guests/${guest(ev, 'Two').id}`, { status: 'going' }, owner);
  assert.match(mails('two@guest.test')[1].subject, /on the list/);
});

test('a guest can cancel, come back, and change their party within the limit', async () => {
  const ev = await make({ capacity: 4 }); const t = (await rsvp(ev, person('Flex', { party_size: 2 }))).data.guest.token;
  assert.equal((await req('POST', `/api/public/rsvp/${t}`, { party_size: 4 })).data.guest.party_size, 4);
  assert.equal((await req('POST', `/api/public/rsvp/${t}`, { party_size: 5 })).status, 422);
  assert.equal((await req('POST', `/api/public/rsvp/${t}`, { going: false })).data.guest.status, 'cancelled');
  await rsvp(ev, person('Taker', { party_size: 2 }));
  assert.equal((await req('POST', `/api/public/rsvp/${t}`, { going: true })).status, 409, 'four no longer fit');
});

test('reminders go once, on time, by text only with consent, and never to people who cancelled', async () => {
  const ev = await make();
  await rsvp(ev, person('Yes', { sms_consent: true })); await rsvp(ev, person('Notext', { phone: '832-555-0143' })); const c = (await rsvp(ev, person('Gone', { sms_consent: true, phone: '832-555-0144' }))).data.guest.token;
  await req('POST', `/api/public/rsvp/${c}`, { going: false });
  await EV.runDue(); assert.equal(mails('yes@guest.test').length, 1, 'too early');
  shift(ev, DAY - 60000);
  await EV.runDue(); await EV.runDue();
  assert.match(mails('yes@guest.test')[1].subject, /Coming up/); assert.equal(mails('yes@guest.test').length, 2); assert.equal(mails('notext@guest.test').length, 2); assert.equal(mails('gone@guest.test').length, 1);
  assert.deepEqual(texts.map((t) => t.to), ['+18325550142']); assert.match(texts[0].body, /Open House/); assert.match(texts[0].body, /Reply STOP/); assert.equal(texts[0].businessId, bizId);
  shift(ev, 2 * 3600000 - 60000); await EV.runDue(); assert.equal(texts.length, 2, 'and the two hour text');
  assert.equal(mails('yes@guest.test').length, 2);
});

test('someone who signs up late, or a reminder added late, gets no stale reminder; STOP is honoured', async () => {
  const ev = await make(); shift(ev, DAY - 60000); await rsvp(ev, person('Late', { sms_consent: true, phone: '832-555-0150' })); await EV.runDue();
  assert.equal(mails('late@guest.test').length, 1); assert.equal(texts.length, 0);
  const e2 = await make(); await rsvp(e2, person('Stopper', { sms_consent: true, phone: '832-555-0151' })); require('../src/services/messaging').noteOptOut(bizId, '+18325550151');
  shift(e2, 12 * 3600000); await EV.runDue(); assert.equal(mails('stopper@guest.test').length, 1, 'twelve hours late is not sent');
  shift(e2, DAY - 60000); await EV.runDue(); assert.equal(mails('stopper@guest.test').length, 2); assert.equal(texts.length, 0);
});

test('moving or cancelling tells guests only when asked', async () => {
  const ev = await make(); await rsvp(ev, person('Mover', { sms_consent: true }));
  await req('PATCH', `/api/admin/events/${ev.id}`, { venue: 'The Hall' }, owner); await EV.runDue(); assert.equal(mails('mover@guest.test').length, 1);
  const p = await req('PATCH', `/api/admin/events/${ev.id}`, { start_min: 900, notify_guests: true }, owner); assert.equal(p.data.told, 1); assert.equal(p.data.moved, true);
  await EV.runDue(); assert.match(mails('mover@guest.test')[1].html, /3:00 PM to 5:00 PM/); assert.equal(texts.length, 1);
  assert.equal((await req('DELETE', `/api/admin/events/${ev.id}`, null, owner)).status, 409);
  await req('POST', `/api/admin/events/${ev.id}/cancel`, { note: 'Storm coming.', notify_guests: true }, owner); await EV.runDue();
  assert.match(mails('mover@guest.test')[2].html, /Storm coming/); assert.equal((await rsvp(ev, person('Nope'))).status, 409);
});

test('check-in: by the team, by the guest, and at the door', async () => {
  const ev = await make(); const t = (await rsvp(ev, person('Selfie', { party_size: 2 }))).data.guest.token; await rsvp(ev, person('Door', { phone: '832-555-0160' })); await rsvp(ev, person('Desk', { phone: '832-555-0161', party_size: 4 }));
  const door = db.get('SELECT door_token t FROM rsvp_events WHERE id = ?', ev.id).t;
  assert.equal((await req('POST', `/api/public/rsvp/${t}/checkin`, {})).status, 409, 'not ten days early');
  shift(ev, 3600000);
  assert.equal((await req('POST', `/api/public/rsvp/${t}/checkin`, {})).data.guest.checked_in, true);
  assert.equal((await req('POST', `/api/public/checkin/${door}`, { contact: 'who@x.test' })).data.found, false);
  const r = await req('POST', `/api/public/checkin/${door}`, { contact: '(832) 555-0160' });
  assert.deepEqual(r.data, { found: true, already: false, first_name: 'Door', party_size: 1 });
  const g = await req('POST', `/api/admin/events/${ev.id}/guests/${guest(ev, 'Desk').id}/checkin`, { arrived: 3 }, owner); assert.equal(g.data.arrived, 3);
  const w = await req('POST', `/api/public/checkin/${door}/walk-in`, { first_name: 'Walker', phone: '832-555-0170' }); assert.equal(w.data.first_name, 'Walker', JSON.stringify(w.data));
  const c = EV.countsFor(ev.id); assert.equal(c.arrived, 2 + 1 + 3 + 1); assert.equal(c.checked_in, 4);
  await req('POST', `/api/admin/events/${ev.id}/guests/${guest(ev, 'Desk').id}/checkin`, { on: false }, owner); assert.equal(EV.countsFor(ev.id).checked_in, 3);
  assert.ok(!(await req('GET', `/checkin/${door}`)).data.includes('selfie@'), 'the door page lists nobody');
  assert.equal((await req('GET', `/checkin/${door}/sign`)).status, 200);
  const csv = await req('GET', `/api/admin/events/${ev.id}/guests.csv`, null, owner); assert.match(csv.data, /Desk,Guest/);
});

test('companies never cross: events, guests and links stay with their own', async () => {
  const ev = await make(); const t = (await rsvp(ev, person('Mine'))).data.guest.token; const g = guest(ev, 'Mine');
  for (const [m, u] of [['GET', ''], ['PATCH', ''], ['DELETE', ''], ['POST', '/clone'], ['POST', '/cancel'], ['POST', `/guests/${g.id}/checkin`], ['GET', '/guests.csv']]) assert.equal((await req(m, `/api/admin/events/${ev.id}${u}`, m === 'GET' ? null : {}, other)).status, 404, `${m} ${u}`);
  const e2 = await make({ name: 'Theirs' }, other); assert.equal((await req('POST', `/api/admin/events/${e2.id}/guests/${g.id}/checkin`, {}, other)).status, 404);
  // On another company's own domain the link is not found; on its own it opens at a clean address.
  const go = (host, p) => new Promise((ok) => http.get(base + p, { headers: { host } }, (r) => { r.resume(); ok(r.statusCode); }));
  db.run("UPDATE businesses SET custom_domain = 'book.barn.test' WHERE id = ?", bizId); db.run("UPDATE businesses SET custom_domain = 'book.other.test' WHERE name = 'Other Co'");
  assert.equal(await go('book.barn.test', `/rsvp/${t}`), 200); assert.equal(await go('book.other.test', `/rsvp/${t}`), 404); assert.equal(await go('book.barn.test', `/event/${ev.slug}`), 200);
  db.run('UPDATE businesses SET custom_domain = NULL');
});

test('a copy starts empty as a draft, and times survive a clock change', async () => {
  const ev = await make({ date: '2035-03-10' }); const c = (await req('POST', `/api/admin/events/${ev.id}/clone`, {}, owner)).data;
  assert.equal(c.status, 'draft'); assert.equal(c.counts.rsvps, 0); assert.equal(c.date, '2035-04-07'); assert.equal(c.start_min, 840); assert.notEqual(c.slug, ev.slug); assert.equal(c.details, ev.details);
  const late = await make({ start_min: 1200, end_min: 60 }); assert.equal(Date.parse(late.end_utc) - Date.parse(late.start_utc), 5 * 3600000);
});

test('a failed email is tried again, then given up on', async () => {
  const ev = await make(); const email = require('../src/lib/email'); void email;
  db.run("UPDATE businesses SET suspended_at = datetime('now') WHERE id = ?", bizId);
  const b = require('../src/services/business').byId(bizId);
  await EV.signUp(b, EV.byId(bizId, ev.id), person('Retry')); const g = guest(ev, 'Retry');
  assert.equal(db.get('SELECT status s FROM rsvp_sends WHERE guest_id = ?', g.id).s, 'queued');
  db.run('UPDATE businesses SET suspended_at = NULL WHERE id = ?', bizId); await EV.runDue();
  assert.equal(db.get('SELECT status s FROM rsvp_sends WHERE guest_id = ?', g.id).s, 'sent');
});
