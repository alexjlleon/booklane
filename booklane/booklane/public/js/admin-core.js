/* Admin SPA core: API, routing, layout, helpers */
(function () {
  'use strict';
  const A = (window.A = { routes: [], me: null, cache: {} });
  const esc = (A.esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  A.$ = (s, r = document) => r.querySelector(s);
  A.$$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  A.api = async (method, url, body) => {
    // Every state-changing call must declare JSON: the server's CSRF guard rejects anything else,
    // and a bodyless DELETE would otherwise be turned away with a 415.
    const res = await fetch('/api/admin' + url, { method, headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' }, body: body !== undefined ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    let data = null; try { data = await res.json(); } catch (e) { /* non-json */ }
    if (res.status === 401 && !url.startsWith('/auth/') && !location.hash.startsWith('#/accept/')) { A.me = null; location.hash = '#/login'; }
    if (!res.ok) { const err = new Error((data && data.error) || `Request failed (${res.status})`); err.status = res.status; err.details = data && data.details; throw err; }
    return data;
  };

  A.toast = (msg, isErr) => {
    const t = document.createElement('div');
    t.className = 'toast' + (isErr ? ' err' : ''); t.textContent = msg; t.setAttribute('role', 'status');
    document.body.appendChild(t); setTimeout(() => t.remove(), isErr ? 5000 : 2600);
  };
  A.guard = async (fn, okMsg) => { try { const r = await fn(); if (okMsg) A.toast(okMsg); return r; } catch (e) { A.toast(e.message, true); throw e; } };

  // ---- formatting ----
  A.tz = () => (A.me && A.me.user.timezone) || 'America/Chicago';
  A.money = (n, cur) => window.BLPricing.money(n, cur || 'USD');
  A.parseTs = (s) => (s ? Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z') : NaN);
  A.dt = (s, o) => { const t = A.parseTs(s); return isNaN(t) ? '' : new Intl.DateTimeFormat('en-US', Object.assign({ timeZone: A.tz(), month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }, o || {})).format(new Date(t)); };
  A.date = (s) => { if (!s) return ''; if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(s + 'T12:00:00Z')); return A.dt(s, { hour: undefined, minute: undefined, year: 'numeric' }); };
  A.ago = (s) => {
    const t = A.parseTs(s); if (isNaN(t)) return '';
    const m = Math.round((Date.now() - t) / 60000);
    if (m < 1) return 'just now'; if (m < 60) return `${m}m ago`; const h = Math.round(m / 60); if (h < 24) return `${h}h ago`; const d = Math.round(h / 24); if (d < 30) return `${d}d ago`; return A.date(s);
  };
  A.label = (s) => String(s || '').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  // How far an admin's Outlook reaches into a teammate's shared calendar.
  A.accessPill = (level) => {
    const L = { edit: 'Can add bookings', read: 'Busy times only', free_busy: 'Free/busy only', none: 'No access' };
    return level ? `<span class="pill access-pill ${esc(level)}">${esc(L[level] || level)}</span>` : '';
  };
  A.pill = (s) => `<span class="pill ${esc(s)}">${esc(A.label(s))}</span>`;
  A.name = (l) => [l.first_name, l.last_name].filter(Boolean).join(' ') || l.email || l.phone || 'Anonymous visitor';
  A.minToTime = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  A.timeToMin = (t) => { const [h, m] = String(t || '0:0').split(':').map(Number); return h * 60 + (m || 0); };
  A.timeOptions = (sel, step = 15) => { let o = ''; for (let m = 0; m <= 1440; m += step) { const lbl = m === 1440 ? '12:00am (end)' : new Date(Date.UTC(2000, 0, 1, 0, m)).toLocaleTimeString('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' }).toLowerCase(); o += `<option value="${m}" ${m === sel ? 'selected' : ''}>${lbl}</option>`; } return o; };
  A.tzSelect = (name, sel) => {
    let all = ['America/Chicago']; try { all = Intl.supportedValuesOf('timeZone'); } catch (e) { /* ignore */ }
    if (sel && !all.includes(sel)) all.unshift(sel);
    return `<select class="select" name="${name}" data-bind="${name}">${all.map((t) => `<option ${t === sel ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  };

  // ---- form binding: [data-bind="a.b.c"] with data-type = number|bool|lines|json ----
  A.setPath = (obj, path, val) => { const ks = path.split('.'); let o = obj; ks.slice(0, -1).forEach((k) => { o[k] = o[k] && typeof o[k] === 'object' ? o[k] : {}; o = o[k]; }); o[ks[ks.length - 1]] = val; return obj; };
  A.getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  A.collect = (root) => {
    const out = {};
    for (const el of A.$$('[data-bind]', root)) {
      const type = el.dataset.type;
      let v = el.type === 'checkbox' ? el.checked : el.value;
      if (type === 'number') v = el.value === '' ? null : Number(el.value);
      if (type === 'lines') v = el.value.split('\n').map((s) => s.trim()).filter(Boolean);
      if (type === 'json') { try { v = JSON.parse(el.value || '{}'); } catch (e) { throw new Error(`"${el.dataset.bind}" must be valid JSON`); } }
      if (el.type === 'radio') { if (!el.checked) continue; v = el.value; }
      A.setPath(out, el.dataset.bind, v);
    }
    return out;
  };
  A.showErrors = (root, details) => {
    A.$$('.field.has-error', root).forEach((f) => { f.classList.remove('has-error'); const e = A.$('.field-error', f); if (e) e.remove(); });
    for (const [k, msg] of Object.entries(details || {})) {
      const el = root.querySelector(`[name="${k}"], [data-bind="${k}"]`);
      const f = el && el.closest('.field');
      if (f) { f.classList.add('has-error'); f.insertAdjacentHTML('beforeend', `<div class="field-error">${esc(msg)}</div>`); }
    }
  };
  // ---- uploads ----
  const readAsDataUrl = (file) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(new Error('That file could not be read.')); r.readAsDataURL(file); });
  const loadImage = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('That image could not be read. Use a PNG, JPG, GIF or WebP.')); i.src = src; });
  // A logo is shown small, so one bigger than this on its longer side is shrunk before it is sent.
  const LOGO_FIT = 1200;
  /**
   * Lets the person choose a file and uploads it. `kind` is 'image' (banner, background, photo),
   * 'logo' (also checked for size and shape, and shrunk if it is huge), 'font', or 'attachment'
   * (a picture or PDF to send with an automation). Resolves with
   * { url, name, width, height, shape } or null if they cancelled or it was refused (a toast says why).
   */
  A.pickUpload = ({ kind = 'image', quiet = false } = {}) => new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = kind === 'font' ? '.woff2,.woff,.ttf,.otf,font/woff2,font/woff,font/ttf,font/otf'
      : kind === 'attachment' ? 'image/png,image/jpeg,image/gif,application/pdf,.pdf' : 'image/png,image/jpeg,image/gif,image/webp';
    input.onchange = async () => {
      const file = input.files && input.files[0];
      if (!file) return resolve(null);
      try {
        if (kind === 'font') {
          if (file.size > 2 * 1024 * 1024) throw new Error('That font file is too large. Keep it under 2MB (a .woff2 file is the smallest).');
          const r = await A.api('POST', '/uploads', { data: await readAsDataUrl(file), kind });
          if (!quiet) A.toast('Font uploaded');
          return resolve(Object.assign({ name: file.name }, r));
        }
        if (kind === 'attachment') {
          if (file.size > 5 * 1024 * 1024) throw new Error('That file is too large. Keep it under 5MB.');
          const r = await A.api('POST', '/uploads', { data: await readAsDataUrl(file), kind });
          if (!quiet) A.toast('File uploaded');
          return resolve(Object.assign({ name: file.name }, r));
        }
        if (file.size > (kind === 'logo' ? 20 : 5) * 1024 * 1024) throw new Error(`That image is too large. Keep it under ${kind === 'logo' ? 20 : 5}MB.`);
        let data = await readAsDataUrl(file);
        if (kind === 'logo') {
          const img = await loadImage(data);
          const longest = Math.max(img.naturalWidth, img.naturalHeight);
          if (longest > LOGO_FIT) {
            const k = LOGO_FIT / longest;
            const c = document.createElement('canvas');
            c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
            const g = c.getContext('2d');
            g.imageSmoothingQuality = 'high';
            g.drawImage(img, 0, 0, c.width, c.height);
            // PNG keeps a see-through background; a photo-style JPG stays a JPG.
            data = file.type === 'image/jpeg' ? c.toDataURL('image/jpeg', 0.92) : c.toDataURL('image/png');
          }
        }
        const r = await A.api('POST', '/uploads', { data, kind: kind === 'logo' ? 'logo' : undefined });
        if (!quiet) A.toast(kind === 'logo' ? `Logo uploaded (${r.width} × ${r.height})` : 'Image uploaded');
        resolve(Object.assign({ name: file.name }, r));
      } catch (e) { A.toast(e.message, true); resolve(null); }
    };
    input.click();
  });
  A.field = (label, input, help) => `<div class="field"><label>${esc(label)}</label>${input}${help ? `<div class="help">${help}</div>` : ''}</div>`;
  A.input = (bind, val, attrs = '') => `<input class="input" data-bind="${bind}" name="${bind}" value="${esc(val ?? '')}" ${attrs}>`;
  A.textarea = (bind, val, attrs = '') => `<textarea class="textarea" data-bind="${bind}" name="${bind}" ${attrs}>${esc(val ?? '')}</textarea>`;
  A.toggle = (bind, on, label) => `<label class="toggle"><input type="checkbox" data-bind="${bind}" ${on ? 'checked' : ''}><span class="sw"></span><span>${esc(label)}</span></label>`;
  A.select = (bind, val, options, attrs = '') => `<select class="select" data-bind="${bind}" name="${bind}" ${attrs}>${Object.entries(options).map(([k, v]) => `<option value="${esc(k)}" ${String(k) === String(val) ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>`;
  A.copy = async (text) => { try { await navigator.clipboard.writeText(text); A.toast('Copied'); } catch (e) { A.toast('Copy failed. Select and copy manually.', true); } };

  // ---- drawer / modal ----
  A.drawer = (html, mount) => {
    A.closeDrawer();
    const wrap = document.createElement('div');
    wrap.className = 'drawer-back'; wrap.innerHTML = `<div class="drawer" role="dialog" aria-modal="true">${html}</div>`;
    wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.closest('[data-close-drawer]')) A.closeDrawer(); });
    document.body.appendChild(wrap);
    document.body.style.overflow = 'hidden';
    if (mount) mount(wrap.firstElementChild);
    return wrap.firstElementChild;
  };
  /**
   * The embed codes for one public page (a booking page or a session). `path` is what embed.js is
   * given, e.g. "discovery-call" or "s/engagement-session"; `url` is the page's clean public address.
   * The script is served from the company's own domain when it has one, so the frame does too.
   */
  A.embedDrawer = ({ name, url, path, kind = 'booking page' }) => {
    const b = A.me.business, esc = A.esc;
    const origin = b.public_base || A.me.app.base_url;
    const ref = `b/${b.slug}/${String(path).replace(/^\//, '')}`;
    const script = `<div data-booklane="${ref}"></div>\n<script src="${origin}/embed.js" async></script>`;
    const popup = `<button data-booklane-popup="${ref}">${name}</button>\n<script src="${origin}/embed.js" async></script>`;
    const iframe = `<iframe src="${url}?embed=1" style="width:100%;height:760px;border:0" loading="lazy" title="${name}"></iframe>`;
    const link = `<a href="${url}" class="wu-cta">${name}</a>`;
    return A.drawer(`<div class="drawer-head"><div><div class="small muted">Embed this ${esc(kind)}</div><h2>${esc(name)}</h2></div><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div>
      <div class="panel stack">
        ${A.field('Link', `<input class="input" readonly value="${esc(url)}">`, 'For a button, an email, a text or a QR code.')}
        ${A.field('On the page (recommended)', `<textarea class="textarea" rows="3" readonly>${esc(script)}</textarea>`, 'Paste into a Custom HTML or code block (WordPress, Avada, Squarespace, Wix). It grows and shrinks to fit, and records which page each lead came from.')}
        ${A.field('As a popup button', `<textarea class="textarea" rows="3" readonly>${esc(popup)}</textarea>`, 'A button that opens this page over your site. Change the words between the tags, and style the button however you like.')}
        ${A.field('Plain iframe', `<textarea class="textarea" rows="3" readonly>${esc(iframe)}</textarea>`, 'A fixed height. Only for places that do not allow scripts.')}
        ${A.field('As a link', `<textarea class="textarea" rows="2" readonly>${esc(link)}</textarea>`, 'Style <code>.wu-cta</code> however you like on the site.')}
        <div class="row"><button type="button" class="btn btn-ghost btn-sm" data-copy="${esc(url)}">Copy the link</button>
        <button type="button" class="btn btn-primary btn-sm" data-copy="${esc(script)}">Copy the embed</button>
        <button type="button" class="btn btn-ghost btn-sm" data-copy="${esc(popup)}">Copy the popup button</button></div>
      </div>`);
  };
  A.closeDrawer = () => { A.$$('.drawer-back').forEach((d) => d.remove()); document.body.style.overflow = ''; };
  addEventListener('keydown', (e) => { if (e.key === 'Escape') A.closeDrawer(); });

  // ---- routing ----
  A.route = (pattern, view) => { const keys = []; const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$'); A.routes.push({ re, keys, view, pattern }); };
  A.parseHash = () => { const h = location.hash.slice(1) || '/'; const [path, qs] = h.split('?'); return { path, query: Object.fromEntries(new URLSearchParams(qs || '')) }; };
  A.go = (h) => { if (location.hash === h) A.render(); else location.hash = h; };

  const ICON = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const NAV = [
    ['Overview', null],
    ['/', 'Dashboard', ICON('<path d="M3 13h8V3H3zM13 21h8V11h-8zM13 3v6h8V3zM3 21h8v-6H3z"/>')],
    ['/leads', 'Leads', ICON('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>')],
    ['/bookings', 'Bookings', ICON('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>')],
    ['/events', 'Events', ICON('<path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z"/><path d="M14 6v2M14 11v2M14 16v2"/>')],
    ['/vendors', 'Vendors', ICON('<path d="M4 3v7a3 3 0 0 0 6 0V3M7 3v18M17 3c-2 1-3 4-3 7s1 4 3 4v7"/>'), 'admin'],
    ['/quotes', 'Quotes', ICON('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M9 13h6M9 17h4"/>')],
    ['/team-stats', 'Team performance', ICON('<path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/>'), 'admin'],
    ['/messages', 'Message queue', ICON('<path d="M4 4h16v12H5.2L4 17.2z"/><path d="M8 9h8M8 12h5"/>')],
    ['Setup', null],
    ['/event-types', 'Booking pages', ICON('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>')],
    ['/availability', 'Availability', ICON('<path d="M12 8v4l3 3"/><path d="M3.05 11a9 9 0 1 1 .5 4"/><path d="M3 4v5h5"/>')],
    ['/calendars', 'Calendars', ICON('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01"/>')],
    ['/sessions', 'Sessions & markets', ICON('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>')],
    ['/forms', 'Forms', ICON('<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h4"/>')],
    ['/automations', 'Automations', ICON('<path d="M13 2 3 14h7l-1 8 10-12h-7z"/>')],
    ['/catalog', 'Quote catalog', ICON('<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/>')],
    ['/org', 'Teams & types', ICON('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>')],
    ['/share', 'Share & embed', ICON('<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>')],
    ['Business', null],
    ['/team', 'People', ICON('<circle cx="9" cy="7" r="4"/><path d="M3 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2M16 3.1a4 4 0 0 1 0 7.8M21 21v-2a4 4 0 0 0-3-3.9"/>')],
    ['/settings', 'Settings', ICON('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>')],
  ];

  // A calendar whose sign-in stopped working means bookings can no longer see its busy times, so it
  // is shown on every screen until it is reconnected.
  function calendarBanner(me) {
    const list = me.calendar_alerts || [];
    if (!list.length) return '';
    const NAME = { google: 'Google Calendar', microsoft: 'Outlook calendar' };
    const line = (c) => `${c.whose === 'yours' ? 'Your' : `${esc(c.whose)}'s`} ${NAME[c.provider] || 'calendar'}${c.account_email ? ` (${esc(c.account_email)})` : ''}`;
    const first = list[0];
    return `<div class="cal-alert" role="alert"><div><b>${list.length === 1 ? `${line(first)} needs reconnecting.` : `${list.length} calendars need reconnecting.`}</b>
      <span>Bookings cannot see busy times on ${list.length === 1 ? 'it' : 'them'} until ${list.length === 1 ? 'it is' : 'they are'} reconnected.</span>
      ${list.length > 1 ? `<span class="cal-alert-list">${list.map(line).join(' · ')}</span>` : ''}</div>
      <a class="btn btn-sm btn-primary" href="${esc(first.screen)}">Reconnect</a></div>`;
  }

  // Until the owner confirms their email their pages stay offline, so this sits on every screen.
  function accountBanner(me) {
    if (me.business && me.business.suspended) return '<div class="cal-alert" role="alert"><div><b>This company is suspended.</b><span>Its pages are offline and it cannot send messages. Contact support to sort this out.</span></div></div>';
    if (me.user.email_verified) return '';
    return `<div class="cal-alert" role="alert"><div><b>Confirm your email to go live.</b>
      <span>Your booking pages stay offline until you press the link we sent to ${esc(me.user.email)}.</span></div>
      <button type="button" class="btn btn-sm btn-primary" data-resend-verify>Send it again</button></div>`;
  }

  // A super admin inside a company they are not on the team of.
  function visitingBanner(me) {
    if (!me.business || !me.business.visiting) return '';
    return `<div class="acting-bar" role="status"><div><b>You are in ${esc(me.business.name)} as a super admin.</b>
      <span>You are not on this company's team, but you have an owner's rights here. Its activity log shows that you opened it.</span></div>
      <a class="btn btn-sm" href="#/companies">Companies</a></div>`;
  }

  // An admin logged in as a teammate sees whose account this is on every screen, and the way back.
  function actingBanner(me) {
    if (!me.acting_as) return '';
    const mins = Math.max(0, Math.round((me.acting_as.expires_at - Date.now()) / 60000));
    return `<div class="acting-bar" role="status"><div><b>You are logged in as ${esc(me.user.name)}.</b>
      <span>Everything you change is recorded as ${esc(me.acting_as.by.name)} (as ${esc(me.user.name)}), and they can see it on their Account page. Ends by itself in ${mins} minutes.</span></div>
      <button type="button" class="btn btn-sm" data-stop-acting>Back to my account</button></div>`;
  }

  function shell(active) {
    const me = A.me;
    const biz = me.business;
    return `<div class="mobile-bar"><button type="button" data-menu aria-label="Menu">☰</button><span>${esc(biz ? biz.name : 'Availvo')}</span><a href="${biz ? '/b/' + esc(biz.slug) : '#'}" target="_blank" style="color:#fff;font-size:13px">View page ↗</a></div>
    <div class="layout"><nav class="sidebar" aria-label="Main">
      <div class="brand-row"><div class="logo-mark"></div>${esc((window.__BL__ || {}).appName || 'Availvo')}</div>
      <div class="biz-switch"><label class="sr-only" for="bizsel">Business</label><select id="bizsel">${me.businesses.map((b) => `<option value="${b.id}" ${biz && b.id === biz.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}<option value="__new">+ Add a business</option></select></div>
      <div class="nav">${NAV.concat(A.me.platform_admin ? [['Platform', null], ['/companies', 'Companies', ICON('<path d="M3 21h18M5 21V7l7-4 7 4v14M9 9h1M14 9h1M9 13h1M14 13h1M9 17h1M14 17h1"/>')]] : []).filter((n) => n[3] !== 'admin' || ['owner', 'admin'].includes((A.me && A.me.business || {}).role)).map((n) => n[1] === null ? `<div class="nav-sec">${n[0]}</div>` : `<a href="#${n[0]}" class="${active === n[0] ? 'active' : ''}">${n[2]}<span>${n[1]}</span></a>`).join('')}</div>
      <div class="sidebar-foot">${biz ? `<a href="/b/${esc(biz.slug)}" target="_blank" rel="noopener">View booking page ↗</a>` : ''}<a href="#/account">${me.acting_as ? `${esc(me.user.name)} (you are logged in as them)` : `${esc(me.user.name)} · Account`}</a><button type="button" data-logout>Log out</button></div>
    </nav><main class="main">${actingBanner(me)}${visitingBanner(me)}${accountBanner(me)}${calendarBanner(me)}<div id="view"></div></main></div>`;
  }

  A.render = async () => {
    const { path, query } = A.parseHash();
    const app = document.getElementById('app');
    if (!A.me && !['/login', '/signup', '/forgot'].includes(path) && !/^\/(accept|reset|verify)\//.test(path)) {
      try { A.me = await A.api('GET', '/auth/me'); } catch (e) { location.hash = '#/login'; return; }
    }
    // A vendor's login belongs to no company, so there is nothing for it here: their page is /partner.
    if (A.me && A.me.partner && !A.me.business) { location.replace('/partner'); return; }
    let match = null, params = {};
    for (const r of A.routes) { const m = r.re.exec(path); if (m) { match = r; r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]))); break; } }
    if (!match) { location.hash = '#/'; return; }
    const v = match.view;
    A.closeDrawer();
    if (v.public) { app.innerHTML = '<div id="view"></div>'; }
    else {
      const section = '/' + (path.split('/')[1] || '');
      app.innerHTML = shell(section === '/' ? '/' : section);
    }
    const root = document.getElementById('view');
    document.title = `${v.title ? (typeof v.title === 'function' ? v.title(params) : v.title) + ' · ' : ''}${(window.__BL__ || {}).appName || 'Availvo'}`;
    root.innerHTML = '<div class="empty-state"><span class="spinner"></span></div>';
    try {
      const html = await v.render(params, query, root);
      if (typeof html === 'string') root.innerHTML = html;
      if (v.mount) v.mount(root, params, query);
    } catch (e) {
      if (e.status === 401) return;
      root.innerHTML = `<div class="panel"><div class="empty-state"><h3>Could not load this page</h3><p>${esc(e.message)}</p>${e.status === 403 ? '' : '<button class="btn btn-ghost" onclick="A.render()">Try again</button>'}</div></div>`;
    }
  };

  document.addEventListener('click', async (e) => {
    if (e.target.closest('[data-menu]')) { A.$('.sidebar').classList.toggle('open'); return; }
    if (e.target.closest('.sidebar a')) A.$('.sidebar') && A.$('.sidebar').classList.remove('open');
    if (e.target.closest('[data-stop-acting]')) {
      const r = await A.api('POST', '/auth/stop-acting', {}).catch(() => ({ back: false }));
      A.me = null;
      location.hash = r.back ? '#/team' : '#/login';
      if (r.back) A.render();
      return;
    }
    if (e.target.closest('[data-logout]')) { await A.api('POST', '/auth/logout', {}); A.me = null; location.hash = '#/login'; }
    const cp = e.target.closest('[data-copy]');
    if (cp) A.copy(cp.dataset.copy);
  });
  document.addEventListener('change', async (e) => {
    if (e.target.id !== 'bizsel') return;
    if (e.target.value === '__new') {
      const name = prompt('Name of the new business');
      if (!name) { e.target.value = A.me.business.id; return; }
      await A.guard(() => A.api('POST', '/businesses', { name }), 'Business created');
    } else await A.api('POST', '/auth/switch', { business_id: Number(e.target.value) });
    A.me = await A.api('GET', '/auth/me'); A.go('#/');
  });
  addEventListener('hashchange', A.render);
  // Start only once every admin script has run. A.start() is called from one of the earlier
  // scripts, and the login check can come back before the later ones have loaded, which sent a
  // direct link to a later screen (team performance, forms, automations) back to the dashboard.
  // DOMContentLoaded fires after all the page's scripts have executed.
  A.start = () => {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => A.render(), { once: true });
    else A.render();
  };
})();
