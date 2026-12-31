/* Admin views: auth, dashboard, leads, bookings, quotes */
(function () {
  'use strict';
  const { esc, api, $, $$ } = A;
  const STATUSES = ['partial', 'new', 'booked', 'quoted', 'contract_requested', 'callback_requested', 'contacted', 'won', 'lost'];

  // ---------- Auth ----------
  // On a company's own domain this is that company's login: no sign-up, and its name on the page.
  const company = () => (window.__BL__ || {}).companyDomain || null;
  const signupOpen = () => (window.__BL__ || {}).allowSignup !== false;
  const authShell = (title, sub, inner) => `<div class="auth"><div class="panel"><div class="logo-mark" style="margin:0;width:44px;height:44px;border-radius:12px"></div>
    <h1>${title}</h1><p class="muted" style="margin-top:0">${sub}</p>${inner}</div></div>`;
  function authView(mode) {
    const signup = mode === 'signup';
    return {
      public: true, title: signup ? 'Sign up' : 'Log in',
      render() {
        if (signup && !signupOpen()) return authShell('Sign ups are closed', 'Ask your company admin for an invite.', '<a class="btn btn-ghost" href="#/login">Log in</a>');
        return authShell(signup ? 'Create your company account' : 'Welcome back',
          signup ? 'Set up booking pages for your business in about a minute.' : (company() ? `Log in to the ${esc(company().name)} dashboard.` : 'Log in to your dashboard.'),
          `<div id="auth-err"></div>
        <form id="auth-form" novalidate>
          ${signup ? A.field('Company name', '<input class="input" name="business_name" autocomplete="organization" required>') + A.field('Your name', '<input class="input" name="name" autocomplete="name" required>') : ''}
          ${A.field(signup ? 'Work email' : 'Email', '<input class="input" name="email" type="email" autocomplete="email" required>')}
          ${A.field('Password', `<input class="input" name="password" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" required>`, signup ? 'At least 8 characters.' : '')}
          ${signup ? `<div class="hp" aria-hidden="true"><label>Leave this empty<input name="website" tabindex="-1" autocomplete="off"></label></div>
          <div class="field"><label class="check-line"><input type="checkbox" name="accept_terms" value="true"><span>I agree to the <a href="/terms" target="_blank" rel="noopener">terms of service</a> and <a href="/privacy" target="_blank" rel="noopener">privacy policy</a>.</span></label></div>` : ''}
          <button class="btn btn-primary btn-lg btn-block" type="submit">${signup ? 'Create account' : 'Log in'}</button>
        </form>
        <p class="small muted" style="text-align:center;margin-top:18px">${signup ? 'Already have an account? <a href="#/login">Log in</a>' : `<a href="#/forgot">Forgot your password?</a>${signupOpen() ? '<br>New here? <a href="#/signup">Create a company account</a>' : ''}`}</p>`);
      },
      mount(root) {
        const form = $('#auth-form', root);
        if (!form) return;
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const body = Object.fromEntries(new FormData(e.target));
          if (signup) { try { body.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (x) { /* ignore */ } }
          const btn = $('button[type=submit]', root); btn.disabled = true;
          try {
            await api('POST', `/auth/${mode}`, body);
            A.me = await api('GET', '/auth/me');
            location.hash = signup ? '#/share?welcome=1' : '#/';
          } catch (err) {
            $('#auth-err', root).innerHTML = `<div class="form-error">${esc(err.message)}</div>`;
            A.showErrors(root, err.details); btn.disabled = false;
          }
        });
      },
    };
  }

  A.route('/forgot', {
    public: true, title: 'Reset password',
    render: () => authShell('Reset your password', 'Enter your email and we will send you a link.', `<div id="auth-err"></div>
      <form id="forgot-form" novalidate>${A.field('Email', '<input class="input" name="email" type="email" autocomplete="email" required>')}
      <button class="btn btn-primary btn-lg btn-block" type="submit">Send reset link</button></form>
      <p class="small muted" style="text-align:center;margin-top:18px"><a href="#/login">Back to log in</a></p>`),
    mount(root) {
      $('#forgot-form', root).addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api('POST', '/auth/forgot', Object.fromEntries(new FormData(e.target)));
          $('.panel', root).innerHTML = '<h1>Check your email</h1><p class="muted">If that address has an account, a reset link is on its way. It works for 1 hour.</p><a class="btn btn-ghost" href="#/login">Back to log in</a>';
        } catch (err) { $('#auth-err', root).innerHTML = `<div class="form-error">${esc(err.message)}</div>`; A.showErrors(root, err.details); }
      });
    },
  });
  A.route('/reset/:token', {
    public: true, title: 'Choose a new password',
    render: () => authShell('Choose a new password', 'You will log in with it from now on.', `<div id="auth-err"></div>
      <form id="reset-form" novalidate>${A.field('New password', '<input class="input" name="password" type="password" autocomplete="new-password" required>', 'At least 8 characters.')}
      <button class="btn btn-primary btn-lg btn-block" type="submit">Save password</button></form>`),
    mount(root, p) {
      $('#reset-form', root).addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api('POST', '/auth/reset', { token: p.token, password: new FormData(e.target).get('password') });
          A.me = null;
          $('.panel', root).innerHTML = '<h1>Password saved</h1><p class="muted">You can log in with it now.</p><a class="btn btn-primary" href="#/login">Log in</a>';
        } catch (err) { $('#auth-err', root).innerHTML = `<div class="form-error">${esc(err.message)}</div>`; A.showErrors(root, err.details); }
      });
    },
  });
  A.route('/verify/:token', {
    public: true, title: 'Confirm your email',
    async render(p) {
      try { await api('POST', '/auth/verify', { token: p.token }); } catch (e) {
        return authShell('That link did not work', `${esc(e.message)}. Log in to get a new one.`, '<a class="btn btn-ghost" href="#/login">Log in</a>');
      }
      try { A.me = await api('GET', '/auth/me'); } catch (e) { A.me = null; }
      return authShell('You are live!', 'Your email is confirmed and your booking pages are open.', `<a class="btn btn-primary btn-lg btn-block" href="${A.me ? '#/share?welcome=1' : '#/login'}">${A.me ? 'Finish setting up' : 'Log in'}</a>`);
    },
  });
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-resend-verify]');
    if (!btn) return;
    btn.disabled = true;
    try { await api('POST', '/auth/resend-verification', {}); A.toast('Sent. Check your inbox and junk folder.'); } catch (err) { A.toast(err.message, true); btn.disabled = false; }
  });
  A.route('/accept/:token', {
    public: true, title: 'Join team',
    async render(p) {
      let inv;
      try { inv = await api('GET', `/auth/invite/${encodeURIComponent(p.token)}`); } catch (e) { return `<div class="auth"><div class="panel"><h1>Invite not valid</h1><p class="muted">${esc(e.message)}. Ask for a new invite.</p><a class="btn btn-ghost" href="#/login">Log in</a></div></div>`; }
      return `<div class="auth"><div class="panel"><div class="logo-mark" style="margin:0;width:44px;height:44px;border-radius:12px"></div>
        <h1>Join ${esc(inv.business)}</h1><p class="muted" style="margin-top:0">${esc(inv.email)} · ${esc(A.label(inv.role))}</p><div id="auth-err"></div>
        <form id="accept-form" novalidate>${inv.needs_password ? A.field('Your name', `<input class="input" name="name" value="${esc(inv.name || '')}" autocomplete="name">`) + A.field('Create a password', '<input class="input" name="password" type="password" autocomplete="new-password">') : A.field('Your existing password', '<input class="input" name="password" type="password" autocomplete="current-password">')}
        <button class="btn btn-primary btn-lg btn-block" type="submit">Accept invite</button></form></div></div>`;
    },
    mount(root, p) {
      const f = $('#accept-form', root); if (!f) return;
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('POST', '/auth/accept', Object.assign({ token: p.token }, Object.fromEntries(new FormData(f)))); A.me = await api('GET', '/auth/me'); location.hash = '#/availability'; }
        catch (err) { $('#auth-err', root).innerHTML = `<div class="form-error">${esc(err.message)}</div>`; A.showErrors(root, err.details); }
      });
    },
  });
  A.route('/login', authView('login'));
  A.route('/signup', authView('signup'));

  A.route('/account', {
    title: 'Account',
    render: () => `<div class="topbar"><div><h1>Your account</h1><div class="sub">${esc(A.me.user.email)}</div></div></div>
      <div class="cols-even"><form class="panel" id="me-form"><h2>Profile</h2><p class="desc">Your timezone controls how your working hours are read.</p>
        ${A.field('Name', A.input('name', A.me.user.name))}${A.field('Phone', A.input('phone', A.me.user.phone))}${A.field('Timezone', A.tzSelect('timezone', A.me.user.timezone))}
        <button class="btn btn-primary">Save profile</button></form>
      ${A.me.acting_as ? `<div class="panel"><h2>Password, phones and deletion</h2><p class="desc">Only ${esc(A.me.user.name)} can change these, so they are hidden while you are logged in as them.</p></div>` : `<form class="panel" id="pw-form"><h2>Change password</h2><p class="desc">Use at least 8 characters.</p>
        ${A.field('Current password', '<input class="input" type="password" name="current_password" data-bind="current_password" autocomplete="current-password">')}
        ${A.field('New password', '<input class="input" type="password" name="new_password" data-bind="new_password" autocomplete="new-password">')}
        <button class="btn btn-primary">Update password</button></form>`}</div>
      <div class="panel" id="access-panel" style="margin-top:16px"><h2>Admins who logged in as you</h2><div class="empty-state"><span class="spinner"></span></div></div>
      ${A.me.acting_as ? '' : `<div class="panel" id="push-panel" style="margin-top:16px"><h2>Phone notifications</h2><div class="empty-state"><span class="spinner"></span></div></div>
      <div class="panel" id="delete-panel" style="margin-top:16px"><h2>Delete your account</h2><div class="empty-state"><span class="spinner"></span></div></div>`}`,
    mount(root) {
      $('#me-form', root).addEventListener('submit', async (e) => { e.preventDefault(); await A.guard(() => api('PATCH', '/me', A.collect(e.target)), 'Saved'); A.me = await api('GET', '/auth/me'); });
      renderAccess($('#access-panel', root));
      if (A.me.acting_as) return;
      $('#pw-form', root).addEventListener('submit', async (e) => { e.preventDefault(); try { await api('PATCH', '/me', A.collect(e.target)); A.toast('Password updated'); e.target.reset(); } catch (err) { A.toast(err.message, true); A.showErrors(e.target, err.details); } });
      renderPush($('#push-panel', root));
      renderDelete($('#delete-panel', root));
    },
  });

  // Admins can log in as you; this is where you see that they did, and what they changed.
  async function renderAccess(host) {
    let rows;
    try { rows = await api('GET', '/account/access-log'); } catch (e) { host.innerHTML = `<h2>Admins who logged in as you</h2><p class="desc">${esc(e.message)}</p>`; return; }
    const what = (r) => (r.action === 'login' ? 'Logged in as you' : r.action === 'logout' ? 'Went back to their own account' : r.action === 'calendar' ? r.detail : `Changed something: ${r.detail}`);
    host.innerHTML = `<h2>Admins who logged in as you</h2>
      ${rows.length ? `<div class="table-wrap"><table class="t"><tbody>${rows.map((r) => `<tr><td class="small" style="white-space:nowrap">${esc(A.dt(r.created_at))}</td><td><b>${esc(r.actor || 'An admin')}</b>${r.business ? ` <span class="small muted">${esc(r.business)}</span>` : ''}</td><td class="small">${esc(what(r))}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="desc" style="margin:0">Nobody has. Admins of your company can log in as you to help set things up, and it would show here.</p>'}`;
  }

  // Which phones get notifications, and what about. Phones sign themselves up from inside the app.
  const PUSH_KINDS = [['bookings', 'My calls', 'Booked, moved, cancelled, or passed to me'], ['leads', 'Contract requests', 'When I am on the contract-request alert list'], ['replies', 'Customer texts', 'When I am on the text-replies alert list'], ['reminders', 'Starting soon', '15 minutes before each of my calls'], ['outcomes', 'How did it go?', 'After each of my calls, to mark whether they booked']];
  async function renderPush(host) {
    let d;
    try { d = await api('GET', '/push'); } catch (e) { host.innerHTML = `<h2>Phone notifications</h2><p class="desc">${esc(e.message)}</p>`; return; }
    const inApp = !!(window.AvailvoApp && window.AvailvoApp.native);
    host.innerHTML = `<h2>Phone notifications</h2>
      <p class="desc">${window.AvailvoApp && window.AvailvoApp.trial ? '<b>This is a trial build, so notifications are off in it.</b> The store version has them. ' : ''}${d.devices.length ? 'These phones get a notification for the things switched on below.' : inApp ? 'Allow notifications when your phone asks, and this phone will show up here.' : 'Get the <b>Availvo</b> app for iPhone or Android, log in, and allow notifications. Your phone will show up here.'}</p>
      <div class="stack">${PUSH_KINDS.map(([k, label, help]) => `<label class="row" style="gap:10px;align-items:flex-start"><input type="checkbox" data-pref="${k}" ${d.prefs[k] ? 'checked' : ''} style="margin-top:3px"><span><b>${esc(label)}</b><br><span class="small muted">${esc(help)}</span></span></label>`).join('')}</div>
      ${d.devices.length ? `<h3 style="font-size:14px;margin:16px 0 6px">Your phones</h3><ul class="small" style="margin:0;padding-left:0;list-style:none">${d.devices.map((x) => `<li class="row between" style="padding:6px 0;border-top:1px solid var(--line)"><span>${x.platform === 'ios' ? 'iPhone' : 'Android'}${x.device_name ? ` · ${esc(x.device_name)}` : ''}<span class="muted"> · last seen ${esc(A.dt(x.last_seen_at.replace(' ', 'T') + 'Z'))}</span>${x.last_error ? `<br><span style="color:#b7791f">${esc(x.last_error)}</span>` : ''}</span><button type="button" class="btn btn-link btn-sm" data-unpush="${x.id}">Remove</button></li>`).join('')}</ul>
        <button type="button" class="btn btn-ghost btn-sm" data-pushtest style="margin-top:10px">Send a test notification</button>` : ''}
      ${inApp && !window.AvailvoApp.trial && !d.devices.length ? '<button type="button" class="btn btn-primary btn-sm" data-pushenable style="margin-top:12px">Turn on notifications</button>' : ''}`;
    host.onchange = async (e) => {
      const c = e.target.closest('[data-pref]');
      if (c) await A.guard(() => api('PATCH', '/push/prefs', { [c.dataset.pref]: c.checked }), 'Saved');
    };
    host.onclick = async (e) => {
      const rm = e.target.closest('[data-unpush]');
      if (rm) { await A.guard(() => api('POST', '/push/devices/remove', { id: Number(rm.dataset.unpush) }), 'Removed'); return renderPush(host); }
      if (e.target.closest('[data-pushtest]')) { await A.guard(() => api('POST', '/push/test', {}), 'Sent. Check your phone.'); return; }
      if (e.target.closest('[data-pushenable]')) { await window.AvailvoApp.enablePush(true); setTimeout(() => renderPush(host), 1500); }
    };
  }

  async function renderDelete(host) {
    let plan;
    try { plan = await api('GET', '/account/delete-plan'); } catch (e) { host.innerHTML = `<h2>Delete your account</h2><p class="desc">${esc(e.message)}</p>`; return; }
    if (plan.blocked) { host.innerHTML = `<h2>Delete your account</h2><p class="desc">${esc(plan.blocked)}</p>`; return; }
    const gone = plan.companies_deleted, kept = plan.companies_kept;
    host.innerHTML = `<h2>Delete your account</h2>
      <p class="desc">This permanently deletes your login and cannot be undone. Connected calendars are disconnected.</p>
      ${gone.length ? `<div class="panel warn-box" style="padding:10px 12px;margin-bottom:12px"><div class="small"><b>You are the only owner of ${gone.map((b) => esc(b.name)).join(', ')}.</b> ${gone.length === 1 ? 'It' : 'They'} will be deleted too, with every booking page, booking (${gone.reduce((a, b) => a + b.bookings, 0)}), lead (${gone.reduce((a, b) => a + b.leads, 0)}), form and setting${gone.some((b) => b.other_people) ? ', and the teammates on it lose access' : ''}. To keep a company, make someone else an owner on People first.</div></div>` : ''}
      ${kept.length ? `<p class="small muted">You will be removed from ${kept.map((b) => esc(b.name)).join(', ')}, which stay${kept.length === 1 ? 's' : ''} as they are.</p>` : ''}
      <form id="del-form" novalidate>
        ${A.field('Your password', '<input class="input" type="password" name="password" autocomplete="current-password">')}
        ${A.field('Type DELETE to confirm', '<input class="input" name="confirm" autocomplete="off" autocapitalize="characters">')}
        <button class="btn btn-danger">Delete my account</button></form>`;
    $('#del-form', host).addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(new FormData(e.target));
      if (!confirm('Delete your account for good? This cannot be undone.')) return;
      try {
        await api('POST', '/account/delete', body);
        if (window.AvailvoApp && window.AvailvoApp.native) { try { await window.AvailvoApp.forgetDevice(); } catch (x) { /* already gone with the account */ } }
        A.me = null;
        document.getElementById('app').innerHTML = `<div class="auth-wrap"><div class="card" style="max-width:420px;margin:60px auto;padding:28px;text-align:center"><h1 style="font-size:22px">Your account is deleted</h1><p class="muted">We sent a confirmation to ${esc(plan.email)}.</p><a class="btn btn-primary" href="#/login" onclick="location.reload()">Done</a></div></div>`;
      } catch (err) { A.toast(err.message, true); A.showErrors(e.target, err.details); }
    });
  }

  // ---------- Dashboard ----------
  // Which page on the site the form was on when people started it.
  function pagesHtml(d) {
    const rows = (d.pages || []).filter((r) => r.page);
    if (!rows.length) return '<div class="empty-state"><h3>No page data yet</h3><p>Once the booking form is embedded on your site, each lead records the page it started on.</p></div>';
    const max = Math.max(...rows.map((r) => r.leads));
    const short = (u) => { try { const x = new URL(u); return (x.pathname === '/' ? x.hostname : x.pathname) + (x.search || ''); } catch (e) { return u; } };
    return `<div class="funnel">${rows.map((r) => `<div class="funnel-row">
      <span class="lbl" title="${esc(r.page)}"><a href="${esc(r.page)}" target="_blank" rel="noopener">${esc(r.title || short(r.page))}</a></span>
      <span class="bar"><span style="width:${max ? (r.leads / max) * 100 : 0}%"></span></span>
      <span class="n">${r.leads}<span class="drop" style="color:var(--ok)">${r.done} booked</span></span></div>`).join('')}</div>`;
  }

  function funnelHtml(d) {
    const groups = [];
    const quoteRows = d.funnelRows.filter((r) => r.source === 'quote');
    if (quoteRows.length) groups.push({ name: 'Quote builder', steps: ['Event details', 'Services', 'Contact', 'Review'], rows: quoteRows });
    for (const et of d.eventTypes) {
      const rows = d.funnelRows.filter((r) => r.source === 'booking' && r.event_type_id === et.id);
      if (rows.length) groups.push({ name: et.name, steps: et.steps, rows });
    }
    if (!groups.length) return '<div class="empty-state"><h3>No form activity yet</h3><p>Share your booking page to start seeing where people drop off.</p></div>';
    return groups.map((g) => {
      const total = g.rows.reduce((a, r) => a + r.c, 0);
      const done = g.rows.filter((r) => r.status !== 'partial').reduce((a, r) => a + r.c, 0);
      let prev = total;
      const rows = g.steps.map((label, i) => {
        const reached = g.rows.filter((r) => r.max_step_index >= i || r.status !== 'partial').reduce((a, r) => a + r.c, 0);
        const drop = prev - reached; prev = reached;
        return `<div class="funnel-row"><span class="lbl" title="${esc(label)}">${i + 1}. ${esc(label)}</span><span class="bar"><span style="width:${total ? (reached / total) * 100 : 0}%"></span></span><span class="n">${reached}${drop > 0 && i > 0 ? `<span class="drop">−${drop}</span>` : ''}</span></div>`;
      }).join('');
      return `<div style="margin-bottom:18px"><div class="row between" style="margin-bottom:8px"><b>${esc(g.name)}</b><span class="small muted">${done} of ${total} finished (${total ? Math.round((done / total) * 100) : 0}%)</span></div><div class="funnel">${rows}
        <div class="funnel-row"><span class="lbl">Completed</span><span class="bar"><span style="width:${total ? (done / total) * 100 : 0}%;background:var(--ok)"></span></span><span class="n">${done}</span></div></div></div>`;
    }).join('');
  }

  function sparkline(series, days) {
    if (!series.length) return '';
    const map = Object.fromEntries(series.map((s) => [s.d, s]));
    const pts = [];
    for (let i = days - 1; i >= 0; i--) { const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10); pts.push({ d, leads: (map[d] || {}).leads || 0, completed: (map[d] || {}).completed || 0 }); }
    const max = Math.max(1, ...pts.map((p) => p.leads));
    const w = 600, h = 120, bw = w / pts.length;
    const bars = pts.map((p, i) => `<rect x="${i * bw + 1}" y="${h - (p.leads / max) * (h - 10)}" width="${Math.max(1, bw - 2)}" height="${(p.leads / max) * (h - 10)}" rx="2" fill="rgba(91,61,245,.22)"><title>${p.d}: ${p.leads} started, ${p.completed} finished</title></rect>
      <rect x="${i * bw + 1}" y="${h - (p.completed / max) * (h - 10)}" width="${Math.max(1, bw - 2)}" height="${(p.completed / max) * (h - 10)}" rx="2" fill="#5b3df5"></rect>`).join('');
    return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Leads per day">${bars}</svg><div class="row small muted" style="gap:14px;margin-top:6px"><span><b style="color:#5b3df5">■</b> Finished</span><span><b style="color:rgba(91,61,245,.3)">■</b> Started</span></div>`;
  }

  A.route('/', {
    title: 'Dashboard',
    async render(p, q) {
      const days = Number(q.days) || 30;
      const d = await api('GET', `/dashboard?days=${days}`);
      const L = d.leads, Q = d.quotes;
      const conv = L.total ? Math.round((L.completed / L.total) * 100) : 0;
      return `<div class="topbar"><div><h1>Hi ${esc(A.me.user.name.split(' ')[0])}</h1><div class="sub">Here's how ${esc(A.me.business.name)} is doing.</div></div>
        <div class="tools"><div class="seg">${[7, 30, 90].map((n) => `<button data-days="${n}" class="${n === days ? 'on' : ''}">${n}d</button>`).join('')}</div></div></div>
        <div class="stats">
          <div class="stat"><div class="k">Leads started</div><div class="v">${L.total || 0}</div><div class="s">${conv}% finished</div></div>
          <div class="stat"><div class="k">Partial leads to follow up</div><div class="v" style="color:#b7791f">${L.recoverable || 0}</div><div class="s"><a href="#/leads?status=partial&hide_anonymous=1">View partial leads →</a></div></div>
          <div class="stat"><div class="k">Upcoming calls</div><div class="v">${d.bookings.upcoming || 0}</div><div class="s">${d.bookings.created || 0} booked in ${days}d</div></div>
          <div class="stat"><div class="k">Contract requests</div><div class="v">${Q.contracts || 0}</div><div class="s">${A.money(Q.contract_value || 0)} requested · ${Q.callbacks || 0} callbacks</div></div>
        </div>
        <div class="cols-2">
          <div class="stack">
            <div class="panel"><div class="panel-head"><div><h2>Where people drop off</h2><p class="desc" style="margin:0">How far visitors get in each form. Every step they finish is saved as a lead.</p></div></div>${funnelHtml(d)}</div>
            <div class="panel"><div class="panel-head"><div><h2>Which pages bring bookings</h2><p class="desc" style="margin:0">Where each lead started, for forms embedded on your website.</p></div></div>${pagesHtml(d)}</div>
            <div class="panel"><h2>Leads per day</h2>${sparkline(d.series, days) || '<p class="muted">No leads yet.</p>'}</div>
          </div>
          <div class="stack">
            <div class="panel"><div class="panel-head"><h2>Next calls</h2><a href="#/bookings" class="small">All bookings →</a></div>
              ${d.upcoming.length ? `<div class="stack" style="gap:10px">${d.upcoming.map((b) => `<div class="row between"><div><b>${esc(b.name || b.email)}</b><div class="small muted">${esc(b.event_name || '')} · ${esc(b.host || '')}</div></div><div class="small" style="text-align:right;font-weight:600">${esc(A.dt(b.start_utc, { weekday: 'short' }))}</div></div>`).join('')}</div>` : '<p class="muted">No upcoming calls.</p>'}</div>
            <div class="panel"><div class="panel-head"><h2>Quote pipeline</h2><a href="#/quotes" class="small">All quotes →</a></div>
              <dl class="kv"><dt>Quotes built</dt><dd>${Q.built || 0}</dd><dt>Submitted value</dt><dd>${A.money(Q.pipeline || 0)}</dd><dt>Contract requests</dt><dd>${Q.contracts || 0}</dd></dl></div>
            <div class="panel"><h2>Recent activity</h2>${d.activity.length ? `<ul class="timeline" style="margin-top:12px">${d.activity.map((a) => `<li>${a.lead_id ? `<a href="#/leads/${a.lead_id}"><b>${esc(A.name(a))}</b></a> ` : ''}${esc(a.message)}<time>${esc(A.ago(a.created_at))}</time></li>`).join('')}</ul>` : '<p class="muted">Nothing yet.</p>'}</div>
          </div>
        </div>`;
    },
    mount(root) { root.addEventListener('click', (e) => { const b = e.target.closest('[data-days]'); if (b) A.go(`#/?days=${b.dataset.days}`); }); },
  });

  // ---------- Leads ----------
  const stepDots = (l) => { const total = l.step_total || 0; if (!total) return ''; const reached = l.status === 'partial' ? l.max_step_index + 1 : total; return `<span class="progress-mini" title="Reached step ${reached} of ${total}">${Array.from({ length: total }, (_, i) => `<i class="${i < reached ? 'on' : ''}"></i>`).join('')}</span>`; };

  // Tick boxes and a "Delete selected" button for a list. Admins only.
  const pick = {
    head: () => '<th style="width:34px"><input type="checkbox" data-pick-all aria-label="Select all"></th>',
    cell: (id) => `<td style="width:34px" data-pick-cell><input type="checkbox" data-pick="${id}" aria-label="Select"></td>`,
    bar: (what) => `<button type="button" class="btn btn-danger btn-sm" data-pick-delete hidden>Delete selected</button><span hidden data-pick-what>${what}</span>`,
    mount(root, path, warn, soft) {
      const btn = $('[data-pick-delete]', root);
      if (!btn) return;
      const chosen = () => [...root.querySelectorAll('[data-pick]:checked')].map((c) => Number(c.dataset.pick));
      const sync = () => { const n = chosen().length; btn.hidden = !n; btn.textContent = `Delete ${n} selected`; };
      root.addEventListener('change', (e) => {
        if (e.target.matches('[data-pick-all]')) root.querySelectorAll('[data-pick]').forEach((c) => { c.checked = e.target.checked; });
        if (e.target.matches('[data-pick], [data-pick-all]')) sync();
      });
      btn.addEventListener('click', async () => {
        const ids = chosen();
        const what = $('[data-pick-what]', root).textContent;
        if (!ids.length || !confirm(`Delete ${ids.length} ${what}${ids.length === 1 ? '' : 's'}${soft ? '' : ' for good'}? ${warn}`)) return;
        btn.disabled = true;
        try { const r = await A.guard(() => api('POST', path, { ids })); A.toast(`Deleted ${r.deleted} ${what}${r.deleted === 1 ? '' : 's'}`); A.render(); } catch { btn.disabled = false; }
      });
    },
  };
  const canDelete = () => ['owner', 'admin'].includes((A.me.business || {}).role);

  A.route('/leads', {
    title: 'Leads',
    async render(p, q) {
      const qs = new URLSearchParams(Object.assign({ hide_anonymous: '1' }, q));
      const d = await api('GET', `/leads?${qs}`);
      const opts = (vals, sel, all) => `<option value="">${all}</option>` + vals.map((v) => `<option value="${v}" ${v === sel ? 'selected' : ''}>${A.label(v)}</option>`).join('');
      return `<div class="topbar"><div><h1>Leads</h1><div class="sub">Everyone who started a form, including people who did not finish.</div></div>
        <div class="tools">${canDelete() ? pick.bar('lead') : ''}<a class="btn btn-ghost btn-sm" href="/api/admin/leads/export.csv">Export CSV</a></div></div>
        <div class="panel"><div class="panel-head"><form class="filters" id="lf">
          <input class="input" name="q" placeholder="Search name, email, phone" value="${esc(q.q || '')}">
          <select class="select" name="status">${opts(STATUSES, q.status, 'All statuses')}</select>
          <select class="select" name="source">${opts(['booking', 'quote', 'event'], q.source, 'All forms')}</select>
          <label class="toggle small"><input type="checkbox" name="hide_anonymous" ${qs.get('hide_anonymous') === '1' ? 'checked' : ''}><span class="sw"></span><span>Only with contact info</span></label>
        </form><span class="small muted">${d.total} lead${d.total === 1 ? '' : 's'}</span></div>
        ${d.rows.length ? `<div class="table-wrap"><table class="t"><thead><tr>${canDelete() ? pick.head() : ''}<th>Name</th><th>Status</th><th>Form</th><th>Progress</th><th>Value / call</th><th>Last active</th></tr></thead><tbody>
          ${d.rows.map((l) => `<tr class="click" data-lead="${l.id}">${canDelete() ? pick.cell(l.id) : ''}<td><b>${esc(A.name(l))}</b><div class="small muted">${esc([l.email, l.phone].filter(Boolean).join(' · '))}</div></td>
            <td>${A.pill(l.status)}</td><td class="small">${esc(l.source === 'quote' ? 'Quote builder' : l.source === 'event' ? (l.answers || {}).event || 'Event' : l.event_name || 'Booking')}</td><td>${stepDots(l)}</td>
            <td class="small">${l.quote_total ? `<b>${A.money(l.quote_total)}</b>` : ''}${l.booking_start ? `<div>${esc(A.dt(l.booking_start))}</div>` : ''}${!l.quote_total && !l.booking_start && l.answers.requested_time ? `<span class="muted">Wanted ${esc(l.answers.requested_time.split(' (')[0])}</span>` : ''}</td>
            <td class="small muted">${esc(A.ago(l.last_activity_at))}</td></tr>`).join('')}</tbody></table></div>
          <div class="row between" style="margin-top:14px">${d.page > 1 ? `<button class="btn btn-ghost btn-sm" data-page="${d.page - 1}">← Newer</button>` : '<span></span>'}${d.page * d.per < d.total ? `<button class="btn btn-ghost btn-sm" data-page="${d.page + 1}">Older →</button>` : ''}</div>`
          : '<div class="empty-state"><h3>No leads match</h3><p>Try clearing filters, or share your booking page to get your first lead.</p></div>'}</div>`;
    },
    mount(root, p, q) {
      const f = $('#lf', root);
      let t;
      const apply = () => { const fd = new FormData(f); const o = {}; for (const [k, v] of fd) if (v) o[k] = v === 'on' ? '1' : v; if (!fd.get('hide_anonymous')) o.hide_anonymous = '0'; A.go('#/leads?' + new URLSearchParams(o)); };
      f.addEventListener('change', apply);
      f.addEventListener('input', (e) => { if (e.target.name === 'q') { clearTimeout(t); t = setTimeout(apply, 450); } });
      f.addEventListener('submit', (e) => { e.preventDefault(); apply(); });
      root.addEventListener('click', (e) => {
        if (e.target.closest('[data-pick-cell]')) return;
        const r = e.target.closest('[data-lead]'); if (r) A.go(`#/leads/${r.dataset.lead}`);
        const pg = e.target.closest('[data-page]'); if (pg) A.go('#/leads?' + new URLSearchParams(Object.assign({}, q, { page: pg.dataset.page })));
      });
      pick.mount(root, '/leads/delete', 'Their quotes go too. Bookings stay; delete those on the Bookings screen.');
      const qEl = $('input[name=q]', root); if (q.q) { qEl.focus(); qEl.setSelectionRange(qEl.value.length, qEl.value.length); }
    },
  });

  function answersTable(answers) {
    const entries = Object.entries(answers || {}).filter(([, v]) => v !== null && v !== '' && !(Array.isArray(v) && !v.length));
    if (!entries.length) return '<p class="muted">No answers yet.</p>';
    return `<dl class="kv">${entries.map(([k, v]) => `<dt>${esc(A.label(k))}</dt><dd>${esc(Array.isArray(v) ? v.join(', ') : v)}</dd>`).join('')}</dl>`;
  }

  A.route('/leads/:id', {
    title: 'Lead',
    async render(p) {
      const d = await api('GET', `/leads/${p.id}`);
      const l = d.lead, cur = 'USD';
      const reached = l.status === 'partial' ? l.max_step_index + 1 : d.steps.length;
      const utm = Object.entries((l.meta && l.meta.utm) || {});
      return `<div class="topbar"><div><a href="#/leads" class="small">← Leads</a><h1 style="margin-top:6px">${esc(A.name(l))}</h1>
          <div class="sub">${A.pill(l.status)} · ${esc(l.source === 'quote' ? 'Quote builder' : l.source === 'event' ? (l.answers || {}).event || 'Event' : (d.event_type || {}).name || 'Booking')} · started ${esc(A.ago(l.created_at))}</div></div>
        <div class="tools">
          ${l.phone ? `<a class="btn btn-ghost btn-sm" href="tel:${esc(l.phone)}">Call</a><a class="btn btn-ghost btn-sm" href="sms:${esc(l.phone)}">Text</a>` : ''}
          ${l.email ? `<a class="btn btn-ghost btn-sm" href="mailto:${esc(l.email)}">Email</a>` : ''}
          <select class="select btn-sm" id="status" style="width:auto">${STATUSES.map((s) => `<option value="${s}" ${s === l.status ? 'selected' : ''}>${A.label(s)}</option>`).join('')}</select>
        </div></div>
      ${l.status === 'partial' ? `<div class="warn-box" style="margin-bottom:16px"><b>Did not finish.</b> They reached step ${reached} of ${d.steps.length || '?'}${d.steps[l.max_step_index] ? ` (“${esc(d.steps[l.max_step_index])}”)` : ''}. Everything they entered is below.
        ${l.email ? `<div class="row" style="margin-top:10px"><button class="btn btn-ghost btn-sm" data-recovery>Send “finish where you left off” email</button><button class="btn btn-link btn-sm" data-copy="${esc(d.resume_url)}">Copy resume link</button></div>` : ''}</div>` : ''}
      <div class="cols-2"><div class="stack">
        <div class="panel"><h2>Contact</h2><dl class="kv" style="margin-top:12px"><dt>Name</dt><dd>${esc([l.first_name, l.last_name].filter(Boolean).join(' ') || '-')}</dd><dt>Email</dt><dd>${esc(l.email || '-')}</dd><dt>Phone</dt><dd>${esc(l.phone || '-')}</dd><dt>SMS consent</dt><dd>${l.sms_consent ? 'Yes' : 'No'}</dd></dl></div>
        <div class="panel"><h2>Answers</h2><div style="margin-top:12px">${answersTable(l.answers)}</div></div>
        ${d.quotes.filter((q) => q.total > 0).map((q) => `<div class="panel"><div class="panel-head"><h2>Quote · ${A.money(q.total, cur)}</h2><div class="row">${A.pill(q.status)}<a class="btn btn-ghost btn-sm" href="/q/${esc(q.token)}" target="_blank">Open ↗</a></div></div>
          <table class="t"><tbody>${q.line_items.map((li) => `<tr><td style="padding-left:0"><b>${esc(li.name)}</b><div class="small muted">${esc([li.options.map((o) => o.name).join(', '), li.pricing_type !== 'flat' ? li.qty + ' ' + (li.unit_label || '') : '', li.addons.map((a) => a.name + (a.qty > 1 ? ' ×' + a.qty : '')).join(', ')].filter(Boolean).join(' · '))}</div></td><td class="num" style="padding-right:0">${A.money(li.amount)}</td></tr>`).join('')}
          ${q.discount ? `<tr><td style="padding-left:0">Discount</td><td class="num" style="padding-right:0">−${A.money(q.discount)}</td></tr>` : ''}${q.tax ? `<tr><td style="padding-left:0">Tax</td><td class="num" style="padding-right:0">${A.money(q.tax)}</td></tr>` : ''}
          <tr><td style="padding-left:0"><b>Total</b> <span class="small muted">(deposit ${A.money(q.deposit)})</span></td><td class="num" style="padding-right:0"><b>${A.money(q.total)}</b></td></tr></tbody></table>
          ${q.contract_request ? `<h3 style="font-size:15px;margin:16px 0 8px">Contract request</h3>${answersTable(Object.fromEntries(Object.entries(q.contract_request).filter(([k]) => k !== 'agreed_terms')))}` : ''}
          ${q.callback_request ? `<h3 style="font-size:15px;margin:16px 0 8px">Call back request</h3>${answersTable(q.callback_request)}` : ''}
          <div class="row" style="margin-top:14px"><label class="small muted">Quote status</label><select class="select btn-sm" data-quote-status="${q.id}" style="width:auto">${['draft', 'submitted', 'contract_requested', 'contract_sent', 'signed', 'declined'].map((s) => `<option value="${s}" ${s === q.status ? 'selected' : ''}>${A.label(s)}</option>`).join('')}</select>
            <button class="btn btn-ghost btn-sm" data-boothbook>Push to BoothBook</button>${q.sync_status ? A.pill(q.sync_status) : ''}</div></div>`).join('')}
        ${d.bookings.length ? `<div class="panel"><h2>Calls</h2><table class="t" style="margin-top:8px"><tbody>${d.bookings.map((b) => `<tr><td style="padding-left:0"><b>${esc(A.dt(b.start_utc, { weekday: 'short', year: 'numeric' }))}</b><div class="small muted">${esc(b.event_name || '')} with ${esc(b.host || '')}</div></td><td>${A.pill(b.status)}</td></tr>`).join('')}</tbody></table></div>` : ''}
      </div><div class="stack">
        <div class="panel"><h2>Notes</h2><textarea class="textarea" id="notes" placeholder="Private notes for your team" style="margin-top:10px">${esc(l.notes || '')}</textarea><button class="btn btn-ghost btn-sm" style="margin-top:8px" data-save-notes>Save notes</button></div>
        <div class="panel"><h2>Timeline</h2><ul class="timeline" style="margin-top:12px">${d.activity.map((a) => `<li>${esc(a.message)}<time>${esc(A.dt(a.created_at))}</time></li>`).join('') || '<li>No activity</li>'}</ul></div>
        <div class="panel"><h2>Source</h2><dl class="kv" style="margin-top:12px">${(l.meta && l.meta.page_url) ? `<dt>Page</dt><dd class="small"><a href="${esc(l.meta.page_url)}" target="_blank" rel="noopener">${esc(l.meta.page_title || l.meta.page_url)}</a></dd>` : ''}${utm.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}<dt>Referrer</dt><dd class="small">${esc((l.meta && l.meta.referrer) || 'Direct')}</dd><dt>Embedded</dt><dd>${l.meta && l.meta.embedded ? 'Yes' : 'No'}</dd></dl></div>
        ${['owner', 'admin'].includes(A.me.business.role) ? '<button class="btn btn-danger btn-sm" data-delete>Delete lead</button>' : ''}
      </div></div>`;
    },
    mount(root, p) {
      $('#status', root).addEventListener('change', async (e) => { await A.guard(() => api('PATCH', `/leads/${p.id}`, { status: e.target.value }), 'Status updated'); A.render(); });
      root.addEventListener('change', async (e) => { const qs = e.target.closest('[data-quote-status]'); if (qs) { await A.guard(() => api('PATCH', `/quotes/${qs.dataset.quoteStatus}`, { status: qs.value }), 'Quote updated'); A.render(); } });
      root.addEventListener('click', async (e) => {
        if (e.target.closest('[data-save-notes]')) await A.guard(() => api('PATCH', `/leads/${p.id}`, { notes: $('#notes', root).value }), 'Notes saved');
        if (e.target.closest('[data-recovery]')) { await A.guard(() => api('POST', `/leads/${p.id}/recovery`, {}), 'Email sent'); A.render(); }
        if (e.target.closest('[data-boothbook]')) { const r = await A.guard(() => api('POST', `/leads/${p.id}/boothbook`, {})); A.toast(r.ok ? `BoothBook accepted it (HTTP ${r.status})` : `BoothBook error: ${r.error || 'HTTP ' + r.status}`, !r.ok); A.render(); }
        if (e.target.closest('[data-delete]') && confirm('Delete this lead and its history?\n\nAny quote they built goes too, and a link they still have to one stops working.')) { await A.guard(() => api('DELETE', `/leads/${p.id}`), 'Deleted'); A.go('#/leads'); }
      });
    },
  });

  // ---------- Bookings ----------
  A.route('/bookings', {
    title: 'Bookings',
    async render(p, q) {
      const scope = q.scope || 'upcoming';
      const isAdminRole = ['owner', 'admin'].includes((A.me.business || {}).role);
      const filter = q.mine ? '&mine=1' : q.host ? `&host=${encodeURIComponent(q.host)}` : '';
      const [rows, team] = await Promise.all([
        api('GET', `/bookings?scope=${scope}${filter}`),
        isAdminRole ? api('GET', '/team').catch(() => []) : Promise.resolve([]),
      ]);
      const people = (team || []).filter((m) => m.status === 'active');
      const who = q.mine ? 'mine' : q.host || '';
      let lastDay = '';
      const action = (b) => {
        if (scope === 'upcoming' && b.status === 'confirmed') return `<button class="btn btn-ghost btn-sm" data-resched="${b.id}">Reschedule</button>${b.vendor_id ? '' : ` <button class="btn btn-ghost btn-sm" data-handoff="${b.id}">Pass on</button>`} <button class="btn btn-ghost btn-sm" data-cancel="${b.id}">Cancel</button>`;
        // How a vendor's appointment went is the vendor's to say, on their recap.
        if (scope === 'past' && b.vendor_id && b.status !== 'cancelled') return '<a class="btn btn-ghost btn-sm" href="#/vendors?tab=past">Vendor recap</a>';
        if (scope === 'past' && (b.status === 'confirmed' || b.status === 'no_show')) return A.bookingActions.outcomeControl(b);
        // Cancelled and deleted calls can go back on the calendar at a new day and time.
        if (b.status === 'cancelled' || b.status === 'deleted') return `${A.pill(b.status)} <button class="btn btn-ghost btn-sm" data-restore="${b.id}" title="Put this back on the calendar at a new day and time">Bring back</button>`;
        return A.pill(b.status);
      };
      const msgs = (b) => ` <button class="btn btn-ghost btn-sm" data-msgs="${b.id}" title="What was sent and what is scheduled for this booking">Messages</button>`;
      return `<div class="topbar"><div><h1>Bookings</h1><div class="sub">Calls booked through your pages. Click a booking to see its emails and texts: sent, scheduled and skipped.</div></div>
        <div class="tools"><button type="button" class="btn btn-primary btn-sm" data-new-booking>New booking</button>${isAdminRole && rows.length ? pick.bar('booking') : ''}<div class="seg">${['upcoming', 'past', 'cancelled', 'deleted'].map((s) => `<button data-scope="${s}" class="${s === scope ? 'on' : ''}">${A.label(s)}</button>`).join('')}</div>
        ${people.length ? `<select class="select" data-who style="width:auto"><option value="">Everyone</option><option value="mine" ${who === 'mine' ? 'selected' : ''}>Only mine</option>${people.map((m) => `<option value="${m.id}" ${String(who) === String(m.id) ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>`
    : `<label class="toggle small"><input type="checkbox" data-mine ${q.mine ? 'checked' : ''}><span class="sw"></span><span>Only mine</span></label>`}</div></div>
        <div class="panel">${rows.length ? `<div class="table-wrap"><table class="t stack">${isAdminRole ? `<thead><tr>${pick.head()}<th colspan="5" class="small muted" style="font-weight:normal">Select all on this tab</th></tr></thead>` : ''}<tbody>${rows.map((b) => {
          const day = A.dt(b.start_utc, { weekday: 'long', month: 'long', day: 'numeric', hour: undefined, minute: undefined });
          const head = day !== lastDay ? `<tr class="day"><th colspan="${isAdminRole ? 6 : 5}" style="background:#faf9f7">${esc(day)}</th></tr>` : ''; lastDay = day;
          return `${head}<tr class="click" data-open-booking="${b.id}">${isAdminRole ? pick.cell(b.id) : ''}<td style="width:120px"><b>${esc(A.dt(b.start_utc, { month: undefined, day: undefined }))}</b></td>
            <td><span class="pill" style="background:${esc(b.color || '#eee')}22;color:${esc(b.color || '#444')}">${esc(b.event_name || 'Call')}</span><div class="small muted" style="margin-top:4px">with ${b.host_user_id && isAdminRole ? `<a href="#/team-stats/${b.host_user_id}">${esc(b.host || '-')}</a>` : esc(b.host || '-')}${b.synced ? ' · on calendar' : ''}</div></td>
            <td><b>${b.lead_id ? `<a href="#/leads/${b.lead_id}">${esc(b.name || b.email)}</a>` : esc(b.name || b.email)}</b><div class="small muted">${esc([b.email, b.phone].filter(Boolean).join(' · '))}</div>${(b.guests || []).length ? `<div class="small muted">Guests: ${esc(b.guests.join(', '))}</div>` : ''}${(b.always_invited || []).length ? `<div class="small muted">Also invited: ${esc(b.always_invited.map((p) => p.name || p.email).join(', '))}</div>` : ''}</td>
            <td class="small">${esc(b.location || '')}${b.cancel_reason ? `<div class="muted">Reason: ${esc(b.cancel_reason)}</div>` : ''}${b.status === 'deleted' && b.deleted_at ? `<div class="muted">Deleted ${esc(A.dt(b.deleted_at))}${b.deleted_from && b.deleted_from !== 'confirmed' ? `, was ${esc(A.label(b.deleted_from).toLowerCase())}` : ''}</div>` : ''}</td>
            <td class="num" style="white-space:nowrap">${action(b)}${msgs(b)}</td></tr>`;
        }).join('')}</tbody></table></div>` : `<div class="empty-state"><h3>No ${scope} bookings</h3><p>${scope === 'upcoming' ? 'Share your booking page to fill your calendar.' : scope === 'deleted' ? 'Bookings you delete wait here, so you can bring one back at a new day and time.' : ''}</p></div>`}</div>`;
    },
    mount(root, p, q) {
      const filter = () => (q.mine ? '&mine=1' : q.host ? `&host=${q.host}` : '');
      root.addEventListener('click', (e) => {
        const s = e.target.closest('[data-scope]'); if (s) return A.go(`#/bookings?scope=${s.dataset.scope}${filter()}`);
        A.bookingActions.handle(e, () => A.render());
      });
      root.addEventListener('change', (e) => { A.bookingActions.handleChange(e, () => A.render()); });
      // Arrived from a "How did it go?" notification: ask straight away. The address loses the
      // question first, so closing it or coming back to this tab does not ask again.
      if (q.ask && /^\d+$/.test(q.ask)) {
        history.replaceState(null, '', `#/bookings?scope=past${filter()}`);
        A.bookingActions.askOutcome(Number(q.ask), () => A.render());
      }
      if ((q.scope || 'upcoming') === 'deleted') pick.mount(root, '/bookings/delete', 'They are removed completely and cannot be brought back.');
      else pick.mount(root, '/bookings/delete', 'The customer is not told. Any still on a calendar are taken off it. You can bring them back from the Deleted tab.', true);
      root.addEventListener('change', (e) => {
        const scope = q.scope || 'upcoming';
        if (e.target.matches('[data-mine]')) A.go(`#/bookings?scope=${scope}${e.target.checked ? '&mine=1' : ''}`);
        if (e.target.matches('[data-who]')) { const v = e.target.value; A.go(`#/bookings?scope=${scope}${v === 'mine' ? '&mine=1' : v ? `&host=${v}` : ''}`); }
      });
    },
  });

  // ---------- Quotes ----------
  A.route('/quotes', {
    title: 'Quotes',
    async render(p, q) {
      const rows = await api('GET', `/quotes${q.status ? '?status=' + q.status : ''}`);
      const statuses = ['draft', 'submitted', 'contract_requested', 'contract_sent', 'signed', 'declined'];
      const total = rows.reduce((a, r) => a + (r.status !== 'draft' && r.status !== 'declined' ? r.total : 0), 0);
      return `<div class="topbar"><div><h1>Quotes</h1><div class="sub">${rows.length} quotes · ${A.money(total)} open value</div></div>
        <div class="tools"><select class="select" id="qs" style="width:auto"><option value="">All statuses</option>${statuses.map((s) => `<option value="${s}" ${s === q.status ? 'selected' : ''}>${A.label(s)}</option>`).join('')}</select></div></div>
        <div class="panel">${rows.length ? `<div class="table-wrap"><table class="t"><thead><tr><th>Customer</th><th>Event</th><th>Services</th><th>Status</th><th class="num">Total</th><th>Updated</th></tr></thead><tbody>
        ${rows.map((r) => `<tr class="click" data-lead="${r.lead_id}"><td><b>${esc(A.name(r))}</b><div class="small muted">${esc(r.email || '')}</div></td><td class="small">${esc([r.details.event_type, r.details.event_date ? A.date(r.details.event_date) : ''].filter(Boolean).join(' · '))}<div class="muted">${esc(r.details.city || '')}</div></td>
          <td class="small">${esc(r.services.join(', '))}</td><td>${A.pill(r.status)}${r.next_step === 'callback' ? ' <span class="pill callback_requested">Call back</span>' : r.next_step === 'call' ? ' <span class="pill booked">Call booked</span>' : ''}</td><td class="num"><b>${A.money(r.total)}</b></td><td class="small muted">${esc(A.ago(r.updated_at))}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty-state"><h3>No quotes yet</h3><p>Add services to your quote catalog and share the quote builder link.</p><a class="btn btn-primary" href="#/catalog">Set up catalog</a></div>'}</div>`;
    },
    mount(root) {
      $('#qs', root).addEventListener('change', (e) => A.go('#/quotes' + (e.target.value ? '?status=' + e.target.value : '')));
      root.addEventListener('click', (e) => { const r = e.target.closest('[data-lead]'); if (r && r.dataset.lead !== 'null') A.go(`#/leads/${r.dataset.lead}`); });
    },
  });
})();
