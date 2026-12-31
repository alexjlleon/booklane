/* Admin: events people RSVP to. The list, the editor, and each event's guest list with check-in */
(function () {
  'use strict';
  const { esc, api, $, $$ } = A;
  const isAdmin = () => ['owner', 'admin'].includes((A.me.business || {}).role);
  const STATE = { draft: ['Draft', 'lost'], open: ['Taking RSVPs', 'booked'], waitlist: ['Full, waitlist on', 'partial'], full: ['Full', 'partial'], closed: ['RSVPs closed', 'partial'], ended: ['Ended', 'lost'], cancelled: ['Cancelled', 'cancelled'] };
  const pill = (ev) => `<span class="pill ${STATE[ev.state][1]}">${STATE[ev.state][0]}</span>`;
  const place = (ev) => [ev.venue, ev.address].filter(Boolean).join(', ');
  const loadMeta = async () => { A.cache.events = await api('GET', '/events'); return A.cache.events; };

  // ---------------- all events ----------------
  A.route('/events', {
    title: 'Events',
    async render() {
      const d = await loadMeta();
      const now = Date.now();
      const next = d.events.filter((e) => Date.parse(e.end_utc) > now), past = d.events.filter((e) => Date.parse(e.end_utc) <= now).reverse();
      const card = (e) => `<div class="et-card"><div class="body"><div class="row between"><span class="small muted">${esc(e.kind_label)}</span>${pill(e)}</div>
        <h3 style="margin:6px 0"><a href="#/events/${e.id}" style="color:inherit;text-decoration:none">${esc(e.name)}</a></h3>
        <div class="small">${esc(e.when.date)}<br>${esc(e.when.time)}</div>${place(e) ? `<div class="small muted" style="margin-top:4px">${esc(place(e))}</div>` : ''}
        <div style="margin-top:10px"><b>${e.counts.people}</b> coming${e.capacity ? ` of ${e.capacity}` : ''}${e.counts.arrived ? `, <b>${e.counts.arrived}</b> arrived` : ''}${e.counts.waitlist ? `, ${e.counts.waitlist} waiting` : ''}</div></div>
        <div class="foot"><a class="btn btn-primary btn-sm" href="#/events/${e.id}">Guest list</a><span class="row" style="gap:6px">${e.status === 'live' ? `<button type="button" class="btn btn-ghost btn-sm" data-share="${e.id}">Share</button>` : ''}${isAdmin() ? `<button type="button" class="btn btn-ghost btn-sm" data-edit="${e.id}">Edit</button>` : ''}</span></div></div>`;
      return `<div class="topbar"><div><h1>Events</h1><div class="sub">Open houses, tastings, and anything else people RSVP to.</div></div>${isAdmin() ? '<div class="tools"><button type="button" class="btn btn-primary" data-new>New event</button></div>' : ''}</div>
        ${d.events.length ? `${next.length ? `<div class="card-list">${next.map(card).join('')}</div>` : '<div class="panel"><p class="muted" style="margin:0">Nothing coming up.</p></div>'}
          ${past.length ? `<h2 style="font-size:17px;margin:26px 0 12px">Past</h2><div class="card-list">${past.map(card).join('')}</div>` : ''}`
    : `<div class="panel"><div class="empty-state"><h3>No events yet</h3><p>Set one up, share the link, and everyone who signs up is emailed the details and reminded before the day.</p>${isAdmin() ? '<button type="button" class="btn btn-primary" data-new>New event</button>' : ''}</div></div>`}`;
    },
    mount(root) {
      const find = (id) => A.cache.events.events.find((e) => e.id === Number(id));
      root.addEventListener('click', (e) => {
        if (e.target.closest('[data-new]')) return edit(null);
        const s = e.target.closest('[data-share]'); if (s) return share(find(s.dataset.share));
        const x = e.target.closest('[data-edit]'); if (x) return edit(find(x.dataset.edit));
      });
    },
  });

  // ---------------- share ----------------
  function share(ev) {
    const el = A.embedDrawer({ name: ev.name, url: ev.url, path: `event/${ev.slug}`, kind: 'event' });
    el.insertAdjacentHTML('beforeend', `<div class="panel" style="text-align:center"><h2>QR code for a flyer</h2><p class="desc">Opens the sign-up page.</p><div class="ev-qr">${BLQR.svg(ev.url)}</div><button type="button" class="btn btn-ghost btn-sm" data-qr style="margin-top:12px">Download</button></div>`);
    $('[data-qr]', el).onclick = () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([BLQR.svg(ev.url)], { type: 'image/svg+xml' })); a.download = `${ev.slug}-qr.svg`; a.click();
    };
  }

  // ---------------- editor ----------------
  const Q_LABEL = { text: 'Short answer', textarea: 'Long answer', choice: 'Pick one', date: 'Date' };
  const UNITS = [[1440, 'days'], [60, 'hours'], [1, 'minutes']];
  function edit(ev) {
    const meta = A.cache.events, isNew = !ev;
    let kind = ev ? ev.kind : 'open_house';
    let s = JSON.parse(JSON.stringify(ev ? ev.settings : Object.assign({}, meta.defaults, meta.presets[kind])));
    let image = ev ? ev.image_url || '' : '';
    const num = (bind, v, attrs = '') => `<input class="input" type="number" data-bind="${bind}" data-type="number" name="${bind}" value="${v}" ${attrs}>`;
    const el = A.drawer(`<div class="drawer-head"><div><div class="small muted">Event</div><h2>${isNew ? 'New event' : esc(ev.name)}</h2></div><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div>
    <form id="ev-form" novalidate>
      <div class="panel stack">
        ${A.field('What is it?', A.select('kind', kind, meta.kinds))}
        ${A.field('Name', A.input('name', ev ? ev.name : '', 'maxlength="120" placeholder="Spring Open House"'))}
        ${A.field('Date', `<input class="input" type="date" data-bind="date" name="date" value="${ev ? ev.date : ''}">`)}
        <div class="cols-even">
          ${A.field('Starts', `<select class="select" data-bind="start_min" data-type="number">${A.timeOptions(ev ? ev.start_min : 840)}</select>`)}
          ${A.field('Ends', `<select class="select" data-bind="end_min" data-type="number" name="end_min">${A.timeOptions(ev ? ev.end_min : 1020)}</select>`)}</div>
        ${A.field('Timezone', A.tzSelect('timezone', ev ? ev.timezone : meta.timezone))}
        ${A.field('Place', A.input('venue', ev ? ev.venue : '', 'maxlength="160" placeholder="Venue name"'))}
        ${A.field('Address', A.input('address', ev ? ev.address : '', 'maxlength="300" autocomplete="off"'), 'Guests get a directions link.')}
        ${A.toggle('settings.hide_address', s.hide_address, 'Only show the address once they sign up')}
      </div>
      <div class="panel stack"><h2>What guests read</h2>
        ${A.field('On the sign-up page', A.textarea('summary', ev ? ev.summary : '', 'rows="3"'), 'What it is and why to come. Anyone can see this.')}
        ${A.field('Details they are emailed', A.textarea('details', ev ? ev.details : '', 'rows="6"'), 'Parking, which entrance, what to bring. Only people who sign up see this. It is in the confirmation and every reminder.')}
        <div class="field"><label>Picture</label><div data-image></div></div>
      </div>
      <div class="panel stack"><h2>Signing up</h2>
        <div class="cols-even">${A.field('How many people can come', num('capacity', ev ? ev.capacity : 0, 'min="0"'), '0 means no limit. Counts everyone in each party.')}
          ${A.field('Most people per sign-up', num('settings.max_party', s.max_party, 'min="1" max="50"'))}</div>
        ${A.toggle('settings.show_spots', s.show_spots, 'Show how many spots are left')}
        ${A.toggle('settings.waitlist', s.waitlist, 'When it is full, offer a waitlist')}
        ${A.field('Stop taking RSVPs this many hours before', num('settings.close_hours', s.close_hours, 'min="0"'), '0 keeps it open until the event ends.')}
        ${A.field('Mobile number', A.select('settings.phone', s.phone, { required: 'Required', optional: 'Optional', hidden: 'Do not ask' }), 'Name and email are always asked.')}
        <div class="field"><label>Your own questions</label><div class="stack" data-questions></div><div><button type="button" class="btn btn-ghost btn-sm" data-add-q>Add a question</button></div></div>
      </div>
      <div class="panel stack"><h2>Reminders</h2><p class="desc" style="margin:0">The confirmation email goes out the moment they sign up. These come after it.${meta.texting ? ' Texts only go to people who ticked the box to get them.' : ' Texting is not set up for this company, so only the emails will go out.'}</p>
        <div class="stack" data-reminders></div><div><button type="button" class="btn btn-ghost btn-sm" data-add-r>Add a reminder</button></div>
      </div>
      <div class="panel stack"><h2>On the day, and your team</h2>
        ${A.toggle('settings.self_checkin', s.self_checkin, 'Guests can check themselves in')}
        ${A.toggle('settings.walk_ins', s.walk_ins, 'People who did not sign up can join at the door')}
        ${A.toggle('settings.crm_lead', s.crm_lead, 'Send people who sign up to the CRM as leads')}
        ${A.field('Email these people about each RSVP', `<input class="input" name="settings.notify_emails" data-bind="settings.notify_emails" value="${esc(s.notify_emails.join(', '))}" autocapitalize="off">`, 'Separate with commas. Leave blank and nobody is emailed; the guest list always has everyone.')}
      </div>
      <div class="fb-actions row">${ev && ev.status !== 'draft' ? `<button class="btn btn-primary" data-save="live">${ev.status === 'cancelled' ? 'Save and reopen' : 'Save'}</button>` : '<button class="btn btn-primary" data-save="live">Save and publish</button><button class="btn btn-ghost" data-save="draft">Save as draft</button>'}</div>
    </form>`);
    const form = $('#ev-form', el);

    const drawImage = () => { $('[data-image]', el).innerHTML = `${image ? `<img class="ev-thumb" src="${esc(image)}" alt="">` : ''}<div class="row" style="margin-top:8px"><button type="button" class="btn btn-ghost btn-sm" data-pick>${image ? 'Change' : 'Upload a picture'}</button>${image ? '<button type="button" class="btn btn-link btn-sm" data-unpick>Remove</button>' : ''}</div>`; };
    const drawQ = () => { $('[data-questions]', el).innerHTML = s.questions.map((q, i) => `<div class="ev-q" data-q="${i}"><input class="input" data-k="label" value="${esc(q.label)}" placeholder="Question" aria-label="Question"><select class="select" data-k="type" aria-label="Kind of answer">${Object.entries(Q_LABEL).map(([k, l]) => `<option value="${k}" ${k === q.type ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <label class="check"><input type="checkbox" data-k="required" ${q.required ? 'checked' : ''}><span>Required</span></label><button type="button" class="icon-x" data-del-q="${i}" aria-label="Remove question">&times;</button>
      ${q.type === 'choice' ? `<textarea class="textarea opts" data-k="options" rows="3" placeholder="One choice per line" aria-label="Choices">${esc((q.options || []).join('\n'))}</textarea>` : ''}</div>`).join(''); };
    const readQ = () => $$('[data-q]', el).forEach((row) => { const q = s.questions[row.dataset.q]; $$('[data-k]', row).forEach((x) => { q[x.dataset.k] = x.type === 'checkbox' ? x.checked : x.dataset.k === 'options' ? x.value.split('\n').map((o) => o.trim()).filter(Boolean) : x.value; }); });
    const drawR = () => { $('[data-reminders]', el).innerHTML = s.reminders.map((r, i) => { const u = r.unit || (UNITS.find(([m]) => r.minutes % m === 0) || UNITS[2])[0]; return `<div class="step-card" data-r="${i}"><div class="row"><input class="input" type="number" min="1" data-k="n" value="${r.minutes / u}" style="width:80px" aria-label="How long before"><select class="select" data-k="unit" style="width:auto" aria-label="Unit">${UNITS.map(([m, l]) => `<option value="${m}" ${m === u ? 'selected' : ''}>${l} before</option>`).join('')}</select>
      <select class="select" data-k="channel" style="width:auto" aria-label="Send by">${[['both', 'Email and text'], ['email', 'Email'], ['sms', 'Text']].map(([k, l]) => `<option value="${k}" ${k === r.channel ? 'selected' : ''}>${l}</option>`).join('')}</select><button type="button" class="icon-x" data-del-r="${i}" aria-label="Remove reminder">&times;</button></div>
      <details class="route-box" ${r.text || r.note ? 'open' : ''}><summary class="small">Change the wording</summary><div class="stack" style="margin-top:8px">
        ${r.channel !== 'sms' ? A.field('Extra note in the email', `<textarea class="textarea" rows="2" data-k="note">${esc(r.note || '')}</textarea>`) : ''}
        ${r.channel !== 'email' ? A.field('Text message', `<textarea class="textarea" rows="3" data-k="text" placeholder="Leave blank for our wording">${esc(r.text || '')}</textarea>`, 'You can use {{first_name}}, {{event}}, {{date}}, {{time}}, {{location}} and {{link}}. "Reply STOP to opt out" is added for you.') : ''}</div></details></div>`; }).join('') || '<p class="muted small" style="margin:0">No reminders.</p>'; };
    const readR = () => $$('[data-r]', el).forEach((row) => { const r = s.reminders[row.dataset.r], v = {}; $$('[data-k]', row).forEach((x) => { v[x.dataset.k] = x.value; }); r.unit = Number(v.unit); r.minutes = Math.round((Number(v.n) || 1) * r.unit); r.channel = v.channel; if (v.note !== undefined) r.note = v.note; if (v.text !== undefined) r.text = v.text; });
    drawImage(); drawQ(); drawR();

    let as = 'live', touched = false;
    form.addEventListener('input', (e) => { if (e.target.closest('[data-questions]')) touched = true; });
    form.addEventListener('change', (e) => {
      if (e.target.dataset.k === 'type') { readQ(); drawQ(); }
      if (e.target.dataset.k === 'channel') { readR(); drawR(); }
      // A new event starts with what suits its kind, until the questions have been worked on.
      if (e.target.name === 'kind' && isNew && !touched) {
        kind = e.target.value;
        const p = JSON.parse(JSON.stringify(Object.assign({}, meta.defaults, meta.presets[kind])));
        s.questions = p.questions; drawQ();
        $('[data-bind="settings.crm_lead"]', el).checked = p.crm_lead;
      }
    });
    el.addEventListener('click', async (e) => {
      const on = (x) => e.target.closest(x);
      if (on('[data-save]')) as = on('[data-save]').dataset.save;
      if (on('[data-pick]')) { const r = await A.pickUpload(); if (r) { image = r.url; drawImage(); } }
      if (on('[data-unpick]')) { image = ''; drawImage(); }
      if (on('[data-add-q]')) { readQ(); touched = true; s.questions.push({ label: '', type: 'text', required: false, options: [] }); drawQ(); }
      if (on('[data-del-q]')) { readQ(); touched = true; s.questions.splice(on('[data-del-q]').dataset.delQ, 1); drawQ(); }
      if (on('[data-add-r]')) { readR(); s.reminders.push({ minutes: 4320, channel: 'email', text: '', note: '' }); drawR(); }
      if (on('[data-del-r]')) { readR(); s.reminders.splice(on('[data-del-r]').dataset.delR, 1); drawR(); }
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      readQ(); readR();
      const body = A.collect(form);
      Object.assign(body.settings, { questions: s.questions, reminders: s.reminders });
      Object.assign(body, { image_url: image, status: as });
      const on = ev ? ev.counts.rsvps + ev.counts.waitlist : 0;
      const changed = ev && (body.date !== ev.date || body.start_min !== ev.start_min || (body.end_min % 1440) !== ev.end_min || body.timezone !== ev.timezone || body.venue.trim() !== (ev.venue || '') || body.address.trim() !== (ev.address || ''));
      if (changed && ev.status === 'live' && on) body.notify_guests = confirm(`The time or place changed, and ${on} ${on === 1 ? 'person has' : 'people have'} signed up.\n\nPress OK to save and let them know, or Cancel to save without telling them.`);
      try {
        const r = await api(ev ? 'PATCH' : 'POST', ev ? `/events/${ev.id}` : '/events', body);
        A.toast(r.told ? `Saved. Telling ${r.told} ${r.told === 1 ? 'guest' : 'guests'} now.` : r.status === 'live' ? 'Saved. It is live.' : 'Saved as a draft');
        A.closeDrawer();
        A.go(`#/events/${r.id}`);
      } catch (err) { A.toast(err.message, true); A.showErrors(form, err.details); const bad = $('.has-error', form); if (bad) bad.scrollIntoView({ block: 'center' }); }
    });
  }

  // ---------------- one event ----------------
  A.route('/events/:id', {
    title: 'Guest list',
    async render(p) {
      const [d] = await Promise.all([api('GET', `/events/${p.id}`), A.cache.events && A.cache.events.timezone ? null : loadMeta()]);
      A.cache.event = d;
      const ev = d.event, admin = isAdmin();
      return `<div class="topbar"><div><a class="small" href="#/events">← Events</a><h1 style="margin-top:4px">${esc(ev.name)}</h1><div class="sub">${esc(ev.when.date)}, ${esc(ev.when.time)}${place(ev) ? `<br>${esc(place(ev))}` : ''}</div><div style="margin-top:8px">${pill(ev)}</div></div>
        <div class="tools">${ev.status === 'live' ? '<button type="button" class="btn btn-primary" data-do="share">Share</button>' : admin && ev.status === 'draft' ? '<button type="button" class="btn btn-primary" data-do="publish">Publish</button>' : ''}
          <a class="btn btn-ghost" href="${ev.status === 'draft' ? `/app/event-preview/${ev.id}` : esc(ev.url)}" target="_blank" rel="noopener">${ev.status === 'draft' ? 'Preview' : 'View page'}</a>${admin ? '<button type="button" class="btn btn-ghost" data-do="edit">Edit</button>' : ''}</div></div>
        <div data-stats></div>
        <div class="panel"><div class="panel-head"><h2>Guest list</h2><div class="row"><button type="button" class="btn btn-ghost btn-sm" data-do="add">Add someone</button>${admin ? `<a class="btn btn-ghost btn-sm" href="/api/admin/events/${ev.id}/guests.csv" download>Download</a>` : ''}</div></div>
          <input class="input ev-find" type="search" placeholder="Find by name, email or phone" aria-label="Find a guest" data-find>
          <div class="seg" style="margin:12px 0" data-tabs></div><div data-list></div></div>
        ${ev.status === 'live' ? `<div class="panel"><div class="row between" style="align-items:flex-start"><div style="flex:1;min-width:220px"><h2>Check-in at the door</h2><p class="desc">${ev.settings.self_checkin ? 'Print the sign and put it by the entrance. Guests scan it, type the email or number they signed up with, and they are checked in. It works from two hours before the start.' : 'Guests cannot check themselves in to this event. Tap Check in on the list above, or switch it on under Edit.'}</p>
          ${ev.settings.self_checkin ? `<div class="row"><a class="btn btn-primary btn-sm" href="${esc(ev.sign_url)}" target="_blank" rel="noopener">Open the sign to print</a><button type="button" class="btn btn-ghost btn-sm" data-copy="${esc(ev.door_url)}">Copy the link</button></div>` : ''}</div>${ev.settings.self_checkin ? `<div class="ev-qr" style="width:140px;margin:0">${BLQR.svg(ev.door_url)}</div>` : ''}</div></div>` : ''}
        ${admin ? `<div class="panel"><h2>More</h2><div class="row" style="margin-top:10px"><button type="button" class="btn btn-ghost btn-sm" data-do="test">Email me the confirmation</button><button type="button" class="btn btn-ghost btn-sm" data-do="clone">Make a copy</button>${ev.status === 'live' && ev.state !== 'ended' ? '<button type="button" class="btn btn-danger btn-sm" data-do="cancel">Cancel this event</button>' : '<button type="button" class="btn btn-danger btn-sm" data-do="delete">Delete</button>'}</div></div>` : ''}`;
    },
    mount(root, p) {
      if (!A.cache.event || String(A.cache.event.event.id) !== String(p.id)) return;
      let d = A.cache.event, tab = 'going', find = '';
      const today = () => d.event.door === 'open';
      function draw() {
        const c = d.event.counts;
        $('[data-stats]', root).innerHTML = `<div class="stats ev-stats"><div class="stat"><div class="k">Coming</div><div class="v">${c.people}${d.event.capacity ? `<span class="small muted"> of ${d.event.capacity}</span>` : ''}</div><div class="s">${c.rsvps} ${c.rsvps === 1 ? 'RSVP' : 'RSVPs'}</div></div>
          <div class="stat"><div class="k">Arrived</div><div class="v" style="color:var(--ok)">${c.arrived}</div><div class="s">${c.checked_in} of ${c.rsvps} checked in</div></div>
          ${c.waitlist ? `<div class="stat"><div class="k">Waitlist</div><div class="v">${c.waitlist}</div></div>` : ''}${c.cancelled ? `<div class="stat"><div class="k">Can't make it</div><div class="v">${c.cancelled}</div></div>` : ''}</div>`;
        const groups = { going: d.guests.filter((g) => g.status === 'going'), out: d.guests.filter((g) => g.status === 'going' && !g.checked_in_at), in: d.guests.filter((g) => g.status === 'going' && g.checked_in_at), waitlist: d.guests.filter((g) => g.status === 'waitlist'), cancelled: d.guests.filter((g) => g.status === 'cancelled') };
        const names = { going: 'Everyone', out: 'Not here yet', in: 'Arrived', waitlist: 'Waitlist', cancelled: "Can't make it" };
        if (!groups[tab].length && ['waitlist', 'cancelled'].includes(tab)) tab = 'going';
        $('[data-tabs]', root).innerHTML = Object.keys(names).filter((k) => groups[k].length || !['waitlist', 'cancelled'].includes(k)).map((k) => `<button type="button" data-tab="${k}" class="${k === tab ? 'on' : ''}">${names[k]} ${groups[k].length}</button>`).join('');
        const q = find.toLowerCase().trim(), digits = q.replace(/\D/g, '');
        // A search looks at everyone, whatever tab is open: at the door you only know the name.
        const rows = (q ? d.guests : groups[tab]).filter((g) => !q || `${g.name} ${g.email || ''}`.toLowerCase().includes(q) || (digits.length > 2 && String(g.phone || '').replace(/\D/g, '').includes(digits)));
        $('[data-list]', root).innerHTML = rows.map((g) => `<div class="ev-row ${g.checked_in_at ? 'in' : ''}"><button type="button" class="who" data-guest="${g.id}"><b>${esc(g.name)}</b>${g.party_size > 1 ? ` <span class="pill">${g.checked_in_at && g.arrived !== g.party_size ? `${g.arrived} of ` : ''}${g.party_size} people</span>` : ''}${g.source === 'door' ? ' <span class="pill">Walk-in</span>' : ''}
          <div class="small muted">${g.checked_in_at ? `Arrived ${esc(A.dt(g.checked_in_at, today() ? { month: undefined, day: undefined } : {}))}${g.checked_in_by === 'self' ? ', checked themselves in' : ''}` : esc([g.email, g.phone].filter(Boolean).join(' · '))}</div></button>
          ${g.status === 'waitlist' ? `<button type="button" class="btn btn-ghost btn-sm" data-promote="${g.id}">Give a spot</button>` : g.status === 'cancelled' ? `<span class="pill cancelled">Can't make it</span>` : g.checked_in_at ? `<button type="button" class="btn btn-link btn-sm" data-in="${g.id}" data-off>Undo</button>` : `<button type="button" class="btn btn-primary btn-sm" data-in="${g.id}">Check in</button>`}</div>`).join('')
          || `<div class="empty-state" style="padding:24px"><p style="margin:0">${q ? 'Nobody matches that.' : tab === 'in' ? 'Nobody has arrived yet.' : tab === 'out' && groups.going.length ? 'Everyone is here.' : 'Nobody has signed up yet.'}</p></div>`;
      }
      const reload = async () => { d = A.cache.event = await api('GET', `/events/${p.id}`); if (root.isConnected) draw(); };
      draw();
      // Guests checking themselves in show up on the list without anyone reloading it.
      const timer = setInterval(() => {
        if (!$('[data-list]', root) || !root.isConnected || A.cache.event !== d) return clearInterval(timer);
        if (document.visibilityState === 'visible') reload().catch(() => {});
      }, 15000);
      $('[data-find]', root).addEventListener('input', (e) => { find = e.target.value; draw(); });

      async function openGuest(g) {
        const qs = d.event.settings.questions;
        const el = A.drawer(`<div class="drawer-head"><div><div class="small muted">Guest</div><h2>${esc(g.name)}</h2></div><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div>
          <div class="panel"><dl class="kv">${[['Email', g.email], ['Phone', g.phone], ['Signed up', A.dt(g.created_at)], ...qs.map((q) => [q.label, q.type === 'date' ? A.date(g.answers[q.id]) : g.answers[q.id]])].filter(([, v]) => v).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
            <div class="row" style="margin-top:14px">${g.lead_id ? `<a class="btn btn-ghost btn-sm" href="#/leads/${g.lead_id}">Open the lead</a>` : ''}<button type="button" class="btn btn-ghost btn-sm" data-copy="${esc(g.url)}">Copy their RSVP link</button></div></div>
          <form class="panel stack" id="guest-form">${A.field('Status', A.select('status', g.status, { going: 'Coming', waitlist: 'Waitlist', cancelled: "Can't make it" }))}
            ${A.field('People in their party', `<input class="input" type="number" min="1" data-bind="party_size" data-type="number" value="${g.party_size}">`)}
            ${g.checked_in_at ? A.field('How many arrived', `<input class="input" type="number" min="1" name="arrived" value="${g.arrived || g.party_size}">`) : ''}
            ${A.field('Note for the team', A.textarea('note', g.note, 'rows="2"'), 'Guests never see this.')}
            <div class="row between"><button class="btn btn-primary">Save</button>${isAdmin() ? '<button type="button" class="btn btn-link" data-remove>Remove from the list</button>' : ''}</div></form>`);
        $('#guest-form', el).addEventListener('submit', async (e) => {
          e.preventDefault();
          const body = A.collect(e.target), n = e.target.arrived && Number(e.target.arrived.value);
          await A.guard(async () => { await api('PATCH', `/events/${p.id}/guests/${g.id}`, body); if (n && body.status === 'going' && n !== g.arrived) await api('POST', `/events/${p.id}/guests/${g.id}/checkin`, { on: true, arrived: n }); }, 'Saved');
          A.closeDrawer(); reload();
        });
        const rm = $('[data-remove]', el);
        if (rm) rm.onclick = async () => { if (!confirm(`Remove ${g.name} from the list? They are not told.`)) return; await A.guard(() => api('DELETE', `/events/${p.id}/guests/${g.id}`), 'Removed'); A.closeDrawer(); reload(); };
      }
      function addGuest() {
        const el = A.drawer(`<div class="drawer-head"><h2>Add someone</h2><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div><form class="panel stack" id="add-form" novalidate>
          <div class="cols-even">${A.field('First name', A.input('first_name', ''))}${A.field('Last name', A.input('last_name', ''))}</div>${A.field('Email', A.input('email', '', 'type="email" autocapitalize="off"'))}${A.field('Mobile number', A.input('phone', '', 'type="tel"'))}
          ${A.field('People in their party', '<input class="input" type="number" min="1" data-bind="party_size" data-type="number" value="1">')}${A.field('Note for the team', A.textarea('note', '', 'rows="2"'))}
          ${A.toggle('checked_in', today(), 'They are here now')}${A.toggle('send', !today(), 'Email them the confirmation')}<button class="btn btn-primary">Add to the list</button></form>`);
        $('#add-form', el).addEventListener('submit', async (e) => {
          e.preventDefault();
          const body = A.collect(e.target); body.no_email = !body.send;
          try { await api('POST', `/events/${p.id}/guests`, body); A.toast('Added'); A.closeDrawer(); reload(); } catch (err) { A.toast(err.message, true); A.showErrors(e.target, err.details); }
        });
      }
      function cancelEvent() {
        const n = d.event.counts.rsvps + d.event.counts.waitlist;
        const el = A.drawer(`<div class="drawer-head"><h2>Cancel this event?</h2><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div><form class="panel stack" id="cx-form"><p style="margin:0">Sign-ups stop and no more reminders go out.</p>
          ${n ? A.toggle('notify_guests', true, `Tell the ${n} ${n === 1 ? 'person' : 'people'} on the list`) : ''}${A.field('A note to include', A.textarea('note', '', 'rows="3"'), 'Optional. Shown on the event page too.')}<button class="btn btn-danger">Cancel the event</button></form>`);
        $('#cx-form', el).addEventListener('submit', async (e) => { e.preventDefault(); const r = await A.guard(() => api('POST', `/events/${p.id}/cancel`, A.collect(e.target))); A.toast(r.told ? `Cancelled. Telling ${r.told} ${r.told === 1 ? 'guest' : 'guests'} now.` : 'Cancelled'); A.render(); });
      }

      root.addEventListener('click', async (e) => {
        const on = (x) => e.target.closest(x);
        const t = on('[data-tab]'); if (t) { tab = t.dataset.tab; find = $('[data-find]', root).value = ''; return draw(); }
        const c = on('[data-in]');
        if (c) {
          c.disabled = true;
          const r = await A.guard(() => api('POST', `/events/${p.id}/guests/${c.dataset.in}/checkin`, { on: !('off' in c.dataset) })).catch(() => null);
          if (r && r.checked_in_at) { A.toast(`${r.name} is checked in`); find = $('[data-find]', root).value = ''; }
          return reload();
        }
        const g = on('[data-guest]'); if (g) return openGuest(d.guests.find((x) => x.id === Number(g.dataset.guest)));
        const pr = on('[data-promote]'); if (pr) { pr.disabled = true; await A.guard(() => api('PATCH', `/events/${p.id}/guests/${pr.dataset.promote}`, { status: 'going' }), 'They have a spot, and an email saying so').catch(() => {}); return reload(); }
        const b = on('[data-do]'); if (!b) return;
        const act = b.dataset.do;
        if (act === 'share') share(d.event);
        if (act === 'edit') edit(d.event);
        if (act === 'add') addGuest();
        if (act === 'cancel') cancelEvent();
        if (act === 'publish') { await A.guard(() => api('PATCH', `/events/${p.id}`, { status: 'live' }), 'It is live'); A.render(); }
        if (act === 'test') { b.disabled = true; await A.guard(() => api('POST', `/events/${p.id}/test`, {}), `Sent to ${A.me.user.email}`).catch(() => {}); b.disabled = false; }
        if (act === 'clone') { const r = await A.guard(() => api('POST', `/events/${p.id}/clone`, {}), 'Copied as a draft'); A.go(`#/events/${r.id}`); }
        if (act === 'delete' && confirm('Delete this event and its guest list? This cannot be undone.')) { await A.guard(() => api('DELETE', `/events/${p.id}`), 'Deleted'); A.go('#/events'); }
      });
    },
  });
})();
