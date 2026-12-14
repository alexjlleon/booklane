'use strict';
// Super admins: a named person given every right, in every company on the platform.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'availvo-super-'));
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

const PW = 'password123';
let alex, ben, benId, zina, other, otherBiz, wuBiz;
const signup = (name, email, business_name) => req('POST', '/api/admin/auth/signup', { name, email, password: PW, business_name, timezone: 'America/Chicago', accept_terms: true });
async function join(cookie, email, name, role) {
  const inv = await req('POST', '/api/admin/team', { name, email, role }, { cookie });
  assert.equal(inv.status, 200, JSON.stringify(inv.data));
  const row = db.get('SELECT invite_token FROM memberships WHERE user_id = ?', inv.data.user_id);
  const acc = await req('POST', '/api/admin/auth/accept', { token: row.invite_token, name, password: PW });
  return { id: inv.data.user_id, cookie: acc.cookie };
}
const me = async (cookie) => (await req('GET', '/api/admin/auth/me', null, { cookie })).data;

test('set up: the first account, a host on its team, and an unrelated company', async () => {
  require('../src/lib/security').resetRateLimits();
  alex = (await signup('Alex Owner', 'alex@wu.test', 'WU Test')).cookie;
  wuBiz = db.get("SELECT id FROM businesses WHERE name = 'WU Test'").id;
  const b = await join(alex, 'ben@wu.test', 'Ben Host', 'host'); ben = b.cookie; benId = b.id;
  zina = (await join(alex, 'zina@wu.test', 'Zina Host', 'host')).cookie;
  other = (await signup('Olive Other', 'olive@other.test', 'Other Co')).cookie;
  db.run("UPDATE users SET email_verified = 1 WHERE email = 'olive@other.test'");
  otherBiz = db.get("SELECT id FROM businesses WHERE name = 'Other Co'").id;
  assert.equal((await me(alex)).platform_admin, true);
  assert.equal((await me(ben)).platform_admin, false);
});

test('only a super admin can see or change who the super admins are', async () => {
  assert.equal((await req('GET', '/api/admin/platform/super-admins', null, { cookie: ben })).status, 403);
  assert.equal((await req('POST', '/api/admin/platform/super-admins', { email: 'ben@wu.test', password: PW }, { cookie: ben })).status, 403);
  assert.equal((await req('POST', '/api/admin/platform/super-admins', { email: 'ben@wu.test', password: PW }, { cookie: other })).status, 403);
  const list = await req('GET', '/api/admin/platform/super-admins', null, { cookie: alex });
  assert.deepEqual(list.data.super_admins.map((u) => [u.email, u.you]), [['alex@wu.test', true]]);
});

test('making one needs the right password and a real, confirmed login', async () => {
  assert.equal((await req('POST', '/api/admin/platform/super-admins', { email: 'ben@wu.test', password: 'nope' }, { cookie: alex })).status, 422);
  assert.equal((await req('POST', '/api/admin/platform/super-admins', { email: 'ben@wu.test' }, { cookie: alex })).status, 422);
  assert.equal((await req('POST', '/api/admin/platform/super-admins', { email: 'nobody@wu.test', password: PW }, { cookie: alex })).status, 404);
  const inv = await req('POST', '/api/admin/team', { name: 'Pending', email: 'pending@wu.test', role: 'host' }, { cookie: alex });
  assert.equal(inv.status, 200);
  assert.equal((await req('POST', '/api/admin/platform/super-admins', { email: 'pending@wu.test', password: PW }, { cookie: alex })).status, 422);
  assert.equal(db.get('SELECT COUNT(*) c FROM users WHERE is_super_admin = 1').c, 1);
});

test('before: a host cannot do admin things, or get into another company', async () => {
  assert.equal((await req('GET', '/api/admin/business/domain', null, { cookie: ben })).status, 403);
  assert.equal((await req('POST', '/api/admin/auth/switch', { business_id: otherBiz }, { cookie: ben })).status, 403);
});

test('a super admin has an owner\'s rights in their own company, whatever their role says', async () => {
  const r = await req('POST', '/api/admin/platform/super-admins', { email: 'ben@wu.test', password: PW }, { cookie: alex });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.super_admins.map((u) => u.email), ['alex@wu.test', 'ben@wu.test']);
  assert.equal((await req('POST', '/api/admin/platform/super-admins', { email: 'ben@wu.test', password: PW }, { cookie: alex })).status, 409);
  const m = await me(ben);
  assert.equal(m.platform_admin, true);
  assert.equal(m.business.role, 'owner');
  assert.equal(db.get('SELECT role FROM memberships WHERE user_id = ? AND business_id = ?', benId, wuBiz).role, 'host', 'their role on the team itself is untouched');
  assert.equal((await req('GET', '/api/admin/business/domain', null, { cookie: ben })).status, 200);
  assert.equal((await req('GET', '/api/admin/platform/companies', null, { cookie: ben })).status, 200);
  // Owner-only: making someone an owner.
  const zinaId = db.get("SELECT id FROM users WHERE email = 'zina@wu.test'").id;
  assert.equal((await req('PATCH', `/api/admin/team/${zinaId}`, { role: 'owner' }, { cookie: ben })).status, 200);
  assert.equal((await req('PATCH', `/api/admin/team/${zinaId}`, { role: 'host' }, { cookie: ben })).status, 200);
  const team = (await req('GET', '/api/admin/team', null, { cookie: alex })).data;
  assert.equal(!!team.find((p) => p.email === 'ben@wu.test').super_admin, true);
  assert.equal(!!team.find((p) => p.email === 'zina@wu.test').super_admin, false);
});

test('a super admin can open any company and act as its owner there', async () => {
  const sw = await req('POST', '/api/admin/auth/switch', { business_id: otherBiz }, { cookie: ben });
  assert.equal(sw.status, 200, JSON.stringify(sw.data));
  const m = await me(ben);
  assert.equal(m.business.id, otherBiz);
  assert.equal(m.business.role, 'owner');
  assert.equal(m.business.visiting, true);
  assert.equal(m.businesses.length, 2, 'their own company plus the one that is open');
  const team = await req('GET', '/api/admin/team', null, { cookie: ben });
  assert.equal(team.status, 200);
  assert.deepEqual(team.data.map((p) => p.email), ['olive@other.test'], 'opening a company does not put them on its team');
  assert.equal((await req('GET', '/api/admin/business/domain', null, { cookie: ben })).status, 200);
  assert.ok(db.get("SELECT 1 x FROM activity WHERE business_id = ? AND message LIKE '%opened this company as an Availvo super admin%'", otherBiz), 'the company can see it was opened');
  // They can log in as that company's owner, and the session holds although they are not on the team.
  const oliveId = db.get("SELECT id FROM users WHERE email = 'olive@other.test'").id;
  const act = await req('POST', `/api/admin/team/${oliveId}/login-as`, {}, { cookie: ben });
  assert.equal(act.status, 200, JSON.stringify(act.data));
  const as = await me(act.cookie);
  assert.equal(as.user.email, 'olive@other.test');
  assert.equal(as.platform_admin, false);
  // Back home again.
  assert.equal((await req('POST', '/api/admin/auth/switch', { business_id: wuBiz }, { cookie: ben })).status, 200);
  assert.equal((await me(ben)).business.visiting, undefined);
  assert.equal((await me(ben)).businesses.length, 1);
});

test('a super admin cannot be logged in as, and ordinary people still cannot open other companies', async () => {
  assert.equal((await req('POST', `/api/admin/team/${benId}/login-as`, {}, { cookie: alex })).status, 403);
  assert.equal((await req('POST', '/api/admin/auth/switch', { business_id: wuBiz }, { cookie: other })).status, 403);
  assert.equal((await req('POST', '/api/admin/auth/switch', { business_id: otherBiz }, { cookie: zina })).status, 403);
});

test('taking it away puts them straight back to their own role, even mid-visit', async () => {
  await req('POST', '/api/admin/auth/switch', { business_id: otherBiz }, { cookie: ben });
  assert.equal((await req('POST', `/api/admin/platform/super-admins/${benId}/remove`, { password: 'nope' }, { cookie: alex })).status, 422);
  const rm = await req('POST', `/api/admin/platform/super-admins/${benId}/remove`, { password: PW }, { cookie: alex });
  assert.equal(rm.status, 200, JSON.stringify(rm.data));
  const m = await me(ben);
  assert.equal(m.platform_admin, false);
  assert.equal(m.business.id, wuBiz);
  assert.equal(m.business.role, 'host');
  assert.equal((await req('GET', '/api/admin/business/domain', null, { cookie: ben })).status, 403);
  assert.equal((await req('GET', '/api/admin/platform/companies', null, { cookie: ben })).status, 403);
  assert.equal((await req('GET', '/api/admin/team', null, { cookie: ben })).data.some((p) => p.email === 'olive@other.test'), false);
});

test('there is always at least one super admin, and one can remove another', async () => {
  const alexId = db.get("SELECT id FROM users WHERE email = 'alex@wu.test'").id;
  assert.equal((await req('POST', `/api/admin/platform/super-admins/${alexId}/remove`, { password: PW }, { cookie: alex })).status, 422);
  await req('POST', '/api/admin/platform/super-admins', { email: 'ben@wu.test', password: PW }, { cookie: alex });
  assert.equal((await req('POST', `/api/admin/platform/super-admins/${alexId}/remove`, { password: PW }, { cookie: ben })).status, 200);
  assert.equal((await me(alex)).platform_admin, false);
  assert.equal((await me(alex)).business.role, 'owner', 'still the owner of their own company');
  assert.equal((await req('POST', `/api/admin/platform/super-admins/${benId}/remove`, { password: PW }, { cookie: ben })).status, 422);
});

test('the Companies screen has the Open button and the super admins panel', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-platform.js'), 'utf8');
  assert.match(js, /data-open-co/);
  assert.match(js, /Make super admin/);
  assert.doesNotMatch(js, /prompt\(/);
});
