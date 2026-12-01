'use strict';
const db = require('../db');
const { BUSINESS_SETTINGS } = require('../defaults');
const { deepMerge } = require('../lib/util');

const FREE_MAPS = new Set(['integrations.boothbook.field_map', 'integrations.boothbook.static_fields']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// Keep only keys that exist in the defaults, coerced to the default's type. Protects against bad or hostile settings payloads.
function conform(def, val, path = '') {
  if (FREE_MAPS.has(path)) {
    if (!isObj(val)) return undefined;
    return Object.fromEntries(Object.entries(val).slice(0, 50).filter(([, v]) => ['string', 'number'].includes(typeof v)).map(([k, v]) => [String(k).slice(0, 80), String(v).slice(0, 500)]));
  }
  if (isObj(def)) {
    if (!isObj(val)) return undefined;
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (!(k in def)) continue;
      const c = conform(def[k], v, path ? `${path}.${k}` : k);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  if (Array.isArray(def)) {
    if (!Array.isArray(val)) return undefined;
    if (path === 'quote.fields') {
      const types = ['text', 'textarea', 'choice', 'choice_select', 'multi', 'date', 'number', 'email', 'phone'];
      return val.filter(isObj).slice(0, 25).map((f, i) => ({
        id: (String(f.id || f.label || `field_${i}`).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `field_${i}`).slice(0, 40),
        label: String(f.label || '').slice(0, 120),
        type: types.includes(f.type) ? f.type : 'text',
        options: Array.isArray(f.options) ? f.options.map((o) => String(o).slice(0, 80)).filter(Boolean).slice(0, 40) : [],
        required: f.required === true || f.required === 'true',
        full: f.full === true || f.full === 'true',
      })).filter((f) => f.label);
    }
    if (path === 'quote.bundles') {
      return val.filter(isObj).slice(0, 400).map((b) => ({
        name: String(b.name || '').slice(0, 80),
        type: ['price', 'amount', 'percent'].includes(b.type) ? b.type : 'percent',
        value: Math.max(0, Math.min(1e7, Number(b.value) || 0)),
        service_ids: Array.isArray(b.service_ids) ? b.service_ids.map((n) => parseInt(n, 10)).filter((n) => n > 0).slice(0, 30) : [],
        min_services: Math.max(0, Math.min(50, parseInt(b.min_services, 10) || 0)),
        // One row of a combination price table, rather than a discount that stacks. Dropping this
        // silently turns an exact price into a best-saving guess, which quotes the wrong number.
        exact: !!b.exact,
        label: String(b.label || '').slice(0, 80),
      }));
    }
    if (path === 'quote.bundle_discounts') return val.filter(isObj).slice(0, 10).map((t) => ({ min_services: Math.max(1, Math.min(50, parseInt(t.min_services, 10) || 2)), percent: Math.max(0, Math.min(100, Number(t.percent) || 0)), label: String(t.label || '').slice(0, 80) }));
    return val.filter((x) => ['string', 'number'].includes(typeof x)).slice(0, 100).map((x) => String(x).slice(0, 300));
  }
  if (typeof def === 'number') { const n = Number(val); return val !== '' && val !== null && Number.isFinite(n) ? n : undefined; }
  if (typeof def === 'boolean') return val === true || val === 'true' || val === 1 || val === '1';
  if (typeof def === 'string') return val == null ? undefined : String(val).slice(0, 5000);
  if (def === null) { if (val === null || val === '') return null; const n = Number(val); return Number.isFinite(n) ? n : undefined; }
  return undefined;
}

function hydrate(b) {
  if (!b) return b;
  b.settings = deepMerge(BUSINESS_SETTINGS, conform(BUSINESS_SETTINGS, db.json(b.settings, {})) || {});
  return b;
}
const bySlug = (slug) => hydrate(db.get('SELECT * FROM businesses WHERE slug = ?', slug));
const byId = (id) => hydrate(db.get('SELECT * FROM businesses WHERE id = ?', id));

function teamEmails(b) {
  const list = (b.settings.notifications.team_emails || []).filter(Boolean);
  if (list.length) return list;
  if (b.email) return [b.email];
  return db.all("SELECT u.email FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.business_id = ? AND m.status = 'active' AND m.role IN ('owner','admin')", b.id).map((r) => r.email);
}

// Contract requests and unfinished leads can each go to their own list; blank means the team.
function listOrTeam(b, key) {
  const list = (b.settings.notifications[key] || []).filter(Boolean);
  return list.length ? list : teamEmails(b);
}
const contractEmails = (b) => listOrTeam(b, 'contract_emails');
const partialEmails = (b) => listOrTeam(b, 'partial_emails');
// A customer texting back ("PROPOSAL", a question) is a sales conversation restarting.
const replyEmails = (b) => listOrTeam(b, 'reply_emails');

function logActivity(businessId, leadId, type, message, meta = {}) {
  db.run('INSERT INTO activity (business_id, lead_id, type, message, meta) VALUES (?,?,?,?,?)', businessId, leadId || null, type, message, JSON.stringify(meta));
}

// Settings safe to expose publicly (no integration secrets)
function publicSettings(b) {
  const s = b.settings;
  return {
    brand: require('./brand').publicKit(b),
    tagline: s.tagline, about: s.about, urgency_text: s.urgency_text, trust_points: s.trust_points,
    sms_consent_text: s.sms_consent_text, privacy_note: s.privacy_note, date_check: s.date_check,
    quote: {
      enabled: s.quote.enabled, title: s.quote.title, intro: s.quote.intro, currency: s.quote.currency, tax_rate: s.quote.tax_rate,
      deposit_type: s.quote.deposit_type, deposit_value: s.quote.deposit_value, bundle_discounts: s.quote.bundle_discounts, bundles: s.quote.bundles,
      contact_step_position: s.quote.contact_step_position, event_types: s.quote.event_types, guest_ranges: s.quote.guest_ranges, cities: s.quote.cities,
      require_event_date: s.quote.require_event_date, next_steps: s.quote.next_steps, terms: s.quote.terms, contract_fields: s.quote.contract_fields,
      fields: s.quote.fields, ask_last_name: s.quote.ask_last_name, ask_phone: s.quote.ask_phone, require_phone: s.quote.require_phone, ask_company: s.quote.ask_company,
      call_event_type_id: s.quote.call_event_type_id,
    },
  };
}

// ---------- domains ----------
// The platform lives at BASE_URL. A company with a custom domain gets its pages there instead, at
// clean paths: book.weddingsunlimited.com/discovery-call rather than <platform>/b/weddings-unlimited/discovery-call.
const { baseUrl } = require('../lib/util');

/** A hostname as people type it: lowercase, no scheme, port, path or trailing dot. */
function normalizeDomain(v) {
  let s = String(v || '').trim().toLowerCase();
  s = s.replace(/^[a-z]+:\/\//, '').split('/')[0].split('?')[0].replace(/:\d+$/, '').replace(/\.$/, '');
  return s;
}
const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const isDomain = (s) => DOMAIN_RE.test(s);
const platformHost = () => { try { return new URL(baseUrl()).hostname.toLowerCase(); } catch { return ''; } };

const byDomain = (host) => (host ? hydrate(db.get('SELECT * FROM businesses WHERE custom_domain = ?', normalizeDomain(host))) : null);

/** Where this company's pages and links live. */
function baseFor(business) {
  if (business && business.custom_domain) return `https://${business.custom_domain}`;
  return baseUrl();
}
/** A link to one of this company's public pages: '' for its home page, 'discovery-call', 'quote'. */
function pageUrl(business, rest = '') {
  const tail = String(rest || '').replace(/^\/+/, '');
  if (business && business.custom_domain) return `https://${business.custom_domain}${tail ? `/${tail}` : ''}`;
  return `${baseUrl()}/b/${business.slug}${tail ? `/${tail}` : ''}`;
}
/** A link that is not under /b/ (a booking's manage page, a quote, the admin), on this company's domain. */
const linkFor = (business, path) => `${baseFor(business)}${path.startsWith('/') ? path : `/${path}`}`;

// Texting is for approved companies only, and each one sends from its own Twilio account (lib/sms).
const canText = (business) => !!business && business.access === 'full' && !business.suspended_at;
// Public pages open once the owner has confirmed their email, and close if the company is suspended.
const isLive = (business) => !!business && !!business.activated && !business.suspended_at;

module.exports = { canText, isLive, conform, hydrate, bySlug, byId, teamEmails, contractEmails, partialEmails, replyEmails, logActivity, publicSettings,
  normalizeDomain, isDomain, platformHost, byDomain, baseFor, pageUrl, linkFor };
