/* Admin views: booking pages (event types), availability, calendars, share */
(function () {
  'use strict';
  const { esc, api, $, $$ } = A;
  const isAdmin = () => ['owner', 'admin'].includes(A.me.business.role);
  const base = () => A.me.app.base_url;
  // Where this company's pages live: its own domain when it has one, otherwise <platform>/b/<slug>.
  const pageUrl = (rest) => `${A.me.business.page_url}${rest ? `/${rest}` : ''}`;
  const embedBase = () => A.me.business.public_base || base();

  // ---------- Event types list ----------
  A.route('/event-types', {
    title: 'Booking pages',
    async render() {
      const d = await api('GET', '/event-types');
      A.cache.et = d;
      const slug = A.me.business.slug;
      // A session is booked on a market calendar and has no "Pick a time" step of its own, so the
      // rules on this screen can never save it. It belongs to Sessions & markets.
      const pages = d.event_types.filter((e) => (e.kind || 'call') !== 'session' && !e.vendor_id);
      return `<div class="topbar"><div><h1>Booking pages</h1><div class="sub">Each call type gets its own link, steps and scheduling rules.${d.can_create && d.personal_only ? ' As senior staff you can make pages of your own: your link, your calendar, to hand out to customers.' : ''}</div></div>
        <div class="tools">${d.can_create ? `<a class="btn btn-primary" href="#/event-types/new">${d.personal_only ? '+ New page of my own' : '+ New call type'}</a>` : ''}</div></div>
        ${pages.length ? `<div class="card-list">${pages.map((et) => `<div class="et-card"><div class="top" style="background:${esc(et.color)}"></div><div class="body">
          <div class="row between"><h3>${esc(et.name)}</h3>${et.active ? '' : '<span class="pill">Off</span>'}</div>
          <div class="small muted" style="margin:4px 0 10px">${et.duration_min} min · ${esc(d.location_types[et.location_type])} · ${et.steps.length} steps</div>
          <div class="small" style="margin:-6px 0 10px">${[(d.booking_types || []).find((t) => t.id === et.booking_type_id), (d.teams || []).find((t) => t.id === et.team_id)]
    .filter(Boolean).map((t) => `<span class="pill">${esc(t.name)}</span>`).join(' ') || (et.owner_user_id ? '' : '<span class="pill partial">Not filed</span>')}${et.owner_user_id ? ` <span class="pill booked" title="Made by this person for themselves. Not shown on the company's list of pages; customers reach it by its link.">${et.owner_user_id === A.me.user.id ? 'Your own page' : `${esc(((d.members.find((m) => m.id === et.owner_user_id) || {}).name || 'Someone').split(' ')[0])}'s own page`}</span>${et.owner_locked ? ' <span class="pill" title="An admin has locked this page. Its owner can hand out the link but only an admin can change it.">Locked</span>' : ''}` : ''}</div>
          <div class="small">${esc(et.hosts.map((h) => (d.members.find((m) => m.id === h) || {}).name).filter(Boolean).join(', '))}${et.hosts.length > 1 ? ` · ${et.assignment === 'round_robin' ? 'round robin' : 'first available'}` : ''}</div>
          <div class="small muted" style="margin-top:6px">${et.bookings_30d} booked in 30 days</div></div>
          <div class="foot"><div class="row" style="gap:2px"><button class="btn btn-link btn-sm" data-copy="${esc(pageUrl(et.slug))}">Copy link</button><button class="btn btn-link btn-sm" data-embed-et="${et.id}">Embed</button>${d.can_create ? `<button class="btn btn-link btn-sm" data-clone-et="${et.id}" title="${d.personal_only ? 'Make a page of your own that starts as a copy of this one: same steps, look and rules, with you taking the calls.' : 'Make a switched-off copy of this page to start a new one from.'}">Clone</button>` : ''}</div>
          <div class="row" style="gap:4px"><a class="btn btn-ghost btn-sm" href="/b/${esc(slug)}/${esc(et.slug)}" target="_blank">Preview</a>${et.can_edit ? `<a class="btn btn-ghost btn-sm" href="#/event-types/${et.id}">Edit</a>` : ''}</div></div></div>`).join('')}</div>`
        : `<div class="panel"><div class="empty-state"><h3>No call types yet</h3>${d.can_create ? '<a class="btn btn-primary" href="#/event-types/new">Create one</a>' : ''}</div></div>`}`;
    },
    mount(root) {
      root.addEventListener('click', async (e) => {
        const cl = e.target.closest('[data-clone-et]');
        if (cl) {
          cl.disabled = true;
          try {
            const copy = await A.guard(() => api('POST', `/event-types/${cl.dataset.cloneEt}/clone`, {}), A.cache.et.personal_only ? 'Your own copy is made. It is off until you switch it on.' : 'Copy made. It is off until you switch it on.');
            A.cache.et = null;
            if (copy && copy.id) A.go(`#/event-types/${copy.id}`);
          } finally { cl.disabled = false; }
          return;
        }
        const b = e.target.closest('[data-embed-et]');
        if (!b) return;
        const et = (A.cache.et.event_types || []).find((x) => x.id === Number(b.dataset.embedEt));
        if (et) A.embedDrawer({ name: et.name, url: pageUrl(et.slug), path: et.slug });
      });
    },
  });

  // ---------- Event type editor ----------
  const Q_TYPES = { choice: 'Pick one', multi: 'Pick many', text: 'Short text', textarea: 'Long text', date: 'Date', number: 'Number', select: 'Dropdown' };
  const STEP_TYPES = { schedule: 'Pick a time', contact: 'Contact info', questions: 'Questions', availability: 'Date check' };

  A.route('/event-types/:id', {
    title: 'Edit call type',
    async render(p) {
      const d = A.cache.et && A.cache.et.members ? A.cache.et : await api('GET', '/event-types');
      A.cache.et = d;
      const isNew = p.id === 'new';
      const src = isNew ? { name: '', slug: '', description: '', duration_min: 30, location_type: 'phone', location_value: '', buffer_before: 0, buffer_after: 0, min_notice_min: 240, max_days_ahead: 60, slot_interval_min: 30, daily_limit: 0, assignment: 'round_robin', color: '#5b3df5', active: true, hosts: [A.me.user.id], steps: d.default_steps, team_id: '', booking_type_id: '' }
        : d.event_types.find((e) => String(e.id) === p.id && e.kind !== 'session');
      if (!src) {
        // Most often this is a session someone reached by its old link. Say where it
        // lives rather than leaving them on an editor that can never save.
        const sess = (d.event_types || []).find((x) => String(x.id) === p.id && x.kind === 'session');
        if (sess) {
          return `<div class="topbar"><div><a href="#/event-types" class="small">← Booking pages</a><h1 style="margin-top:6px">${esc(sess.name)}</h1></div></div>
            <div class="panel"><div class="warn-box"><b>${esc(sess.name)} is a session, not a booking page.</b>
              <p style="margin:8px 0 0">A session is booked on its market calendars, so it has no "Pick a time" step and is set up on its own screen.</p></div>
              <a class="btn btn-primary" style="margin-top:14px" href="#/sessions">Open Sessions &amp; markets</a></div>`;
        }
        throw new Error('Call type not found');
      }
      // Senior staff edit only the pages they made; everyone else below admin edits none. The server
      // refuses the save either way, so say it here instead of after they have filled the form in.
      if (isNew ? !d.can_create : !src.can_edit) {
        return `<div class="topbar"><div><a href="#/event-types" class="small">← Booking pages</a><h1 style="margin-top:6px">${isNew ? 'New call type' : esc(src.name)}</h1></div></div>
          <div class="panel"><div class="warn-box"><b>${isNew ? 'Only senior staff and admins can create booking pages.' : src.owner_locked && src.owner_user_id === A.me.user.id ? 'An admin has locked this page.' : d.can_create ? 'This page is not one of yours.' : 'Only admins can change this page.'}</b>
            <p style="margin:8px 0 0">${isNew ? 'An admin sets who is senior staff on People.' : src.owner_locked && src.owner_user_id === A.me.user.id ? 'It still takes bookings and you can still copy its link from Booking pages. Ask an admin if something on it needs to change.' : d.can_create ? 'You can change the pages you created, or use Clone on Booking pages to start your own from this one. An admin looks after the rest.' : 'You can still copy its link from Booking pages.'}</p></div></div>`;
      }
      const et = (A.editing = JSON.parse(JSON.stringify(src)));
      // A page someone made for themselves: they are its one host.
      const personal = !!d.personal_only;
      const ownerName = et.owner_user_id ? (d.members.find((m) => m.id === et.owner_user_id) || {}).name : '';
      const salesType = (d.booking_types || []).find((t) => t.id === et.booking_type_id && t.match_by_services);
      return `<div class="topbar"><div><a href="#/event-types" class="small">← Booking pages</a><h1 style="margin-top:6px">${isNew ? 'New call type' : esc(et.name)}</h1></div>
        <div class="tools">${!isNew ? '<button class="btn btn-danger btn-sm" data-del>Delete</button>' : ''}<button class="btn btn-primary" data-save>Save</button></div></div>
        <div id="et-err"></div>
        ${et.vendor_id ? '<div class="warn-box" style="margin-bottom:14px"><b>This is a vendor\'s page.</b> Change its questions and its look here. The name, address, length, hours and whether it is open come from <a href="#/vendors">Vendors</a> and are not changed by saving here.</div>' : ''}
        <div class="cols-2"><div class="stack">
          <div class="panel" id="basics"><h2>Basics</h2><p class="desc">What customers see at the top of the page.</p>
            <div class="grid-2">${A.field('Name', A.input('name', et.name, 'placeholder="Discovery call"'))}${A.field('Link', `<div class="copy-row"><span class="small muted" style="white-space:nowrap">/${esc(A.me.business.slug)}/</span>${A.input('slug', et.slug, 'placeholder="auto"')}</div>`)}</div>
            ${A.field('Description', A.textarea('description', et.description, 'rows="2"'))}
            <div class="grid-2">${A.field('Length (minutes)', A.input('duration_min', et.duration_min, 'type="number" min="5" data-type="number"'))}${A.field('Color', A.input('color', et.color, 'type="color" style="height:46px;padding:4px"'))}</div>
            <div class="panel" id="places" style="padding:12px;margin:4px 0 14px;background:var(--bg-soft)">
              <div class="panel-head" style="margin-bottom:8px"><div><b>Where</b><p class="desc" style="margin:0">Offer more than one and the customer picks, above the calendar. One is the usual case and nothing is asked.</p></div>
                <button type="button" class="btn btn-ghost btn-sm" data-add-place>+ Another way</button></div>
              <div id="place-list" class="stack" style="gap:8px"></div>
            </div>
            ${A.field('Final button text', `<input class="input" data-bind="book_button" maxlength="40" value="${esc((et.settings && et.settings.book_button) || '')}" placeholder="Book my call">`, 'What the button says on the last step, like Book my consultation or Reserve my spot. Leave it empty for Book my call (or Book my tour, if you name the meeting below).')}
            ${A.field('What to call this meeting', `<input class="input" data-bind="noun" maxlength="24" value="${esc((et.settings && et.settings.noun) || '')}" placeholder="call">`, 'One or two words, like tour, consultation or tasting. Customers see it on their booking page and in emails: Your upcoming tour, Cancel this tour. Leave it empty and a page named Tour, Consultation or Tasting uses that word; anything else says call. In your own messages, the merge field {{meeting}} fills it in.')}
            ${A.toggle('active', et.active, 'Page is live')}
            ${A.toggle('allow_guests', !(et.settings && et.settings.allow_guests === false), 'Let customers invite guests')}
            ${et.kind === 'session' ? '' : A.field('Send to BoothBook as a sales lead', A.select('crm_lead', (et.crm && et.crm.choice) || 'auto', { auto: et.crm ? `Automatic (${et.crm.auto ? 'yes, this is a sales page' : 'no, this is not a sales page'})` : 'Automatic', yes: 'Yes, always', no: 'No, never' }), 'Anyone who books this page, or starts to and leaves their details, goes to your CRM as a lead (once per person). Automatic sends every page except ones filed under a planning or client team. Needs the CRM connected on Settings, Integrations.')}
            ${A.field('Guest invite heading', `<input class="input" data-bind="guest_label" maxlength="60" value="${esc((et.settings && et.settings.guest_label) || '')}" placeholder="Invite someone to this call">`, 'Shown above the guest box on the customer\'s booking page, like Invite someone to your consultation. Leave it empty for Invite someone to this call.')}
            <div class="panel" id="always-invite" style="padding:12px;margin:14px 0 0;background:var(--bg-soft)">
              <div class="panel-head" style="margin-bottom:8px"><div><b>Always invite</b><p class="desc" style="margin:0">Your own people who should be on every booking from this page. They are added to the calendar event and get the booking, reschedule and cancellation emails. Customers never see this list.</p></div>
                <button type="button" class="btn btn-ghost btn-sm" data-add-invitee>+ Add person</button></div>
              <div id="invitee-list" class="stack" style="gap:8px"></div>
            </div>
          </div>
          <div class="panel"><div class="panel-head"><div><h2>Form steps</h2><p class="desc" style="margin:0">Every step autosaves as a lead. Put Contact info early to capture more people who drop off.</p></div>
            <div class="row">${isNew ? '<button class="btn btn-ghost btn-sm" data-template="quick">Use the short date-first form</button>' : ''}<button class="btn btn-ghost btn-sm" data-add-step>+ Questions step</button><button class="btn btn-ghost btn-sm" data-add-availability>+ Date check</button></div></div><div id="steps" class="stack"></div></div>
        </div><div class="stack">
          <div class="panel" id="look"><div class="panel-head" style="margin-bottom:0"><div><h2>Look</h2><p class="desc" style="margin:0">${isNew ? 'Save the page first, then choose how it looks.' : `${esc({ full: 'Full', minimal: 'Minimal', thin: 'Thin', visual: 'Images and colors' }[(et.style || {}).layout] || 'Full')} layout, ${esc({ auto: 'row of days on phones', days: 'row of days everywhere', month: 'month calendar everywhere' }[(et.style || {}).calendar_style] || 'row of days on phones')}${et.has_look ? '' : '. The original booking page look'}.`} Layout, colors, fonts, progress, buttons, choices, dates and the calendar, the same options as forms.</p></div>
            <button type="button" class="btn btn-ghost btn-sm" data-edit-look ${isNew ? 'disabled' : ''}>Change the look</button></div></div>
          <div class="panel" id="limits"><h2>Scheduling rules</h2>
            <div class="grid-2">${A.field('Minimum notice (hours)', `<input class="input" type="number" min="0" step="0.5" id="notice" value="${et.min_notice_min / 60}">`)}${A.field('Book up to (days ahead)', A.input('max_days_ahead', et.max_days_ahead, 'type="number" min="1" data-type="number"'))}</div>
            <div class="grid-2">${A.field('Start times every (min)', A.select('slot_interval_min', et.slot_interval_min, { 10: '10', 15: '15', 20: '20', 30: '30', 45: '45', 60: '60' }))}${A.field('Max per day (0 = no limit)', A.input('daily_limit', et.daily_limit, 'type="number" min="0" data-type="number"'))}</div>
            <div class="grid-2">${A.field('Buffer before (min)', A.input('buffer_before', et.buffer_before, 'type="number" min="0" data-type="number"'))}${A.field('Buffer after (min)', A.input('buffer_after', et.buffer_after, 'type="number" min="0" data-type="number"'))}</div>
          </div>
          ${personal ? `<div class="panel" id="hosts"><h2>Who takes these calls</h2><p class="desc" style="margin:0">You do. This is your own page: times show when you are free, by your hours on <a href="#/availability">Availability</a> and your connected calendar. It is not listed on the company's page; customers reach it by the link you give them.</p></div>` : `<div class="panel" id="hosts"><h2>Who takes these calls</h2><p class="desc">Times show when any selected person is free.${et.owner_user_id ? ` This is ${esc(ownerName || 'a team member')}'s own page, so it is not shown on the company's list of pages.` : ''}</p>
            <div class="stack" style="gap:8px">${d.members.map((m) => { const pr = (et.host_priorities || {})[m.id] || 'medium'; return `<div class="row between" style="gap:10px;align-items:center"><label class="check" style="font-size:14px;flex:1;min-width:0"><input type="checkbox" data-host="${m.id}" ${et.hosts.includes(m.id) ? 'checked' : ''}><span><b>${esc(m.name)}</b> <span class="muted">${esc(m.email)}</span>${salesType ? ` <span class="pill">${esc({ senior: 'Senior staff', junior: 'Junior staff' }[m.level] || 'Staff')}</span>` : ''}</span></label>
              <select class="select" data-priority="${m.id}" style="width:auto;padding:4px 8px;font-size:13px" aria-label="Priority for ${esc(m.name)}" title="Round robin priority">${['high', 'medium', 'low'].map((v) => `<option value="${v}" ${pr === v ? 'selected' : ''}>${v[0].toUpperCase() + v.slice(1)}</option>`).join('')}</select></div>`; }).join('')}</div>
            <div style="margin-top:14px">${A.field('When more than one person is free', A.select('assignment', et.assignment, { round_robin: 'Round robin (spread calls evenly)', single: 'Always first person listed' }))}</div>
            ${salesType ? `<p class="help" style="margin:6px 0 0"><b>${esc(salesType.name)}</b> matches people by services picked: 3 or more go to Senior staff, 2 to Junior staff, 1 to Staff, stepping down a level when nobody is free. Priority below then decides within a level. Change levels on <a href="#/team">People</a>.</p>` : ''}
            <p class="help" data-priority-help style="margin:6px 0 0">Priority: when several people are free at a time, the call goes to the highest priority among them, spread evenly within that level. Lower priorities get calls when nobody above them is free.</p>
          </div>`}
          <div class="panel" id="filing"><h2>Filing</h2><p class="desc">The type is the heading this page sits under on your booking page. The team is shown on its card.</p>
            ${A.field('Booking type', A.select('booking_type_id', et.booking_type_id || '', Object.assign({ '': 'No type (shown at the bottom)' }, Object.fromEntries((d.booking_types || []).map((t) => [t.id, t.name])))))}
            ${A.field('Team', A.select('team_id', et.team_id || '', Object.assign({ '': 'No team' }, Object.fromEntries((d.teams || []).map((t) => [t.id, t.name])))))}
            <p class="small muted" style="margin:6px 0 0">Add or rename these on <a href="#/org">Teams &amp; types</a>.</p>
          </div>
          ${personal ? '' : `<div class="panel" id="owner"><h2>Whose page this is</h2><p class="desc">A company page is yours to run and shows on the company's list of pages. Someone's own page is theirs to hand out: only they take its calls, it is left off the company's list, and they can change it themselves while they are Senior staff. You can change anything on it either way.</p>
            ${A.field('Belongs to', A.select('owner_user_id', et.owner_user_id || '', Object.assign({ '': 'The company' }, Object.fromEntries(d.members.map((m) => [m.id, m.name])))))}
            <div data-lock-row style="margin-top:10px${et.owner_user_id ? '' : ';display:none'}">${A.toggle('owner_locked', !!et.owner_locked, 'Lock it: only admins can change or delete this page')}
              <p class="help" style="margin:6px 0 0">Use this when you have set the page the way it has to stay. Its owner can still hand out the link.</p></div>
            <p class="help" data-owner-note style="margin:8px 0 0;display:none">Saving makes this person the only one who takes this page's calls.</p>
          </div>`}
        </div></div>`;
    },
    mount(root, p) {
      // render() can bow out with an explanation instead of the form - a session reached by its
      // old link, say - and then there is nothing here to wire up.
      if (!$('#place-list', root)) return;
      const et = A.editing;
      // Whose page it is: the lock only means something on someone's own page, and handing the page
      // to a new person changes who takes its calls, which is worth saying before Save.
      const ownerSel = $('#owner [data-bind="owner_user_id"]', root);
      if (ownerSel) ownerSel.addEventListener('change', () => {
        $('[data-lock-row]', root).style.display = ownerSel.value ? '' : 'none';
        $('[data-owner-note]', root).style.display = ownerSel.value && String(ownerSel.value) !== String(et.owner_user_id || '') ? '' : 'none';
      });
      // A page that never defined a list offers one way: the location_type it has always had.
      if (!Array.isArray(et.location_options) || !et.location_options.length) {
        et.location_options = [{ id: 'default', type: et.location_type || 'phone', label: '', note: '', value: et.location_value || '' }];
      }
      // The fetched page data lives in render's scope, not here. Reaching for it directly threw
      // "d is not defined" and took the whole screen down; the cache is what the two share.
      const data = A.cache.et || { location_types: {} };
      const placesEl = $('#place-list', root);
      const NEEDS_VALUE = ['in_person', 'custom', 'zoom'];
      const VALUE_HINT = { in_person: 'Address', custom: 'Link or instructions', zoom: 'Your Zoom link' };
      function renderPlaces() {
        placesEl.innerHTML = et.location_options.map((pl, i) => `<div class="panel" data-pi="${i}" style="padding:10px">
          <div class="grid-2">
            ${A.field('Way to meet', `<select class="select" data-pf="type">${Object.entries(data.location_types).map(([k, v]) => `<option value="${esc(k)}" ${pl.type === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>`)}
            ${A.field('Call it', `<input class="input" data-pf="label" value="${esc(pl.label || '')}" placeholder="${esc(data.location_types[pl.type] || '')}">`)}
          </div>
          ${NEEDS_VALUE.includes(pl.type) ? A.field(VALUE_HINT[pl.type], `<input class="input" data-pf="value" value="${esc(pl.value || '')}">`) : ''}
          ${A.field('A line of detail (optional)', `<input class="input" data-pf="note" value="${esc(pl.note || '')}" placeholder="Shown under the option on the booking page">`)}
          ${et.location_options.length > 1 ? '<button type="button" class="btn btn-link btn-sm" data-remove-place>Remove this one</button>' : '<div class="small muted">Google Meet and Teams links are created automatically when a calendar is connected.</div>'}
        </div>`).join('');
      }
      renderPlaces();
      // Always invite: the business's own people on every booking of this page.
      et.settings = et.settings || {};
      const invitees = (et.settings.always_invite || []).map((p) => ({ name: p.name || '', email: p.email || '' }));
      const inviteesEl = $('#invitee-list', root);
      function renderInvitees() {
        inviteesEl.innerHTML = invitees.length ? invitees.map((p, i) => `<div class="row" data-ii="${i}" style="gap:8px;align-items:center;flex-wrap:wrap">
          <input class="input" data-if="name" value="${esc(p.name)}" placeholder="Name" maxlength="80" style="flex:1;min-width:120px" aria-label="Name">
          <input class="input" data-if="email" type="email" value="${esc(p.email)}" placeholder="name@company.com" maxlength="254" style="flex:2;min-width:180px" aria-label="Email address">
          <button type="button" class="btn btn-ghost btn-sm" data-del-invitee aria-label="Remove ${esc(p.name || p.email || 'this person')}">Remove</button></div>`).join('')
          : '<p class="muted small" style="margin:0">Nobody yet. Only the host and the customer are on these bookings.</p>';
      }
      renderInvitees();
      inviteesEl.addEventListener('input', (e) => { const f = e.target.dataset.if; if (f) invitees[Number(e.target.closest('[data-ii]').dataset.ii)][f] = e.target.value; });
      root.addEventListener('click', (e) => {
        if (e.target.closest('[data-add-invitee]')) { if (invitees.length >= 10) return A.toast('A booking page can always invite up to 10 people', true); invitees.push({ name: '', email: '' }); renderInvitees(); const rows = $$('[data-if="name"]', inviteesEl); rows[rows.length - 1].focus(); }
        const rmInv = e.target.closest('[data-del-invitee]');
        if (rmInv) { invitees.splice(Number(rmInv.closest('[data-ii]').dataset.ii), 1); renderInvitees(); }
        if (e.target.closest('[data-add-place]')) { et.location_options.push({ id: '', type: 'zoom', label: '', note: '', value: '' }); renderPlaces(); }
        const rm = e.target.closest('[data-remove-place]');
        if (rm) { et.location_options.splice(Number(rm.closest('[data-pi]').dataset.pi), 1); renderPlaces(); }
      });
      root.addEventListener('input', (e) => {
        const f = e.target.dataset.pf; if (!f) return;
        const i = Number(e.target.closest('[data-pi]').dataset.pi);
        et.location_options[i][f] = e.target.value;
        // Changing the type changes which boxes make sense, so redraw that card.
        if (f === 'type') renderPlaces();
      });
      root.addEventListener('change', (e) => { if (e.target.dataset.pf === 'type') { const i = Number(e.target.closest('[data-pi]').dataset.pi); et.location_options[i].type = e.target.value; renderPlaces(); } });

      const stepsEl = $('#steps', root);
      // Pages an option can send someone to: every other ordinary booking page, live or not, so a page
      // can be wired up before it is switched on. The public side only routes to live ones.
      // Someone's own page keeps its bookings on their own calendar, so it offers nowhere to send them.
      const routePages = data.personal_only ? [] : (data.event_types || []).filter((x) => (x.kind || 'call') !== 'session' && String(x.id) !== String(p.id));
      const routeRows = (q) => {
        const opts = q.options || [];
        if (!['choice', 'multi', 'select'].includes(q.type) || !opts.length || !routePages.length) return '';
        const routes = q.routes || {};
        return `<details class="route-box"${Object.keys(routes).length ? ' open' : ''}><summary class="small"><b>Send some answers to a different calendar</b>${Object.keys(routes).length ? ` <span class="pill booked">${Object.keys(routes).length} routed</span>` : ''}</summary>
          <p class="help" style="margin:6px 0 8px">If someone picks one of these, they book on that page's calendar instead of this one. Its hosts and round robin decide who they get.</p>
          ${opts.map((o) => `<div class="grid-2" style="align-items:center;margin-bottom:6px"><div class="small">${esc(o)}</div>
            <select class="select" data-route="${esc(o)}"><option value="">This page's calendar</option>${routePages.map((x) => `<option value="${x.id}" ${String(routes[o] || '') === String(x.id) ? 'selected' : ''}>${esc(x.name)}${x.active ? '' : ' (off)'}</option>`).join('')}</select></div>`).join('')}
        </details>`;
      };
      function renderSteps() {
        stepsEl.innerHTML = et.steps.map((s, i) => `<div class="step-card" data-si="${i}">
          <div class="step-card-head"><span class="step-num">${i + 1}</span><div style="flex:1"><div class="step-type">${STEP_TYPES[s.type]}</div></div>
            <button class="icon-x" data-move="-1" title="Move up" ${i === 0 ? 'disabled' : ''}>↑</button><button class="icon-x" data-move="1" title="Move down" ${i === et.steps.length - 1 ? 'disabled' : ''}>↓</button>
            ${['questions', 'availability'].includes(s.type) ? '<button class="icon-x" data-remove-step title="Remove step">×</button>' : ''}</div>
          <div class="grid-2" style="margin-top:10px">${A.field('Title', `<input class="input" data-sf="title" value="${esc(s.title)}">`)}${A.field('Subtitle', `<input class="input" data-sf="subtitle" value="${esc(s.subtitle || '')}">`)}</div>
          ${s.type === 'contact' ? `<div class="mini-grid">${['first_name', 'last_name', 'email', 'phone', 'sms_consent'].map((f) => A.field(A.label(f === 'sms_consent' ? 'SMS consent box' : f), `<select class="select" data-cf="${f}">${['required', 'optional', 'hidden'].filter((o) => f !== 'sms_consent' || o !== 'required').map((o) => `<option ${s.fields[f] === o ? 'selected' : ''}>${o}</option>`).join('')}</select>`)).join('')}</div><div class="help">Hide email for a short form, but keep a phone number.</div>` : ''}
          ${s.type === 'availability' ? `<p class="desc">Reads the date the customer entered and tells them whether you are free, using the booked dates on the <a href="#/availability">Availability</a> page.</p>
            <div class="grid-2">${A.field('Date comes from question id', `<input class="input" data-sf="date_question_id" value="${esc(s.date_question_id || 'event_date')}">`)}${A.field('Button label', `<input class="input" data-sf="cta" value="${esc(s.cta || 'Set up a call')}">`)}</div>
            ${A.field('If the date is open', `<input class="input" data-sf="available_text" value="${esc(s.available_text || '')}" placeholder="Leave blank for the default wording">`)}
            ${A.field('If the date is taken', `<input class="input" data-sf="unavailable_text" value="${esc(s.unavailable_text || '')}" placeholder="Leave blank for the default wording">`)}` : ''}
          ${s.type === 'questions' ? `${(s.questions || []).map((q, qi) => `<div class="q-edit" data-qi="${qi}">
              <div class="row between"><b class="small">Question ${qi + 1}</b><button class="icon-x" data-remove-q title="Remove question">×</button></div>
              <div class="grid-2">${A.field('Label', `<input class="input" data-qf="label" value="${esc(q.label)}">`)}${A.field('Type', `<select class="select" data-qf="type">${Object.entries(Q_TYPES).map(([k, v]) => `<option value="${k}" ${q.type === k ? 'selected' : ''}>${v}</option>`).join('')}</select>`)}</div>
              ${['choice', 'multi', 'select'].includes(q.type) ? A.field('Options (one per line)', `<textarea class="textarea" rows="3" data-qf="options">${esc((q.options || []).join('\n'))}</textarea>`) : A.field('Placeholder', `<input class="input" data-qf="placeholder" value="${esc(q.placeholder || '')}">`)}
              <div class="row">${A.toggle('_', q.required, 'Required').replace('data-bind="_"', 'data-qf="required"')}${['choice', 'multi'].includes(q.type) ? `<select class="select" data-qf="display" style="width:auto;padding:6px 10px;font-size:13px" aria-label="Draw the choices as">${[['list', 'Choices as the Look says'], ['cards', 'Choices as cards'], ['pills', 'Choices as pills'], ['images', 'Choices as photo cards']].map(([v, l]) => `<option value="${v}" ${(q.display || 'list') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>` : ''}${q.type === 'multi' || q.type === 'choice' ? A.toggle('_', q.use_services, 'Include quote services').replace('data-bind="_"', 'data-qf="use_services"') : ''}</div>
              ${routeRows(q)}
            </div>`).join('')}<button class="btn btn-link btn-sm" data-add-q>+ Add question</button>` : ''}
        </div>`).join('');
      }
      renderSteps();
      stepsEl.addEventListener('input', (e) => {
        const card = e.target.closest('[data-si]'); if (!card) return;
        const s = et.steps[Number(card.dataset.si)];
        if (e.target.dataset.sf) s[e.target.dataset.sf] = e.target.value;
        if (e.target.dataset.cf) s.fields[e.target.dataset.cf] = e.target.value;
        const qe = e.target.closest('[data-qi]');
        if (qe && e.target.dataset.qf) {
          const q = s.questions[Number(qe.dataset.qi)], f = e.target.dataset.qf;
          if (f === 'options') q.options = e.target.value.split('\n').map((x) => x.trim()).filter(Boolean);
          else if (f === 'required' || f === 'use_services') q[f] = e.target.checked;
          else if (f === 'display') q.display = e.target.value || 'list';
          else q[f] = e.target.value;
          if (f === 'type') renderSteps();
        }
      });
      stepsEl.addEventListener('change', (e) => {
        if (e.target.dataset.route !== undefined) {
          const card = e.target.closest('[data-si]'); const qe = e.target.closest('[data-qi]');
          const q = et.steps[Number(card.dataset.si)].questions[Number(qe.dataset.qi)];
          q.routes = Object.assign({}, q.routes);
          if (e.target.value) q.routes[e.target.dataset.route] = Number(e.target.value); else delete q.routes[e.target.dataset.route];
          return;
        }
        if (e.target.dataset.qf === 'type' || e.target.dataset.cf) stepsEl.dispatchEvent(new Event('input', { bubbles: true }));
      });
      // Options typed into the box become rows to route once the box loses focus.
      stepsEl.addEventListener('focusout', (e) => { if (e.target.dataset && e.target.dataset.qf === 'options') renderSteps(); });
      // Priority only means something for round robin with more than one person ticked.
      const syncPriority = () => {
        const rr = ($('[data-bind="assignment"]', root) || {}).value === 'round_robin';
        const ticked = $$('[data-host]', root).filter((x) => x.checked).length;
        for (const sel of $$('[data-priority]', root)) {
          const on = rr && ticked > 1 && $(`[data-host="${sel.dataset.priority}"]`, root).checked;
          sel.style.visibility = on ? 'visible' : 'hidden';
        }
        const help = $('[data-priority-help]', root); if (help) help.style.display = rr && ticked > 1 ? '' : 'none';
      };
      $('#hosts', root).addEventListener('change', syncPriority);
      syncPriority();
      root.addEventListener('click', async (e) => {
        const card = e.target.closest('[data-si]');
        const i = card ? Number(card.dataset.si) : -1;
        if (e.target.closest('[data-move]')) { const d = Number(e.target.closest('[data-move]').dataset.move); const j = i + d; [et.steps[i], et.steps[j]] = [et.steps[j], et.steps[i]]; renderSteps(); }
        if (e.target.closest('[data-remove-step]') && confirm('Remove this step?')) { et.steps.splice(i, 1); renderSteps(); }
        if (e.target.closest('[data-add-q]')) { et.steps[i].questions.push({ id: '', label: 'New question', type: 'text', options: [], required: false }); renderSteps(); }
        if (e.target.closest('[data-remove-q]')) { et.steps[i].questions.splice(Number(e.target.closest('[data-qi]').dataset.qi), 1); renderSteps(); }
        if (e.target.closest('[data-template]')) {
          et.steps = JSON.parse(JSON.stringify(data.quick_date_steps || []));
          $('[data-bind="name"]', root).value = $('[data-bind="name"]', root).value || 'Check my date';
          renderSteps();
        }
        if (e.target.closest('[data-add-availability]')) {
          if (et.steps.some((x) => x.type === 'availability')) return A.toast('This form already has a date check', true);
          const at = et.steps.findIndex((x) => x.type === 'schedule');
          et.steps.splice(at < 0 ? et.steps.length : at, 0, { key: '', type: 'availability', title: 'Checking your date…', subtitle: '', date_question_id: 'event_date', available_text: '', unavailable_text: '', cta: 'Set up a call' });
          renderSteps();
        }
        if (e.target.closest('[data-edit-look]')) {
          const all = (A.cache.et && A.cache.et.event_types) || [];
          return A.editBookingLook(et, all, () => { A.cache.et = null; A.render(); });
        }
        if (e.target.closest('[data-add-step]')) { et.steps.push({ key: '', type: 'questions', title: 'A few more details', subtitle: '', questions: [{ id: '', label: 'Your question', type: 'text', options: [], required: false }] }); renderSteps(); }
        if (e.target.closest('[data-save]')) {
          const body = Object.assign({}, A.collect($('#basics', root)), A.collect($('#limits', root)), A.collect($('#hosts', root)), A.collect($('#filing', root)), $('#owner', root) ? A.collect($('#owner', root)) : {});
          if (body.owner_user_id === '') body.owner_user_id = null;
          body.location_options = et.location_options;
          body.always_invite = invitees.map((p) => ({ name: p.name.trim(), email: p.email.trim() })).filter((p) => p.name || p.email);
          body.location_type = (et.location_options[0] || {}).type || 'phone';
          body.location_value = (et.location_options[0] || {}).value || '';
          body.min_notice_min = Math.round(Number($('#notice', root).value || 0) * 60);
          body.hosts = $$('[data-host]', root).filter((x) => x.checked).map((x) => Number(x.dataset.host));
          body.host_priorities = Object.fromEntries($$('[data-priority]', root).map((x) => [x.dataset.priority, x.value]));
          body.steps = et.steps.map((s) => Object.assign({}, s, { questions: s.questions && s.questions.map((q) => Object.assign({}, q, { id: q.id || q.label })) }));
          try {
            const saved = p.id === 'new' ? await api('POST', '/event-types', body) : await api('PATCH', `/event-types/${p.id}`, body);
            A.cache.et = null; A.toast('Saved');
            if (p.id === 'new') A.go(`#/event-types/${saved.id}`); else A.render();
          } catch (err) { $('#et-err', root).innerHTML = `<div class="form-error">${esc(err.message)}</div>`; A.showErrors(root, err.details); window.scrollTo(0, 0); }
        }
        if (e.target.closest('[data-del]') && confirm('Delete this call type? Existing bookings are kept.')) { await A.guard(() => api('DELETE', `/event-types/${p.id}`), 'Deleted'); A.cache.et = null; A.go('#/event-types'); }
      });
    },
  });

  // ---------- Availability ----------
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  A.route('/availability', {
    title: 'Availability',
    async render(p, q) {
      const d = await api('GET', `/availability${q.user_id ? '?user_id=' + q.user_id : ''}`);
      A.avail = { user: d.user, rules: d.rules, overrides: d.overrides, timezone: d.user.timezone };
      return `<div class="topbar"><div><h1>Availability</h1><div class="sub">When ${d.user.id === A.me.user.id ? 'you are' : esc(d.user.name) + ' is'} open for calls. Busy times on connected calendars are blocked automatically.</div></div>
        <div class="tools">${d.members.length > 1 ? `<select class="select" id="who" style="width:auto">${d.members.map((m) => `<option value="${m.id}" ${m.id === d.user.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>` : ''}<button class="btn btn-primary" data-save>Save hours</button></div></div>
        <div class="cols-2"><div class="panel"><div class="panel-head"><h2>Weekly hours</h2><div style="min-width:240px">${A.tzSelect('timezone', d.user.timezone)}</div></div><div id="week"></div></div>
        <div class="panel"><h2>Booked event dates</h2><p class="desc">Dates you are already booked for an event. The "date check" step on a booking form answers from this list.</p>
          <div class="row" style="margin-bottom:10px;align-items:flex-start"><textarea class="textarea" id="bd-dates" rows="2" placeholder="2027-05-15, 2027-06-12" style="flex:1"></textarea>
            <button class="btn btn-ghost btn-sm" data-add-blocked>Mark booked</button></div>
          <div id="blocked" class="stack" style="gap:4px"></div></div>
        <div class="panel"><h2>Date overrides</h2><p class="desc">Days off, holidays, or special hours for a single date.</p>
          <div class="row" style="margin-bottom:12px"><input class="input" type="date" id="ov-date" style="width:auto"><button class="btn btn-ghost btn-sm" data-ov="off">Mark unavailable</button><button class="btn btn-ghost btn-sm" data-ov="hours">Custom hours</button></div><div id="overrides"></div></div></div>`;
    },
    mount(root) {
      const st = A.avail;
      const who = $('#who', root); if (who) who.addEventListener('change', () => A.go('#/availability?user_id=' + who.value));
      function renderWeek() {
        $('#week', root).innerHTML = [1, 2, 3, 4, 5, 6, 0].map((wd) => {
          const rules = st.rules.map((r, i) => Object.assign({ i }, r)).filter((r) => r.weekday === wd);
          return `<div class="hours-row"><label class="toggle"><input type="checkbox" data-day="${wd}" ${rules.length ? 'checked' : ''}><span class="sw"></span><span>${DAYS[wd].slice(0, 3)}</span></label>
            <div class="hours-intervals">${rules.length ? rules.map((r) => `<div class="interval"><select class="select" data-r="${r.i}" data-k="start_min">${A.timeOptions(r.start_min)}</select><span>–</span><select class="select" data-r="${r.i}" data-k="end_min">${A.timeOptions(r.end_min)}</select><button class="icon-x" data-rm="${r.i}" title="Remove">×</button></div>`).join('')
              + `<div class="row" style="gap:2px"><button class="btn btn-link btn-sm" data-addint="${wd}">+ Add hours</button><button class="btn btn-link btn-sm" data-copyall="${wd}">Copy to all weekdays</button></div>` : '<span class="muted small" style="padding-top:8px">Unavailable</span>'}</div></div>`;
        }).join('');
      }
      async function renderBlocked() {
        const el = $('#blocked', root); if (!el) return;
        const rows = await api('GET', '/blocked-dates');
        el.innerHTML = rows.length
          ? rows.map((r) => `<div class="interval" style="padding:6px 0;border-bottom:1px solid var(--line)"><b style="min-width:120px">${esc(r.date)}</b><span class="small muted grow">${esc(r.note || '')}</span><button class="icon-x" data-rm-blocked="${r.id}" title="Remove">&times;</button></div>`).join('')
          : '<p class="small muted">No booked dates yet. Every date will come back as available.</p>';
      }
      renderBlocked();
      root.addEventListener('click', async (e) => {
        const add = e.target.closest('[data-add-blocked]');
        if (add) {
          const dates = $('#bd-dates', root).value;
          if (!dates.trim()) return A.toast('Enter a date as YYYY-MM-DD', true);
          const r = await A.guard(() => api('POST', '/blocked-dates', { dates }), 'Saved');
          if (r) { $('#bd-dates', root).value = ''; A.toast(`${r.added} date${r.added === 1 ? '' : 's'} marked booked${r.skipped ? `, ${r.skipped} already there` : ''}`); renderBlocked(); }
        }
        const rm = e.target.closest('[data-rm-blocked]');
        if (rm) { await A.guard(() => api('DELETE', `/blocked-dates/${rm.dataset.rmBlocked}`), 'Removed'); renderBlocked(); }
      });

      function renderOverrides() {
        const el = $('#overrides', root);
        el.innerHTML = st.overrides.length ? st.overrides.map((o, i) => `<div class="interval" style="padding:8px 0;border-bottom:1px solid var(--line)"><b style="min-width:120px">${esc(A.date(o.date))}</b>
          ${o.unavailable ? '<span class="pill lost">Unavailable</span>' : `<select class="select" data-o="${i}" data-k="start_min">${A.timeOptions(o.start_min)}</select><span>–</span><select class="select" data-o="${i}" data-k="end_min">${A.timeOptions(o.end_min)}</select>`}
          <button class="icon-x" data-orm="${i}" style="margin-left:auto">×</button></div>`).join('') : '<p class="muted small">No overrides.</p>';
      }
      renderWeek(); renderOverrides();
      root.addEventListener('change', (e) => {
        const t = e.target;
        if (t.dataset.day !== undefined) { const wd = Number(t.dataset.day); if (t.checked) st.rules.push({ weekday: wd, start_min: 540, end_min: 1020 }); else st.rules = st.rules.filter((r) => r.weekday !== wd); renderWeek(); }
        if (t.dataset.r !== undefined) st.rules[Number(t.dataset.r)][t.dataset.k] = Number(t.value);
        if (t.dataset.o !== undefined) st.overrides[Number(t.dataset.o)][t.dataset.k] = Number(t.value);
        if (t.name === 'timezone') st.timezone = t.value;
      });
      root.addEventListener('click', async (e) => {
        const t = e.target.closest('button'); if (!t) return;
        if (t.dataset.rm !== undefined) { st.rules.splice(Number(t.dataset.rm), 1); renderWeek(); }
        if (t.dataset.addint !== undefined) { const wd = Number(t.dataset.addint); const last = st.rules.filter((r) => r.weekday === wd).sort((a, b) => b.end_min - a.end_min)[0]; const s = Math.min(1380, last ? last.end_min + 60 : 540); st.rules.push({ weekday: wd, start_min: s, end_min: Math.min(1440, s + 120) }); renderWeek(); }
        if (t.dataset.copyall !== undefined) { const wd = Number(t.dataset.copyall); const src = st.rules.filter((r) => r.weekday === wd); st.rules = st.rules.filter((r) => r.weekday === wd || r.weekday === 0 || r.weekday === 6); for (const d of [1, 2, 3, 4, 5]) if (d !== wd) src.forEach((r) => st.rules.push({ weekday: d, start_min: r.start_min, end_min: r.end_min })); renderWeek(); }
        if (t.dataset.ov) { const date = $('#ov-date', root).value; if (!date) return A.toast('Pick a date first', true); st.overrides = st.overrides.filter((o) => o.date !== date || t.dataset.ov === 'hours'); st.overrides.push({ date, unavailable: t.dataset.ov === 'off', start_min: 540, end_min: 1020 }); st.overrides.sort((a, b) => a.date.localeCompare(b.date)); renderOverrides(); }
        if (t.dataset.orm !== undefined) { st.overrides.splice(Number(t.dataset.orm), 1); renderOverrides(); }
        if (t.hasAttribute('data-save')) {
          if (st.rules.some((r) => r.end_min <= r.start_min)) return A.toast('Each time range must end after it starts', true);
          await A.guard(() => api('PUT', '/availability', { user_id: st.user.id, timezone: st.timezone, rules: st.rules, overrides: st.overrides }), 'Hours saved');
          if (st.user.id === A.me.user.id) A.me = await api('GET', '/auth/me');
        }
      });
    },
  });

  // ---------- Calendars ----------
  A.route('/calendars', {
    title: 'Calendars',
    async render(p, q) {
      const d = await api('GET', '/calendars');
      if (q.connected) setTimeout(() => A.toast(`Connected ${q.connected}`), 50);
      if (q.error) setTimeout(() => A.toast(q.error, true), 50);
      const envNames = { google: 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET', microsoft: 'MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET' };
      return `<div class="topbar"><div><h1>Calendars</h1><div class="sub">Connect your calendar so busy times block bookings and new calls land on your calendar.</div></div></div>
        <div class="cols-even">${Object.entries(d.providers).map(([k, pr]) => `<div class="panel"><h2>${esc(pr.label)}</h2>
          ${pr.configured ? `<p class="desc">Checks your busy times and adds new bookings${k === 'google' ? ' with a Google Meet link' : ' with a Teams link'} when the call type uses it.</p><a class="btn btn-primary" href="/oauth/${k}/start">Connect ${esc(pr.label)}</a>`
            : `<div class="warn-box">Not set up on the server yet. Your admin needs to add ${envNames[k]} as environment variables.<div class="small" style="margin-top:8px">Redirect URI to register: <code>${esc(pr.redirect_uri)}</code></div></div>`}</div>`).join('')}</div>
        <div class="panel"><h2>Your connections</h2>${d.connections.length ? `<div class="table-wrap"><table class="t"><thead><tr><th>Account</th><th>Check for conflicts</th><th>All-day entries block</th><th>Add new bookings here</th><th></th></tr></thead><tbody>
          ${d.connections.map((c) => `<tr><td><b>${esc(c.account_email || c.provider)}</b><div class="small muted">${c.shared ? `Your Outlook calendar, through ${esc(c.via_name || 'an admin')}'s Outlook (${esc(c.via_email || '')}) ${A.accessPill(c.access_level)}` : esc(d.providers[c.provider].label)}</div>${c.shared_count ? `<div class="small muted">Also used to reach ${c.shared_count} teammate${c.shared_count === 1 ? "'s" : "s'"} calendar${c.shared_count === 1 ? '' : 's'}</div>` : ''}${c.last_error ? `<div class="small" style="color:${c.shared && c.access_level !== 'none' ? 'var(--warn)' : 'var(--err)'}">${esc(c.last_error)}</div>` : ''}</td>
            <td>${A.toggle('_', c.check_busy, '').replace('data-bind="_"', `data-conn="${c.id}" data-k="check_busy"`)}</td>
            <td>${A.toggle('_', c.busy_all_day, '').replace('data-bind="_"', `data-conn="${c.id}" data-k="busy_all_day"`)}<div class="small muted" style="max-width:220px">Off: an all-day entry labels the day but still allows calls.</div></td>
            <td>${A.toggle('_', c.write_events, '').replace('data-bind="_"', `data-conn="${c.id}" data-k="write_events"`)}</td>
            <td class="num"><button class="btn btn-ghost btn-sm" data-busy="${c.id}">What is it blocking?</button> <button class="btn btn-danger btn-sm" data-disconnect="${c.id}" data-shared="${c.shared_count || 0}">Disconnect</button></td></tr>`).join('')}</tbody></table></div>
          <div id="busy-out" style="margin-top:14px"></div>` : '<p class="muted">No calendars connected. Until you connect one, only your weekly hours and existing bookings are used.</p>'}</div>`;
    },
    mount(root) {
      if (location.hash.includes('?')) history.replaceState(null, '', '#/calendars');
      root.addEventListener('change', async (e) => { const c = e.target.dataset.conn; if (c) { await A.guard(() => api('PATCH', `/calendars/${c}`, { [e.target.dataset.k]: e.target.checked }), 'Updated'); A.render(); } });
      root.addEventListener('click', async (e) => {
        const c = e.target.closest('[data-disconnect]');
        const n = c && Number(c.dataset.shared || 0);
        if (c && confirm(n ? `Disconnect this calendar? ${n} teammate${n === 1 ? "'s" : "s'"} calendar${n === 1 ? ' goes' : 's go'} through it and will be disconnected too.` : 'Disconnect this calendar?')) { await A.guard(() => api('DELETE', `/calendars/${c.dataset.disconnect}`), 'Disconnected'); A.render(); return; }
        const b = e.target.closest('[data-busy]');
        if (!b) return;
        const out = $('#busy-out', root);
        out.innerHTML = '<p class="muted">Reading your calendar…</p>';
        try {
          const r = await api('GET', `/calendars/${b.dataset.busy}/busy?days=14`);
          out.innerHTML = busyReport(r);
        } catch (err) { out.innerHTML = `<div class="warn-box">${esc(err.message)}</div>`; }
      });
    },
  });

  /**
   * What the calendar is handing us, and what we are doing with each entry. The point is that an
   * empty booking page stops being a mystery: the line that is swallowing every slot is right here,
   * by name, with the reason beside it.
   */
  A.busyReport = (r) => busyReport(r);
  function busyReport(r) {
    const fmt = (ms) => new Date(ms).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    if (!r.checking) return '<div class="warn-box">Conflict checking is off for this calendar, so nothing on it is blocking anything.</div>';
    if (!r.entries.length) return `<div class="ok-box">Nothing on this calendar in the next ${r.days} days, so it is not blocking any times.</div>`;
    const rows = r.entries.map((e) => `<tr><td>${esc(fmt(e.start))}<div class="small muted">to ${esc(fmt(e.end))}</div></td>
      <td>${esc(e.subject || '(no title)')}${e.all_day ? ` <span class="pill">All day${e.inferred ? '?' : ''}</span>` : ''}${e.show_as ? ` <span class="small muted">${esc(e.show_as)}</span>` : ''}</td>
      <td>${e.ignored ? `<span class="pill">Allowed through · ${esc(e.ignored)}</span>` : '<span class="pill partial">Blocking</span>'}</td></tr>`).join('');
    return `<p class="desc"><b>${r.blocking}</b> ${r.blocking === 1 ? 'entry is' : 'entries are'} blocking times in the next ${r.days} days; ${r.ignored} ${r.ignored === 1 ? 'is' : 'are'} being let through.
      ${r.busy_all_day ? 'All-day entries count as busy, which blacks out the whole of any day that has one.' : ''}</p>
      <div class="table-wrap"><table class="t"><thead><tr><th>When</th><th>Entry</th><th>Effect</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  // ---------- Share & embed ----------
  A.route('/share', {
    title: 'Share & embed',
    async render(p, q) {
      const [d, team, services] = await Promise.all([api('GET', '/event-types'), api('GET', '/team'), api('GET', '/services')]);
      const me = team.find((m) => m.id === A.me.user.id) || {};
      const b = A.me.business, url = embedBase();
      const link = (label, path) => `<div class="field"><label>${esc(label)}</label><div class="copy-row"><input class="input" readonly value="${esc(pageUrl(path))}"><button class="btn btn-ghost btn-sm" data-copy="${esc(pageUrl(path))}">Copy</button><a class="btn btn-ghost btn-sm" href="${esc(path)}" target="_blank">Open</a></div></div>`;
      const inline = `<div data-booklane="b/${b.slug}"></div>\n<script src="${url}/embed.js" async></script>`;
      const popup = `<button data-booklane-popup="b/${b.slug}/quote">Build your quote</button>\n<script src="${url}/embed.js" async></script>`;
      const shortEt = d.event_types.find((e) => e.active && (e.steps || []).some((x) => x.type === 'availability')) || d.event_types.find((e) => e.active) || {};
      const cta = `<div data-booklane-cta="b/${b.slug}/${shortEt.slug || 'discovery-call'}"\n     data-field="event_date"\n     data-label="See if your date is open"\n     data-button="Check my date"\n     data-color="${b.brand_color || '#5b3df5'}"></div>\n<script src="${url}/embed.js" async></script>`;
      const checklist = [
        ...(A.me.user.email_verified ? [] : [[false, 'Confirm your email', '#/share']]),
        [me.has_hours, 'Set your weekly hours', '#/availability'],
        [(me.calendars || []).length > 0, 'Connect Google or Outlook calendar', '#/calendars'],
        [services.length > 0, 'Add services and prices to your quote catalog', '#/catalog'],
        [team.length > 1, 'Invite your team', '#/team'],
      ];
      return `<div class="topbar"><div><h1>${q.welcome ? (A.me.business.live ? 'You are live!' : 'Check your email') : 'Share & embed'}</h1><div class="sub">${q.welcome && !A.me.business.live ? 'Press the link we just sent you and these pages go live. You can set everything up in the meantime.' : 'Send these links anywhere, or drop the booking flow into your website.'}</div></div></div>
        ${q.welcome || checklist.some((c) => !c[0]) ? `<div class="panel"><h2>Finish setting up</h2><div class="stack" style="gap:8px;margin-top:12px">${checklist.map(([done, label, href]) => `<a href="${href}" class="row" style="text-decoration:none;color:inherit;flex-wrap:nowrap"><span class="pill ${done ? 'booked' : 'partial'}">${done ? 'Done' : 'To do'}</span><b>${esc(label)}</b></a>`).join('')}</div></div>` : ''}
        <div class="cols-even"><div class="panel"><h2>Links</h2><p class="desc">Your main page lets people choose between booking a call and building a quote.</p>
          ${link('Main page', '')}${link('Quote builder', 'quote')}${d.event_types.filter((e) => e.active).map((e) => link(e.name, e.slug)).join('')}
          <p class="help">Tip: add <code>?utm_source=instagram</code> to any link and it shows on the lead.</p></div>
        <div class="panel"><h2>Embed on your website</h2><p class="desc">Paste into a Custom HTML / code block (WordPress, Avada, Squarespace, Wix). The frame resizes itself.</p>
          <div class="field"><label>Inline (main page)</label><div class="code">${esc(inline)}</div><button class="btn btn-ghost btn-sm" style="align-self:flex-start" data-copy="${esc(inline)}">Copy code</button></div>
          <div class="field"><label>Popup button (quote builder)</label><div class="code">${esc(popup)}</div><button class="btn btn-ghost btn-sm" style="align-self:flex-start" data-copy="${esc(popup)}">Copy code</button></div>
          <p class="help">Swap the path for any link above, e.g. <code>b/${esc(b.slug)}/${esc((d.event_types[0] || {}).slug || 'discovery-call')}</code>.</p></div>
        <div class="panel"><h2>Short call-to-action</h2><p class="desc">One field, right on the page, no iframe. It asks a single low-commitment question, saves the answer as a lead the moment they press the button, then opens the rest of the form with that answer already filled in.</p>
          <div class="field"><label>Date-check CTA</label><div class="code">${esc(cta)}</div><button class="btn btn-ghost btn-sm" style="align-self:flex-start" data-copy="${esc(cta)}">Copy code</button></div>
          <p class="help"><code>data-field</code> can be any question id on that form, or <code>phone</code> / <code>email</code> / <code>first_name</code>. Put one on each service page and the dashboard will show which pages convert.</p></div></div>`;
    },
  });
})();
