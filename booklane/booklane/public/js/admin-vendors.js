/* Vendors: caterers and others whose own calendars customers can book */
(function () {
  'use strict';
  const { esc, api, $ } = A;
  const TABS = [['', 'Vendors'], ['upcoming', 'Upcoming'], ['past', 'Past & recaps'], ['cancelled', 'Cancelled'], ['settings', 'Page & reminders']];
  const NEED = { login: 'has not set up their login', hours: 'needs to save hours', address: 'needs an address' };
  const status = (v) => (v.live ? '<span class="pill booked">Open for booking</span>' : !v.active ? '<span class="pill">Off</span>' : v.missing.length ? `<span class="pill partial">${esc(v.missing.includes('login') ? (v.invited_at ? 'Invited' : 'Not invited yet') : 'Setting up')}</span>` : '<span class="pill">Paused by them</span>');

  function vendorCard(v) {
    const cal = v.calendars.length ? v.calendars.map((c) => `${c.provider === 'google' ? 'Google' : 'Outlook'}${c.needs_reconnect ? ' (needs reconnecting)' : ''}`).join(', ') : 'no calendar connected';
    return `<div class="panel"><div class="row between"><h2 style="margin:0">${esc(v.name)}</h2>${status(v)}</div>
      <p class="desc" style="margin:4px 0 10px">${esc([v.category, v.email, v.phone].filter(Boolean).join(' · '))}</p>
      <div class="small">${v.accepted ? esc(cal) : esc(NEED.login)}${v.accepted && v.missing.length ? ` · ${v.missing.map((m) => esc(NEED[m])).join(', ')}` : ''} · ${v.upcoming} upcoming${v.waiting ? ` · <b>${v.waiting} waiting for a recap</b>` : ''}</div>
      <div class="row" style="margin-top:12px;gap:6px;flex-wrap:wrap"><button class="btn btn-ghost btn-sm" data-edit="${v.id}">Edit</button>
        ${v.accepted ? '' : `<button class="btn btn-ghost btn-sm" data-invite="${v.id}">${v.invited_at ? 'Email the invite again' : 'Email the invite'}</button><button class="btn btn-ghost btn-sm" data-copy="${esc(v.invite_url)}">Copy invite link</button>`}
        <button class="btn btn-ghost btn-sm" data-copy="${esc(v.page_url)}">Copy booking link</button>${v.live ? `<a class="btn btn-ghost btn-sm" href="${esc(v.page_url)}" target="_blank" rel="noopener">See page</a>` : ''}</div></div>`;
  }
  function bookingCard(b) {
    const dl = (pairs) => `<table class="t stack"><tbody>${pairs.filter(([, x]) => x).map(([k, x]) => `<tr><td class="small muted" style="width:34%">${esc(k)}</td><td style="white-space:pre-line">${esc(x)}</td></tr>`).join('')}</tbody></table>`;
    return `<div class="panel"><div class="row between"><h2 style="margin:0">${b.lead_id ? `<a href="#/leads/${b.lead_id}">${esc(b.name || b.email)}</a>` : esc(b.name || b.email)} with ${esc(b.vendor)}</h2>
      ${b.status === 'no_show' ? '<span class="pill lost">No show</span>' : b.recap ? '<span class="pill booked">Recap in</span>' : b.status === 'cancelled' ? A.pill('cancelled') : b.started ? '<span class="pill partial">Waiting for recap</span>' : ''}</div>
      <p style="margin:6px 0"><b>${esc(A.dt(b.start_utc, { weekday: 'long', year: 'numeric' }))}</b> <span class="small muted">booked ${esc(A.dt(b.created_at, { year: 'numeric' }))}${b.synced ? ' · on their calendar' : ''}</span></p>
      <details ${b.recap ? '' : 'open'}><summary class="small">Customer and answers</summary>${dl([['Phone', b.phone], ['Email', b.email], ['Where', b.location], ['Guests', b.guests.join(', ')], ...b.answers, ['Reason', b.cancel_reason]])}</details>
      ${b.recap_pairs ? `<h3 style="margin:14px 0 4px">What ${esc(b.vendor)} told us</h3>${dl(b.recap_pairs)}` : ''}
      <div class="row" style="margin-top:12px;gap:6px;flex-wrap:wrap"><button class="btn btn-ghost btn-sm" data-msgs="${b.id}">Messages</button>${b.status === 'confirmed' && !b.started ? `<button class="btn btn-ghost btn-sm" data-resched="${b.id}">Reschedule</button><button class="btn btn-ghost btn-sm" data-cancel="${b.id}">Cancel</button>` : ''}</div></div>`;
  }
  function settingsForm(d) {
    const s = d.settings;
    return `<form class="panel" id="v-set"><h2>The central page</h2><p class="desc">One page with every vendor who is open for booking.</p>
      <div class="row" style="margin-bottom:14px;gap:6px;flex-wrap:wrap"><button type="button" class="btn btn-ghost btn-sm" data-copy="${esc(d.page_url)}">Copy its link</button><a class="btn btn-ghost btn-sm" href="${esc(d.page_url)}" target="_blank" rel="noopener">See it</a><button type="button" class="btn btn-ghost btn-sm" data-embed-vendors>Embed it</button></div>
      ${A.field('Heading', A.input('page_title', s.page_title, 'placeholder="Book your vendors"'))}${A.field('Words under it', A.textarea('page_intro', s.page_intro, 'rows="2"'))}
      <h2 style="margin-top:20px">Reminders</h2><p class="desc">These replace your own automations for vendor appointments, so a tasting never gets a tour message.</p>
      <div class="stack" style="gap:10px">${A.toggle('remind_3d', s.remind_3d, '3 days before: email to the customer')}${A.toggle('remind_1d', s.remind_1d, '1 day before: email and text to the customer, email to the vendor')}${A.toggle('remind_2h', s.remind_2h, '2 hours before: text to the customer and to the vendor')}${A.toggle('texts', s.texts, 'Send texts as well as emails')}</div>
      ${d.can_text ? '' : '<p class="small muted" style="margin-top:8px">Texting is not connected for this company, so only emails go out for now.</p>'}
      <h2 style="margin-top:20px">Afterwards</h2>${A.field('Ask the vendor how it went, minutes after it ends', A.input('recap_after_min', s.recap_after_min, 'type="number" min="0" max="1440" data-type="number"'), 'By email and text. If they do not answer, they get an email the next day and once more two days later.')}
      ${A.field('Send their answers to', A.textarea('recap_emails', (s.recap_emails || []).join('\n'), 'rows="2" data-type="lines" placeholder="One email per line"'), `Empty means ${esc(d.team_emails.join(', ') || 'your team')}.`)}
      ${A.toggle('notify_on_booking', s.notify_on_booking, 'Also email us each time one is booked, moved or cancelled')}
      <div style="margin-top:16px"><button class="btn btn-primary">Save</button></div></form>`;
  }
  function editor(v) {
    const n = !v; v = v || { meeting: 'tasting', category: 'Caterer', duration_min: 60, min_notice_min: 2880, menus: [], active: true };
    let logo = v.logo_url || '';
    A.drawer(`<div class="drawer-head"><h2>${n ? 'Add a vendor' : esc(v.name)}</h2><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div>
      <form class="panel stack" id="v-form"><p class="desc">${n ? 'Only the name and email are needed. They fill in the rest when they set up.' : 'They can change these too, from their own page.'}</p>
      ${A.field('Business name', A.input('name', v.name))}${A.field('Their login email', A.input('email', v.email, `type="email" ${v.accepted ? 'readonly' : ''}`), v.accepted ? 'They already use this login.' : '')}
      <div class="grid-2">${A.field('Contact person', A.input('contact_name', v.contact_name))}${A.field('Mobile number', A.input('phone', v.phone, 'type="tel"'), 'For their reminders. Customers see it too.')}</div>
      ${A.field('Address', A.input('address', v.address), 'Where the customer goes.')}
      <div class="grid-2">${A.field('Type of vendor', A.input('category', v.category))}${A.field('What to call the meeting', A.input('meeting', v.meeting), 'Tasting, consultation, visit...')}</div>
      ${A.field('Short description', A.textarea('blurb', v.blurb, 'rows="2"'))}
      <div class="field"><label>Logo</label><div class="row"><span id="v-logo">${logo ? `<img src="${esc(logo)}" alt="" style="height:44px">` : ''}</span><button type="button" class="btn btn-ghost btn-sm" data-vlogo>Upload</button></div></div>
      <div class="grid-2">${A.field('Length (minutes)', A.input('duration_min', v.duration_min, 'type="number" min="10" data-type="number"'))}${A.field('Notice needed (minutes)', A.input('min_notice_min', v.min_notice_min, 'type="number" min="0" data-type="number"'), '2880 is two days.')}</div>
      ${n ? A.toggle('send_invite', true, 'Email them the invite now') : A.toggle('active', v.active, 'Customers can book this vendor')}
      ${n ? '' : `<a class="small" href="#/event-types/${v.event_type_id}">Edit the questions and look of their page</a>`}
      <div class="row between"><button class="btn btn-primary">${n ? 'Add vendor' : 'Save'}</button>${n ? '' : '<button type="button" class="btn btn-danger btn-sm" data-remove>Remove</button>'}</div></form>`, (root) => {
      root.addEventListener('click', async (e) => {
        if (e.target.closest('[data-vlogo]')) { const r = await A.pickUpload({ kind: 'logo' }); if (r) { logo = r.url; $('#v-logo', root).innerHTML = `<img src="${esc(logo)}" alt="" style="height:44px">`; } }
        if (e.target.closest('[data-remove]') && confirm(`Remove ${v.name}? Their page closes and their login stops working here. Past appointments and recaps stay.`)) { try { await api('DELETE', `/vendors/${v.id}`, {}); A.toast('Removed'); A.render(); } catch (err) { A.toast(err.message, true); } }
      });
      $('#v-form', root).addEventListener('submit', async (e) => {
        e.preventDefault();
        const body = Object.assign(A.collect(e.target), { logo_url: logo });
        if (v.accepted) delete body.email;
        try {
          const r = await api(n ? 'POST' : 'PATCH', n ? '/vendors' : `/vendors/${v.id}`, body);
          A.toast(n ? (r.sent ? 'Added, and the invite is on its way' : 'Added. Copy the invite link to send it yourself.') : 'Saved'); A.closeDrawer(); A.render();
        } catch (err) { A.toast(err.message, true); A.showErrors(e.target, err.details); }
      });
    });
  }

  A.route('/vendors', {
    title: 'Vendors',
    async render(p, q) {
      const tab = q.tab || '';
      const head = `<div class="topbar"><div><h1>Vendors</h1><div class="sub">Caterers and others your customers book through you, on the vendor's own calendar and at their place.</div></div>
        <div class="tools"><button class="btn btn-primary btn-sm" data-add>Add a vendor</button><div class="seg">${TABS.map(([k, l]) => `<button data-vtab="${k}" class="${k === tab ? 'on' : ''}">${l}</button>`).join('')}</div></div></div>`;
      if (['upcoming', 'past', 'cancelled'].includes(tab)) {
        const rows = await api('GET', `/vendor-bookings?scope=${tab}`);
        return head + (rows.length ? `<div class="stack">${rows.map(bookingCard).join('')}</div>` : `<div class="panel"><div class="empty-state"><h3>Nothing here yet</h3><p>${tab === 'past' ? 'After each appointment the vendor tells us how it went, and it shows here.' : ''}</p></div></div>`);
      }
      const d = (A.cache.vendors = await api('GET', '/vendors'));
      if (tab === 'settings') return head + settingsForm(d);
      return head + (d.vendors.length ? `<div class="stack">${d.vendors.map(vendorCard).join('')}</div>` : '<div class="panel"><div class="empty-state"><h3>Add your first caterer</h3><p>They get a login, set their hours and connect their calendar once. After that your customers book them from a page with both names on it.</p><button class="btn btn-primary" data-add>Add a vendor</button></div></div>');
    },
    mount(root) {
      root.addEventListener('click', async (e) => {
        const t = e.target.closest('[data-vtab]'); if (t) return A.go(`#/vendors${t.dataset.vtab ? `?tab=${t.dataset.vtab}` : ''}`);
        if (e.target.closest('[data-add]')) return editor(null);
        const ed = e.target.closest('[data-edit]'); if (ed) return editor(A.cache.vendors.vendors.find((v) => v.id === Number(ed.dataset.edit)));
        const inv = e.target.closest('[data-invite]');
        if (inv) { const r = await A.guard(() => api('POST', `/vendors/${inv.dataset.invite}/invite`, {})); A.toast(r.sent ? 'Invite sent' : 'Email is not connected. Copy the invite link instead.', !r.sent); return A.render(); }
        if (e.target.closest('[data-embed-vendors]')) return A.embedDrawer({ name: 'Book your vendors', url: A.cache.vendors.page_url, path: A.cache.vendors.page_path, kind: 'page' });
        A.bookingActions.handle(e, () => A.render());
      });
      const f = $('#v-set', root);
      if (f) f.addEventListener('submit', async (e) => { e.preventDefault(); await A.guard(() => api('PATCH', '/business', { settings: { vendors: A.collect(f) } }), 'Saved'); });
    },
  });
})();
