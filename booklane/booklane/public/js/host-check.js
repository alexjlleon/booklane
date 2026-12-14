/* The host's one-tap answer to "how did the call go?", opened from the after-call text */
(function () {
  'use strict';
  const { esc, api, icons } = BL;
  const D = BL.data, app = document.getElementById('app');
  const shell = (inner, biz) => `<div class="shell"><div class="card booker" style="grid-template-columns:1fr;max-width:520px"><main class="booker-main" style="min-height:0">
    ${biz ? `<div class="biz" style="margin-bottom:18px">${BL.logo(biz)}<div class="biz-name">${esc(biz.name)}</div></div>` : ''}${inner}</main></div></div>${BL.powered()}`;

  if (D.expired || !D.call) {
    app.innerHTML = shell('<div class="step-head"><h2>This link has expired</h2><p>You can still mark how the call went on the Bookings page, under Past.</p></div><div class="actions"><a class="btn btn-primary" href="/app#/bookings?scope=past">Open Bookings</a></div>');
    return;
  }

  const call = D.call, biz = D.business, noun = call.noun || 'call';
  const CHOICES = [
    ['booked', 'Booked', `They booked on the ${noun}. No more follow-ups chasing them.`],
    ['not_booked', 'Not booked', 'They showed up but have not booked yet. Starts the follow-ups for people still deciding.'],
    ['no_show', `Missed ${noun}`, 'They did not show up. Starts the "sorry we missed you" follow-ups.'],
    ['invalid', 'Wrong department', `Not a sales ${noun}: meant for another department, or already a client. No follow-ups.`],
  ];
  const LABEL = Object.fromEntries(CHOICES.map(([k, l]) => [k, l]));
  let outcome = call.outcome, busy = null, error = null, note = null, changing = !call.outcome;

  function render() {
    const when = `${BL.fmtDate(call.start, call.timezone)} at ${BL.fmtTime(call.start, call.timezone)}`;
    const head = `<div class="step-head"><h2>How did the ${esc(noun)} go?</h2><p><b>${esc(call.name)}</b>${call.event_name ? ` · ${esc(call.event_name)}` : ''}<br>${esc(when)}${call.host ? ` · with ${esc(call.host)}` : ''}</p></div>`;
    let inner;
    if (call.status === 'cancelled') {
      inner = `${head}<p class="muted">This ${esc(noun)} was cancelled, so there is nothing to mark.</p>`;
    } else if (!changing) {
      inner = `<div class="done"><div class="done-icon">${icons.check}</div><h2>Marked: ${esc(LABEL[outcome] || outcome)}</h2>
        <p class="muted"><b>${esc(call.name)}</b>${call.event_name ? ` · ${esc(call.event_name)}` : ''}<br>${esc(when)}</p>
        ${note ? `<p class="small">${esc(note)}</p>` : ''}
        <div class="actions" style="margin-top:14px"><button type="button" class="btn btn-link" data-change>Change the answer</button></div></div>`;
    } else {
      inner = `${head}${error ? `<div class="form-error">${esc(error)}</div>` : ''}
        <div class="hc-choices">${CHOICES.map(([k, label, hint]) => `<button type="button" class="hc-choice${k === outcome ? ' on' : ''}" data-answer="${k}" ${busy ? 'disabled' : ''}>
          <span class="hc-label">${busy === k ? '<span class="spinner"></span> ' : ''}${esc(label)}</span><span class="hc-hint">${esc(hint)}</span></button>`).join('')}</div>`;
    }
    app.innerHTML = shell(inner, biz);
  }

  app.addEventListener('click', async (e) => {
    if (e.target.closest('[data-change]')) { changing = true; error = null; return render(); }
    const b = e.target.closest('[data-answer]');
    if (!b || busy) return;
    busy = b.dataset.answer; error = null; render();
    try {
      const r = await api('POST', `/api/public/host-check/${encodeURIComponent(D.token)}`, { answer: busy });
      outcome = r.outcome; changing = false;
      note = r.already_booked ? 'They have already booked, so they stay marked as booked and nobody chases them.'
        : r.follow_ups_queued ? `${r.follow_ups_queued} follow-up message${r.follow_ups_queued === 1 ? '' : 's'} scheduled.` : null;
    } catch (err) { error = err.message; }
    busy = null; render();
  });
  render();
})();
