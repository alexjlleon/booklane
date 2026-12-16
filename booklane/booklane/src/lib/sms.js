'use strict';
// Twilio with no npm packages: a form-encoded POST over https, plus signature checking on the
// inbound webhook so nobody can forge a "STOP" or a fake reply.
const https = require('node:https');
const crypto = require('node:crypto');

const API_HOST = 'api.twilio.com';

const config = require('./config');
const { baseUrl } = require('./util');

// Twilio reports back here as each text is delivered, or is not (carrier filtering, a landline).
const statusUrl = () => `${baseUrl()}/api/public/sms/status`;

// Every company texts from its own Twilio account. Nothing here reads a platform-wide key or the
// environment, so a company with no Twilio of its own simply cannot text; it never borrows another's.
const credsOf = (businessId) => ({
  sid: (config.own('TWILIO_ACCOUNT_SID', businessId) || '').trim(),
  token: (config.own('TWILIO_AUTH_TOKEN', businessId) || '').trim(),
  from: (config.own('TWILIO_FROM_NUMBER', businessId) || '').trim(),
  service: (config.own('TWILIO_MESSAGING_SERVICE_SID', businessId) || '').trim(),
});
const SID_RE = /^AC[0-9a-f]{32}$/i;
const complete = (c) => SID_RE.test(c.sid) && !!c.token && !!(c.from || c.service);
const configured = (businessId) => complete(credsOf(businessId));
const sender = (businessId) => { const c = credsOf(businessId); return c.service || c.from; };

/** Which companies text from this Twilio account. One, unless something is badly wrong. */
function businessesForAccount(accountSid) {
  const want = String(accountSid || '').trim().toLowerCase();
  if (!want) return [];
  const db = require('../db');
  return db.all("SELECT business_id FROM business_credentials WHERE key = 'TWILIO_ACCOUNT_SID' AND lower(trim(value)) = ? ORDER BY business_id", want).map((r) => r.business_id);
}

/** Other companies holding this company's Twilio account, number or messaging service. Empty, always. */
function sharedWith(businessId, c = credsOf(businessId)) {
  const mine = [['TWILIO_ACCOUNT_SID', c.sid], ['TWILIO_FROM_NUMBER', c.from], ['TWILIO_MESSAGING_SERVICE_SID', c.service]].filter(([, v]) => v);
  if (!businessId || !mine.length) return [];
  const db = require('../db');
  const out = new Set();
  for (const [key, value] of mine) {
    const want = key === 'TWILIO_FROM_NUMBER' ? (normalizeNumber(value) || value) : value;
    for (const r of db.all('SELECT business_id, value FROM business_credentials WHERE key = ? AND business_id != ?', key, businessId)) {
      const theirs = String(r.value || '').trim();
      const same = key === 'TWILIO_FROM_NUMBER' ? (normalizeNumber(theirs) || theirs) === want : theirs.toLowerCase() === String(want).toLowerCase();
      if (theirs && same) out.add(r.business_id);
    }
  }
  return [...out];
}

class SmsError extends Error {
  constructor(message, { status, code } = {}) { super(message); this.status = status; this.code = code; }
}

/** US/CA-friendly E.164. Returns null when it clearly is not a dialable number. */
function normalizeNumber(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  const plus = s.startsWith('+');
  const digits = s.replace(/\D/g, '');
  if (!digits) return null;
  if (plus) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  // Refuse anything else. "832-555-1234 ext 2" would otherwise become +83255512342 and text a
  // stranger; a number we cannot read confidently is better skipped than guessed at.
  return null;
}

/**
 * GSM-7 vs UCS-2 segment maths. Worth showing in the editor: one stray curly quote or emoji
 * flips a message to 70 characters per segment and quietly triples the bill.
 */
const GSM = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\\[~]|€';
function segmentInfo(text) {
  const s = String(text || '');
  let unicode = false;
  let units = 0;
  for (const ch of s) {
    if (GSM.includes(ch)) units += 1;
    else if (GSM_EXT.includes(ch)) units += 2;
    else { unicode = true; break; }
  }
  if (unicode) {
    // UCS-2 counts UTF-16 code units, so an emoji outside the BMP costs two.
    units = s.length;
    const per = units <= 70 ? 70 : 67;
    return { encoding: 'UCS-2', units, segments: Math.max(1, Math.ceil(units / per)) };
  }
  const per = units <= 160 ? 160 : 153;
  return { encoding: 'GSM-7', units, segments: Math.max(1, Math.ceil(units / per)) };
}

function request(creds, path, params, { timeoutMs = 20000, method = 'POST' } = {}) {
  const body = method === 'GET' ? '' : Object.entries(params || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const auth = Buffer.from(`${creds.sid}:${creds.token}`).toString('base64');
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: API_HOST, port: 443, method, path,
      headers: {
        Authorization: `Basic ${auth}`,
        ...(method === 'GET' ? {} : { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* fall through */ }
        if (res.statusCode >= 200 && res.statusCode < 300 && json) return resolve(json);
        reject(new SmsError((json && json.message) || `Twilio returned ${res.statusCode}`, { status: res.statusCode, code: json && json.code }));
      });
    });
    req.on('error', (e) => reject(new SmsError(`Could not reach Twilio: ${e.message}`, { code: 'network' })));
    req.setTimeout(timeoutMs, () => req.destroy(new SmsError('Twilio timed out', { code: 'timeout' })));
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Send one text from this company's own Twilio account. Returns { sid, status, segments, from }.
 * With `mediaUrl` (a public https address of a picture) Twilio sends a picture message instead,
 * which is billed as one message however long the words are.
 */
async function sendSms({ businessId, to, body, statusCallback, mediaUrl }) {
  const c = credsOf(businessId);
  if (!complete(c)) throw new SmsError('Text messaging is not set up for this company yet.', { code: 'not_configured' });
  // The second lock. Saving an account another company already has is refused on the Integrations
  // screen; if two companies ever held the same account, number or messaging service anyway,
  // neither sends from it until that is put right. A text held back beats a text from the wrong company.
  const others = sharedWith(businessId, c);
  if (others.length) {
    console.error(`[isolation] text NOT sent: company ${businessId} has the same Twilio account, number or messaging service as company ${others.join(', ')}`);
    throw new SmsError('Texting is paused: this Twilio account or number is also saved on another company. Each company needs its own.', { code: 'shared_account' });
  }
  const number = normalizeNumber(to);
  if (!number) throw new SmsError('That does not look like a mobile number.', { code: 'bad_number' });
  const text = String(body || '').trim();
  if (!text) throw new SmsError('The message is empty.', { code: 'empty' });
  const params = { To: number, Body: text.slice(0, 1600), StatusCallback: statusCallback || (/^https:/.test(statusUrl()) ? statusUrl() : undefined) };
  // A Messaging Service handles number pools and 10DLC registration, so prefer it when present.
  if (c.service) params.MessagingServiceSid = c.service;
  else params.From = c.from;
  const media = /^https:\/\//.test(String(mediaUrl || '')) ? String(mediaUrl) : null;
  if (media) params.MediaUrl = media;
  const r = await request(c, `/2010-04-01/Accounts/${encodeURIComponent(c.sid)}/Messages.json`, params);
  return { sid: r.sid, status: r.status, segments: media ? 1 : segmentInfo(text).segments, to: number, from: c.service || c.from, media };
}

/**
 * Verify an inbound Twilio request. Twilio signs the full URL plus the sorted POST body with the
 * auth token, so a forged "STOP" from anywhere else fails here.
 */
function verifyWebhook(url, params, signatureHeader, token) {
  if (!token) throw new SmsError('Twilio auth token is not set.', { code: 'no_token' });
  if (!signatureHeader) throw new SmsError('Missing signature', { code: 'bad_signature' });
  const data = Object.keys(params || {}).sort().reduce((acc, k) => acc + k + params[k], String(url));
  const expected = crypto.createHmac('sha1', token).update(Buffer.from(data, 'utf8')).digest();
  let given;
  try { given = Buffer.from(String(signatureHeader), 'base64'); } catch { throw new SmsError('Bad signature encoding', { code: 'bad_signature' }); }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw new SmsError('Signature does not match', { code: 'bad_signature' });
  return true;
}

// What counts as opting out, and what undoes it. Twilio intercepts these for its own list too;
// we keep our own so the rule holds even if the number or provider changes later.
const STOP_WORDS = ['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'revoke', 'optout', 'opt-out'];
const START_WORDS = ['start', 'unstop', 'yes', 'subscribe', 'optin', 'opt-in'];
const keywordOf = (body) => {
  const w = String(body || '').trim().toLowerCase().replace(/[.!,]+$/, '');
  if (STOP_WORDS.includes(w)) return 'stop';
  if (START_WORDS.includes(w)) return 'start';
  if (w === 'help' || w === 'info') return 'help';
  return null;
};

/** Where one text stands now: { status, error_code, error_message }. */
/**
 * Verify a Twilio webhook and say which company it belongs to. Twilio names the account on every
 * request (AccountSid); the signature is then checked with that company's own auth token, so a
 * request signed by one company's account can never be read as another's.
 */
function verifyForAccount(url, params, signatureHeader) {
  const ids = businessesForAccount(params && params.AccountSid);
  if (!ids.length) throw new SmsError('No company uses that Twilio account', { code: 'unknown_account' });
  let last = null;
  for (const id of ids) {
    try { verifyWebhook(url, params, signatureHeader, credsOf(id).token); return id; } catch (e) { last = e; }
  }
  throw last;
}

const fetchMessage = (businessId, messageSid) => { const c = credsOf(businessId); return request(c, `/2010-04-01/Accounts/${encodeURIComponent(c.sid)}/Messages/${encodeURIComponent(messageSid)}.json`, null, { method: 'GET' }); };

/** Read-only calls used by the connection check. */
const account = (businessId) => { const c = credsOf(businessId); return request(c, `/2010-04-01/Accounts/${encodeURIComponent(c.sid)}.json`, null, { method: 'GET' }); };
const lookupNumber = (businessId, number) => { const c = credsOf(businessId); return request(c, `/2010-04-01/Accounts/${encodeURIComponent(c.sid)}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(number)}`, null, { method: 'GET' }); };

module.exports = { SmsError, SID_RE, configured, credsOf, sender, businessesForAccount, sharedWith, sendSms, normalizeNumber, segmentInfo, verifyWebhook, verifyForAccount, keywordOf, account, lookupNumber, fetchMessage, statusUrl };
