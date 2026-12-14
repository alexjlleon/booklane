/* Admin views: every company on the platform, and who the super admins are. Only super admins get here. */
(function () {
  'use strict';
  const { esc, api, $$ } = A;

  const status = (c) => {
    if (c.suspended_at) return '<span class="pill lost">Suspended</span>';
    if (!c.activated) return '<span class="pill partial">Email not confirmed</span>';
    return c.access === 'full' ? '<span class="pill booked">Full access</span>' : '<span class="pill quoted">New, not approved</span>';
  };
  // Which Twilio account each company texts from. Every company has its own.
  const texting = (c) => {
    const t = c.texting || {};
    if (!t.twilio_account) return '<span class="pill lost">Not connected</span>';
    return `${t.twilio_connected ? '<span class="pill booked">Own account</span>' : '<span class="pill partial">Partly set up</span>'}
      <div class="small muted">${esc(t.twilio_account_name || t.twilio_account)}${t.twilio_sender ? `<br>${esc(t.twilio_sender)}` : ''}</div>`;
  };
  const row = (c) => `<tr><td data-label="Company"><b>${esc(c.name)}</b><div class="small muted">/b/${esc(c.slug)}</div></td>
    <td data-label="Owner">${esc(c.owner_name || '')}<div class="small muted">${esc(c.owner_email || '')}</div></td>
    <td data-label="Signed up">${esc(String(c.created_at || '').slice(0, 10))}</td>
    <td data-label="Bookings">${c.bookings}</td>
    <td data-label="Status">${status(c)}</td>
    <td data-label="Twilio">${texting(c)}</td>
    <td data-label="Actions"><div class="row" style="gap:6px;flex-wrap:wrap">
      ${A.me.business && A.me.business.id === c.id ? '<span class="pill booked">Open now</span>' : `<button class="btn btn-primary btn-sm" data-open-co="${c.id}">Open</button>`}
      <button class="btn btn-ghost btn-sm" data-co="${c.id}" data-set="access" data-val="${c.access === 'full' ? 'starter' : 'full'}">${c.access === 'full' ? 'Remove approval' : 'Approve'}</button>
      <button class="btn btn-ghost btn-sm" data-co="${c.id}" data-set="suspended" data-val="${c.suspended_at ? 'false' : 'true'}">${c.suspended_at ? 'Restore' : 'Suspend'}</button>
    </div></td></tr>`;

  A.route('/companies', {
    title: 'Companies',
    async render() {
      if (!A.me.platform_admin) return '<div class="panel"><div class="empty-state"><h3>Not available</h3></div></div>';
      const [{ companies }, { super_admins: supers }] = await Promise.all([api('GET', '/platform/companies'), api('GET', '/platform/super-admins')]);
      return `<div class="topbar"><div><h1>Companies</h1><div class="sub">Everyone on the platform. New companies get booking pages and limited email. Approving also turns on texting and their own domain. <b>Open</b> takes you into a company with an owner's rights.</div></div></div>
        <div class="panel table-wrap"><table class="t"><thead><tr><th>Company</th><th>Owner</th><th>Signed up</th><th>Bookings</th><th>Status</th><th>Twilio</th><th></th></tr></thead>
        <tbody>${companies.map(row).join('')}</tbody></table></div>
        <div class="panel"><h2>Super admins</h2>
          <p class="desc">A super admin can do anything at all: open every company on Availvo with an owner's rights (even ones they are not on the team of), change any setting, see this screen, and make or remove other super admins, you included. Give it only to someone you would hand the whole platform to. To let someone run just one company, make them an Owner on People instead.</p>
          <table class="t"><tbody>${supers.map((u) => `<tr><td><b>${esc(u.name)}</b>${u.you ? ' <span class="pill booked">You</span>' : ''}<div class="small muted">${esc(u.email)}</div></td>
            <td class="num">${supers.length > 1 ? `<button type="button" class="btn btn-ghost btn-sm" data-unsuper="${u.id}" data-name="${esc(u.name)}">Remove</button>` : '<span class="small muted">The only one, so cannot be removed</span>'}</td></tr>`).join('')}</tbody></table>
          <form data-super-form style="margin-top:14px"><div class="mini-grid">
            ${A.field('Their login email', '<input class="input" type="email" name="email" required autocomplete="off" placeholder="name@company.com">')}
            ${A.field('Your password, to confirm', '<input class="input" type="password" name="password" required autocomplete="current-password">', 'Needed to add or remove a super admin.')}
          </div><button type="submit" class="btn btn-primary btn-sm" style="margin-top:10px">Make super admin</button>
          <div class="small muted" style="margin-top:8px">They need an Availvo login already. They and every other super admin get an email about it.</div></form></div>
        <div class="panel"><h2>App store review login</h2>
          <p class="desc">Apple and Google need a login to try the phone app. This makes (or refreshes) <b>Bright Oak Studio</b>, a made-up company with sample booking pages, calls and leads, and gives a new password each time. Never give reviewers a real company's login.</p>
          <button type="button" class="btn btn-primary btn-sm" data-review-demo>Make the review login</button>
          <div data-review-out class="small" style="margin-top:10px"></div></div>`;
    },
    mount(root) {
      const demo = root.querySelector('[data-review-demo]');
      if (demo) demo.addEventListener('click', async () => {
        demo.disabled = true;
        try {
          const r = await api('POST', '/platform/review-demo', {});
          root.querySelector('[data-review-out]').innerHTML = `<div class="ok-box">Email: <code class="code">${esc(r.email)}</code> <button type="button" class="btn btn-link btn-sm" data-copy="${esc(r.email)}">Copy</button><br>Password: <code class="code">${esc(r.password)}</code> <button type="button" class="btn btn-link btn-sm" data-copy="${esc(r.password)}">Copy</button><br>Paste both into App Store Connect (App Review Information) and Google Play (App access). The password changes if you press this again.</div>`;
        } catch (e) { A.toast(e.message, true); } finally { demo.disabled = false; }
      });
      $$('[data-open-co]', root).forEach((btn) => btn.addEventListener('click', async () => {
        btn.disabled = true;
        try { await api('POST', '/auth/switch', { business_id: Number(btn.dataset.openCo) }); location.hash = '#/'; location.reload(); } catch (e) { A.toast(e.message, true); btn.disabled = false; }
      }));
      const sf = root.querySelector('[data-super-form]');
      if (sf) sf.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const email = sf.email.value.trim();
        if (!confirm(`Make ${email} a super admin?\n\nThey will be able to do anything at all on Availvo, in every company, including removing you as a super admin.`)) return;
        try { await api('POST', '/platform/super-admins', { email, password: sf.password.value }); A.toast('They are now a super admin'); A.render(); } catch (e) { A.toast(e.message, true); }
      });
      $$('[data-unsuper]', root).forEach((btn) => btn.addEventListener('click', async () => {
        const password = sf.password.value;
        if (!password) { A.toast('Type your password in the box below first', true); sf.password.focus(); return; }
        if (!confirm(`Take super admin rights away from ${btn.dataset.name}?`)) return;
        try { await api('POST', `/platform/super-admins/${btn.dataset.unsuper}/remove`, { password }); A.toast('Removed'); if (Number(btn.dataset.unsuper) === A.me.user.id) { location.hash = '#/'; location.reload(); } else A.render(); } catch (e) { A.toast(e.message, true); }
      }));
      $$('[data-co]', root).forEach((btn) => btn.addEventListener('click', async () => {
        btn.disabled = true;
        const val = btn.dataset.set === 'suspended' ? btn.dataset.val === 'true' : btn.dataset.val;
        try { await api('PATCH', `/platform/companies/${btn.dataset.co}`, { [btn.dataset.set]: val }); A.render(); } catch (e) { A.toast(e.message, true); btn.disabled = false; }
      }));
    },
  });
})();
