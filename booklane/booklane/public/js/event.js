/* RSVP events: the sign-up page, a guest's own RSVP, check-in at the door, and the printed sign */
(function () {
  'use strict';
  const { esc, api, icons, $, $$ } = BL;
  const D = BL.data, biz = D.business, app = document.getElementById('app');
  let ev = D.event, g = D.guest || null, busy = false, error = null, details = {}, view = D.mode === 'guest' || D.mode === 'door' ? D.mode : 'form';
  const icon = (k) => icons[k];
  const lines = (t) => esc(t).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`).replace(/\n/g, '<br>');
  const err = () => (error ? `<div class="form-error" role="alert">${esc(error)}</div>` : '');
  const narrow = (inner) => `<div class="shell"><div class="card booker ev-narrow"><main class="booker-main"><div class="biz">${BL.logo(biz)}<div class="biz-name">${esc(biz.name)}</div></div>${inner}</main></div></div>${BL.powered()}`;

  // ---------- pieces ----------
  const facts = () => `<div class="ev-facts">
    <div>${icon('cal')}<span><b>${esc(ev.date)}</b><br>${esc(ev.time)}</span></div>
    ${ev.venue || ev.address || ev.address_hidden ? `<div>${icon('pin')}<span>${ev.venue ? `<b>${esc(ev.venue)}</b><br>` : ''}${esc(ev.address)}${ev.address_hidden ? 'We will email you the address when you sign up' : ''}${ev.map_url ? `<br><a href="${esc(ev.map_url)}" target="_blank" rel="noopener">Get directions</a>` : ''}</span></div>` : ''}</div>`;
  const partySelect = (value, max) => `<select class="select" id="party" name="party_size">${Array.from({ length: Math.max(max, value) }, (_, i) => `<option value="${i + 1}" ${i + 1 === value ? 'selected' : ''}>${i === 0 ? 'Just me' : `${i + 1} people`}</option>`).join('')}</select>`;
  function field(name, label, input, required) {
    const e = details[name];
    return `<div class="field ${e ? 'has-error' : ''}"><label for="f-${name}">${esc(label)}${required ? ' <span class="req">*</span>' : ''}</label>${input}${e ? `<div class="field-error">${esc(e)}</div>` : ''}</div>`;
  }
  const saved = {};
  const text = (name, label, type, required, extra = '') => field(name, label, `<input class="input" id="f-${name}" name="${name}" type="${type}" value="${esc(saved[name] || '')}" ${required ? 'required' : ''} ${extra}>`, required);
  function question(q) {
    const name = `answers.${q.id}`, v = saved[name] || '';
    if (q.type === 'textarea') return field(name, q.label, `<textarea class="textarea" id="f-${name}" name="${name}">${esc(v)}</textarea>`, q.required);
    if (q.type === 'choice') return field(name, q.label, `<select class="select" id="f-${name}" name="${name}"><option value="">Choose one</option>${q.options.map((o) => `<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`, q.required);
    return text(name, q.label, q.type === 'date' ? 'date' : 'text', q.required);
  }
  const contactFields = (door) => `<div class="grid-2">${text('first_name', 'First name', 'text', true, 'autocomplete="given-name"')}${text('last_name', 'Last name', 'text', !door, 'autocomplete="family-name"')}</div>
    ${text('email', 'Email', 'email', !door, 'autocomplete="email" inputmode="email"')}
    ${ev.phone !== 'hidden' || door ? text('phone', 'Mobile number', 'tel', ev.phone === 'required' && !door, 'autocomplete="tel"') : ''}
    ${ev.phone !== 'hidden' && !door ? `<label class="check ev-consent"><input type="checkbox" name="sms_consent" ${saved.sms_consent ? 'checked' : ''}><span>Text me reminders about this event from ${esc(biz.name)}. Msg &amp; data rates may apply. Reply STOP to opt out.</span></label>` : ''}
    ${ev.max_party > 1 ? field('party_size', 'How many are coming, including you?', partySelect(Number(saved.party_size) || 1, ev.max_party)) : ''}
    <div class="ev-hp" aria-hidden="true"><label>Website<input name="website" tabindex="-1" autocomplete="off"></label></div>`;

  // ---------- sign up ----------
  function formView() {
    const closed = { cancelled: ['This event has been cancelled', ev.cancel_note || 'We are sorry for the change of plans.'], ended: ['This event has ended', 'Thanks to everyone who came.'], closed: ['RSVPs are closed', 'We are no longer taking sign-ups for this one.'], full: ['This event is full', 'Every place has been taken.'] }[ev.state];
    const left = ev.spots_left, waitlist = ev.state === 'waitlist';
    const main = closed ? `<div class="step-head"><h2>${esc(closed[0])}</h2><p>${esc(closed[1])}</p></div>${biz.email || biz.phone ? `<p class="muted">Questions? ${[biz.phone, biz.email].filter(Boolean).map(esc).join(' or ')}</p>` : ''}`
      : `<div class="step-head"><h2>${waitlist ? 'Join the waitlist' : 'Save your spot'}</h2><p>${waitlist ? 'This one is full. Leave your details and we will email you if a place opens up.' : `We will email you everything you need${ev.reminders ? ', plus a reminder before the event' : ''}.`}</p></div>
        ${left !== null && left > 0 ? `<div class="urgency ev-left">${left} ${left === 1 ? 'spot' : 'spots'} left</div>` : ''}${err()}
        <form id="rsvp" novalidate>${contactFields(false)}${ev.questions.map(question).join('')}
        <button class="btn btn-primary btn-lg btn-block" ${busy ? 'disabled' : ''}>${busy ? '<span class="spinner"></span> ' : ''}${waitlist ? 'Join the waitlist' : "I'll be there"}</button>
        ${biz.settings.privacy_note ? `<p class="muted small ev-note">${esc(biz.settings.privacy_note)}</p>` : ''}</form>`;
    return `<div class="shell"><div class="card booker ev-card"><aside class="booker-side">
      ${ev.image_url ? `<img class="ev-image" src="${esc(ev.image_url)}" alt="">` : ''}
      <div class="biz">${BL.logo(biz)}<div class="biz-name">${esc(biz.name)}</div></div>
      <h1 class="event-title">${esc(ev.name)}</h1>${facts()}${ev.summary ? `<p class="ev-summary">${lines(ev.summary)}</p>` : ''}</aside>
      <main class="booker-main">${main}</main></div></div>${BL.powered()}`;
  }

  // ---------- a guest's own RSVP ----------
  function guestView() {
    const isNew = view === 'new';
    if (ev.state === 'cancelled') return narrow(`<div class="done"><h2>${esc(ev.name)} has been cancelled</h2><p class="muted">${esc(ev.cancel_note || 'We are sorry for the change of plans.')}</p></div>`);
    if (g.status === 'cancelled') return narrow(`<div class="done"><h2>You are not coming to ${esc(ev.name)}</h2><p class="muted">Thanks for letting us know.</p>${err()}${g.is_past ? '' : `<div class="actions"><button class="btn btn-primary btn-lg" data-going ${busy ? 'disabled' : ''}>I can make it after all</button></div>`}</div>`);
    const wait = g.status === 'waitlist';
    const title = g.checked_in ? `Welcome${g.first_name ? `, ${g.first_name}` : ''}!` : wait ? 'You are on the waitlist' : isNew ? `You're on the list${g.first_name ? `, ${g.first_name}` : ''}!` : ev.name;
    const sub = g.checked_in ? `You are checked in to ${ev.name}.` : wait ? 'We will email you if a place opens up.' : isNew ? 'The details are on their way to your inbox.' : g.is_past ? 'This event has ended.' : `See you there${g.first_name ? `, ${g.first_name}` : ''}.`;
    return narrow(`<div class="done ev-done"><div class="done-icon">${icon(wait ? 'clock' : 'check')}</div><h2>${esc(title)}</h2><p class="muted">${esc(sub)}</p></div>${err()}
      ${g.can_check_in && !g.checked_in ? `<button class="btn btn-primary btn-lg btn-block ev-here" data-here ${busy ? 'disabled' : ''}>I'm here, check me in</button>` : ''}
      ${isNew || g.checked_in || wait ? `<h3 class="ev-h3">${esc(ev.name)}</h3>` : ''}${facts()}
      ${ev.details ? `<div class="ev-details"><h3>Good to know</h3><p>${lines(ev.details)}</p></div>` : ''}
      ${g.is_past || g.checked_in ? '' : `${wait ? '' : `<div class="actions ev-cal"><a class="btn btn-ghost" href="${esc(g.google_link)}" target="_blank" rel="noopener">Add to Google Calendar</a><a class="btn btn-ghost" href="${esc(g.ics_url)}">Apple / Outlook</a></div>`}
      <div class="ev-manage">${ev.max_party > 1 || g.party_size > 1 ? `<div class="field"><label for="party">How many are coming, including you?</label>${partySelect(g.party_size, Math.max(ev.max_party, g.party_size))}</div>` : ''}
      <button class="btn btn-link" data-cant ${busy ? 'disabled' : ''}>I can't make it anymore</button></div>`}
      ${!g.checked_in && !g.can_check_in && g.self_checkin && !wait && !g.is_past ? '<p class="muted small">On the day, open this page when you arrive to check in.</p>' : ''}`);
  }

  // Someone already on the list is told so, and nothing about the RSVP is shown to whoever typed the address.
  const alreadyView = () => narrow(`<div class="done ev-done"><div class="done-icon">${icon('check')}</div><h2>You are already on the list</h2><p class="muted">We have emailed your RSVP to you again. Open it to change or cancel.</p></div>`);

  // ---------- at the door ----------
  let walkIn = false, welcome = null, tried = '';
  function doorView() {
    if (welcome) return narrow(`<div class="done ev-done"><div class="done-icon">${icon('check')}</div><h2>Welcome${welcome.first_name ? `, ${esc(welcome.first_name)}` : ''}!</h2><p class="muted">${welcome.already ? 'You were already checked in.' : `You are checked in${welcome.party_size > 1 ? `, party of ${welcome.party_size}` : ''}.`} Enjoy ${esc(ev.name)}.</p><div class="actions"><button class="btn btn-ghost" data-next>Check in someone else</button></div></div>`);
    const shut = { off: ['Please see our team', 'A member of our team will check you in.'], early: ['Check-in is not open yet', 'It opens two hours before the event starts.'], over: ['Check-in is closed', 'This event has ended.'] }[D.door];
    if (shut) return narrow(`<div class="step-head"><h2>${shut[0]}</h2><p>${shut[1]}</p></div><h3 class="ev-h3">${esc(ev.name)}</h3>${facts()}`);
    if (walkIn) return narrow(`<div class="step-head"><h2>Join us today</h2><p>Tell us who you are and you are in.</p></div>${err()}<form id="walk" novalidate>${contactFields(true)}<p class="muted small">An email or a mobile number is enough.</p>
      <button class="btn btn-primary btn-lg btn-block" ${busy ? 'disabled' : ''}>Check me in</button><button type="button" class="btn btn-link btn-block" data-back>Back</button></form>`);
    return narrow(`<div class="step-head"><h2>Check in</h2><p>${esc(ev.name)}</p></div>${err()}<form id="door" novalidate><div class="field"><label for="contact">The email or mobile number you signed up with</label>
      <input class="input" id="contact" name="contact" autocomplete="email" autocapitalize="off" value="${esc(tried)}"></div><button class="btn btn-primary btn-lg btn-block" ${busy ? 'disabled' : ''}>I'm here</button></form>
      ${D.walk_ins ? '<button type="button" class="btn btn-link btn-block ev-walk" data-walk>I have not signed up yet</button>' : ''}`);
  }

  function signView() {
    return `<div class="ev-sign"><div class="biz">${BL.logo(biz)}<div class="biz-name">${esc(biz.name)}</div></div><h1>${esc(ev.name)}</h1><p class="ev-sign-lead">Welcome! Scan to check in.</p><div class="ev-qr">${BLQR.svg(D.url)}</div>
      <p>Point your phone's camera at the code</p><button class="btn btn-primary ev-print" onclick="print()">Print this sign</button></div>`;
  }

  function render() { app.innerHTML = D.mode === 'sign' ? signView() : view === 'form' ? formView() : view === 'door' ? doorView() : view === 'already' ? alreadyView() : guestView(); }
  function remember(form) { for (const el of $$('input,select,textarea', form)) if (el.name) saved[el.name] = el.type === 'checkbox' ? el.checked : el.value; }
  function payload() {
    const out = { answers: {}, meta: BL.leadMeta() };
    for (const [k, v] of Object.entries(saved)) if (k.startsWith('answers.')) out.answers[k.slice(8)] = v; else out[k] = v;
    return out;
  }
  async function run(fn) {
    if (busy) return;
    busy = true; error = null; details = {}; render();
    try { await fn(); } catch (e) { error = e.message; details = e.details || {}; }
    busy = false; render();
    const bad = $('.has-error input, .has-error select, .has-error textarea') || (error && $('.form-error'));
    if (bad) { if (bad.focus) bad.focus(); bad.scrollIntoView({ block: 'center' }); }
  }
  const top = () => { try { $('.shell').scrollIntoView(); } catch (e) { /* nothing to scroll */ } };
  const update = (body, path = '') => run(async () => { const r = await api('POST', `/api/public/rsvp/${g.token}${path}`, body); g = r.guest; ev = r.event; if (path) view = 'guest'; });

  app.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.id === 'rsvp') {
      remember(f);
      if (D.preview) { error = 'This is a preview, so nothing was sent.'; return render(); }
      run(async () => {
        const r = await api('POST', `/api/public/b/${encodeURIComponent(biz.slug)}/event/${encodeURIComponent(ev.slug)}/rsvp`, payload());
        if (r.already) { view = 'already'; return; }
        g = r.guest; ev = r.event; view = 'new';
      }).then(top);
    }
    if (f.id === 'door') { tried = f.contact.value.trim(); if (!tried) return; run(async () => { const r = await api('POST', `/api/public/checkin/${D.token}`, { contact: tried }); if (!r.found) throw new Error(D.walk_ins ? 'We could not find that one. Try the other, or tap "I have not signed up yet".' : 'We could not find that one. Try the other, or see a member of our team.'); welcome = r; }); }
    if (f.id === 'walk') { remember(f); run(async () => { welcome = await api('POST', `/api/public/checkin/${D.token}/walk-in`, payload()); }); }
  });
  app.addEventListener('click', (e) => {
    const on = (s) => e.target.closest(s);
    if (on('[data-here]')) update({}, '/checkin');
    if (on('[data-going]')) update({ going: true });
    if (on('[data-cant]') && confirm('Take you off the list?')) update({ going: false });
    if (on('[data-walk]')) { walkIn = true; error = null; if (/@/.test(tried)) saved.email = tried; else if (tried) saved.phone = tried; render(); }
    if (on('[data-back]')) { walkIn = false; error = null; details = {}; render(); }
    if (on('[data-next]')) { welcome = null; walkIn = false; tried = ''; for (const k of Object.keys(saved)) delete saved[k]; render(); }
  });
  app.addEventListener('change', (e) => { if (e.target.id === 'party' && g && view !== 'form') update({ party_size: Number(e.target.value) }); });

  render();
})();
