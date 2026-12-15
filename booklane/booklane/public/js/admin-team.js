/* Admin: team performance, one person's calls, and the actions an admin takes on anyone's calls
   (reschedule, cancel, mark a no-show). The Bookings screen reuses A.bookingActions. */
(function () {
  'use strict';
  const { esc, api, $, $$ } = A;

  const stat = (k, v, s) => `<div class="stat"><div class="k">${esc(k)}</div><div class="v">${esc(String(v))}</div><div class="s">${s || ''}</div></div>`;
  const pct = (n) => (n === null || n === undefined ? '<span class="muted">-</span>' : `${n}%`);
  const num = (n) => (n === null || n === undefined ? '-' : String(n));

  // ---------- range ----------
  const RANGES = [['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['month', 'This month']];
  function rangeQuery(q) {
    if (q.range === 'month') {
      const d = new Date();
      const first = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
      const today = `${first.slice(0, 8)}${String(d.getDate()).padStart(2, '0')}`;
      return `from=${first}&to=${today}`;
    }
    return `days=${Number(q.range) || 30}`;
  }
  const rangeTabs = (base, q) => `<div class="seg">${RANGES.map(([k, l]) => `<button data-range="${k}" class="${(q.range || '30') === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const prettyRange = (r) => `${A.dt(r.from + 'T12:00:00Z', { hour: undefined, minute: undefined })} to ${A.dt(r.to + 'T12:00:00Z', { hour: undefined, minute: undefined })}`;

  function utilBar(r) {
    if (r.utilization === null) return `<span class="small muted">${r.has_hours ? 'No open hours in range' : 'No hours set'}</span>`;
    const w = Math.min(100, r.utilization);
    const color = r.utilization >= 85 ? '#c0392b' : r.utilization >= 60 ? '#b7791f' : 'var(--brand, #5b3df5)';
    return `<div class="util"><div class="util-bar"><span style="width:${w}%;background:${color}"></span></div>
      <div class="small muted">${r.booked_hours}h of ${r.available_hours}h · <b>${r.utilization}%</b></div></div>`;
  }

  function setupFlags(r) {
    const flags = [];
    if (!r.has_hours) flags.push('<span class="pill partial">No hours</span>');
    if (!r.calendars) flags.push('<span class="pill partial">No calendar</span>');
    return flags.join(' ');
  }

  // ---------- Team performance ----------
  A.route('/team-stats', {
    title: 'Team performance',
    async render(p, q) {
      const d = await api('GET', `/team-stats?${rangeQuery(q)}`);
      const t = d.totals;
      const rows = d.people;
      return `<div class="topbar"><div><h1>Team performance</h1><div class="sub">${esc(prettyRange(d.range))}. Counted by when each call was scheduled to happen.</div></div>
        <div class="tools">${rangeTabs('team-stats', q)}</div></div>

        <div class="stats">
          ${stat('Calls held', t.held, `${t.completed} done · ${t.upcoming} still to come`)}
          ${stat('Show rate', t.show_rate === null ? '-' : `${t.show_rate}%`, `${t.no_shows} no-show${t.no_shows === 1 ? '' : 's'} · ${t.cancelled} cancelled`)}
          ${stat('Time booked', t.utilization === null ? '-' : `${t.utilization}%`, `${t.booked_hours}h of ${t.available_hours}h open`)}
          ${stat('Contracts', t.contracts, `${A.money(t.contract_value)} · from ${t.quotes} quote${t.quotes === 1 ? '' : 's'}`)}
        </div>

        <div class="panel">
          ${rows.length ? `<div class="table-wrap"><table class="t team-table"><thead><tr>
            <th>Person</th><th class="num">Held</th><th class="num">Upcoming</th><th class="num">Show rate</th><th class="num">Cancelled</th>
            <th>Time booked</th><th class="num">Share</th><th class="num">Lead time</th><th class="num">Leads</th><th class="num">Quotes</th><th class="num">Contracts</th></tr></thead>
            <tbody>${rows.map((r) => `<tr class="clickable" data-person="${r.id}">
              <td><b><a href="#/team-stats/${r.id}${q.range ? `?range=${esc(q.range)}` : ''}">${esc(r.name)}</a></b><div class="small muted">${esc(A.label(r.role))} ${setupFlags(r)}</div></td>
              <td class="num">${r.held}</td>
              <td class="num">${r.upcoming}</td>
              <td class="num">${pct(r.show_rate)}${r.no_shows ? `<div class="small muted">${r.no_shows} no-show${r.no_shows === 1 ? '' : 's'}</div>` : ''}</td>
              <td class="num">${r.cancelled}${r.cancel_rate ? `<div class="small muted">${r.cancel_rate}%</div>` : ''}</td>
              <td>${utilBar(r)}</td>
              <td class="num">${pct(r.share)}</td>
              <td class="num">${r.avg_lead_days === null ? '-' : `${r.avg_lead_days}d`}</td>
              <td class="num">${r.leads}</td>
              <td class="num">${r.quotes}</td>
              <td class="num">${r.contracts}${r.contract_value ? `<div class="small muted">${esc(A.money(r.contract_value))}</div>` : ''}</td>
            </tr>`).join('')}</tbody></table></div>` : '<div class="empty-state"><h3>No one on the team yet</h3><p>Invite people under People. They show up here once they accept.</p></div>'}
        </div>
        <p class="small muted">Share is each person's slice of the calls held, which is how you can see round robin spreading the work. Lead time is how far ahead customers book. A call counts as a no-show only once someone marks it, from the person's page or from Bookings.</p>`;
    },
    mount(root, p, q) {
      root.addEventListener('click', (e) => {
        const rangeBtn = e.target.closest('[data-range]');
        if (rangeBtn) return A.go(`#/team-stats?range=${rangeBtn.dataset.range}`);
        const row = e.target.closest('[data-person]');
        if (row && !e.target.closest('a')) A.go(`#/team-stats/${row.dataset.person}${q.range ? `?range=${q.range}` : ''}`);
      });
    },
  });

  // ---------- One person ----------
  function meetingRow(b, kind) {
    const when = `${A.dt(b.start_utc, { weekday: 'short' })}`;
    const who = b.lead_id ? `<a href="#/leads/${b.lead_id}">${esc(b.name || b.email || 'Customer')}</a>` : esc(b.name || b.email || 'Customer');
    let actions = '';
    if (kind === 'upcoming') {
      actions = `<button class="btn btn-ghost btn-sm" data-resched="${b.id}">Reschedule</button> <button class="btn btn-ghost btn-sm" data-handoff="${b.id}">Pass on</button> <button class="btn btn-ghost btn-sm" data-cancel="${b.id}">Cancel</button>`;
    } else if (b.status === 'confirmed' || b.status === 'no_show') {
      actions = outcomeControl(b);
    } else {
      actions = A.pill(b.status);
    }
    actions += ` <button class="btn btn-ghost btn-sm" data-msgs="${b.id}" title="What was sent and what is scheduled for this booking">Messages</button>`;
    return `<tr class="click" data-open-booking="${b.id}"><td class="small" style="white-space:nowrap"><b>${esc(when)}</b></td>
      <td><span class="pill" style="background:${esc(b.color || '#eee')}22;color:${esc(b.color || '#444')}">${esc(b.event_name || 'Call')}</span></td>
      <td><b>${who}</b><div class="small muted">${esc([b.email, b.phone].filter(Boolean).join(' · '))}</div>${b.cancel_reason ? `<div class="small muted">Reason: ${esc(b.cancel_reason)}</div>` : ''}</td>
      <td class="num" style="white-space:nowrap">${actions}</td></tr>`;
  }

  A.route('/team-stats/:id', {
    title: 'Team member',
    async render(p, q) {
      const d = await api('GET', `/team-stats/${encodeURIComponent(p.id)}?${rangeQuery(q)}`);
      A.cache.teamPerson = d;
      const r = d.person;
      return `<div class="topbar"><div><a href="#/team-stats${q.range ? `?range=${esc(q.range)}` : ''}" class="small">← Team performance</a>
          <h1 style="margin-top:6px">${esc(r.name)}</h1><div class="sub">${esc(r.email)} · ${esc(A.label(r.role))} · ${esc(prettyRange(d.range))} ${setupFlags(r)}</div></div>
        <div class="tools">${rangeTabs(`team-stats/${r.id}`, q)}
          <a class="btn btn-ghost" href="#/availability?user_id=${r.id}">Edit hours</a>
          <button type="button" class="btn btn-ghost" data-cals="${r.id}">Calendars</button>
          ${A.canActAs(r) ? `<button type="button" class="btn btn-ghost" data-loginas="${r.id}" data-name="${esc(r.name)}">Log in as</button>` : ''}
          <a class="btn btn-ghost" href="#/bookings?host=${r.id}">All bookings</a></div></div>

        <div class="stats">
          ${stat('Calls held', r.held, `${r.completed} done · ${r.upcoming} upcoming`)}
          ${stat('Show rate', r.show_rate === null ? '-' : `${r.show_rate}%`, `${r.no_shows} no-show${r.no_shows === 1 ? '' : 's'} · ${r.cancelled} cancelled`)}
          ${stat('Time booked', r.utilization === null ? '-' : `${r.utilization}%`, `${r.booked_hours}h of ${r.available_hours}h open`)}
          ${stat('Share of team calls', r.share === null ? '-' : `${r.share}%`, r.avg_lead_days === null ? '' : `booked ${r.avg_lead_days} days ahead on average`)}
          ${stat('Leads → contracts', `${r.leads} → ${r.contracts}`, `${r.quotes} quote${r.quotes === 1 ? '' : 's'} · ${esc(A.money(r.contract_value))}`)}
        </div>

        ${d.by_page.length ? `<div class="panel"><h2>By booking page</h2><div class="table-wrap"><table class="t"><thead><tr><th>Page</th><th class="num">Calls</th><th class="num">Cancelled</th><th class="num">No-shows</th></tr></thead>
          <tbody>${d.by_page.map((x) => `<tr><td>${esc(x.page)}</td><td class="num">${x.meetings}</td><td class="num">${x.cancelled}</td><td class="num">${x.no_shows}</td></tr>`).join('')}</tbody></table></div></div>` : ''}

        <div class="panel"><h2>Upcoming</h2>
          ${d.upcoming.length ? `<div class="table-wrap"><table class="t"><tbody>${d.upcoming.map((b) => meetingRow(b, 'upcoming')).join('')}</tbody></table></div>` : '<p class="muted">Nothing booked yet.</p>'}</div>

        <div class="panel"><h2>Past calls in this range</h2>
          ${d.past.length ? `<div class="table-wrap"><table class="t"><tbody>${d.past.map((b) => meetingRow(b, 'past')).join('')}</tbody></table></div>` : '<p class="muted">No calls in this range.</p>'}</div>`;
    },
    mount(root, p, q) {
      root.addEventListener('click', (e) => {
        const rangeBtn = e.target.closest('[data-range]');
        if (rangeBtn) return A.go(`#/team-stats/${p.id}?range=${rangeBtn.dataset.range}`);
        const cal = e.target.closest('[data-cals]');
        if (cal) return A.teamCalendars(Number(cal.dataset.cals), () => {});
        const la = e.target.closest('[data-loginas]');
        if (la) return A.loginAs(Number(la.dataset.loginas), la.dataset.name);
        A.bookingActions.handle(e, () => A.render());
      });
      root.addEventListener('change', (e) => { A.bookingActions.handleChange(e, () => A.render()); });
    },
  });

  // ---------- shared actions on a booking ----------
  async function setNoShow(id, value) {
    await A.guard(() => api('POST', `/bookings/${id}/no-show`, { no_show: value }), value ? 'Marked as a no-show' : 'Marked as showed up');
  }

  async function cancel(id, done) {
    // An in-page form rather than prompt(): a browser dialog blocks the page and is easy to miss.
    A.drawer(`<div class="drawer-head"><div><div class="small muted">Booking</div><h2>Cancel this call</h2></div><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div>
      <form id="cancel-form" class="panel stack">
        ${A.field('Reason', '<textarea class="textarea" rows="3" name="reason" placeholder="Optional. The customer sees this in their cancellation email."></textarea>')}
        <div class="row between"><button type="button" class="btn btn-ghost" data-close-drawer>Keep it</button><button type="submit" class="btn btn-danger">Cancel the call</button></div>
      </form>`, (el) => {
      $('#cancel-form', el).addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const reason = $('[name="reason"]', el).value;
        try { await A.guard(() => api('POST', `/bookings/${id}/cancel`, { reason }), 'Call cancelled'); A.closeDrawer(); done(); } catch (err) { /* toast shown */ }
      });
    });
  }

  // The team enters a booking themselves: the page, who it is with, the customer, and any day and
  // time. Nothing here is limited to the page's open times.
  async function create(done) {
    let opts;
    try { opts = await A.guard(() => api('GET', '/booking-options')); } catch { return; }
    const pages = opts.pages || [];
    if (!pages.length) return A.toast('You are not on any booking page yet. Ask an admin to add you to one.', true);
    const tz = A.tz();
    const today = new Date().toLocaleDateString('en-CA', { timeZone: tz });
    A.drawer(`<div class="drawer-head"><div><div class="small muted">Bookings</div><h2>New booking</h2></div><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div>
      <form id="new-booking" class="panel stack">
        ${A.field('Booking page', `<select class="select" name="event_type_id">${pages.map((p) => `<option value="${p.id}">${esc(p.name)} (${p.duration_min} min)${p.active ? '' : ', switched off'}</option>`).join('')}</select>`)}
        <div data-host-wrap>${A.field('With', '<select class="select" name="host_user_id"></select>')}</div>
        <div class="row" style="gap:8px;flex-wrap:wrap"><div style="flex:1 1 140px">${A.field('First name', '<input class="input" name="first_name" required autocomplete="off">')}</div><div style="flex:1 1 140px">${A.field('Last name', '<input class="input" name="last_name" autocomplete="off">')}</div></div>
        ${A.field('Email', '<input class="input" type="email" name="email" required autocomplete="off">', 'Their confirmation and reminders go here.')}
        ${A.field('Mobile number', '<input class="input" type="tel" name="phone" autocomplete="off">', 'Optional. Needed for text reminders.')}
        <div class="row" style="gap:8px;flex-wrap:wrap"><div style="flex:1 1 140px">${A.field('Date', `<input class="input" type="date" name="date" min="${today}" required>`)}</div><div style="flex:1 1 140px">${A.field('Time', '<input class="input" type="time" name="time" step="300" required>')}</div></div>
        ${A.field('Note', '<textarea class="textarea" rows="2" name="note" placeholder="Optional. Only your team sees this."></textarea>')}
        <p class="small" data-new-note hidden></p>
        <div class="help">Times in ${esc(tz)}. Any day and time works, including ones customers are not offered. The customer gets the usual confirmation, invite and reminders.</div>
        <div class="row between"><button type="button" class="btn btn-ghost" data-close-drawer>Never mind</button><button type="submit" class="btn btn-primary" data-save>Book it</button></div>
      </form>`, (el) => {
      const form = $('#new-booking', el), pageSel = $('[name="event_type_id"]', el), hostSel = $('[name="host_user_id"]', el), note = $('[data-new-note]', el), save = $('[data-save]', el);
      let overlapOk = false;
      const calm = () => { overlapOk = false; note.hidden = true; save.textContent = 'Book it'; };
      const hosts = () => {
        const page = pages.find((p) => String(p.id) === pageSel.value) || pages[0];
        hostSel.innerHTML = page.hosts.map((h) => `<option value="${h.id}" ${h.id === opts.me ? 'selected' : ''}>${esc(h.name)}</option>`).join('');
        $('[data-host-wrap]', el).hidden = page.hosts.length < 2;
      };
      hosts();
      pageSel.addEventListener('change', () => { hosts(); calm(); });
      ['host_user_id', 'date', 'time'].forEach((n) => $(`[name="${n}"]`, el).addEventListener('input', calm));
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const body = Object.fromEntries(new FormData(form).entries());
        body.tz = tz; body.overlap_ok = overlapOk;
        save.disabled = true;
        try {
          await api('POST', '/bookings', body);
          A.toast('Booked. The customer has been emailed.');
          A.closeDrawer(); done();
        } catch (err) {
          save.disabled = false;
          if (err.status === 409 && err.details && err.details.overlap) {
            overlapOk = true; note.hidden = false; note.textContent = `${err.message} Press the button again to book it there anyway.`;
            save.textContent = 'Book it there anyway';
          } else A.toast(err.message, true);
        }
      });
    });
  }

  // Also used to bring a cancelled or deleted call back: same picker, a different endpoint.
  function reschedule(id, done, { restore = false } = {}) {
    const verb = restore ? 'Bring it back' : 'Move the call';
    const path = restore ? 'restore' : 'reschedule';
    const okMsg = restore ? 'The call is back on. The customer has been emailed the new time.' : 'Call moved. The customer has been emailed.';
    const tz = A.tz();
    const today = new Date().toLocaleDateString('en-CA', { timeZone: tz });
    let from = today;
    let picked = null;
    const addDays = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

    A.drawer(`<div class="drawer-head"><div><div class="small muted">${restore ? 'Bring back' : 'Reschedule'}</div><h2>Pick a new time</h2></div><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div>
      <div class="panel stack">
        <div class="resched-any"><b class="small">Any other time</b>
          <p class="small muted" style="margin:2px 0 8px">Pick a time customers are not offered: outside the page's hours, on a blocked day, or over something on the calendar. It stays with the same person.</p>
          <div class="row" style="gap:8px;flex-wrap:wrap"><input type="date" class="input" data-any-date min="${today}" aria-label="Date"><input type="time" class="input" data-any-time step="300" aria-label="Time"></div>
          <p class="small" data-any-note style="margin:8px 0 0" hidden></p></div>
        <div class="row between"><button type="button" class="btn btn-ghost btn-sm" data-prev>← Earlier</button><b class="small" data-label></b><button type="button" class="btn btn-ghost btn-sm" data-next>Later →</button></div>
        <div data-slots><div class="empty-state"><span class="spinner"></span></div></div>
        <div class="help">Times in ${esc(tz)}. ${restore ? 'The call goes back on the calendar. The customer gets an email and a new invite with this time, and reminders start again.' : 'The customer gets a rescheduled email and a new invite, and their reminders move with it.'}</div>
        <div class="row between"><button type="button" class="btn btn-ghost" data-close-drawer>${restore ? 'Leave it as it is' : 'Keep the current time'}</button><button type="button" class="btn btn-primary" data-confirm disabled>${verb}</button></div></div>`, (el) => {
      const slotsEl = $('[data-slots]', el);
      const confirmBtn = $('[data-confirm]', el);
      const anyDate = $('[data-any-date]', el), anyTime = $('[data-any-time]', el), anyNote = $('[data-any-note]', el);
      let custom = false, overlapOk = false;
      const clearCustom = () => { custom = false; overlapOk = false; anyNote.hidden = true; };
      // A typed date and time takes over from whichever open time was tapped.
      function typed() {
        overlapOk = false; anyNote.hidden = true;
        custom = !!(anyDate.value && anyTime.value);
        if (!custom) { if (!picked) { confirmBtn.disabled = true; confirmBtn.textContent = verb; } return; }
        picked = null;
        $$('[data-slot]', el).forEach((x) => x.classList.remove('btn-primary'));
        const [h, m] = anyTime.value.split(':').map(Number);
        const label = `${A.dt(anyDate.value + 'T12:00:00Z', { weekday: 'short', hour: undefined, minute: undefined })}, ${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
        confirmBtn.disabled = false; confirmBtn.textContent = `${restore ? 'Bring back on' : 'Move to'} ${label}`;
      }
      anyDate.addEventListener('input', typed); anyTime.addEventListener('input', typed);
      async function load() {
        picked = null; clearCustom(); confirmBtn.disabled = true; confirmBtn.textContent = verb;
        $('[data-label]', el).textContent = `${A.dt(from + 'T12:00:00Z', { hour: undefined, minute: undefined })} onward`;
        $('[data-prev]', el).disabled = from <= today;
        slotsEl.innerHTML = '<div class="empty-state"><span class="spinner"></span></div>';
        try {
          const r = await api('GET', `/bookings/${id}/slots?from=${from}&to=${addDays(from, 13)}&tz=${encodeURIComponent(tz)}`);
          const days = Object.entries(r.days).filter(([, list]) => list.length);
          slotsEl.innerHTML = days.length ? days.map(([d, list]) => `<div class="resched-day"><div class="small"><b>${esc(A.dt(d + 'T12:00:00Z', { weekday: 'long', hour: undefined, minute: undefined }))}</b></div>
            <div class="resched-times">${list.map((s) => `<button type="button" class="btn btn-ghost btn-sm" data-slot="${esc(s.start)}" title="${s.same_host ? 'Same person' : 'With someone else on this page'}">${esc(A.dt(s.start, { month: undefined, day: undefined }))}${s.same_host ? '' : ' *'}</button>`).join('')}</div></div>`).join('')
            + (days.some(([, l]) => l.some((s) => !s.same_host)) ? '<p class="small muted">* Their current host is busy then, so the call would go to someone else on this page.</p>' : '')
            : '<p class="muted">No open times in these two weeks. Try later, or check this page\'s hours.</p>';
        } catch (err) { slotsEl.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
      }
      el.addEventListener('click', async (e) => {
        if (e.target.closest('[data-prev]')) { from = addDays(from, -14); if (from < today) from = today; return load(); }
        if (e.target.closest('[data-next]')) { from = addDays(from, 14); return load(); }
        const s = e.target.closest('[data-slot]');
        if (s) {
          picked = s.dataset.slot; clearCustom(); anyDate.value = ''; anyTime.value = '';
          $$('[data-slot]', el).forEach((x) => x.classList.toggle('btn-primary', x === s));
          confirmBtn.disabled = false;
          confirmBtn.textContent = `${restore ? 'Bring back on' : 'Move to'} ${A.dt(picked, { weekday: 'short' })}`;
          return;
        }
        if (e.target.closest('[data-confirm]') && custom) {
          confirmBtn.disabled = true;
          try {
            await api('POST', `/bookings/${id}/${path}`, { any_time: true, date: anyDate.value, time: anyTime.value, tz, overlap_ok: overlapOk });
            A.toast(okMsg);
            A.closeDrawer(); done();
          } catch (err) {
            confirmBtn.disabled = false;
            if (err.status === 409 && err.details && err.details.overlap) {
              // Double-booking yourself is allowed here, but only on a second, deliberate press.
              overlapOk = true; anyNote.hidden = false; anyNote.textContent = `${err.message} Press the button again to put it there anyway.`;
              confirmBtn.textContent = restore ? 'Bring it back there anyway' : 'Move it there anyway';
              A.toast(`${err.message} Press again to put it there anyway.`, true);
            } else A.toast(err.message, true);
          }
          return;
        }
        if (e.target.closest('[data-confirm]') && picked) {
          confirmBtn.disabled = true;
          try {
            await A.guard(() => api('POST', `/bookings/${id}/${path}`, { start: picked, timezone: tz }), okMsg);
            A.closeDrawer(); done();
          } catch (err) { confirmBtn.disabled = false; if (err.status === 409) load(); }
        }
      });
      load();
    });
  }

  // Pass a call to someone else on its booking page, same time. Busy people are listed but greyed out
  // with the reason, so it is clear why they cannot take it.
  function handoff(id, done) {
    A.drawer(`<div class="drawer-head"><div><div class="small muted">Booking</div><h2>Pass this call on</h2></div><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div>
      <form id="handoff-form" class="panel stack"><div data-who><div class="empty-state"><span class="spinner"></span></div></div></form>`, async (el) => {
      const box = $('[data-who]', el);
      let r;
      try { r = await api('GET', `/bookings/${id}/handoff`); } catch (err) { box.innerHTML = `<p class="muted">${esc(err.message)}</p>`; return; }
      const free = r.people.filter((p) => p.free);
      box.innerHTML = `<p class="small">${esc(r.event.name)}, ${esc(A.dt(r.start_utc, { weekday: 'short' }))}. Now with <b>${esc(r.host.name || 'nobody')}</b>. Same time, new person.</p>`
        + (r.people.length ? `<div class="stack" style="gap:6px">${r.people.map((p) => `<label class="row" style="gap:8px;${p.free ? '' : 'opacity:.55'}"><input type="radio" name="to" value="${p.id}" ${p.free ? '' : 'disabled'}> <span>${esc(p.name)}${p.free ? '' : ` <span class="small muted">(${esc(p.reason)})</span>`}</span></label>`).join('')}</div>`
          : '<p class="muted">Nobody else is a host on this booking page. Add people to the page to be able to pass its calls on.</p>')
        + (r.people.length && !free.length ? '<p class="small muted">Nobody else is free at this time. Reschedule it instead, or ask a teammate to free up the slot.</p>' : '')
        + (r.people.length ? `${A.field('Note for them', '<textarea class="textarea" rows="3" name="note" placeholder="Optional. Anything they should know before the call."></textarea>')}
          <label class="row" style="gap:8px"><input type="checkbox" name="notify" checked> <span>Email the customer who they will be talking to now (with an updated invite)</span></label>
          <div class="row between"><button type="button" class="btn btn-ghost" data-close-drawer>Keep it</button><button type="submit" class="btn btn-primary" disabled data-go>Pass it on</button></div>` : '');
      const go = $('[data-go]', el);
      el.addEventListener('change', (e) => { if (e.target.name === 'to' && go) { go.disabled = false; go.textContent = `Pass to ${r.people.find((p) => String(p.id) === e.target.value).name}`; } });
      $('#handoff-form', el).addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const to = $('[name="to"]:checked', el); if (!to) return;
        go.disabled = true;
        try {
          await A.guard(() => api('POST', `/bookings/${id}/handoff`, { user_id: Number(to.value), note: $('[name="note"]', el).value, notify_customer: $('[name="notify"]', el).checked }), 'Call passed on. They have been emailed.');
          A.closeDrawer(); done();
        } catch (err) { go.disabled = false; }
      });
    });
  }

  // Everything sent, still going out, or held back for one booking, so nobody has to look a
  // booking up again on the Messages page.
  const WHO = { customer: 'Customer', guest: 'Guest', team: 'Team', host: 'Host' };
  const chan = (c) => `<span class="pill msg-chan ${c === 'sms' ? 'sms' : 'email'}">${c === 'sms' ? 'Text' : 'Email'}</span>`;
  function msgRow(m, kind, canManage) {
    const when = m.at ? A.dt(m.at, { weekday: 'short' }) : '';
    const state = kind === 'sent'
      ? (m.delivery ? `<span class="pill msg-${esc(m.delivery.state)}">${esc(m.delivery.label)}</span>` : '<span class="pill msg-delivered">Sent</span>')
      : kind === 'upcoming' ? '<span class="pill msg-pending">Scheduled</span>'
        : `<span class="pill msg-failed">${m.status === 'failed' ? 'Failed' : m.status === 'cancelled' ? 'Cancelled' : 'Skipped'}</span>`;
    const act = canManage && m.source === 'automation'
      ? (kind === 'upcoming' && m.can_cancel ? `<button type="button" class="btn btn-ghost btn-sm" data-msg-cancel="${m.id}">Cancel</button>` : kind === 'not_sent' && m.can_restore ? `<button type="button" class="btn btn-ghost btn-sm" data-msg-restore="${m.id}">Put back</button>` : '')
      : '';
    return `<div class="msg-row">
      <div class="msg-when small">${kind === 'not_sent' ? `<span class="muted">Was due</span><br>` : ''}<b>${esc(when)}</b></div>
      <div class="msg-what"><div><b>${esc(m.name)}</b> ${chan(m.channel)} ${state}</div>
        <div class="small muted">${esc(WHO[m.audience] || 'Customer')}: ${esc(m.to || '')}${m.timing ? ` · ${esc(m.timing)}` : ''}${m.source === 'built_in' ? ' · built in' : ''}</div>
        ${m.preview ? `<div class="small msg-preview">${esc(m.preview)}</div>` : ''}
        ${m.delivery && m.delivery.detail ? `<div class="small msg-why">Why: ${esc(m.delivery.detail)}</div>` : ''}
        ${m.reason ? `<div class="small msg-why">Why: ${esc(m.reason)}</div>` : ''}
        ${m.note ? `<div class="small muted">${esc(m.note)}</div>` : ''}</div>
      <div class="msg-act">${act}</div></div>`;
  }
  function messages(id) {
    A.drawer('<div class="drawer-head"><div><div class="small muted">Booking</div><h2>Messages</h2></div><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div><div data-msgs-body><div class="empty-state"><span class="spinner"></span></div></div>', (el) => {
      const body = $('[data-msgs-body]', el);
      async function load() {
        let d;
        try { d = await api('GET', `/bookings/${id}/messages`); } catch (err) { body.innerHTML = `<div class="panel"><p class="muted">${esc(err.message)}</p></div>`; return; }
        const b = d.booking;
        const section = (title, desc, rows, kind, empty) => `<div class="panel"><h2>${title} <span class="muted" style="font-weight:normal">(${rows.length})</span></h2><p class="desc">${desc}</p>
          ${rows.length ? `<div class="msg-list">${rows.map((m) => msgRow(m, kind, d.can_manage)).join('')}</div>` : `<p class="muted small" style="margin:0">${empty}</p>`}</div>`;
        const gone = b.status === 'cancelled' ? 'This booking was cancelled, so nothing more goes out for it.' : '';
        body.innerHTML = `<div class="panel"><div class="row between" style="align-items:flex-start;gap:12px"><div>
            <div><b>${b.lead_id ? `<a href="#/leads/${b.lead_id}" data-close-drawer>${esc(b.name || b.email || 'Customer')}</a>` : esc(b.name || b.email || 'Customer')}</b></div>
            <div class="small muted">${esc([b.email, b.phone].filter(Boolean).join(' · '))}</div>
            <div class="small" style="margin-top:6px">${esc(b.event_name || 'Call')}, ${esc(A.dt(b.start_utc, { weekday: 'short', year: 'numeric' }))}${b.host ? ` with ${esc(b.host)}` : ''}</div></div>
            <div>${A.pill(b.status)}</div></div>
            ${b.opted_out ? '<div class="small msg-why" style="margin-top:8px">This number has opted out of texts, so texts to them are skipped. Emails still go.</div>' : ''}</div>
          ${section('Going out', 'Scheduled for this booking and not sent yet.', d.upcoming, 'upcoming', gone || 'Nothing is waiting to go out for this booking.')}
          ${d.on_outcome.length ? `<div class="panel"><h2>Start once the call is marked <span class="muted" style="font-weight:normal">(${d.on_outcome.length})</span></h2><p class="desc">Follow-ups that are only scheduled after someone marks how the call went.</p>
            <div class="msg-list">${d.on_outcome.map((a) => `<div class="msg-row"><div class="msg-when small muted">${esc(a.when)}</div><div class="msg-what"><div><b>${esc(a.name)}</b> ${a.channel === 'both' ? `${chan('email')} ${chan('sms')}` : chan(a.channel)}</div><div class="small muted">${esc(a.timing)}</div></div><div class="msg-act"></div></div>`).join('')}</div></div>` : ''}
          ${section('Already went out', 'Sent for this booking, oldest first. Texts show whether they were delivered.', d.sent, 'sent', 'Nothing has gone out for this booking yet.')}
          ${d.not_sent.length ? section('Did not go out', 'Skipped, cancelled or failed, with the reason.', d.not_sent, 'not_sent', '') : ''}
          ${d.can_manage ? '<p class="small muted" style="margin:4px 2px">Wording and timing are set on <a href="#/automations" data-close-drawer>Automations</a>.</p>' : ''}`;
      }
      el.addEventListener('click', async (e) => {
        const c = e.target.closest('[data-msg-cancel]');
        const r = e.target.closest('[data-msg-restore]');
        if (!c && !r) return;
        (c || r).disabled = true;
        try {
          if (c) await A.guard(() => api('POST', `/messages/${c.dataset.msgCancel}/cancel`, {}), 'Cancelled. It will not go out.');
          else await A.guard(() => api('POST', `/messages/${r.dataset.msgRestore}/restore`, {}), 'Back in the queue');
        } catch (err) { /* toast shown */ }
        load();
      });
      load();
    });
  }

  // How a past call went. Picking one starts that outcome's follow-ups and stops the others.
  const OUTCOMES = { booked: ['Booked on the call', 'won'], not_booked: ['Showed, not booked yet', 'quoted'], no_show: ['No-show', 'lost'], invalid: ['Not a valid call', 'cancelled'] };
  function outcomeControl(b) {
    const cur = b.outcome || (b.status === 'no_show' ? 'no_show' : '');
    const pill = cur ? `<span class="pill ${OUTCOMES[cur][1]}">${OUTCOMES[cur][0]}</span>` : '<span class="pill">How did it go?</span>';
    return `<span class="outcome-ctl">${pill} <select class="select select-sm" data-outcome="${b.id}" aria-label="How the call went">
      <option value="" ${cur ? '' : 'selected'}>${cur ? 'Clear' : 'Mark as...'}</option>
      ${Object.entries(OUTCOMES).map(([k, [label]]) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${label}</option>`).join('')}</select></span>`;
  }
  async function setOutcome(id, outcome) {
    const r = await A.guard(() => api('POST', `/bookings/${id}/outcome`, { outcome: outcome || null }), null);
    A.toast(outcome ? `Marked ${OUTCOMES[outcome][0].toLowerCase()}${r.follow_ups_queued ? `; ${r.follow_ups_queued} follow-up message${r.follow_ups_queued === 1 ? '' : 's'} scheduled` : ''}` : 'Cleared');
    return r;
  }

  // The after-call question, as its own screen: what a "How did it go?" notification opens.
  const OUTCOME_HELP = { booked: 'They are a client now', not_booked: 'Follow-ups carry on', no_show: 'They did not turn up', invalid: 'Already a client, or the wrong department' };
  async function askOutcome(id, done) {
    let b;
    try { b = await api('GET', `/bookings/${id}/outcome`); } catch (e) { return A.toast(e.message, true); }
    if (!b.started || !['confirmed', 'no_show'].includes(b.status)) return;
    A.drawer(`<div class="drawer-head"><div><div class="small muted">${esc(b.event_name)} · ${esc(A.dt(b.start_utc))}</div><h2>How did it go${b.name ? ` with ${esc(b.name)}` : ''}?</h2></div><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div>
      <div class="panel stack">
        ${Object.entries(OUTCOMES).map(([k, [label]]) => `<button type="button" class="btn ${k === b.outcome ? 'btn-primary' : 'btn-ghost'}" data-pick-outcome="${k}" style="display:block;width:100%;text-align:left;padding:14px 16px;white-space:normal"><b>${label}</b><br><span class="small" style="opacity:.75">${OUTCOME_HELP[k]}</span></button>`).join('')}
        <button type="button" class="btn btn-ghost btn-sm" data-close-drawer>Answer later</button>
      </div>`, (el) => {
      el.addEventListener('click', async (ev) => {
        const pick = ev.target.closest('[data-pick-outcome]');
        if (!pick) return;
        const all = Array.from(el.querySelectorAll('[data-pick-outcome]'));
        all.forEach((x) => { x.disabled = true; });
        try { await setOutcome(id, pick.dataset.pickOutcome); A.closeDrawer(); if (done) done(); }
        catch (err) { all.forEach((x) => { x.disabled = false; }); }
      });
    });
  }

  A.bookingActions = {
    create, reschedule, cancel, setNoShow, handoff, outcomeControl, setOutcome, askOutcome, messages,
    /** Wire the outcome picker (a change event, not a click). Returns true when it handled it. */
    handleChange(e, done) {
      const o = e.target.closest('[data-outcome]');
      if (!o) return false;
      o.disabled = true;
      setOutcome(Number(o.dataset.outcome), o.value).then(done).catch(() => { o.disabled = false; });
      return true;
    },
    /** Wire the buttons any meeting list uses. Returns true when it handled the click. */
    handle(e, done) {
      const rs = e.target.closest('[data-resched]'); if (rs) { reschedule(Number(rs.dataset.resched), done); return true; }
      if (e.target.closest('[data-new-booking]')) { create(done); return true; }
      const rb = e.target.closest('[data-restore]'); if (rb) { reschedule(Number(rb.dataset.restore), done, { restore: true }); return true; }
      const ho = e.target.closest('[data-handoff]'); if (ho) { handoff(Number(ho.dataset.handoff), done); return true; }
      const c = e.target.closest('[data-cancel]'); if (c) { cancel(Number(c.dataset.cancel), done); return true; }
      const ns = e.target.closest('[data-noshow]'); if (ns) { setNoShow(Number(ns.dataset.noshow), true).then(done).catch(() => {}); return true; }
      const sh = e.target.closest('[data-showed]'); if (sh) { setNoShow(Number(sh.dataset.showed), false).then(done).catch(() => {}); return true; }
      // The Messages button, or anywhere on a booking's row that is not itself a control.
      const ms = e.target.closest('[data-msgs]') || (e.target.closest('a, button, input, select, label, textarea, [data-pick-cell], .outcome-ctl') ? null : e.target.closest('[data-open-booking]'));
      if (ms) { messages(Number(ms.dataset.msgs || ms.dataset.openBooking)); return true; }
      return false;
    },
  };
})();
