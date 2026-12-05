'use strict';
const db = require('../db');
const { esc } = require('./util');
const config = require('./config');

// Read at send time, not at load time, so a key saved in the admin screen takes effect immediately.
// A company's own send-from address wins; otherwise the platform's. Read at send time, like the key.
const from = (businessId) => config.get('EMAIL_FROM', businessId) || 'Availvo <onboarding@resend.dev>';
const apiKey = () => (config.get('RESEND_API_KEY') || '').trim();

// New companies send through the platform's own address, so one bad actor would hurt everyone's
// delivery. A suspended company sends nothing; one not yet approved gets a daily allowance.
function holdReason(businessId) {
  if (!businessId) return null;
  const b = db.get('SELECT access, suspended_at FROM businesses WHERE id = ?', businessId);
  if (!b) return null;
  if (b.suspended_at) return 'This company is suspended';
  if (b.access === 'full') return null;
  const cap = Number(process.env.STARTER_EMAILS_PER_DAY) || 100;
  const sent = db.get("SELECT COUNT(*) c FROM email_log WHERE business_id = ? AND status IN ('sent','logged') AND created_at >= datetime('now','-1 day')", businessId).c;
  return sent >= cap ? `Daily email limit of ${cap} reached for a new company` : null;
}

/**
 * A readable plain-text version of an email. Without one the provider guesses, and a details table
 * comes out as "WhatTourWhenMonday" with every cell run together.
 */
function htmlToText(html) {
  return String(html || '')
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, url, label) => { const t = label.replace(/<[^>]+>/g, '').trim(); return t && t !== url ? `${t}: ${url}` : url; })
    .replace(/<\/td>\s*<td[^>]*>/gi, ': ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6]|table|li)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .split('\n').map((l) => l.trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
}

async function sendEmail({ to, subject, html, text, attachments, replyTo, businessId, fromName, bookingId, kind }) {
  const recipients = [].concat(to || []).map((s) => String(s).trim()).filter(Boolean);
  if (!recipients.length) return { status: 'skipped' };
  const held = holdReason(businessId);
  if (held) {
    db.run('INSERT INTO email_log (business_id, to_addr, subject, html, status, provider, error, booking_id, kind) VALUES (?,?,?,?,?,?,?,?,?)', businessId, recipients.join(', '), subject, html, 'held', 'none', held, bookingId || null, kind || null);
    return { status: 'failed', error: held };
  }
  let status = 'logged', provider = 'log', error = null;
  const key = apiKey();
  if (key) {
    provider = 'resend';
    try {
      const base = from(businessId);
      let sender = base;
      if (fromName) { const addr = (base.match(/<([^>]+)>/) || [null, base])[1]; sender = `${fromName.replace(/[<>"]/g, '')} <${addr}>`; }
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: sender, to: recipients, subject, html, text: text || htmlToText(html), reply_to: replyTo || undefined,
          attachments: (attachments || []).map((a) => ({ filename: a.filename, content: Buffer.from(a.content).toString('base64') })),
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (r.ok) status = 'sent';
      else { status = 'failed'; error = (await r.text()).slice(0, 500); }
    } catch (e) { status = 'failed'; error = String(e.message || e); }
  } else if (process.env.NODE_ENV !== 'test') {
    console.log(`[email:log] to=${recipients.join(',')} subject="${subject}"`);
  }
  db.run('INSERT INTO email_log (business_id, to_addr, subject, html, status, provider, error, booking_id, kind) VALUES (?,?,?,?,?,?,?,?,?)',
    businessId || null, recipients.join(', '), subject, html, status, provider, error, bookingId || null, kind || null);
  if (error) console.warn('[email] failed:', error);
  return { status, error };
}

function layout(business, { heading, body, cta, footer }) {
  const color = business?.brand_color || '#6d4aff';
  return `<!doctype html><html><body style="margin:0;background:#f4f3f8;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1d1b26">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="100%" style="max-width:560px;background:#fff;border-radius:14px;overflow:hidden" cellpadding="0" cellspacing="0">
<tr><td style="background:${esc(color)};padding:18px 28px;color:#fff;font-weight:700;font-size:16px">${esc(business?.name || 'Availvo')}</td></tr>
<tr><td style="padding:28px">
<h1 style="margin:0 0 14px;font-size:22px;line-height:1.3">${esc(heading)}</h1>
<div style="font-size:15px;line-height:1.6;color:#3b3848">${body}</div>
${cta ? `<p style="margin:26px 0 6px"><a href="${esc(cta.url)}" style="background:${esc(color)};color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600;display:inline-block">${esc(cta.label)}</a></p>` : ''}
</td></tr>
<tr><td style="padding:16px 28px;background:#faf9fc;color:#8a8697;font-size:12px">${footer || esc([business?.phone, business?.email, business?.website].filter(Boolean).join(' · '))}</td></tr>
</table></td></tr></table></body></html>`;
}

function rows(pairs) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:10px 0">${pairs
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `<tr><td style="padding:7px 0;color:#8a8697;width:38%;vertical-align:top;border-bottom:1px solid #eeecf3">${esc(k)}</td><td style="padding:7px 0;vertical-align:top;border-bottom:1px solid #eeecf3">${esc(v)}</td></tr>`)
    .join('')}</table>`;
}

module.exports = { sendEmail, layout, rows, htmlToText };
