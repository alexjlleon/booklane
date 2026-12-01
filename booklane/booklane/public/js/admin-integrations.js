/* The Twilio and Resend cards on the Integrations tab. Twilio is this company's own account;
   Resend and phone notifications are platform-wide and only the platform admin gets those cards.
   Secrets are never sent to this page: a saved key arrives as a masked tail, and leaving the mask
   in place on save means "leave it alone". */
(function () {
  'use strict';
  const { esc, api, $, $$ } = A;

  const FIELD_HELP = {
    TWILIO_ACCOUNT_SID: 'Twilio console home. Starts AC.',
    TWILIO_AUTH_TOKEN: 'Next to the Account SID in the Twilio console.',
    TWILIO_FROM_NUMBER: 'The Twilio number texts come from, e.g. +18325550123.',
    TWILIO_MESSAGING_SERVICE_SID: 'Optional. Use instead of a single number if you have a Messaging Service. Starts MG.',
    RESEND_API_KEY: 'Resend dashboard → API Keys. Starts re_.',
    APNS_KEY_ID: 'Apple Developer → Certificates, IDs & Profiles → Keys. The 10-character Key ID of a key with Apple Push Notifications service ticked.',
    APNS_TEAM_ID: 'Apple Developer → Membership details. 10 characters.',
    APNS_PRIVATE_KEY: 'Open the AuthKey_XXXXXXXXXX.p8 file in Notepad and paste everything, including the BEGIN and END lines.',
    APNS_BUNDLE_ID: 'Leave blank for co.availvo.app.',
    FCM_SERVICE_ACCOUNT: 'Firebase → Project settings → Service accounts → Generate new private key. Open the downloaded .json in Notepad and paste all of it.',
    EMAIL_FROM: 'How emails appear, e.g. Weddings Unlimited <hello@weddingsunlimited.com>. The domain must be verified in Resend.',
  };

  // Rendered into a placeholder on the existing Integrations tab.
  A.renderProviders = async function renderProviders(host) {
    if (!host) return;
    // Every company connects its own Twilio account here. Hosts have nothing to set.
    if (!['owner', 'admin'].includes((A.me.business || {}).role)) { host.innerHTML = ''; return; }
    host.innerHTML = '<div class="panel"><div class="empty-state"><span class="spinner"></span></div></div>';
    let s;
    try {
      s = await api('GET', '/integrations/providers');
    } catch (e) {
      host.innerHTML = `<div class="panel"><div class="empty-state"><h3>Could not load integrations</h3><p>${esc(e.message)}</p></div></div>`;
      return;
    }
    A.cache.providers = s;
    host.innerHTML = ['twilio', 'resend', 'push'].filter((p) => s[p]).map((p) => card(s[p], s.mask)).join('');
    // The cards are redrawn after every save, but the host element stays the same. Attaching the
    // handlers again on each redraw made one click fire once per earlier save (four test emails
    // for one press), so they are attached once per host.
    if (!host.dataset.wired) { host.dataset.wired = '1'; wire(host); }
  };

  function stateBadge(p) {
    if (p.ready) return '<span class="pill booked">Connected</span>';
    if (p.fields.some((f) => f.set)) return '<span class="pill partial">Partly set up</span>';
    return '<span class="pill lost">Not set up</span>';
  }

  function activityLine(p) {
    const a = p.activity || {};
    if (p.provider === 'push') {
      return `${a.ios || 0} iPhone${a.ios === 1 ? '' : 's'} · ${a.android || 0} Android phone${a.android === 1 ? '' : 's'} signed up for notifications`
        + (a.failing ? ` · <span style="color:#b7791f">${a.failing} failing</span>` : '');
    }
    if (p.provider === 'twilio') {
      return `${a.sent_7d || 0} text${a.sent_7d === 1 ? '' : 's'} in 7 days · ${a.segments_7d || 0} segment${a.segments_7d === 1 ? '' : 's'} · ${a.optouts || 0} opted out`
        + (a.failed_7d ? ` · <span style="color:#c0392b">${a.failed_7d} failed</span>` : '');
    }
    return `${a.sent_7d || 0} email${a.sent_7d === 1 ? '' : 's'} sent in 7 days`
      + (a.failed_7d ? ` · <span style="color:#c0392b">${a.failed_7d} failed</span>` : '')
      + (a.logged_only_7d ? ` · <span style="color:#b7791f">${a.logged_only_7d} only written to the log, not sent</span>` : '');
  }

  function field(f, mask) {
    const help = FIELD_HELP[f.key] || '';
    const fromEnv = f.source === 'env';
    const value = f.secret ? '' : (f.set ? String(f.hint || '') : '');
    return `<div class="field">
      <label>${esc(f.label)} ${fromEnv ? '<span class="pill" title="Set as an environment variable in Railway">from Railway</span>' : ''}</label>
      <input class="input" data-key="${esc(f.key)}" type="${f.secret ? 'password' : 'text'}" autocomplete="off" spellcheck="false"
        value="${esc(value)}" placeholder="${f.secret && f.set ? esc(mask) : ''}">
      <div class="help">${f.secret && f.set ? `Saved as <code class="code">${esc(f.hint)}</code>. Leave blank to keep it. ` : ''}${esc(help)}</div>
    </div>`;
  }

  function card(p, mask) {
    const missing = p.missing.length
      ? `<div class="small" style="color:#b7791f;margin-bottom:10px">Still needed: <b>${p.missing.map(esc).join('</b>, <b>')}</b></div>` : '';
    const webhook = p.webhook ? `<div class="field"><label>Webhook URL</label>
        <div class="copy-row"><code class="code" style="flex:1;overflow:auto">${esc(p.webhook.url)}</code>
        <button type="button" class="btn btn-ghost btn-sm" data-copy="${esc(p.webhook.url)}">Copy</button></div>
        <div class="help">${esc(p.webhook.label || '')}</div></div>` : '';

    const own = p.provider === 'twilio' ? `<div class="small" style="margin-bottom:12px">${p.account_name
      ? `This company texts from the Twilio account <b>${esc(p.account_name)}</b>.`
      : (p.ready ? 'Press <b>Check connection</b> to see which Twilio account this is.' : 'Connect this company\'s own Twilio account. Each company has its own, and no two companies can use the same one.')}</div>` : '';
    const testRow = p.provider === 'push' ? `<div class="row" style="gap:8px;align-items:flex-end;flex-wrap:wrap">
          <button type="button" class="btn btn-ghost" data-check="push">Check connection</button>
          <button type="button" class="btn btn-ghost" data-sendtest="push" ${p.ready ? '' : 'disabled title="Finish setting this up first"'}>Send a test to my phones</button>
        </div>` : `<div class="row" style="gap:8px;align-items:flex-end;flex-wrap:wrap">
          <button type="button" class="btn btn-ghost" data-check="${p.provider}">Check connection</button>
          <div class="field" style="flex:1;min-width:200px;margin:0"><label>Send a test to</label>
            <input class="input" data-testto="${p.provider}" placeholder="${p.provider === 'twilio' ? 'your mobile number' : 'you@example.com'}"></div>
          <button type="button" class="btn btn-ghost" data-sendtest="${p.provider}" ${p.ready ? '' : 'disabled title="Finish setting this up first"'}>Send test</button>
        </div>`;

    return `<div class="panel" data-provider="${p.provider}">
      <div class="panel-head"><div><h2>${esc(p.name)} ${stateBadge(p)}</h2><p class="desc" style="margin:0">${esc(p.what)}</p></div></div>
      ${missing}
      ${own}
      ${p.note ? `<div class="small muted" style="margin-bottom:12px">${esc(p.note)}</div>` : ''}
      <div class="stack">${p.fields.map((f) => field(f, mask)).join('')}${webhook}</div>
      <div class="row between" style="margin-top:14px">
        <div class="small muted">${activityLine(p)}</div>
        <button type="button" class="btn btn-primary btn-sm" data-save="${p.provider}">Save ${esc(p.name)} keys</button>
      </div>
      <hr>
      ${testRow}
      <div class="small" data-result="${p.provider}" style="margin-top:10px"></div>
    </div>`;
  }

  function wire(host) {
    const resultBox = (provider) => $(`[data-result="${provider}"]`, host);
    const show = (provider, ok, message, extra) => {
      const box = resultBox(provider);
      if (!box) return;
      box.innerHTML = `<div class="${ok ? 'ok-box' : 'panel warn-box'}" style="padding:10px 12px"><div class="small">${ok ? '' : '<b>Not working: </b>'}${esc(message)}</div>${extra || ''}</div>`;
    };

    host.addEventListener('click', async (e) => {
      const save = e.target.closest('[data-save]');
      if (save) {
        const provider = save.dataset.save;
        const panel = save.closest('[data-provider]');
        const body = {};
        for (const input of $$('[data-key]', panel)) {
          // Blank on a secret that is already saved means "leave it alone".
          const existing = (A.cache.providers[provider].fields.find((f) => f.key === input.dataset.key) || {});
          if (input.value === '' && existing.secret && existing.set) continue;
          body[input.dataset.key] = input.value;
        }
        save.disabled = true;
        try {
          const r = await A.guard(() => api('PUT', `/integrations/providers/${provider}`, body), r2 => null);
          A.toast(r.changed.length ? `Saved: ${r.changed.join(', ')}` : 'Nothing changed');
          await A.renderProviders(host);
        } catch (err) { /* toast already shown */ } finally { save.disabled = false; }
        return;
      }

      const check = e.target.closest('[data-check]');
      if (check) {
        const provider = check.dataset.check;
        check.disabled = true;
        resultBox(provider).innerHTML = '<span class="spinner"></span>';
        try {
          const r = await api('POST', `/integrations/providers/${provider}/check`, {});
          const details = r.details ? `<div class="small muted" style="margin-top:6px">${Object.entries(r.details).map(([k, v]) => `${esc(A.label(k))}: <b>${esc(String(v))}</b>`).join(' · ')}</div>` : '';
          const warn = r.warning ? `<div class="small" style="color:#b7791f;margin-top:6px"><b>Worth knowing: </b>${esc(r.warning)}</div>` : '';
          show(provider, r.ok, r.message, details + warn);
          // The check also notes which Twilio account this is; show it on the card next time.
          if (provider === 'twilio' && r.ok && !A.cache.providers.twilio.account_name) { const kept = resultBox(provider).innerHTML; await A.renderProviders(host); resultBox(provider).innerHTML = kept; }
        } catch (err) { show(provider, false, err.message); } finally { check.disabled = false; }
        return;
      }

      const send = e.target.closest('[data-sendtest]');
      if (send) {
        const provider = send.dataset.sendtest;
        const to = ($(`[data-testto="${provider}"]`, host) || {}).value || '';
        send.disabled = true;
        try {
          const r = await api('POST', `/integrations/providers/${provider}/send-test`, { to });
          show(provider, true, `Sent to ${r.to}.${r.segments ? ` ${r.segments} segment${r.segments === 1 ? '' : 's'}.` : ''} Nothing went to any customer.`);
        } catch (err) { show(provider, false, err.message); } finally { send.disabled = false; }
        return;
      }
    });
  }

  // ------------------------------------------------------------ booked in BoothBook, via a Zap
  // A private address a Zap posts each new BoothBook booking to. Availvo finds the customer by
  // email or phone and marks their call "booked on the call", which stops the sales follow-ups.
  A.renderCrmBooked = async function renderCrmBooked(host) {
    if (!host) return;
    let d;
    try { d = await A.api('GET', '/integrations/crm-booked'); } catch (e) { host.innerHTML = ''; return; }
    const esc = A.esc;
    host.innerHTML = `<div class="panel">
      <h2>Mark customers booked from BoothBook</h2>
      <p class="desc">When someone books in BoothBook, their call here is marked <b>booked on the call</b>: no-show and "not booked yet" follow-ups stop, and any "booked on the call" automations start. Customers are matched by email or phone.</p>
      ${d.enabled ? `
        <div class="field"><label>Your private address</label>
          <div class="row" style="gap:8px"><input class="input code" readonly value="${esc(d.url)}" style="flex:1;min-width:0"><button type="button" class="btn btn-ghost btn-sm" data-copy="${esc(d.url)}">Copy</button></div>
          <div class="help">Keep it private: anyone with it can mark customers booked. Make a new one if it leaks; the old one stops working.</div></div>
        <ol class="small" style="margin:6px 0 12px 18px;padding:0;line-height:1.6">
          <li>In Zapier, make a Zap: <b>BoothBook, New Booking</b>.</li>
          <li>Action: <b>Webhooks by Zapier, POST</b>. URL: the address above. Payload type: JSON.</li>
          <li>Data: <code class="code">email</code>, <code class="code">phone</code>, <code class="code">first_name</code>, <code class="code">last_name</code>, <code class="code">booking_id</code>, <code class="code">event_date</code>, <code class="code">total</code> from the BoothBook booking. Email or phone is required.</li>
          <li>Test it and turn the Zap on.</li>
        </ol>
        <div class="row" style="gap:8px"><button type="button" class="btn btn-ghost btn-sm" data-crm="rotate">Make a new address</button><button type="button" class="btn btn-link btn-sm" data-crm="off">Turn off</button></div>
        <h3 style="font-size:14px;margin:16px 0 6px">Recently received</h3>
        ${d.recent.length ? `<ul class="small" style="margin:0;padding-left:18px">${d.recent.map((r) => `<li><span class="muted">${esc(A.dt(r.created_at.replace(' ', 'T') + 'Z', { weekday: 'short' }))}</span> ${esc(r.message)}</li>`).join('')}</ul>` : '<p class="small muted" style="margin:0">Nothing yet.</p>'}`
    : '<button type="button" class="btn btn-primary btn-sm" data-crm="on">Turn on and get the address</button>'}
    </div>`;
    host.onclick = async (e) => {
      const b = e.target.closest('[data-crm]');
      if (!b) return;
      const act = b.dataset.crm;
      if (act === 'rotate' && !confirm('Make a new address? The old one stops working, so update the Zap with the new one.')) return;
      if (act === 'off' && !confirm('Turn this off? The Zap will stop marking customers booked.')) return;
      b.disabled = true;
      try {
        await A.guard(() => A.api('POST', '/integrations/crm-booked', { enabled: act !== 'off' }), act === 'off' ? 'Turned off' : act === 'rotate' ? 'New address made' : 'Turned on');
        await A.renderCrmBooked(host);
      } catch (err) { b.disabled = false; }
    };
  };
})();
