'use strict';
// Each form says who hears about a submission: its own email list and its own mobile numbers.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'availvo-form-notify-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';

const db = require('../src/db');
const { app } = require('../src/server');
const smsLib = require('../src/lib/sms');
const cfg = require('../src/lib/config');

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

let owner, slug, bizId, sent = [];
const STEPS = [
  { type: 'questions', title: 'What can we help with?', questions: [{ id: 'interest', label: 'Interested in', type: 'choice', required: true, options: ['Photography', 'DJ'] }] },
  { type: 'contact', title: 'You', fields: { first_name: 'required', last_name: 'hidden', email: 'required', phone: 'optional', sms_consent: 'hidden' } },
];
const submit = (form, first, extra = {}) => req('POST', `/api/public/b/${slug}/f/${form}/submit`, Object.assign({ answers: { interest: 'DJ' }, contact: { first_name: first, email: `${first.toLowerCase()}@x.dev`, phone: '8325550199' } }, extra));
const mailFor = (first) => {
  const row = db.get("SELECT to_addr, subject FROM email_log WHERE business_id = ? AND kind = 'form_notify' AND subject LIKE ? ORDER BY id DESC", bizId, `%${first}%`);
  return row ? row.to_addr.split(', ').sort() : null;
};
function twilio(businessId, from) {
  cfg.set('TWILIO_ACCOUNT_SID', 'AC' + String(businessId).repeat(32).slice(0, 32), null, businessId);
  cfg.set('TWILIO_AUTH_TOKEN', 'tok', null, businessId);
  cfg.set('TWILIO_FROM_NUMBER', from, null, businessId);
}

test('set up: a company with a team inbox and its own texting number', async () => {
  require('../src/lib/security').resetRateLimits();
  const r = await req('POST', '/api/admin/auth/signup', { name: 'Alex Owner', email: 'alex@forms.test', password: 'password123', business_name: 'Forms Test', timezone: 'America/Chicago', accept_terms: true });
  assert.equal(r.status, 200);
  owner = r.cookie;
  db.run("UPDATE users SET email_verified = 1 WHERE email = 'alex@forms.test'");
  db.run("UPDATE businesses SET activated = 1, access = 'full' WHERE name = 'Forms Test'");
  ({ slug, id: bizId } = db.get("SELECT slug, id FROM businesses WHERE name = 'Forms Test'"));
  const set = await req('PATCH', '/api/admin/business', { settings: { notifications: { team_emails: ['team@forms.test'] } } }, { cookie: owner });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  twilio(bizId, '+18325550000');
  smsLib.sendSms = async ({ businessId, to, body }) => {
    if (!smsLib.configured(businessId)) throw new smsLib.SmsError('not set up', { code: 'not_configured' });
    if (to === '+18325550666') throw new smsLib.SmsError('Twilio said no', { status: 400 });
    sent.push({ businessId, to, body, from: smsLib.sender(businessId) });
    return { sid: `SM${sent.length}`, status: 'queued', segments: 1, to, from: smsLib.sender(businessId) };
  };
});

test('a form with no list of its own emails the team, and texts nobody', async () => {
  const f = await req('POST', '/api/admin/forms', { name: 'Plain enquiry', steps: STEPS }, { cookie: owner });
  assert.equal(f.status, 200, JSON.stringify(f.data));
  assert.deepEqual(f.data.copy.notify_emails, []);
  assert.equal((await submit(f.data.slug, 'Plainy')).status, 200);
  assert.deepEqual(mailFor('Plainy'), ['team@forms.test']);
  assert.equal(sent.length, 0);
});

let formSlug, formId;
test('a form with its own emails and numbers notifies exactly those', async () => {
  const f = await req('POST', '/api/admin/forms', { name: 'Venue tour enquiry', steps: STEPS,
    settings: { notify_emails: ['Jen@Venues.test', 'alex@forms.test', 'jen@venues.test'], notify_phones: ['(832) 555-0101', '832-555-0102'] } }, { cookie: owner });
  assert.equal(f.status, 200, JSON.stringify(f.data));
  formSlug = f.data.slug; formId = f.data.id;
  assert.deepEqual(f.data.copy.notify_emails, ['jen@venues.test', 'alex@forms.test'], 'lower-cased, repeats dropped');
  assert.deepEqual(f.data.copy.notify_phones, ['+18325550101', '+18325550102']);

  const r = await submit(formSlug, 'Dana');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(mailFor('Dana'), ['alex@forms.test', 'jen@venues.test'], 'the team inbox is not copied');
  assert.deepEqual(sent.map((t) => t.to), ['+18325550101', '+18325550102']);
  assert.ok(sent.every((t) => t.businessId === bizId && t.from === '+18325550000'), "from this company's own number");
  assert.match(sent[0].body, /^Forms Test: Dana sent Venue tour enquiry\. 8325550199, dana@x\.dev\. http/);
  assert.equal(db.get("SELECT COUNT(*) c FROM sms_log WHERE business_id = ? AND kind = 'form_notify' AND status = 'queued'", bizId).c, 2);
});

test('the visitor never sees who is notified', async () => {
  const pub = await req('GET', `/api/public/b/${slug}/f/${formSlug}`);
  assert.equal(pub.status, 200);
  const text = JSON.stringify(pub.data);
  assert.ok(!/venues\.test|5550101|notify/.test(text), text);
  const done = await submit(formSlug, 'Peek');
  assert.ok(!/venues\.test|5550101|notify/.test(JSON.stringify(done.data)));
  assert.equal(done.data.copy.done_heading, 'Thank you');
});

test('a bad address or number is refused by name, not dropped', async () => {
  const e = await req('PATCH', `/api/admin/forms/${formId}`, { name: 'Venue tour enquiry', settings: { notify_emails: ['jen@venues.test', 'not-an-email'] } }, { cookie: owner });
  assert.equal(e.status, 422);
  assert.match(e.data.error, /not-an-email/);
  const p = await req('PATCH', `/api/admin/forms/${formId}`, { name: 'Venue tour enquiry', settings: { notify_phones: ['832-555-1234 ext 2'] } }, { cookie: owner });
  assert.equal(p.status, 422);
  // Nothing changed.
  const kept = (await req('GET', '/api/admin/forms', null, { cookie: owner })).data.forms.find((x) => x.id === formId);
  assert.deepEqual(kept.copy.notify_phones, ['+18325550101', '+18325550102']);
  // Saving something else leaves the lists alone.
  const other = await req('PATCH', `/api/admin/forms/${formId}`, { name: 'Venue tour enquiry', settings: { submit_cta: 'Send' } }, { cookie: owner });
  assert.deepEqual(other.data.copy.notify_emails, ['jen@venues.test', 'alex@forms.test']);
});

test('a number that replied STOP is skipped, and one failed text does not stop the rest or the email', async () => {
  sent = [];
  await req('PATCH', `/api/admin/forms/${formId}`, { name: 'Venue tour enquiry', settings: { notify_phones: ['8325550101', '8325550666', '8325550102'] } }, { cookie: owner });
  db.run('INSERT INTO sms_optouts (business_id, phone, reason) VALUES (?,?,?)', bizId, '+18325550101', 'STOP');
  const r = await submit(formSlug, 'Robin');
  assert.equal(r.status, 200, 'the customer still gets their thank-you');
  assert.deepEqual(sent.map((t) => t.to), ['+18325550102']);
  assert.deepEqual(mailFor('Robin'), ['alex@forms.test', 'jen@venues.test']);
  assert.equal(db.get("SELECT COUNT(*) c FROM sms_log WHERE business_id = ? AND kind = 'form_notify' AND status = 'failed' AND to_addr = '+18325550666'", bizId).c, 1);
});

test('switching notifications off on the form silences both', async () => {
  sent = [];
  await req('PATCH', `/api/admin/forms/${formId}`, { name: 'Venue tour enquiry', settings: { notify: false } }, { cookie: owner });
  assert.equal((await submit(formSlug, 'Quiet')).status, 200);
  assert.equal(mailFor('Quiet'), null);
  assert.equal(sent.length, 0);
  await req('PATCH', `/api/admin/forms/${formId}`, { name: 'Venue tour enquiry', settings: { notify: true, notify_phones: ['8325550102'] } }, { cookie: owner });
});

test('a company with no texting of its own never borrows another company\'s number', async () => {
  sent = [];
  const r = await req('POST', '/api/admin/auth/signup', { name: 'Other Owner', email: 'o@other.test', password: 'password123', business_name: 'Other Co', timezone: 'America/Chicago', accept_terms: true });
  db.run("UPDATE users SET email_verified = 1 WHERE email = 'o@other.test'");
  db.run("UPDATE businesses SET activated = 1, access = 'full' WHERE name = 'Other Co'");
  const other = db.get("SELECT slug, id FROM businesses WHERE name = 'Other Co'");
  const f = await req('POST', '/api/admin/forms', { name: 'Other enquiry', steps: STEPS, settings: { notify_phones: ['8325550777'] } }, { cookie: r.cookie });
  assert.equal(f.status, 200, JSON.stringify(f.data));
  const s = await req('POST', `/api/public/b/${other.slug}/f/${f.data.slug}/submit`, { answers: { interest: 'DJ' }, contact: { first_name: 'Otto', email: 'otto@x.dev' } });
  assert.equal(s.status, 200);
  assert.equal(sent.length, 0);
  assert.ok(db.get("SELECT 1 FROM email_log WHERE business_id = ? AND kind = 'form_notify' AND to_addr = 'o@other.test'", other.id), 'the email still goes');
});

test('a form that books a call copies the people named on it, with the time', async () => {
  sent = [];
  const rules = [1, 2, 3, 4, 5, 6, 0].map((weekday) => ({ weekday, start: '09:00', end: '17:00' }));
  const me = db.get("SELECT id FROM users WHERE email = 'alex@forms.test'").id;
  assert.equal((await req('PUT', '/api/admin/availability', { user_id: me, rules, overrides: [] }, { cookie: owner })).status, 200);
  const page = await req('POST', '/api/admin/event-types', { name: 'Tour', hosts: [me], assignment: 'single', duration_min: 30, steps: [{ type: 'schedule', title: 'Pick a time' }, { type: 'contact', title: 'Contact', fields: { first_name: 'required', last_name: 'optional', email: 'required', phone: 'optional', sms_consent: 'hidden' } }] }, { cookie: owner });
  assert.equal(page.status, 200, JSON.stringify(page.data));
  const mk = (name, settings) => req('POST', '/api/admin/forms', { name, steps: [STEPS[1], { type: 'schedule', title: 'Pick a time', event_type_id: page.data.id }], settings }, { cookie: owner });
  const named = await mk('Book a tour', { notify_emails: ['jen@venues.test'], notify_phones: ['8325550102'] });
  const plain = await mk('Book a tour plain', {});
  assert.equal(named.status, 200, JSON.stringify(named.data));
  const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const slots = (await req('GET', `/api/public/b/${slug}/e/${page.data.slug}/slots?from=${day}&to=${day}&tz=America/Chicago`)).data.days[day];
  const a = await submit(named.data.slug, 'Booker', { start: slots[0], timezone: 'America/Chicago' });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.data.kind, 'booked');
  assert.deepEqual(mailFor('Booker'), ['jen@venues.test']);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /Booker booked through Book a tour for /);
  // With no list of its own, a booking form sends nothing extra: the booking emails cover it.
  sent = [];
  const b = await submit(plain.data.slug, 'Plainbook', { start: slots[2], timezone: 'America/Chicago' });
  assert.equal(b.data.kind, 'booked', JSON.stringify(b.data));
  assert.equal(mailFor('Plainbook'), null);
  assert.equal(sent.length, 0);
});
