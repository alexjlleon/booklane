/* A vendor's own page: set up the calendar once, then look after appointments */
(function () {
  'use strict';
  const { esc, api, icons, $, $$ } = BL;
  const app = document.getElementById('app');
  const params = new URLSearchParams(location.search);
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const st = { me: null, vid: null, tab: null, scope: 'upcoming', list: null, hours: null, note: null, bad: false, moving: null };
  const say = (note, bad) => { st.note = note; st.bad = !!bad; };
  const noteHtml = () => (st.note ? `<div class="pt-note ${st.bad ? 'bad' : ''}" role="status">${esc(st.note)}</div>` : '');
  const V = () => st.me.vendors.find((v) => v.id === st.vid) || st.me.vendors[0];
  const tz = () => st.me.user.timezone;
  const field = (label, input, help) => `<div class="field"><label>${esc(label)}</label>${input}${help ? `<div class="small muted" style="margin-top:4px">${esc(help)}</div>` : ''}</div>`;
  const inp = (k, v, attrs) => `<input class="input" name="${k}" aria-label="${k}" value="${esc(v == null ? '' : v)}" ${attrs || ''}>`;
  const timeOpts = (sel) => { let o = ''; for (let m = 0; m <= 1440; m += 15) { const h = Math.floor(m / 60) % 24, ap = m === 1440 ? 'am' : h >= 12 ? 'pm' : 'am'; o += `<option value="${m}" ${m === sel ? 'selected' : ''}>${h % 12 || 12}:${String(m % 60).padStart(2, '0')}${ap}${m === 1440 ? ' (end)' : ''}</option>`; } return o; };
  const pick = (k, v, opts) => { const has = opts.some(([x]) => x === v); return `<select class="select" name="${k}" data-num aria-label="${k}">${(has || v == null ? opts : [[v, String(v)]].concat(opts)).map(([x, l]) => `<option value="${x}" ${x === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`; };

  // ---------- Coming in ----------
  function door(inner) { app.innerHTML = `<div class="shell"><div class="card booker" style="grid-template-columns:1fr;max-width:480px"><main class="booker-main" style="min-height:0">${BL.data.business ? `<div class="biz" style="margin-bottom:18px">${BL.logo(BL.data.business)}<div class="biz-name">${esc(BL.data.business.name)}</div></div>` : ''}${inner}</main></div></div>${BL.powered()}`; }
  function login(msg) {
    door(`<div class="step-head"><h2>Vendor login</h2><p>See your appointments and change your hours.</p></div>${msg ? `<div class="form-error" role="alert">${esc(msg)}</div>` : ''}
      <form data-login>${field('Email', inp('email', '', 'type="email" autocomplete="username" required'))}${field('Password', inp('password', '', 'type="password" autocomplete="current-password" required'))}
      <button class="btn btn-primary btn-lg" style="width:100%">Log in</button></form><p class="small" style="margin-top:14px"><a href="/app#/forgot">Forgot your password?</a></p>`);
  }
  async function invite(t) {
    let i; try { i = await api('GET', `/api/partner/invite/${encodeURIComponent(t)}`); } catch (e) { return login(e.message); }
    door(`<div class="step-head"><h2>Welcome, ${esc(i.contact_name || i.vendor)}</h2><p>${esc(i.company)} wants to send their customers straight to your ${esc(i.meeting)} calendar. ${i.needs_password ? 'Choose a password to get started.' : 'You already have an Availvo login with this email, so enter that password.'}</p></div><div data-err></div>
      <form data-accept="${esc(t)}">${field('Your username', inp('email', i.email, 'readonly autocomplete="username"'))}${field(i.needs_password ? 'Choose a password' : 'Password', inp('password', '', `type="password" autocomplete="${i.needs_password ? 'new-password' : 'current-password'}" required`), i.needs_password ? 'At least 8 characters.' : '')}
      <button class="btn btn-primary btn-lg" style="width:100%">Continue</button></form>`);
  }

  // ---------- Loading ----------
  async function load() {
    st.me = await api('GET', '/api/partner/me');
    if (!st.me.vendors.length) return false;
    if (!st.vid) st.vid = st.me.vendors[0].id;
    st.hours = { timezone: tz(), rules: st.me.rules.map((r) => Object.assign({}, r)), overrides: st.me.overrides.map((o) => Object.assign({}, o)) };
    if (!st.tab) st.tab = V().live ? 'list' : 'setup';
    return true;
  }
  async function loadList() { st.list = null; paint(); try { st.list = await api('GET', `/api/partner/vendors/${V().id}/bookings?scope=${st.scope}`); } catch (e) { st.list = []; say(e.message, true); } paint(); }

  // ---------- Tabs ----------
  function listHtml() {
    const v = V();
    const seg = `<div class="pt-tabs">${[['upcoming', 'Upcoming'], ['past', 'Past'], ['cancelled', 'Cancelled']].map(([k, l]) => `<button type="button" data-scope="${k}" class="${st.scope === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
    if (!st.list) return `${seg}<div class="pt-card"><span class="spinner"></span></div>`;
    if (!st.list.length) return `${seg}<div class="pt-card"><h2>${st.scope === 'upcoming' ? `No ${esc(v.meeting)}s booked yet` : 'Nothing here'}</h2><p class="muted" style="margin:0">${st.scope === 'upcoming' ? (v.live ? 'Your page is open. New ones land here and on your calendar.' : 'Finish setting up and switch your page on to take bookings.') : ''}</p></div>`;
    return seg + st.list.map((b) => {
      const moving = st.moving === b.id;
      return `<div class="pt-card"><div class="pt-row" style="justify-content:space-between"><h2>${esc(b.name || b.email)}</h2>${b.status === 'no_show' ? '<span class="badge">No show</span>' : b.recap ? '<span class="badge">Recap sent</span>' : ''}</div>
        <div><b>${esc(BL.fmtDate(b.start_utc, tz(), { year: 'numeric' }))}, ${esc(BL.fmtTime(b.start_utc, tz()))}</b></div>
        <dl class="pt-dl">${[['Phone', b.phone], ['Email', b.email], ['Guests', (b.guests || []).join(', ')], ...b.answers, ['Reason', b.cancel_reason]].filter(([, x]) => x).map(([k, x]) => `<dt>${esc(k)}</dt><dd>${esc(x)}</dd>`).join('')}</dl>
        ${b.recap_pairs ? `<div style="margin-top:14px;font-weight:700">What you told us</div><dl class="pt-dl">${b.recap_pairs.map(([k, x]) => `<dt>${esc(k)}</dt><dd>${esc(x)}</dd>`).join('')}</dl>` : ''}
        <div class="pt-row" style="margin-top:16px">${b.recap_url ? `<a class="btn ${b.recap ? 'btn-ghost' : 'btn-primary'} btn-sm" href="${esc(b.recap_url)}">${b.recap ? 'Change what you told us' : 'Tell us how it went'}</a>` : ''}
          ${b.status === 'confirmed' && !b.started ? `<button type="button" class="btn btn-ghost btn-sm" data-move="${b.id}">${moving ? 'Close' : 'Reschedule'}</button><button type="button" class="btn btn-ghost btn-sm" data-cancel="${b.id}">Cancel it</button>` : ''}</div>
        ${moving ? `<div style="margin-top:16px"><div data-sched></div><form data-any="${b.id}" style="margin-top:14px"><b>Or any other time</b><div class="pt-row" style="margin-top:8px">${inp('date', '', 'type="date" style="width:auto" required')}${inp('time', '', 'type="time" style="width:auto" required')}<button class="btn btn-ghost btn-sm">Move it here</button></div></form></div>` : ''}</div>`;
    }).join('');
  }
  function hoursHtml() {
    const h = st.hours;
    return `<div class="pt-card"><h2>Hours you take ${esc(V().meeting)}s</h2><p class="muted small">Customers only see times inside these hours that are also free on your calendar.</p>
      ${[1, 2, 3, 4, 5, 6, 0].map((d) => { const rs = h.rules.map((r, i) => Object.assign({ i }, r)).filter((r) => r.weekday === d);
        return `<div class="pt-day"><label><input type="checkbox" data-day="${d}" ${rs.length ? 'checked' : ''}>${DAYS[d]}</label><div>${rs.length ? rs.map((r) => `<div class="pt-int"><select class="select" data-r="${r.i}" data-k="start_min" aria-label="${DAYS[d]} from">${timeOpts(r.start_min)}</select><span>to</span><select class="select" data-r="${r.i}" data-k="end_min" aria-label="${DAYS[d]} until">${timeOpts(r.end_min)}</select><button type="button" class="btn btn-link btn-sm" data-rm="${r.i}" aria-label="Remove these hours">&times;</button></div>`).join('') + `<button type="button" class="btn btn-link btn-sm" data-more="${d}">+ Add hours</button>` : '<span class="muted small" style="line-height:40px">Closed</span>'}</div></div>`; }).join('')}
      <div style="margin-top:16px">${field('Your time zone', `<select class="select" data-tz>${BL.tzOptions(h.timezone)}</select>`)}</div>
      <b>Days off</b><div class="pt-row" style="margin:8px 0">${inp('off', '', 'type="date" style="width:auto"')}<button type="button" class="btn btn-ghost btn-sm" data-off>Add a day off</button></div>
      ${h.overrides.map((o, i) => `<div class="pt-row">${esc(BL.fmtDateStr(o.date))}${o.unavailable ? '' : ' (special hours)'}<button type="button" class="btn btn-link btn-sm" data-unoff="${i}">Remove</button></div>`).join('')}
      <button type="button" class="btn btn-primary" style="margin-top:16px" data-save-hours>Save hours</button></div>`;
  }
  function calHtml() {
    const c = st.me.connections;
    return `<div class="pt-card"><h2>Your calendar</h2><p class="muted small">Connect it so nobody can book over something you already have, and so each ${esc(V().meeting)} shows up on it by itself. We use it only to see when you are busy and to add your bookings.</p>
      ${c.map((x) => `<div class="pt-row" style="justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--line)"><div><b>${x.provider === 'google' ? 'Google Calendar' : 'Outlook'}</b> <span class="muted small">${esc(x.account_email || '')}</span><div class="small" ${x.needs_reconnect ? 'style="color:var(--err)"' : ''}>${x.needs_reconnect ? 'Stopped working. Connect it again below.' : 'Connected'}</div>
        <label class="small" style="display:flex;gap:8px;align-items:center;margin-top:6px"><input type="checkbox" data-allday="${x.id}" ${x.busy_all_day ? 'checked' : ''}>All-day events block bookings too</label></div><button type="button" class="btn btn-link btn-sm" data-disc="${x.id}">Disconnect</button></div>`).join('')}
      <div class="pt-row" style="margin-top:14px">${st.me.providers.map((p) => `<a class="btn btn-ghost" href="/oauth/${esc(p.id)}/start?from=partner">Connect ${p.id === 'google' ? 'Google Calendar' : 'Outlook'}</a>`).join('') || '<span class="muted small">Calendar connections are not switched on here yet. Your hours still work.</span>'}</div></div>`;
  }
  function detailsHtml() {
    const v = V();
    return `<form class="pt-card" data-details><h2>What customers see</h2><p class="muted small">Your side of the page you share with ${esc(v.company.name)}.</p>
      ${field('Business name', inp('name', v.name, 'required'))}
      ${field('Address', inp('address', v.address, 'placeholder="Street, city, state, ZIP"'), `Where customers come for their ${v.meeting}.`)}
      <div class="grid-2">${field('Mobile number', inp('phone', v.phone, 'type="tel"'), `Customers see it, and ${v.company.name} texts your reminders to it. Reply STOP to opt out.`)}${field('Website', inp('website', v.website))}</div>
      ${field('A line or two about you', `<textarea class="textarea" name="blurb" rows="3">${esc(v.blurb || '')}</textarea>`)}
      <div class="field"><label>Logo</label><div class="pt-row">${v.logo_url ? `<img src="${esc(v.logo_url)}" alt="Your logo" style="height:56px;max-width:180px;object-fit:contain">` : ''}<button type="button" class="btn btn-ghost btn-sm" data-logo>${v.logo_url ? 'Change logo' : 'Upload logo'}</button></div></div>
      ${field('Menus and packages', `<textarea class="textarea" name="menus" rows="4" placeholder="One per line">${esc(v.menus.join('\n'))}</textarea>`, 'One per line. You tap the ones they picked when you tell us how it went.')}
      <h2 style="margin-top:18px">How each ${esc(v.meeting)} runs</h2>
      <div class="grid-2">${field('How long', pick('duration_min', v.duration_min, [[30, '30 minutes'], [45, '45 minutes'], [60, '1 hour'], [90, '1.5 hours'], [120, '2 hours'], [180, '3 hours']]))}${field('Break after each', pick('buffer_after', v.buffer_after, [[0, 'None'], [15, '15 minutes'], [30, '30 minutes'], [60, '1 hour']]))}
      ${field('Notice you need', pick('min_notice_min', v.min_notice_min, [[720, '12 hours'], [1440, '1 day'], [2880, '2 days'], [4320, '3 days'], [7200, '5 days'], [10080, '1 week'], [20160, '2 weeks']]))}${field('Most in one day', pick('daily_limit', v.daily_limit, [[0, 'No limit'], [1, '1'], [2, '2'], [3, '3'], [4, '4'], [6, '6']]))}</div>
      <button class="btn btn-primary">Save details</button></form>`;
  }
  function setupHtml() {
    const v = V(), m = v.missing;
    const li = (ok, label, tab) => `<li class="${ok ? 'done-step' : ''}"><span class="dot">${ok ? '&#10003;' : ''}</span><button type="button" class="btn btn-link" style="padding:4px 0" data-tab="${tab}">${label}</button></li>`;
    return `<div class="pt-card"><h2>${v.live ? 'Your page is open' : v.active ? 'Set up once, then it runs itself' : `${esc(v.company.name)} has your page switched off`}</h2>
      <ul class="pt-steps">${li(!m.includes('hours'), 'Save the hours you take appointments', 'hours')}${li(st.me.connections.some((c) => !c.needs_reconnect), 'Connect your calendar (recommended)', 'cal')}${li(!m.includes('address'), 'Add your address, phone and logo', 'details')}</ul>
      <div class="pt-row"><button type="button" class="btn ${v.accepting ? 'btn-ghost' : 'btn-primary'}" data-accepting="${v.accepting ? '' : '1'}" ${m.length && !v.accepting ? 'disabled' : ''}>${v.accepting ? 'Pause bookings' : 'Start taking bookings'}</button>
      ${v.live ? `<a class="btn btn-ghost" href="${esc(v.page_url)}" target="_blank" rel="noopener">See my page</a>` : ''}</div>
      ${m.length && !v.accepting ? '<p class="muted small" style="margin:10px 0 0">Finish your hours and address to switch it on.</p>' : ''}</div>`;
  }

  function paint() {
    const v = V();
    const tabs = [['list', 'Appointments'], ['hours', 'Hours'], ['cal', 'Calendar'], ['details', 'Details'], ['setup', v.live ? 'My page' : 'Get started']];
    if (!v.live) tabs.unshift(tabs.pop());
    app.innerHTML = `<div class="pt"><div class="pt-head">${BL.cobrand(v.company, v)}<div class="pt-row">${st.me.vendors.length > 1 ? `<select class="select" data-vendor style="width:auto">${st.me.vendors.map((x) => `<option value="${x.id}" ${x.id === v.id ? 'selected' : ''}>${esc(x.company.name)}: ${esc(x.name)}</option>`).join('')}</select>` : ''}<button type="button" class="btn btn-link btn-sm" data-logout>Log out</button></div></div>
      <div class="pt-tabs" role="tablist">${tabs.map(([k, l]) => `<button type="button" role="tab" aria-selected="${st.tab === k}" data-tab="${k}" class="${st.tab === k ? 'on' : ''}">${esc(l)}</button>`).join('')}</div>${noteHtml()}
      ${st.tab === 'list' ? listHtml() : st.tab === 'hours' ? hoursHtml() : st.tab === 'cal' ? calHtml() : st.tab === 'details' ? detailsHtml() : setupHtml()}</div>${BL.powered()}`;
    const root = $('[data-sched]');
    if (root) {
      const b = st.list.find((x) => x.id === st.moving);
      BL.Scheduler({ root, tz: tz(), maxDaysAhead: v.max_days_ahead, slotsUrl: `/api/partner/vendors/${v.id}/bookings/${b.id}/slots`, onSelect: (iso) => move(b, { start: iso }, `${BL.fmtDate(iso, tz())} at ${BL.fmtTime(iso, tz())}`) });
    }
  }
  async function move(b, body, label) {
    if (!confirm(`Move ${b.name || b.email} to ${label}? They get an email with the new time.`)) return;
    const url = `/api/partner/vendors/${V().id}/bookings/${b.id}/reschedule`;
    try { await api('POST', url, body); } catch (e) {
      if (!(e.details && e.details.overlap)) { say(e.message, true); return paint(); }
      if (!confirm(`${e.message} Move it there anyway?`)) return;
      try { await api('POST', url, Object.assign({ overlap_ok: true }, body)); } catch (e2) { say(e2.message, true); return paint(); }
    }
    st.moving = null; say('Moved. The customer has been told.'); loadList();
  }
  const go = (tab) => { st.tab = tab; st.note = null; st.moving = null; if (tab === 'list') loadList(); else paint(); };
  // After a save during setup, land on the checklist so the next step is right there.
  async function saved(msg) { await load(); say(msg); if (!V().live) st.tab = 'setup'; paint(); window.scrollTo(0, 0); }
  const guard = async (fn) => { try { await fn(); } catch (e) { say(e.message, true); paint(); window.scrollTo(0, 0); } };

  app.addEventListener('click', (e) => guard(async () => {
    const t = e.target.closest('button'); if (!t) return;
    const v = st.me && V(), d = t.dataset, h = st.hours;
    if (d.tab) return go(d.tab);
    if (d.scope) { st.scope = d.scope; st.moving = null; return loadList(); }
    if ('logout' in d) { await api('POST', '/api/admin/auth/logout', {}); st.me = null; return login(); }
    if (d.rm !== undefined) { h.rules.splice(Number(d.rm), 1); return paint(); }
    if (d.more !== undefined) { const wd = Number(d.more), last = Math.max(...h.rules.filter((r) => r.weekday === wd).map((r) => r.end_min)); const s = Math.min(1320, last + 60); h.rules.push({ weekday: wd, start_min: s, end_min: Math.min(1440, s + 120) }); return paint(); }
    if ('off' in d) { const x = $('input[name="off"]').value; if (x && !h.overrides.some((o) => o.date === x)) h.overrides.push({ date: x, unavailable: 1 }); h.overrides.sort((a, b) => (a.date < b.date ? -1 : 1)); return paint(); }
    if (d.unoff !== undefined) { h.overrides.splice(Number(d.unoff), 1); return paint(); }
    if ('saveHours' in d) { await api('PUT', '/api/partner/availability', h); return saved('Hours saved.'); }
    if (d.disc) { if (!confirm('Disconnect this calendar? Bookings will no longer see when you are busy on it.')) return; await adminCall('DELETE', `/calendars/${d.disc}`); return saved('Disconnected.'); }
    if ('accepting' in d) { await api('POST', `/api/partner/vendors/${v.id}/accepting`, { on: !!d.accepting }); await load(); say(d.accepting ? (V().live ? 'Your page is open. Customers can book you now.' : `Saved. ${v.company.name} has your page switched off for now.`) : 'Paused. Nobody new can book; what is already booked stays.'); return paint(); }
    if (d.move) { st.moving = st.moving === Number(d.move) ? null : Number(d.move); return paint(); }
    if (d.cancel) { const b = st.list.find((x) => x.id === Number(d.cancel)); const reason = prompt(`Cancel ${b.name || b.email}? They are told by email. Reason (optional):`); if (reason === null) return; await api('POST', `/api/partner/vendors/${v.id}/bookings/${b.id}/cancel`, { reason }); say('Cancelled. The customer has been told.'); return loadList(); }
    if ('logo' in d) return logo(v);
  }));
  // Calendars belong to the login, not to a company, so they share the dashboard's own calls.
  const adminCall = async (method, url, body) => { const r = await fetch(`/api/admin${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), credentials: 'same-origin' }); if (!r.ok) throw new Error(((await r.json().catch(() => ({}))).error) || 'That did not work.'); };
  function logo(v) {
    const input = document.createElement('input'); input.type = 'file'; input.accept = 'image/png,image/jpeg,image/gif,image/webp';
    input.onchange = () => guard(async () => {
      const f = input.files[0]; if (!f) return;
      if (f.size > 5 * 1024 * 1024) throw new Error('That image is too large. Keep it under 5MB.');
      const data = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(f); });
      const up = await api('POST', `/api/partner/vendors/${v.id}/uploads`, { data });
      await api('PATCH', `/api/partner/vendors/${v.id}`, Object.assign(readDetails(), { logo_url: up.url }));
      await load(); say('Logo saved.'); paint();
    });
    input.click();
  }
  function readDetails() { const o = {}; $$('[data-details] [name]').forEach((x) => { o[x.name] = x.hasAttribute('data-num') ? Number(x.value) : x.name === 'menus' ? x.value.split('\n') : x.value; }); return o; }
  app.addEventListener('change', (e) => guard(async () => {
    const t = e.target, d = t.dataset, h = st.hours;
    if (d.day !== undefined) { const wd = Number(d.day); h.rules = h.rules.filter((r) => r.weekday !== wd); if (t.checked) h.rules.push({ weekday: wd, start_min: 600, end_min: 1020 }); return paint(); }
    if (d.r !== undefined) h.rules[Number(d.r)][d.k] = Number(t.value);
    if ('tz' in d) h.timezone = t.value;
    if ('vendor' in d) { st.vid = Number(t.value); st.tab = null; st.note = null; st.tab = V().live ? 'list' : 'setup'; if (st.tab === 'list') return loadList(); return paint(); }
    if (d.allday) { await adminCall('PATCH', `/calendars/${d.allday}`, { busy_all_day: t.checked }); await load(); }
  }));
  app.addEventListener('submit', (e) => {
    e.preventDefault(); const f = e.target;
    const val = (k) => f.querySelector(`[name="${k}"]`).value;
    if (f.hasAttribute('data-login')) return api('POST', '/api/admin/auth/login', { email: val('email'), password: val('password') }).then(start, (err) => login(err.message));
    if (f.dataset.accept) return api('POST', '/api/partner/accept', { token: f.dataset.accept, password: val('password') }).then(() => { history.replaceState(null, '', '/partner'); return start(); }, (err) => { $('[data-err]').innerHTML = `<div class="form-error" role="alert">${esc(err.message)}</div>`; });
    if (f.hasAttribute('data-details')) return guard(async () => { await api('PATCH', `/api/partner/vendors/${V().id}`, readDetails()); await saved('Details saved.'); });
    if (f.dataset.any) { const b = st.list.find((x) => x.id === Number(f.dataset.any)); return move(b, { date: val('date'), time: val('time') }, `${BL.fmtDateStr(val('date'))} at ${val('time')}`); }
  });

  async function start() {
    let ok;
    try { ok = await load(); } catch (e) { return login(e.status === 401 ? null : e.message); }
    if (!ok) {
      if (st.me.dashboard) return door('<div class="step-head"><h2>This login has no vendor page</h2><p>It belongs to a company\'s team. Open the dashboard instead.</p></div><a class="btn btn-primary" href="/app">Open the dashboard</a> <button type="button" class="btn btn-link" data-logout>Log out</button>');
      return door('<div class="step-head"><h2>Nothing here yet</h2><p>This login is not connected to a vendor page. Ask the company that invited you to send the link again.</p></div><button type="button" class="btn btn-ghost" data-logout>Log out</button>');
    }
    if (params.get('connected')) { say('Calendar connected.'); st.tab = V().live ? 'cal' : 'setup'; }
    if (params.get('error')) { say(params.get('error'), true); st.tab = 'cal'; }
    if (params.size) history.replaceState(null, '', '/partner');
    if (st.tab === 'list') loadList(); else paint();
  }
  if (params.get('invite')) invite(params.get('invite')); else start();
})();
