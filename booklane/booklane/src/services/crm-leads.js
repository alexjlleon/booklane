'use strict';
// Sales leads for the company's CRM (BoothBook).
//
// One event, `lead.sales`, for every way a sales enquiry arrives: a form with no calendar, a call
// booked on a sales page (by the customer or entered by the team), someone who started and left,
// and a quote. It goes out through the company's own webhook and BoothBook settings, so a company
// that has connected neither sends nothing, and nothing ever reaches another company's CRM.
//
// Each lead is sent once. Planning pages and planning forms are not sales and are never sent.
const db = require('../db');
const B = require('./business');
const T = require('../lib/time');
const { clampStr } = require('../lib/util');

const EVENT = 'lead.sales';
const DEDUPE_DAYS = 7;
const MAX_TRIES = 5;
const RETRY_AFTER_MIN = 10;
// A page filed under one of these is for people who are already customers.
const NOT_SALES = /plan|client|customer|imaging|album/i;

const settingsOf = (row) => (typeof row.settings === 'string' ? db.json(row.settings, {}) : row.settings) || {};

/** Is this booking page a sales page? The page's own switch wins; otherwise go by how it is filed. */
function pageIsSales(et) {
  if (!et) return true;
  // Booking a vendor is planning by someone who is already a customer, never a sales lead.
  if (et.vendor_id) return false;
  const own = settingsOf(et).crm_lead;
  if (own === true || own === false) return own;
  if ((et.kind || 'call') !== 'call') return false;
  const team = et.team_id ? db.get('SELECT name, description FROM teams WHERE id = ?', et.team_id) : null;
  const type = et.booking_type_id ? db.get('SELECT name FROM booking_types WHERE id = ?', et.booking_type_id) : null;
  return !NOT_SALES.test([team && team.name, team && team.description, type && type.name].filter(Boolean).join(' '));
}

/** Is this form a sales form? On unless the form says otherwise. */
const formIsSales = (form) => !form || settingsOf(form).crm_lead !== false;

function leadIsSales(lead) {
  if (lead.source === 'quote') return true;
  if (lead.source === 'form') {
    const slug = (db.json(lead.meta, {}) || {}).form;
    const form = lead.form_id ? db.get('SELECT * FROM forms WHERE id = ?', lead.form_id)
      : slug ? db.get('SELECT * FROM forms WHERE business_id = ? AND slug = ?', lead.business_id, slug) : null;
    return formIsSales(form);
  }
  const page = lead.event_type_id ? db.get('SELECT * FROM event_types WHERE id = ?', lead.event_type_id) : null;
  // An answer can send them to another page's calendar ("I'm a client" goes to the planning team).
  // Someone who gave that answer and then left belongs to that page, not the one they started on.
  return pageIsSales((page && routedPage(page, db.json(lead.answers, {}))) || page);
}

function routedPage(page, answers) {
  for (const step of db.json(page.steps, [])) {
    for (const q of step.questions || []) {
      for (const option of [].concat(answers[q.id] ?? []).map(String)) {
        const id = (q.routes || {})[option];
        if (!id || Number(id) === Number(page.id)) continue;
        const row = db.get("SELECT * FROM event_types WHERE id = ? AND business_id = ? AND active = 1 AND kind != 'session'", id, page.business_id);
        if (row) return row;
      }
    }
  }
  return null;
}

/** Where this company's sales leads go. Empty when it has not asked for them anywhere. */
function destinations(business) {
  const i = (business.settings || {}).integrations || {};
  const out = [];
  if (i.webhook && i.webhook.enabled && i.webhook.url && (i.webhook.events || []).includes(EVENT)) out.push('webhook');
  if (i.boothbook && i.boothbook.enabled && i.boothbook.url && (i.boothbook.push_on || []).includes(EVENT)) out.push('boothbook');
  return out;
}

const first = (a, ...keys) => { for (const k of keys) { const v = a[k]; if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)) return Array.isArray(v) ? v.join(', ') : String(v); } return ''; };
const WHAT = { form: 'Form submitted', booking: 'Call booked', partial: 'Started and did not finish', quote: 'Quote built', rsvp: 'Signed up for an event' };

function payloadFor(business, lead, { kind, booking, sourceName }) {
  const answers = db.json(lead.answers, {});
  const meta = db.json(lead.meta, {});
  const et = (booking && booking.event_type_id) || lead.event_type_id ? db.get('SELECT name FROM event_types WHERE id = ?', (booking && booking.event_type_id) || lead.event_type_id) : null;
  const source = sourceName || answers.form || (lead.source === 'quote' ? 'Quote builder' : et ? et.name : 'Availvo');
  const host = booking && booking.host_user_id ? db.get('SELECT name FROM users WHERE id = ?', booking.host_user_id) : null;
  const when = booking ? T.formatDateTime(Date.parse(booking.start_utc), business.timezone) : '';
  const summary = kind === 'booking' ? `Booked ${et ? et.name : 'a call'} for ${when}${host ? ` with ${host.name}` : ''}`
    : kind === 'partial' ? `Started ${source} and left at step ${lead.max_step_index + 1} of ${lead.step_total || '?'}`
      : kind === 'quote' ? 'Built a quote' : kind === 'rsvp' ? `Signed up for ${source}` : `Sent ${source}`;
  const used = new Set(['form', 'event_date', 'wedding_date', 'event_type', 'venue', 'venue_or_city', 'guests', 'services', 'interest']);
  const admin = B.linkFor(business, `/app#/leads/${lead.id}`);
  const notes = [
    summary,
    first(answers, 'services', 'interest') ? `Interested in: ${first(answers, 'services', 'interest')}` : '',
    first(answers, 'guests') ? `Guests: ${first(answers, 'guests')}` : '',
    ...Object.entries(answers).filter(([k, v]) => !used.has(k) && v !== null && v !== '' && !(Array.isArray(v) && !v.length))
      .map(([k, v]) => `${k.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())}: ${Array.isArray(v) ? v.join(', ') : v}`),
    meta.page_url ? `Page: ${meta.page_url}` : '',
    `Availvo: ${admin}`,
  ].filter(Boolean).join('\n');
  return {
    kind, what: WHAT[kind] || kind, source, summary,
    lead_id: lead.id,
    first_name: lead.first_name || (booking && String(booking.name || '').split(/\s+/)[0]) || '',
    last_name: lead.last_name || '',
    email: lead.email || (booking && booking.email) || '',
    phone: lead.phone || (booking && booking.phone) || '',
    sms_consent: !!lead.sms_consent,
    event_date: first(answers, 'event_date', 'wedding_date'),
    event_type: first(answers, 'event_type'),
    venue: first(answers, 'venue', 'venue_or_city'),
    guests: first(answers, 'guests'),
    services: first(answers, 'services', 'interest'),
    booked_for: booking ? booking.start_utc : '',
    booked_for_text: when,
    host: host ? host.name : '',
    notes: clampStr(notes, 4000),
    page_url: meta.page_url || '',
    admin_url: admin,
  };
}

// In-flight sends, so a test (or a shutdown) can wait for them.
const pending = new Set();
const idle = async () => { while (pending.size) await Promise.allSettled([...pending]); };

/**
 * Send this lead to the CRM, once. Returns what happened; never throws, because nothing a
 * customer is doing should fail over this.
 */
async function send(business, lead, opts = {}) {
  try {
    return await deliver(business, lead, opts);
  } catch (e) {
    console.error('[crm lead] failed for', business && business.slug, lead && lead.id, e.message);
    return { ok: false, error: e.message };
  }
}
/** The same, without making the caller wait on someone else's server. */
function queue(business, lead, opts) {
  const p = send(business, lead, opts).finally(() => pending.delete(p));
  pending.add(p);
  return p;
}

async function deliver(business, leadIn, { kind = 'form', booking = null, sourceName = '', force = false } = {}) {
  if (!leadIn) return { skipped: 'no lead' };
  const lead = db.get('SELECT * FROM leads WHERE id = ?', leadIn.id);
  if (!lead || lead.business_id !== business.id) return { skipped: 'no lead' };
  const to = destinations(business);
  if (!to.length) return { skipped: 'no CRM connected' };
  if (lead.crm_sent_at && !force) return { skipped: 'already sent' };
  const email = String(lead.email || (booking && booking.email) || '').trim().toLowerCase();
  const phone = String(lead.phone || (booking && booking.phone) || '').replace(/\D/g, '').slice(-10);
  // Nothing to file a lead under yet. A later step (they finish, or book) will bring it back here.
  if (!email && phone.length < 7) return { skipped: 'no way to reach them yet' };

  if (!force) {
    const twin = db.all(`SELECT id, email, phone, crm_sent_at FROM leads WHERE business_id = ? AND id != ? AND crm_sent_at IS NOT NULL AND crm_dup_of IS NULL AND crm_sent_at >= datetime('now', ?)`, business.id, lead.id, `-${DEDUPE_DAYS} days`)
      .find((o) => (email && String(o.email || '').toLowerCase() === email) || (phone.length >= 7 && String(o.phone || '').replace(/\D/g, '').slice(-10) === phone));
    if (twin) {
      db.run("UPDATE leads SET crm_sent_at = datetime('now'), crm_kind = ?, crm_dup_of = ? WHERE id = ?", kind, twin.id, lead.id);
      B.logActivity(business.id, lead.id, 'crm', 'Not sent to the CRM again: the same person was sent as a lead in the last few days', { same_as_lead: twin.id });
      return { skipped: 'same person sent recently', same_as: twin.id };
    }
  }

  db.run("UPDATE leads SET crm_kind = ?, crm_booking_id = ?, crm_attempts = COALESCE(crm_attempts, 0) + 1, crm_last_try = datetime('now') WHERE id = ?", kind, booking ? booking.id : null, lead.id);
  const { sendWebhook, pushToBoothBook } = require('./integrations');
  const payload = payloadFor(business, lead, { kind, booking, sourceName });
  const results = {};
  if (to.includes('webhook')) results.webhook = await sendWebhook(business, EVENT, payload, lead.id);
  if (to.includes('boothbook')) results.boothbook = await pushToBoothBook(business, lead, null);
  const ok = Object.values(results).some((r) => r && r.ok);
  if (ok) {
    db.run("UPDATE leads SET crm_sent_at = datetime('now') WHERE id = ?", lead.id);
    B.logActivity(business.id, lead.id, 'crm', `Sent to the CRM as a lead (${(WHAT[kind] || kind).toLowerCase()})`, { kind });
  } else {
    console.error('[crm lead] not accepted for', business.slug, 'lead', lead.id, JSON.stringify(results).slice(0, 300));
  }
  return { ok, results, payload };
}

/** Try again for leads whose send failed (the CRM or Zapier was down). Runs with the other jobs. */
async function retryFailed() {
  const rows = db.all(`SELECT * FROM leads WHERE crm_sent_at IS NULL AND crm_attempts BETWEEN 1 AND ? AND crm_last_try <= datetime('now', ?) AND created_at >= datetime('now', '-3 days') LIMIT 20`, MAX_TRIES - 1, `-${RETRY_AFTER_MIN} minutes`);
  for (const lead of rows) {
    const business = B.byId(lead.business_id);
    if (!business) continue;
    const booking = lead.crm_booking_id ? db.get('SELECT * FROM bookings WHERE id = ? AND business_id = ?', lead.crm_booking_id, business.id) : null;
    await send(business, lead, { kind: lead.crm_kind || 'form', booking });
  }
}

module.exports = { EVENT, pageIsSales, formIsSales, leadIsSales, destinations, payloadFor, send, queue, idle, retryFailed };
