'use strict';
// Sales enquiries reach the company's CRM as leads: sales forms, sales bookings and unfinished
// sales enquiries, once per person. Planning pages and planning forms never do.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'availvo-crm-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';
process.env.ALLOW_PRIVATE_URLS = 'true';

const db = require('../src/db');
const { app } = require('../src/server');
const CRM = require('../src/services/crm-leads');
const L = require('../src/services/leads');

let server, base, hook, hookUrl, got = [], hookStatus = 200;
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
  // Stands in for the Zap that creates the BoothBook lead.
  hook = http.createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { got.push(JSON.parse(b)); s.statusCode = hookStatus; s.end('{}'); }); });
  await new Promise((r) => hook.listen(0, r));
  hookUrl = `http://127.0.0.1:${hook.address().port}/catch`;
});
after(() => { server.close(); hook.close(); });

let owner, slug, bizId, me, salesPage, planPage, slots;
const sales = () => got.filter((g) => g.event === 'lead.sales').map((g) => g.data);
const STEPS = [
  { type: 'questions', title: 'Details', questions: [{ id: 'event_date', label: 'Event date', type: 'date', required: false }, { id: 'interest', label: 'Interested in', type: 'choice', required: false, options: ['Photography', 'DJ'] }] },
  { type: 'contact', title: 'You', fields: { first_name: 'required', last_name: 'optional', email: 'required', phone: 'optional', sms_consent: 'hidden' } },
];
const contact = (first) => ({ first_name: first, last_name: 'Tester', email: `${first.toLowerCase()}@x.dev`, phone: `832555${String(1000 + [...first].reduce((n, c) => n + c.charCodeAt(0), 0)).slice(-4)}` });
const submit = (form, first, extra = {}) => req('POST', `/api/public/b/${slug}/f/${form}/submit`, Object.assign({ answers: { event_date: '2027-10-09', interest: 'DJ' }, contact: contact(first) }, extra));
const book = (page, first, start) => req('POST', `/api/public/b/${slug}/e/${page}/book`, { start, timezone: 'America/Chicago', answers: {}, contact: contact(first) });
const connect = (events) => req('PATCH', '/api/admin/business', { settings: { integrations: { webhook: { enabled: true, url: hookUrl, events } } } }, { cookie: owner });

test('set up: a sales page, a planning page, and a webhook that is not asking for sales leads yet', async () => {
  require('../src/lib/security').resetRateLimits();
  const r = await req('POST', '/api/admin/auth/signup', { name: 'Alex Owner', email: 'alex@crm.test', password: 'password123', business_name: 'CRM Test', timezone: 'America/Chicago', accept_terms: true });
  assert.equal(r.status, 200);
  owner = r.cookie;
  db.run("UPDATE users SET email_verified = 1 WHERE email = 'alex@crm.test'");
  db.run("UPDATE businesses SET activated = 1, access = 'full' WHERE name = 'CRM Test'");
  ({ slug, id: bizId } = db.get("SELECT slug, id FROM businesses WHERE name = 'CRM Test'"));
  me = db.get("SELECT id FROM users WHERE email = 'alex@crm.test'").id;
  const rules = [1, 2, 3, 4, 5, 6, 0].map((weekday) => ({ weekday, start: '08:00', end: '18:00' }));
  assert.equal((await req('PUT', '/api/admin/availability', { user_id: me, rules, overrides: [] }, { cookie: owner })).status, 200);
  const salesTeam = await req('POST', '/api/admin/teams', { name: 'Sales Team', members: [me] }, { cookie: owner });
  const planTeam = await req('POST', '/api/admin/teams', { name: 'Planning Team', description: 'Current Customer Interactions', members: [me] }, { cookie: owner });
  assert.equal(planTeam.status, 200, JSON.stringify(planTeam.data));
  const mk = (name, team_id) => req('POST', '/api/admin/event-types', { name, team_id, hosts: [me], assignment: 'single', duration_min: 30, min_notice_min: 0,
    steps: [{ type: 'schedule', title: 'Pick a time' }, { type: 'contact', title: 'Contact', fields: { first_name: 'required', last_name: 'optional', email: 'required', phone: 'optional', sms_consent: 'hidden' } }] }, { cookie: owner });
  salesPage = (await mk('Sales consult', salesTeam.data.id)).data; assert.ok(salesPage.crm, JSON.stringify([salesTeam.data, salesPage]).slice(0, 600));
  planPage = (await mk('Final Call', planTeam.data.id)).data;
  assert.equal(salesPage.crm.sales, true);
  assert.equal(planPage.crm.sales, false, 'a page filed under the planning team is not a sales page');
  assert.equal(planPage.team_id, planTeam.data.id);
  const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  slots = (await req('GET', `/api/public/b/${slug}/e/${salesPage.slug}/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
  assert.ok(slots.length > 8);
  assert.equal((await connect(['contract.requested'])).status, 200);
});

let formSlug;
test('nothing is sent, and nothing is marked sent, until the company asks for sales leads', async () => {
  const f = await req('POST', '/api/admin/forms', { name: 'Short Form', steps: STEPS }, { cookie: owner });
  formSlug = f.data.slug;
  assert.equal(f.data.copy.crm_lead, true, 'a new form is a sales form');
  assert.equal((await submit(formSlug, 'Early')).status, 200);
  await CRM.idle();
  assert.equal(sales().length, 0);
  assert.equal(db.get("SELECT crm_sent_at FROM leads WHERE email = 'early@x.dev'").crm_sent_at, null);
  assert.equal((await connect(['contract.requested', 'lead.sales'])).status, 200);
});

test('a sales form submission becomes a CRM lead, with what they told us', async () => {
  got = [];
  assert.equal((await submit(formSlug, 'Dana')).status, 200);
  await CRM.idle();
  const s = sales();
  assert.equal(s.length, 1);
  assert.equal(got[0].business.slug, slug);
  assert.deepEqual([s[0].kind, s[0].source, s[0].first_name, s[0].last_name, s[0].email, s[0].phone, s[0].event_date, s[0].services],
    ['form', 'Short Form', 'Dana', 'Tester', 'dana@x.dev', contact('Dana').phone, '2027-10-09', 'DJ']);
  assert.match(s[0].notes, /^Sent Short Form\nInterested in: DJ\n/);
  assert.ok(db.get("SELECT crm_sent_at FROM leads WHERE email = 'dana@x.dev'").crm_sent_at);
});

test('a form marked as not a sales form is never sent', async () => {
  got = [];
  const f = await req('POST', '/api/admin/forms', { name: 'Planning questionnaire', steps: STEPS, settings: { crm_lead: false } }, { cookie: owner });
  assert.equal(f.data.copy.crm_lead, false);
  assert.equal((await submit(f.data.slug, 'Client')).status, 200);
  await CRM.idle();
  assert.equal(sales().length, 0);
  // The visitor's copy of the form says nothing about the CRM either way.
  assert.ok(!('crm_lead' in (await req('GET', `/api/public/b/${slug}/f/${f.data.slug}`)).data.form.copy));
});

test('a call booked on a sales page is sent with its time; a planning call is not', async () => {
  got = [];
  const a = await book(salesPage.slug, 'Booker', slots[0]);
  assert.equal(a.status, 200, JSON.stringify(a.data));
  const p = await book(planPage.slug, 'Planner', slots[2]);
  assert.equal(p.status, 200, JSON.stringify(p.data));
  await CRM.idle();
  const s = sales();
  assert.equal(s.length, 1, JSON.stringify(s));
  assert.deepEqual([s[0].kind, s[0].email, s[0].host, s[0].booked_for], ['booking', 'booker@x.dev', 'Alex Owner', new Date(slots[0]).toISOString()]);
  assert.match(s[0].notes, /^Booked Sales consult for .+ with Alex Owner/);
});

test('a booking the team enters on a sales page is sent too', async () => {
  got = [];
  const local = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const r = await req('POST', '/api/admin/bookings', { event_type_id: salesPage.id, host_user_id: me, first_name: 'Walkin', last_name: 'Lead', email: 'walkin@x.dev', phone: '', date: local, time: '21:30', tz: 'America/Chicago' }, { cookie: owner });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  await CRM.idle();
  assert.deepEqual(sales().map((x) => [x.kind, x.email]), [['booking', 'walkin@x.dev']]);
});

test('the same person is one CRM lead, not one per form they touch', async () => {
  got = [];
  assert.equal((await submit(formSlug, 'Dana')).status, 200);
  assert.equal((await book(salesPage.slug, 'Dana', slots[4])).status, 200);
  await CRM.idle();
  assert.equal(sales().length, 0);
  assert.equal(db.get("SELECT COUNT(*) c FROM leads WHERE email = 'dana@x.dev' AND crm_dup_of IS NOT NULL").c, 2);
});

test('someone who starts a sales booking and leaves is sent; on a planning page they are not', async () => {
  got = [];
  const start = async (page, first) => {
    const made = await req('POST', `/api/public/b/${slug}/leads`, { event_type_slug: page.slug, meta: {} });
    assert.equal(made.status, 200, JSON.stringify(made.data));
    const token = made.data.token || made.data.lead.token;
    assert.equal((await req('PATCH', `/api/public/leads/${token}`, { contact: contact(first), step_index: 1, step_total: 2 })).status, 200);
    db.run("UPDATE leads SET last_activity_at = datetime('now', '-2 hours') WHERE token = ?", token);
  };
  await start(salesPage, 'Leaver');
  await start(planPage, 'Planleaver');
  await L.processAbandoned();
  const s = sales();
  assert.deepEqual(s.map((x) => [x.kind, x.email]), [['partial', 'leaver@x.dev']]);
  assert.match(s[0].notes, /^Started Sales consult and left at step 2 of 2/);
});

test('a page can be switched either way by hand, whatever team it is under', async () => {
  const off = await req('PATCH', `/api/admin/event-types/${salesPage.id}`, { name: 'Sales consult', crm_lead: 'no' }, { cookie: owner });
  assert.equal(off.status, 200, JSON.stringify(off.data));
  assert.deepEqual([off.data.crm.sales, off.data.crm.choice, off.data.crm.auto], [false, 'no', true]);
  const auto = await req('PATCH', `/api/admin/event-types/${salesPage.id}`, { name: 'Sales consult', crm_lead: 'auto' }, { cookie: owner });
  assert.deepEqual([auto.data.crm.sales, auto.data.crm.choice], [true, 'auto']);
  const on = await req('PATCH', `/api/admin/event-types/${planPage.id}`, { name: 'Final Call', crm_lead: 'yes' }, { cookie: owner });
  assert.equal(on.data.crm.sales, true);
  await req('PATCH', `/api/admin/event-types/${planPage.id}`, { name: 'Final Call', crm_lead: 'auto' }, { cookie: owner });
});

test('a lead the CRM did not accept is tried again later, and then only once more', async () => {
  got = []; hookStatus = 500;
  assert.equal((await submit(formSlug, 'Retry')).status, 200, 'the customer is not told about our plumbing');
  await CRM.idle();
  const row = () => db.get("SELECT id, crm_sent_at, crm_attempts FROM leads WHERE email = 'retry@x.dev'");
  assert.deepEqual([row().crm_sent_at, row().crm_attempts], [null, 1]);
  await CRM.retryFailed();
  assert.equal(row().crm_attempts, 1, 'not hammered: it waits before trying again');
  hookStatus = 200;
  db.run("UPDATE leads SET crm_last_try = datetime('now', '-11 minutes') WHERE id = ?", row().id);
  await CRM.retryFailed();
  assert.ok(row().crm_sent_at);
  assert.equal(sales().filter((x) => x.email === 'retry@x.dev').length, 2);
  await CRM.retryFailed();
  assert.equal(sales().filter((x) => x.email === 'retry@x.dev').length, 2);
});

test('someone who says they are already a client and leaves is not a sales lead', async () => {
  got = [];
  const steps = [{ type: 'schedule', title: 'Pick a time' },
    { type: 'questions', title: 'What for?', questions: [{ id: 'services', label: 'Services', type: 'multi', options: ['DJ', "I'm a client"], routes: { "I'm a client": planPage.id } }] },
    { type: 'contact', title: 'Contact', fields: { first_name: 'required', last_name: 'optional', email: 'required', phone: 'optional', sms_consent: 'hidden' } }];
  const saved = await req('PATCH', `/api/admin/event-types/${salesPage.id}`, { name: 'Sales consult', steps }, { cookie: owner });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  for (const [first, services] of [['Existing', ["I'm a client"]], ['Newbie', ['DJ']]]) {
    const made = await req('POST', `/api/public/b/${slug}/leads`, { event_type_slug: salesPage.slug, meta: {} });
    await req('PATCH', `/api/public/leads/${made.data.token}`, { contact: contact(first), answers: { services }, step_index: 2, step_total: 3 });
    db.run("UPDATE leads SET last_activity_at = datetime('now', '-2 hours') WHERE token = ?", made.data.token);
  }
  await L.processAbandoned();
  assert.deepEqual(sales().map((x) => x.email), ['newbie@x.dev']);
});
