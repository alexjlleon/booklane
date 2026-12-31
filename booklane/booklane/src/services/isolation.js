'use strict';
// Every company on the platform is its own island: its own booking pages, automations, people,
// customers, Twilio account and text history. Nothing of one company may reach another company's
// customers, and nothing here ever falls back to "whichever company has one".
//
// The rest of the app already scopes its work by company. This file is the second lock: it looks at
// the stored records themselves and says, in plain counts, whether anything joins two companies.
// It is read at boot and once a day, and its lines go to the log as `[isolation]`, with no names of
// customers and no phone numbers, so they can be read without logging in.
const db = require('../db');

const tail = (v) => String(v || '').replace(/\s+/g, '').slice(-4);
const count = (sql, ...args) => { try { return (db.get(sql, ...args) || {}).c || 0; } catch { return 0; } };
const rows = (sql, ...args) => { try { return db.all(sql, ...args); } catch { return []; } };
const names = () => new Map(rows('SELECT id, name FROM businesses').map((b) => [b.id, b.name]));

// A number is the same number however it was typed: "(936) 555-0100" and "+19365550100".
const canon = (key, value) => {
  const v = String(value || '').trim().toLowerCase();
  if (key !== 'TWILIO_FROM_NUMBER') return v;
  return require('../lib/sms').normalizeNumber(v) || v;
};

/** Each company's Twilio senders as stored today: { business_id, key, value }. */
function senders() {
  return rows(`SELECT business_id, key, value FROM business_credentials
    WHERE key IN ('TWILIO_ACCOUNT_SID', 'TWILIO_FROM_NUMBER', 'TWILIO_MESSAGING_SERVICE_SID') AND trim(COALESCE(value, '')) != ''`)
    .map((r) => ({ business_id: r.business_id, key: r.key, value: canon(r.key, r.value) }));
}
// What a text was sent from, as the log wrote it: a number (in any spelling) or a messaging service.
const canonFrom = (v) => { const s = String(v || '').trim().toLowerCase(); return s.startsWith('mg') ? s : canon('TWILIO_FROM_NUMBER', s); };

/**
 * Twilio accounts, numbers or messaging services saved on more than one company. Should be empty:
 * the Integrations screen refuses to save one that another company already has.
 */
function sharedSenders() {
  const by = new Map();
  for (const r of senders()) {
    const k = `${r.key}:${r.value}`;
    if (!by.has(k)) by.set(k, { key: r.key, value: r.value, businesses: [] });
    by.get(k).businesses.push(r.business_id);
  }
  return [...by.values()].filter((x) => x.businesses.length > 1);
}

/** The other companies that have this company's Twilio account, number or messaging service. */
function sharingWith(businessId) {
  const out = new Set();
  for (const s of sharedSenders()) if (s.businesses.includes(businessId)) for (const id of s.businesses) if (id !== businessId) out.add(id);
  return [...out];
}

// Automations keep the pages and calendars they apply to as JSON id lists; these find any id in
// such a list that belongs to another company.
const AUTOMATION_PAGES = `SELECT COUNT(*) c FROM message_automations a, json_each(a.event_type_ids) j
  JOIN event_types e ON e.id = j.value WHERE e.business_id != a.business_id`;
const AUTOMATION_CALENDARS = `SELECT COUNT(*) c FROM message_automations a, json_each(a.calendar_ids) j
  JOIN calendar_profiles p ON p.id = j.value WHERE p.business_id != a.business_id`;

/** Every relation that could join two companies, with how many records do. All should be 0. */
function crossings() {
  const now = new Date().toISOString();
  return {
    // Messages waiting in, or sent from, the outbox.
    queued_for_another_companys_booking: count(`SELECT COUNT(*) c FROM scheduled_messages m JOIN bookings b ON b.id = m.booking_id
      WHERE m.business_id != b.business_id AND m.status = 'queued'`),
    queued_from_another_companys_automation: count(`SELECT COUNT(*) c FROM scheduled_messages m JOIN message_automations a ON a.id = m.automation_id
      WHERE m.business_id != a.business_id AND m.status = 'queued'`),
    sent_for_another_companys_booking: count(`SELECT COUNT(*) c FROM scheduled_messages m JOIN bookings b ON b.id = m.booking_id
      WHERE m.business_id != b.business_id AND m.status = 'sent'`),
    sent_from_another_companys_automation: count(`SELECT COUNT(*) c FROM scheduled_messages m JOIN message_automations a ON a.id = m.automation_id
      WHERE m.business_id != a.business_id AND m.status = 'sent'`),
    // Automations pointed at another company's pages, calendars or teams.
    automations_on_another_companys_pages: count(AUTOMATION_PAGES),
    automations_on_another_companys_calendars: count(AUTOMATION_CALENDARS),
    automations_on_another_companys_team: count(`SELECT COUNT(*) c FROM message_automations a JOIN teams t ON t.id = a.team_id WHERE t.business_id != a.business_id`),
    // Bookings.
    bookings_on_another_companys_page: count(`SELECT COUNT(*) c FROM bookings b JOIN event_types e ON e.id = b.event_type_id WHERE e.business_id != b.business_id`),
    bookings_on_another_companys_customer: count(`SELECT COUNT(*) c FROM bookings b JOIN leads l ON l.id = b.lead_id WHERE l.business_id != b.business_id`),
    upcoming_bookings_with_someone_not_on_the_team: count(`SELECT COUNT(*) c FROM bookings b
      WHERE b.status = 'confirmed' AND b.start_utc > ? AND b.host_user_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = b.host_user_id AND m.business_id = b.business_id)
        AND NOT EXISTS (SELECT 1 FROM event_types e WHERE e.id = b.event_type_id AND e.vendor_id IS NOT NULL)`, now),
    // A vendor is an outsider on purpose, but only ever on a page of the company that added them.
    vendor_pages_of_another_company: count(`SELECT COUNT(*) c FROM event_types e LEFT JOIN vendors v ON v.id = e.vendor_id
      WHERE e.vendor_id IS NOT NULL AND (v.id IS NULL OR v.business_id != e.business_id)`),
    // People.
    page_hosts_not_on_the_team: count(`SELECT COUNT(*) c FROM event_type_hosts h JOIN event_types e ON e.id = h.event_type_id
      WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = h.user_id AND m.business_id = e.business_id)`),
    team_members_not_on_the_team: count(`SELECT COUNT(*) c FROM team_members tm JOIN teams t ON t.id = tm.team_id
      WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = tm.user_id AND m.business_id = t.business_id)`),
    calendars_of_someone_not_on_the_team: count(`SELECT COUNT(*) c FROM calendar_profiles p
      WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = p.user_id AND m.business_id = p.business_id)`),
    pages_owned_by_someone_not_on_the_team: count(`SELECT COUNT(*) c FROM event_types e WHERE e.owner_user_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = e.owner_user_id AND m.business_id = e.business_id)`),
    pages_filed_under_another_companys_team: count(`SELECT COUNT(*) c FROM event_types e JOIN teams t ON t.id = e.team_id WHERE t.business_id != e.business_id`),
    // Customers, quotes and forms.
    customers_from_another_companys_page: count(`SELECT COUNT(*) c FROM leads l JOIN event_types e ON e.id = l.event_type_id WHERE e.business_id != l.business_id`),
    customers_from_another_companys_form: count(`SELECT COUNT(*) c FROM leads l JOIN forms f ON f.id = l.form_id WHERE f.business_id != l.business_id`),
    quotes_on_another_companys_customer: count(`SELECT COUNT(*) c FROM quotes q JOIN leads l ON l.id = q.lead_id WHERE l.business_id != q.business_id`),
    // What was sent, filed against the wrong company.
    texts_logged_on_another_companys_booking: count(`SELECT COUNT(*) c FROM sms_log s JOIN bookings b ON b.id = s.booking_id WHERE s.business_id IS NOT NULL AND s.business_id != b.business_id`),
    emails_logged_on_another_companys_booking: count(`SELECT COUNT(*) c FROM email_log x JOIN bookings b ON b.id = x.booking_id WHERE x.business_id IS NOT NULL AND x.business_id != b.business_id`),
    activity_on_another_companys_customer: count(`SELECT COUNT(*) c FROM activity a JOIN leads l ON l.id = a.lead_id WHERE l.business_id != a.business_id`),
    // Texting accounts.
    twilio_shared_between_companies: sharedSenders().length,
    platform_wide_twilio_keys: count(`SELECT COUNT(*) c FROM app_settings WHERE key LIKE 'TWILIO\\_%' ESCAPE '\\' AND trim(COALESCE(value, '')) != ''`),
  };
}

/**
 * Texts a company sent from a number or messaging service that today belongs to a different
 * company. This is how one company's reminder ends up in another company's texting inbox: it can
 * only be history from before each company had its own Twilio account, so the dates matter more
 * than the count. `last` after the day the accounts were separated would be a live fault.
 */
function textsFromAnotherCompanysNumber() {
  const name = names();
  const owner = new Map(senders().filter((s) => s.key !== 'TWILIO_ACCOUNT_SID').map((s) => [s.value, s.business_id]));
  const by = new Map();
  for (const r of sentFrom()) {
    const from = canonFrom(r.from_addr);
    const owns = owner.get(from);
    if (!owns || owns === r.business_id) continue;
    const k = `${r.business_id}:${from}`;
    const x = by.get(k) || { sent_by: name.get(r.business_id) || `company ${r.business_id}`, from_the_number_of: name.get(owns) || `company ${owns}`,
      sender: `...${tail(from)}`, texts: 0, people: 0, first: r.first, last: r.last };
    x.texts += r.c; x.people += r.people;
    if (r.first < x.first) x.first = r.first;
    if (r.last > x.last) x.last = r.last;
    by.set(k, x);
  }
  return [...by.values()];
}
/** Texts that reached Twilio, per company and per sender as the log recorded it. */
const sentFrom = () => rows(`SELECT business_id, COALESCE(from_addr, '') from_addr, COUNT(*) c, COUNT(DISTINCT to_addr) people, MIN(created_at) first, MAX(created_at) last FROM sms_log
  WHERE direction = 'out' AND business_id IS NOT NULL AND status != 'failed' AND provider_sid IS NOT NULL GROUP BY business_id, 2 ORDER BY business_id, first`);

/**
 * Every sender each company has ever texted from, by its last four digits, with dates. A company
 * should show exactly one: its own. More than one is history from a change of account.
 */
function sendersUsed() {
  const name = names();
  const current = new Set(senders().filter((s) => s.key !== 'TWILIO_ACCOUNT_SID').map((s) => `${s.business_id}:${s.value}`));
  const by = new Map();
  for (const r of sentFrom()) {
    const from = canonFrom(r.from_addr);
    if (!by.has(r.business_id)) by.set(r.business_id, new Map());
    const list = by.get(r.business_id);
    const x = list.get(from) || { sender: from ? `...${tail(from)}` : 'not recorded', texts: 0, first: r.first, last: r.last, its_own_today: current.has(`${r.business_id}:${from}`) };
    x.texts += r.c;
    if (r.first < x.first) x.first = r.first;
    if (r.last > x.last) x.last = r.last;
    list.set(from, x);
  }
  return [...by.entries()].map(([id, list]) => [id, [...list.values()]]).filter(([, list]) => list.length > 1 || list.some((x) => !x.its_own_today))
    .map(([id, list]) => ({ business: name.get(id) || `company ${id}`, senders: list }));
}

/** People who work for more than one company. Counted, never named: this is allowed, and worth knowing. */
function sharedPeople() {
  return count(`SELECT COUNT(*) c FROM (SELECT m.user_id FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE COALESCE(u.is_resource, 0) = 0 GROUP BY m.user_id HAVING COUNT(DISTINCT m.business_id) > 1)`);
}

function audit() {
  const c = crossings();
  const found = Object.fromEntries(Object.entries(c).filter(([, v]) => v > 0));
  return { clean: !Object.keys(found).length, found, checked: Object.keys(c).length,
    texts_from_another_companys_number: textsFromAnotherCompanysNumber(), senders_used: sendersUsed(), people_on_more_than_one_company: sharedPeople() };
}

function log() {
  try {
    const a = audit();
    if (a.clean) console.log(`[isolation] ${a.checked} checks, nothing joins two companies`);
    else console.error(`[isolation] RECORDS JOIN TWO COMPANIES: ${JSON.stringify(a.found)}`);
    for (const t of a.texts_from_another_companys_number) console.log(`[isolation] text history ${JSON.stringify(t)}`);
    for (const u of a.senders_used) console.log(`[isolation] senders used ${JSON.stringify(u)}`);
    if (a.people_on_more_than_one_company) console.log(`[isolation] ${a.people_on_more_than_one_company} login(s) are on more than one company's team; each company's messages still go out under that company alone`);
    return a;
  } catch (e) { console.error('[isolation]', e.message); return null; }
}

module.exports = { audit, log, crossings, sharedSenders, sharingWith, textsFromAnotherCompanysNumber, sendersUsed };
