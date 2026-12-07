'use strict';
// Senior staff can make booking pages of their own; nobody else below admin can.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'availvo-own-pages-'));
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

let owner, ownerId, senior, other, staff, companyPage, ownPage;

async function join(email, name, role, level) {
  const inv = await req('POST', '/api/admin/team', { name, email, role }, { cookie: owner });
  assert.equal(inv.status, 200, JSON.stringify(inv.data));
  const row = db.get('SELECT invite_token FROM memberships WHERE user_id = ?', inv.data.user_id);
  const acc = await req('POST', '/api/admin/auth/accept', { token: row.invite_token, name, password: 'password123' });
  assert.equal(acc.status, 200, JSON.stringify(acc.data));
  if (level) assert.equal((await req('PATCH', `/api/admin/team/${inv.data.user_id}`, { level }, { cookie: owner })).status, 200);
  return { id: inv.data.user_id, cookie: acc.cookie };
}
const pages = async (cookie) => (await req('GET', '/api/admin/event-types', null, { cookie })).data;

test('set up: an owner, two senior hosts and an ordinary host', async () => {
  require('../src/lib/security').resetRateLimits();
  const r = await req('POST', '/api/admin/auth/signup', { name: 'Alex Owner', email: 'alex@own.test', password: 'password123', business_name: 'Own Pages Test', timezone: 'America/Chicago', accept_terms: true });
  assert.equal(r.status, 200);
  owner = r.cookie;
  ownerId = db.get("SELECT id FROM users WHERE email = 'alex@own.test'").id;
  db.run('UPDATE users SET email_verified = 1 WHERE id = ?', ownerId);
  db.run("UPDATE businesses SET activated = 1, access = 'full' WHERE name = 'Own Pages Test'");
  senior = await join('ben@own.test', 'Ben Senior', 'host', 'senior');
  other = await join('kenny@own.test', 'Kenny Senior', 'host', 'senior');
  staff = await join('zina@own.test', 'Zina Staff', 'host', 'junior');
  const p = await req('POST', '/api/admin/event-types', { name: 'Team sales call', hosts: [ownerId, senior.id, staff.id] }, { cookie: owner });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  companyPage = p.data;
  assert.equal(companyPage.owner_user_id, null);
});

test('the dashboard knows who may create pages', async () => {
  const me = await req('GET', '/api/admin/auth/me', null, { cookie: senior.cookie });
  assert.equal(me.data.business.level, 'senior');
  assert.equal((await pages(senior.cookie)).can_create, true);
  assert.equal((await pages(staff.cookie)).can_create, false);
  const o = await pages(owner);
  assert.equal(o.can_create, true);
  assert.equal(o.personal_only, false);
});

test('junior and ordinary staff cannot create, change or delete a booking page', async () => {
  assert.equal((await req('POST', '/api/admin/event-types', { name: 'Mine' }, { cookie: staff.cookie })).status, 403);
  assert.equal((await req('PATCH', `/api/admin/event-types/${companyPage.id}`, { name: 'Hijacked' }, { cookie: staff.cookie })).status, 403);
  assert.equal((await req('DELETE', `/api/admin/event-types/${companyPage.id}`, null, { cookie: staff.cookie })).status, 403);
});

test('senior staff create a page of their own: they are its only host, whatever the form says', async () => {
  const steps = [
    { type: 'questions', title: 'About you', questions: [{ label: 'Who are you', type: 'choice', options: ['New', 'Client'], routes: { Client: companyPage.id } }] },
    { type: 'contact', title: 'Contact' }, { type: 'schedule', title: 'Pick a time' },
  ];
  const r = await req('POST', '/api/admin/event-types', { name: 'Call with Ben', hosts: [ownerId, staff.id], assignment: 'round_robin', steps }, { cookie: senior.cookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  ownPage = r.data;
  assert.equal(ownPage.owner_user_id, senior.id);
  assert.deepEqual(ownPage.hosts, [senior.id]);
  assert.equal(ownPage.slug, 'call-with-ben');
  // It cannot hand its bookings to a company page's calendar.
  assert.deepEqual(ownPage.steps[0].questions[0].routes, {});
  const list = await pages(senior.cookie);
  assert.equal(list.event_types.find((e) => e.id === ownPage.id).can_edit, true);
  assert.equal(list.event_types.find((e) => e.id === companyPage.id).can_edit, false);
});

test('they can change and switch off their own page, and the host list stays theirs', async () => {
  const r = await req('PATCH', `/api/admin/event-types/${ownPage.id}`, { name: 'Chat with Ben', slug: ownPage.slug, duration_min: 45, hosts: [ownerId], active: true }, { cookie: senior.cookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.name, 'Chat with Ben');
  assert.equal(r.data.duration_min, 45);
  assert.deepEqual(r.data.hosts, [senior.id]);
  assert.equal(r.data.owner_user_id, senior.id);
});

test('they cannot touch a company page or another senior\'s page', async () => {
  assert.equal((await req('PATCH', `/api/admin/event-types/${companyPage.id}`, { name: 'Hijacked' }, { cookie: senior.cookie })).status, 403);
  assert.equal((await req('DELETE', `/api/admin/event-types/${companyPage.id}`, null, { cookie: senior.cookie })).status, 403);
  assert.equal((await req('PATCH', `/api/admin/event-types/${ownPage.id}`, { name: 'Kenny was here' }, { cookie: other.cookie })).status, 403);
  assert.equal((await req('DELETE', `/api/admin/event-types/${ownPage.id}`, null, { cookie: other.cookie })).status, 403);
  assert.equal(db.get('SELECT name FROM event_types WHERE id = ?', ownPage.id).name, 'Chat with Ben');
});

test('the link works for customers, but the page is not on the company\'s list', async () => {
  const slug = db.get('SELECT slug FROM businesses WHERE name = ?', 'Own Pages Test').slug;
  const page = await req('GET', `/b/${slug}/${ownPage.slug}`);
  assert.equal(page.status, 200);
  assert.match(page.data, /Chat with Ben/);
  const profile = await req('GET', `/b/${slug}`);
  assert.equal(profile.status, 200);
  assert.match(profile.data, /Team sales call/);
  assert.doesNotMatch(profile.data, /Chat with Ben/);
});

test('an admin can still edit anyone\'s own page', async () => {
  const r = await req('PATCH', `/api/admin/event-types/${ownPage.id}`, { description: 'Checked by Alex' }, { cookie: owner });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.owner_user_id, senior.id);
  assert.deepEqual(r.data.hosts, [senior.id]);
});

test('no longer senior: the page keeps working but they can no longer change it', async () => {
  assert.equal((await req('PATCH', `/api/admin/team/${senior.id}`, { level: 'staff' }, { cookie: owner })).status, 200);
  assert.equal((await req('PATCH', `/api/admin/event-types/${ownPage.id}`, { name: 'Still mine?' }, { cookie: senior.cookie })).status, 403);
  assert.equal((await req('POST', '/api/admin/event-types', { name: 'Another' }, { cookie: senior.cookie })).status, 403);
  assert.equal(db.get('SELECT active FROM event_types WHERE id = ?', ownPage.id).active, 1);
  assert.equal((await req('PATCH', `/api/admin/team/${senior.id}`, { level: 'senior' }, { cookie: owner })).status, 200);
});

test('they can delete their own page; removing a person switches their pages off', async () => {
  const extra = await req('POST', '/api/admin/event-types', { name: 'Quick hello' }, { cookie: senior.cookie });
  assert.equal(extra.status, 200);
  assert.equal((await req('DELETE', `/api/admin/event-types/${extra.data.id}`, null, { cookie: senior.cookie })).status, 200);
  assert.equal(db.get('SELECT COUNT(*) c FROM event_types WHERE id = ?', extra.data.id).c, 0);
  assert.equal((await req('DELETE', `/api/admin/team/${senior.id}`, null, { cookie: owner })).status, 200);
  assert.equal(db.get('SELECT active FROM event_types WHERE id = ?', ownPage.id).active, 0);
});

// ---- Clone, and an admin's say over someone's own page ----
let seniorB, cloneSrc;
test('set up for cloning: a company page with two hosts, a route and always-invited people', async () => {
  seniorB = await join('tasha@own.test', 'Tasha Senior', 'host', 'senior');
  const steps = [
    { type: 'questions', title: 'About you', questions: [{ label: 'Who are you', type: 'choice', options: ['New', 'Client'], routes: { Client: companyPage.id } }] },
    { type: 'contact', title: 'Contact' }, { type: 'schedule', title: 'Pick a time' },
  ];
  const r = await req('POST', '/api/admin/event-types', { name: 'Venue tour', duration_min: 50, color: '#112233', hosts: [ownerId, staff.id], steps, noun: 'tour', always_invite: [{ name: 'Jen', email: 'jen@own.test' }] }, { cookie: owner });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  cloneSrc = r.data;
});

test('staff below senior cannot clone', async () => {
  assert.equal((await req('POST', `/api/admin/event-types/${cloneSrc.id}/clone`, {}, { cookie: staff.cookie })).status, 403);
});

test('senior staff clone a company page into a page of their own', async () => {
  const r = await req('POST', `/api/admin/event-types/${cloneSrc.id}/clone`, {}, { cookie: seniorB.cookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const c = r.data;
  assert.equal(c.name, 'Venue tour with Tasha');
  assert.equal(c.slug, 'venue-tour-tasha');
  assert.equal(c.owner_user_id, seniorB.id);
  assert.deepEqual(c.hosts, [seniorB.id]);
  assert.equal(c.active, false);
  assert.equal(c.duration_min, 50);
  assert.equal(c.color, '#112233');
  assert.equal(c.settings.noun, 'tour');
  assert.equal(c.settings.always_invite, undefined);
  assert.deepEqual(c.steps[0].questions[0].routes, {});
  // The original is untouched.
  const src = (await pages(owner)).event_types.find((e) => e.id === cloneSrc.id);
  assert.deepEqual(src.hosts.sort(), [ownerId, staff.id].sort());
  assert.equal(src.settings.always_invite.length, 1);
  // A second copy gets its own link.
  const again = await req('POST', `/api/admin/event-types/${cloneSrc.id}/clone`, {}, { cookie: seniorB.cookie });
  assert.equal(again.data.slug, 'venue-tour-tasha-2');
  assert.equal((await req('DELETE', `/api/admin/event-types/${again.data.id}`, null, { cookie: seniorB.cookie })).status, 200);
});

test('an admin\'s clone is a company page with the same people and settings', async () => {
  const r = await req('POST', `/api/admin/event-types/${cloneSrc.id}/clone`, {}, { cookie: owner });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.name, 'Venue tour (copy)');
  assert.equal(r.data.owner_user_id, null);
  assert.equal(r.data.active, false);
  assert.deepEqual(r.data.hosts.sort(), [ownerId, staff.id].sort());
  assert.equal(r.data.settings.always_invite.length, 1);
  assert.equal(r.data.steps[0].questions[0].routes.Client, companyPage.id);
});

test('an admin can lock someone\'s own page; the owner then cannot change or delete it', async () => {
  const mine = (await pages(seniorB.cookie)).event_types.find((e) => e.owner_user_id === seniorB.id);
  assert.equal(mine.can_edit, true);
  const set = await req('PATCH', `/api/admin/event-types/${mine.id}`, { duration_min: 20, active: true, owner_locked: true }, { cookie: owner });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.owner_locked, 1);
  const tryEdit = await req('PATCH', `/api/admin/event-types/${mine.id}`, { duration_min: 90 }, { cookie: seniorB.cookie });
  assert.equal(tryEdit.status, 403);
  assert.match(tryEdit.data.error, /locked/);
  assert.equal((await req('DELETE', `/api/admin/event-types/${mine.id}`, null, { cookie: seniorB.cookie })).status, 403);
  assert.equal((await pages(seniorB.cookie)).event_types.find((e) => e.id === mine.id).can_edit, false);
  assert.equal(db.get('SELECT duration_min FROM event_types WHERE id = ?', mine.id).duration_min, 20);
  // Staff cannot lift the lock or claim a page for themselves.
  const unlocked = await req('PATCH', `/api/admin/event-types/${mine.id}`, { owner_locked: false }, { cookie: owner });
  assert.equal(unlocked.data.owner_locked, 0);
  const sneaky = await req('PATCH', `/api/admin/event-types/${mine.id}`, { owner_locked: true, owner_user_id: null, name: 'Venue tour with Tasha' , slug: mine.slug }, { cookie: seniorB.cookie });
  assert.equal(sneaky.status, 200);
  assert.equal(sneaky.data.owner_user_id, seniorB.id);
  assert.equal(sneaky.data.owner_locked, 0);
});

test('an admin can hand a page to someone, or take one back for the company', async () => {
  const mine = (await pages(owner)).event_types.find((e) => e.owner_user_id === seniorB.id);
  const back = await req('PATCH', `/api/admin/event-types/${mine.id}`, { owner_user_id: null, hosts: [seniorB.id, ownerId] }, { cookie: owner });
  assert.equal(back.status, 200, JSON.stringify(back.data));
  assert.equal(back.data.owner_user_id, null);
  assert.deepEqual(back.data.hosts.sort(), [seniorB.id, ownerId].sort());
  assert.equal((await req('PATCH', `/api/admin/event-types/${mine.id}`, { duration_min: 15 }, { cookie: seniorB.cookie })).status, 403);
  const given = await req('PATCH', `/api/admin/event-types/${mine.id}`, { owner_user_id: seniorB.id, hosts: [seniorB.id, ownerId] }, { cookie: owner });
  assert.equal(given.data.owner_user_id, seniorB.id);
  assert.deepEqual(given.data.hosts, [seniorB.id]);
  assert.equal((await req('PATCH', `/api/admin/event-types/${mine.id}`, { duration_min: 15, slug: mine.slug }, { cookie: seniorB.cookie })).status, 200);
  assert.equal((await req('PATCH', `/api/admin/event-types/${mine.id}`, { owner_user_id: 999999 }, { cookie: owner })).status, 422);
});
