/* "How did it go?": the vendor tells the company what the customer picked */
(function () {
  'use strict';
  const { esc, api, icons, $, $$ } = BL;
  const D = BL.data, app = document.getElementById('app');
  const shell = (inner) => `<div class="shell"><div class="card booker" style="grid-template-columns:1fr;max-width:640px"><main class="booker-main" style="min-height:0">${inner}</main></div></div>${BL.powered()}`;
  if (D.expired) { app.innerHTML = shell('<div class="step-head"><h2>This link has expired</h2><p>You can still tell us how it went from your own page.</p></div><a class="btn btn-primary" href="/partner">Open my appointments</a>'); return; }
  const r = D.recap, biz = D.business;
  const d = Object.assign({ menus: [] }, r.data || {});
  let done = false, busy = false, error = null;
  const when = `${BL.fmtDate(r.start, r.timezone)} at ${BL.fmtTime(r.start, r.timezone)}`;
  const head = `<div style="margin-bottom:18px">${BL.cobrand(biz, r.vendor)}</div>`;
  const choice = (name, opts) => `<div class="options list" role="radiogroup">${opts.map(([v, l]) => `<label class="opt radio ${d[name] === v ? 'is-on' : ''}"><input type="radio" name="${name}" value="${v}" ${d[name] === v ? 'checked' : ''}><span class="tick"></span><span>${esc(l)}</span></label>`).join('')}</div>`;
  const text = (k, label, ph, rows) => `<div class="field"><label for="r-${k}">${esc(label)}</label><textarea class="textarea" id="r-${k}" name="${k}" rows="${rows || 3}" placeholder="${esc(ph || '')}">${esc(d[k] || '')}</textarea></div>`;
  const num = (k, label, ph) => `<div class="field"><label for="r-${k}">${esc(label)}</label><input class="input" id="r-${k}" name="${k}" inputmode="decimal" value="${esc(d[k] == null ? '' : d[k])}" placeholder="${esc(ph || '')}"></div>`;

  function render() {
    if (r.status === 'cancelled' || !r.started) {
      app.innerHTML = shell(`${head}<div class="step-head"><h2>${r.status === 'cancelled' ? 'This one was cancelled' : 'Not yet!'}</h2><p>${r.status === 'cancelled' ? 'There is nothing to tell us.' : `${esc(r.name)}'s ${esc(r.meeting)} is ${esc(when)}. Open this link again afterwards.`}</p></div>`); return;
    }
    if (done) {
      app.innerHTML = shell(`${head}<div class="done"><div class="done-icon">${icons.check}</div><h2>Thank you!</h2><p class="muted">${esc(biz.name)} has it. If anything changes, open the same link and update it.</p>
        <div class="actions" style="margin-top:18px"><button class="btn btn-ghost" data-again>Change something</button><a class="btn btn-ghost" href="/partner">My appointments</a></div></div>`); return;
    }
    const held = d.attended === 'held';
    app.innerHTML = shell(`${head}<div class="step-head"><h2>How did ${esc(r.name)}'s ${esc(r.meeting)} go?</h2><p>${esc(when)}${r.submitted_at ? '. You already answered; change anything below.' : ''}</p></div>
      ${error ? `<div class="form-error" role="alert">${esc(error)}</div>` : ''}
      <form novalidate><div class="field"><label>Did it happen?</label>${choice('attended', [['held', 'Yes, they came'], ['no_show', 'No, they did not show up']])}</div>
      ${held ? `<div class="field"><label>Where did they land?</label>${choice('decision', [['chose', 'They chose us'], ['deciding', 'Still deciding'], ['passed', 'Not going with us']])}</div>
        ${r.menus.length ? `<div class="field"><label>What did they pick?</label><div class="rc-chips">${r.menus.map((m) => `<label><input type="checkbox" name="menus" value="${esc(m)}" ${d.menus.includes(m) ? 'checked' : ''}>${esc(m)}</label>`).join('')}</div></div>` : ''}
        ${text('selections', r.menus.length ? 'Details of what they picked' : 'What did they pick?', 'Menu, dishes, service style, bar, rentals...', 4)}
        <div class="grid-2">${num('guest_count', 'Guest count', '150')}${num('price_per_person', 'Price per person ($)', '48')}</div>
        ${num('total', 'Estimated total ($)', '7,200')}
        ${text('dietary', 'Allergies and dietary needs', '', 2)}
        ${text('next_steps', 'What happens next?', 'Sending a proposal Friday, second visit booked...', 2)}` : ''}
      ${d.attended ? text('notes', held ? `Anything ${biz.name} should know?` : 'Anything to add?', '', 3) : ''}
      <button class="btn btn-primary btn-lg" style="width:100%;margin-top:6px" ${busy || !d.attended ? 'disabled' : ''}>${busy ? '<span class="spinner"></span>' : ''}${r.submitted_at ? 'Save changes' : `Send to ${esc(biz.name)}`}</button></form>`);
  }
  app.addEventListener('input', (e) => {
    const t = e.target; if (!t.name) return;
    if (t.type === 'radio') { d[t.name] = t.value; error = null; if (t.name === 'attended') return render(); $$(`input[name="${t.name}"]`, app).forEach((x) => x.closest('.opt').classList.toggle('is-on', x.checked)); return; }
    if (t.name === 'menus') { d.menus = $$('input[name="menus"]:checked', app).map((x) => x.value); return; }
    d[t.name] = t.value;
  });
  app.addEventListener('click', (e) => { if (e.target.closest('[data-again]')) { done = false; render(); } });
  app.addEventListener('submit', async (e) => {
    e.preventDefault(); if (busy) return;
    busy = true; error = null; render();
    try { await api('POST', `/api/public/recap/${D.token}`, d); r.submitted_at = r.submitted_at || new Date().toISOString(); done = true; } catch (err) { error = err.message; }
    busy = false; render(); window.scrollTo(0, 0);
  });
  render();
})();
