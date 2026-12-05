'use strict';
// The Integrations screen: is each provider connected, what is missing, and does it actually work.
//
// Nothing here returns a credential. Every check asks the provider a read-only question and reports
// back what it said, so "connected" means the key was genuinely accepted rather than merely present.
const https = require('node:https');
const db = require('../db');
const config = require('../lib/config');
const sms = require('../lib/sms');
const { baseUrl } = require('../lib/util');
const { sendEmail, layout } = require('../lib/email');

// ---------------------------------------------------------------- shape

const fields = (provider, bizId) => config.keysFor(provider).map((k) => config.describe(k, bizId));

// Twilio is each company's own account, so everything here is about one business.
function twilioShape(bizId) {
  const c = sms.credsOf(bizId);
  const missing = [];
  if (!c.sid) missing.push('TWILIO_ACCOUNT_SID');
  if (!c.token) missing.push('TWILIO_AUTH_TOKEN');
  if (!c.from && !c.service) missing.push('TWILIO_FROM_NUMBER or TWILIO_MESSAGING_SERVICE_SID');
  const count = (sql) => db.get(sql, bizId);
  return {
    provider: 'twilio',
    name: 'Twilio',
    what: 'Sends the text messages your automations schedule, from this company\'s own Twilio account. No other company uses it.',
    ready: sms.configured(bizId),
    missing,
    account_name: config.own('TWILIO_ACCOUNT_NAME', bizId) || null,
    fields: fields('twilio', bizId),
    webhook: {
      url: `${baseUrl()}/api/public/sms/inbound`,
      label: 'Set this as "A message comes in" on your number, so replies and STOP requests reach us.',
      received: count("SELECT COUNT(*) c FROM sms_log WHERE direction = 'in' AND business_id = ?").c,
    },
    activity: {
      sent_7d: count("SELECT COUNT(*) c FROM sms_log WHERE business_id = ? AND direction = 'out' AND status != 'failed' AND created_at >= datetime('now','-7 day')").c,
      segments_7d: count("SELECT COALESCE(SUM(segments),0) s FROM sms_log WHERE business_id = ? AND direction = 'out' AND status != 'failed' AND created_at >= datetime('now','-7 day')").s || 0,
      failed_7d: count("SELECT COUNT(*) c FROM sms_log WHERE business_id = ? AND status = 'failed' AND created_at >= datetime('now','-7 day')").c,
      optouts: count('SELECT COUNT(*) c FROM sms_optouts WHERE business_id = ?').c,
    },
    // Worth saying out loud: a working key is not the same as deliverable texts in the US.
    note: 'US business texting also needs A2P 10DLC brand and campaign registration in Twilio. Until that is approved, carriers filter the messages even though Twilio accepts them.',
  };
}

/**
 * Refuse a Twilio account, number or Messaging Service that another company already uses. Called
 * before saving, so two companies can never end up texting from the same place.
 */
function twilioClash(bizId, patch) {
  const labels = { TWILIO_ACCOUNT_SID: 'Twilio account', TWILIO_FROM_NUMBER: 'number', TWILIO_MESSAGING_SERVICE_SID: 'Messaging Service' };
  for (const [key, label] of Object.entries(labels)) {
    if (!(key in (patch || {}))) continue;
    let want = String(patch[key] == null ? '' : patch[key]).trim();
    if (!want || want === config.MASK) continue;
    if (key === 'TWILIO_FROM_NUMBER') want = sms.normalizeNumber(want) || want;
    const rows = db.all('SELECT c.value, b.name FROM business_credentials c JOIN businesses b ON b.id = c.business_id WHERE c.key = ? AND c.business_id != ?', key, bizId);
    const hit = rows.find((r) => {
      const have = String(r.value || '').trim();
      return (key === 'TWILIO_FROM_NUMBER' ? (sms.normalizeNumber(have) || have) : have).toLowerCase() === want.toLowerCase();
    });
    if (hit) return { key, message: `That ${label} is already connected to ${hit.name}. Each company needs its own Twilio account.` };
  }
  return null;
}

/**
 * Is this domain set up to send in Resend? Returns { domain, status, records } where status is
 * Resend's own word ('verified', 'pending', 'failed', 'not_added'), or 'unknown' when the key in
 * use is not allowed to read domains.
 */
async function resendDomainStatus(domain) {
  if (!domain) return null;
  if (!config.get('RESEND_API_KEY')) return { domain, status: 'no_key' };
  try {
    const list = (await resendRequest('/domains')).data || [];
    const hit = list.find((d) => String(d.name || '').toLowerCase() === domain.toLowerCase());
    if (!hit) return { domain, status: 'not_added' };
    let records = [];
    try { records = ((await resendRequest(`/domains/${encodeURIComponent(hit.id)}`)).records || []).map((r) => ({ type: r.type, name: r.name, value: r.value, status: r.status, priority: r.priority })); } catch { /* list status is enough */ }
    return { domain, status: String(hit.status || 'unknown').toLowerCase(), records };
  } catch (e) {
    if (e.status === 401 || e.status === 403) return { domain, status: 'unknown' };
    return { domain, status: 'error', message: e.message };
  }
}

function resendShape() {
  const from = config.get('EMAIL_FROM');
  const missing = [];
  if (!config.get('RESEND_API_KEY')) missing.push('RESEND_API_KEY');
  if (!from) missing.push('EMAIL_FROM');
  return {
    provider: 'resend',
    name: 'Resend',
    what: 'Sends confirmations, reminders and every other email.',
    ready: !!config.get('RESEND_API_KEY') && !!from,
    missing,
    fields: fields('resend'),
    activity: {
      sent_7d: db.get("SELECT COUNT(*) c FROM email_log WHERE status = 'sent' AND created_at >= datetime('now','-7 day')").c,
      failed_7d: db.get("SELECT COUNT(*) c FROM email_log WHERE status = 'failed' AND created_at >= datetime('now','-7 day')").c,
      // When there is no key the app logs emails instead of sending them, which is easy to miss.
      logged_only_7d: db.get("SELECT COUNT(*) c FROM email_log WHERE status = 'logged' AND created_at >= datetime('now','-7 day')").c,
    },
    note: from && !/@/.test(from) ? 'The send-from address does not look like an email address.' : null,
  };
}

function pushShape() {
  const push = require('../lib/push');
  const missing = [];
  for (const k of ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_PRIVATE_KEY']) if (!config.get(k)) missing.push(k);
  if (!config.get('FCM_SERVICE_ACCOUNT')) missing.push('FCM_SERVICE_ACCOUNT');
  return {
    provider: 'push',
    name: 'Phone app notifications',
    what: 'Sends notifications to the Availvo iPhone and Android apps: new, moved and cancelled calls, contract requests, customer texts.',
    ready: push.apnsConfigured() || push.fcmConfigured(),
    missing,
    fields: fields('push'),
    activity: {
      ios: db.get("SELECT COUNT(*) c FROM push_devices WHERE platform = 'ios'").c,
      android: db.get("SELECT COUNT(*) c FROM push_devices WHERE platform = 'android'").c,
      failing: db.get('SELECT COUNT(*) c FROM push_devices WHERE last_error IS NOT NULL').c,
    },
    note: push.apnsConfigured() && !push.fcmConfigured() ? 'iPhones are set up; Android phones will not get notifications until the Firebase service account is added.'
      : !push.apnsConfigured() && push.fcmConfigured() ? 'Android phones are set up; iPhones will not get notifications until the Apple key is added.' : null,
  };
}

/** Twilio for this company; Resend and phone notifications too when the platform admin is asking. */
function status(bizId, { platform = true } = {}) {
  return {
    twilio: twilioShape(bizId),
    ...(platform ? { resend: resendShape(), push: pushShape() } : {}),
    mask: config.MASK,
  };
}

// ---------------------------------------------------------------- live checks

function resendRequest(path) {
  const key = config.get('RESEND_API_KEY');
  return new Promise((resolve, reject) => {
    const req = https.request({ host: 'api.resend.com', port: 443, method: 'GET', path, headers: { Authorization: `Bearer ${key}` } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(json || {});
        reject(Object.assign(new Error((json && (json.message || json.name)) || `Resend returned ${res.statusCode}`), { status: res.statusCode }));
      });
    });
    req.on('error', (e) => reject(new Error(`Could not reach Resend: ${e.message}`)));
    req.setTimeout(15000, () => req.destroy(new Error('Resend timed out')));
    req.end();
  });
}

async function checkTwilio(bizId) {
  const c = sms.credsOf(bizId);
  if (!c.sid || !c.token) return { ok: false, message: 'Account SID and auth token are both needed.' };
  try {
    const acct = await sms.account(bizId);
    // Remember what Twilio calls the account, so it is plain which account this company is on.
    if (acct.friendly_name) { try { config.set('TWILIO_ACCOUNT_NAME', String(acct.friendly_name).slice(0, 120), null, bizId); } catch { /* a note, nothing more */ } }
    const out = { ok: true, message: `Connected to ${acct.friendly_name || acct.sid} (${acct.status}).`, details: { account: acct.friendly_name || acct.sid, status: acct.status, type: acct.type || null } };
    if (c.from) {
      const found = await sms.lookupNumber(bizId, c.from);
      const hit = (found.incoming_phone_numbers || [])[0];
      if (!hit) out.warning = `${c.from} is not a number on this Twilio account, so texts will be rejected.`;
      else if (hit.capabilities && hit.capabilities.sms === false) out.warning = `${c.from} cannot send SMS.`;
      else out.message += ` ${c.from} is ready to send.`;
      // Where replies to the number go. If not here, STOP replies and hosts' answers never arrive.
      if (hit) {
        const here = `${baseUrl()}/api/public/sms/inbound`;
        const set = String(hit.sms_url || '').trim();
        if (set !== here && !out.warning) {
          let host = ''; try { host = new URL(set).host; } catch { /* not set */ }
          out.warning = `Replies to ${c.from} go to ${host || 'nowhere'}, not to Availvo, so customers' replies and hosts' answers to "did the call happen?" never arrive here. Opt-outs are still honoured: Twilio refuses the text and Availvo then stops texting that number. To receive replies here, set the number's "A message comes in" webhook in Twilio to ${here}`;
        }
      }
    } else if (c.service) {
      out.message += ' Using a Messaging Service.';
    }
    if (acct.status && acct.status !== 'active') out.warning = `This Twilio account is ${acct.status}.`;
    return out;
  } catch (e) {
    return { ok: false, message: e.message, status: e.status };
  }
}

async function checkResend() {
  if (!config.get('RESEND_API_KEY')) return { ok: false, message: 'No API key saved yet.' };
  const from = config.get('EMAIL_FROM') || '';
  const domain = (from.match(/@([^>\s]+)/) || [])[1] || null;
  try {
    const r = await resendRequest('/domains');
    const list = r.data || r.domains || [];
    const match = domain ? list.find((d) => String(d.name || '').toLowerCase() === domain.toLowerCase()) : null;
    if (!domain) return { ok: true, message: 'Key accepted, but no send-from address is set.', warning: 'Set the send-from address so emails come from you.' };
    if (!list.length) return { ok: true, message: 'Key accepted. No sending domains are set up in Resend yet.', warning: `Add and verify ${domain} in Resend, or emails will not be delivered.` };
    if (!match) return { ok: true, message: `Key accepted, but ${domain} is not one of your Resend domains (${list.map((d) => d.name).join(', ')}).`, warning: `Either verify ${domain} in Resend or change the send-from address.` };
    const verified = String(match.status || '').toLowerCase() === 'verified';
    return {
      ok: true,
      message: `Key accepted and ${domain} is ${match.status}.`,
      details: { domain: match.name, status: match.status, region: match.region || null },
      warning: verified ? null : `${domain} is not verified yet, so Resend will refuse to send from it.`,
    };
  } catch (e) {
    // A restricted key can send mail but not list domains. That is fine; say so rather than failing.
    if (e.status === 401 || e.status === 403) return { ok: true, message: 'Key accepted, but it is not allowed to read domains, so verification cannot be checked here.', warning: null };
    return { ok: false, message: e.message, status: e.status };
  }
}

async function checkPush() {
  const r = await require('../lib/push').check();
  const ok = !!((r.ios && r.ios.ok) || (r.android && r.android.ok));
  return { ok, message: `iPhone: ${r.ios.message} Android: ${r.android.message}` };
}

const CHECKS = { twilio: checkTwilio, resend: checkResend, push: checkPush };

async function check(provider, bizId) {
  const fn = CHECKS[provider];
  if (!fn) throw new Error('Unknown integration');
  return { provider, ...(await fn(bizId)) };
}

// ---------------------------------------------------------------- send a test

async function sendTestEmail(business, to) {
  const r = await sendEmail({
    to, businessId: business.id, fromName: business.name, replyTo: business.email,
    subject: `Test email from ${business.name}`,
    html: layout(business, {
      heading: 'This is a test',
      body: '<p>If you are reading this, Resend is connected and sending as you.</p><p>Nothing was sent to any customer.</p>',
    }),
  });
  if (r.status === 'failed') throw new Error(r.error || 'Resend rejected it.');
  if (r.status === 'logged') throw new Error('No Resend key is active, so the email was only written to the log.');
  return { ok: true, to, status: r.status };
}

async function sendTestSms(business, to) {
  const number = sms.normalizeNumber(to);
  if (!number) throw new Error('That does not look like a mobile number.');
  const body = `Test message from ${business.name}. Texting is connected. Reply STOP to opt out.`;
  const r = await sms.sendSms({ businessId: business.id, to: number, body });
  db.run('INSERT INTO sms_log (business_id, direction, to_addr, body, status, provider_sid, segments) VALUES (?,?,?,?,?,?,?)',
    business.id, 'out', number, `[test] ${body}`, r.status || 'sent', r.sid, r.segments);
  return { ok: true, to: number, segments: r.segments };
}

async function sendTestPush(user) {
  const PUSH = require('./push');
  if (!PUSH.devicesFor(user.id).length) throw new Error('None of your phones has the Availvo app with notifications allowed yet.');
  const r = await PUSH.notifyUsers([user.id], null, { title: 'Availvo test', body: 'Phone notifications are working.', url: '/app#/integrations' });
  if (!r.sent) throw new Error(PUSH.devicesFor(user.id).map((d) => d.last_error).filter(Boolean)[0] || 'Nothing was delivered.');
  return { ok: true, to: `${r.sent} phone${r.sent === 1 ? '' : 's'}` };
}

module.exports = {
  status, check, checkTwilio, checkResend, sendTestPush,
  sendTestEmail, sendTestSms, resendDomainStatus, twilioClash,
};
