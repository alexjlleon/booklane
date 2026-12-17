/* Admin views: quote catalog, team, settings */
(function () {
  'use strict';
  const { esc, api, $, $$ } = A;
  const isAdmin = () => ['owner', 'admin'].includes(A.me.business.role);

  // ---------- Quote catalog ----------
  const PRICING = { flat: 'Flat price', hourly: 'Per hour', per_unit: 'Per unit (lights, guests…)' };
  const MODES = { base: 'Sets the price (packages / tiers)', add: 'Adds a flat amount', per_unit: 'Adds per hour / unit' };

  function serviceEditor(svc) {
    const s = JSON.parse(JSON.stringify(svc));
    const render = (el) => {
      el.innerHTML = `<div class="drawer-head"><div><div class="small muted">Quote catalog</div><h2>${s.id ? esc(s.name) : 'New service'}</h2></div><button class="icon-x" data-close-drawer aria-label="Close">×</button></div>
        <div class="panel" id="svc-basics">
          <div class="grid-2">${A.field('Name', A.input('name', s.name))}${A.field('Category', A.input('category', s.category, 'placeholder="e.g. Photo & Video"'))}</div>
          ${A.field('Description', A.textarea('description', s.description, 'rows="2"'))}
          <div class="grid-2">${A.field('Badge (optional)', A.input('badge', s.badge, 'placeholder="Most popular"'))}${A.field('Pricing', A.select('pricing_type', s.pricing_type, PRICING))}</div>
          <div class="grid-2">${A.field(s.option_groups.some((g) => g.mode === 'base') ? 'Base price (replaced by package)' : s.pricing_type === 'flat' ? 'Price' : 'Price per ' + (s.pricing_type === 'hourly' ? 'hour' : 'unit'), A.input('base_price', s.base_price, 'type="number" min="0" step="0.01" data-type="number"'))}
            ${s.pricing_type !== 'flat' ? A.field('Unit label', A.input('unit_label', s.unit_label, 'placeholder="hours, lights, guests"')) : '<div></div>'}</div>
          ${s.pricing_type !== 'flat' ? `<div class="grid-2" style="grid-template-columns:1fr 1fr 1fr">${A.field('Minimum', A.input('min_qty', s.min_qty, 'type="number" min="1" data-type="number"'))}${A.field('Maximum', A.input('max_qty', s.max_qty, 'type="number" min="1" data-type="number"'))}${A.field('Default', A.input('default_qty', s.default_qty, 'type="number" min="1" data-type="number"'))}</div>` : ''}
          ${A.toggle('active', s.active, 'Show in quote builder')}
        </div>
        <div class="panel"><div class="panel-head"><div><h2>Options</h2><p class="desc" style="margin:0">Packages, tiers or choices. Use "Sets the price" for packages.</p></div><button class="btn btn-ghost btn-sm" data-add-group>+ Option group</button></div>
          ${s.option_groups.map((g, gi) => `<div class="q-edit" data-g="${gi}"><div class="row between"><b class="small">Group ${gi + 1}</b><button class="icon-x" data-rm-group>×</button></div>
            <div class="grid-2">${A.field('Group name', `<input class="input" data-gf="name" value="${esc(g.name)}">`)}${A.field('How it prices', `<select class="select" data-gf="mode">${Object.entries(MODES).map(([k, v]) => `<option value="${k}" ${g.mode === k ? 'selected' : ''}>${v}</option>`).join('')}</select>`)}</div>
            <div class="row" style="margin-bottom:10px">${A.toggle('_', g.required, 'Must pick one').replace('data-bind="_"', 'data-gf="required"')}${A.toggle('_', g.multi, 'Can pick several').replace('data-bind="_"', 'data-gf="multi"')}</div>
            ${g.choices.map((c, ci) => `<div class="interval" data-c="${ci}" style="margin-bottom:6px"><input class="input" style="flex:2;min-width:140px" placeholder="Choice name" data-cf="name" value="${esc(c.name)}"><input class="input" style="width:110px" type="number" step="0.01" placeholder="Price" data-cf="price" value="${c.price}">
              <input class="input" style="flex:3;min-width:160px" placeholder="What's included (optional)" data-cf="description" value="${esc(c.description || '')}"><label class="check" title="Default"><input type="radio" name="def-${gi}" data-cf="default" ${c.default ? 'checked' : ''}>Default</label><button class="icon-x" data-rm-choice>×</button></div>`).join('')}
            <button class="btn btn-link btn-sm" data-add-choice>+ Add choice</button></div>`).join('') || '<p class="muted small">No options. The service is sold at its base price.</p>'}
        </div>
        <div class="panel"><div class="panel-head"><div><h2>Add-ons</h2><p class="desc" style="margin:0">Extras customers can tick on.</p></div><button class="btn btn-ghost btn-sm" data-add-addon>+ Add-on</button></div>
          ${s.addons.map((a, ai) => `<div class="interval" data-a="${ai}" style="margin-bottom:6px"><input class="input" style="flex:2;min-width:160px" placeholder="Add-on name" data-af="name" value="${esc(a.name)}"><input class="input" style="width:110px" type="number" step="0.01" placeholder="Price" data-af="price" value="${a.price}">
            <label class="small muted">Max qty</label><input class="input" style="width:80px" type="number" min="1" data-af="max" value="${a.max || 1}">
            ${s.pricing_type !== 'flat' ? `<select class="select" data-af="per" style="width:auto"><option value="each" ${a.per !== 'unit' ? 'selected' : ''}>each</option><option value="unit" ${a.per === 'unit' ? 'selected' : ''}>per ${esc(s.unit_label || 'unit')}</option></select>` : ''}
            <button class="icon-x" data-rm-addon>×</button></div>`).join('') || '<p class="muted small">No add-ons.</p>'}
        </div>
        <div class="row between" style="margin-top:16px"><span class="small muted" id="svc-preview"></span><div class="row"><button class="btn btn-ghost" data-close-drawer>Cancel</button><button class="btn btn-primary" data-save-svc>Save service</button></div></div>`;
      const pv = $('#svc-preview', el); if (pv) pv.textContent = `Starts at ${A.money(window.BLPricing.startingPrice(s))}`;
    };
    A.drawer('', (el) => {
      render(el);
      const syncBasics = () => Object.assign(s, A.collect($('#svc-basics', el)));
      el.addEventListener('input', (e) => {
        const t = e.target;
        const g = t.closest('[data-g]'), c = t.closest('[data-c]'), a = t.closest('[data-a]');
        if (t.dataset.gf) { const grp = s.option_groups[Number(g.dataset.g)]; grp[t.dataset.gf] = t.type === 'checkbox' ? t.checked : t.value; }
        else if (t.dataset.cf) { const grp = s.option_groups[Number(g.dataset.g)]; const ch = grp.choices[Number(c.dataset.c)]; if (t.dataset.cf === 'default') grp.choices.forEach((x, i) => (x.default = i === Number(c.dataset.c))); else ch[t.dataset.cf] = t.dataset.cf === 'price' ? Number(t.value) : t.value; }
        else if (t.dataset.af) { const ad = s.addons[Number(a.dataset.a)]; ad[t.dataset.af] = ['price', 'max'].includes(t.dataset.af) ? Number(t.value) : t.value; }
        else if (t.closest('#svc-basics')) syncBasics();
        const pv = $('#svc-preview', el); if (pv) pv.textContent = `Starts at ${A.money(window.BLPricing.startingPrice(s))}`;
      });
      el.addEventListener('change', (e) => { if (e.target.dataset.bind === 'pricing_type' || e.target.dataset.gf === 'mode') { syncBasics(); render(el); } });
      el.addEventListener('click', async (e) => {
        const t = e.target.closest('button'); if (!t) return;
        const g = t.closest('[data-g]');
        syncBasics();
        if (t.hasAttribute('data-add-group')) { s.option_groups.push({ id: '', name: 'Package', mode: 'base', required: true, multi: false, choices: [{ id: '', name: 'Standard', price: 0, default: true }] }); render(el); }
        if (t.hasAttribute('data-rm-group')) { s.option_groups.splice(Number(g.dataset.g), 1); render(el); }
        if (t.hasAttribute('data-add-choice')) { s.option_groups[Number(g.dataset.g)].choices.push({ id: '', name: '', price: 0 }); render(el); }
        if (t.hasAttribute('data-rm-choice')) { s.option_groups[Number(g.dataset.g)].choices.splice(Number(t.closest('[data-c]').dataset.c), 1); render(el); }
        if (t.hasAttribute('data-add-addon')) { s.addons.push({ id: '', name: '', price: 0, max: 1, per: 'each' }); render(el); }
        if (t.hasAttribute('data-rm-addon')) { s.addons.splice(Number(t.closest('[data-a]').dataset.a), 1); render(el); }
        if (t.hasAttribute('data-save-svc')) {
          s.option_groups.forEach((gr) => { gr.id = gr.id || gr.name; gr.choices.forEach((c) => (c.id = c.id || c.name)); });
          s.addons.forEach((ad) => (ad.id = ad.id || ad.name));
          await A.guard(() => (s.id ? api('PATCH', `/services/${s.id}`, s) : api('POST', '/services', s)), 'Service saved');
          A.closeDrawer(); A.render();
        }
      });
    });
  }

  // ---------- Spreadsheet import ----------
  function importDrawer() {
    let file = null, parsed = null;
    A.drawer(`<div class="drawer-head"><div><div class="small muted">Quote catalog</div><h2>Import a spreadsheet</h2></div><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div>
      <div>
        <p class="desc">Upload an .xlsx or .csv. The first row should be column headings. A sheet named <b>Bundles</b> is read as bundle pricing; everything else is read as services.</p>
        <div class="panel" style="padding:12px;margin-bottom:14px"><div class="small"><b>Services columns:</b> Category, Service, Description, Price, Unit, Min, Max<br><b>Bundles columns:</b> Bundle, Services (separated by ;), Type (price / amount / percent), Value</div>
          <a class="btn btn-link btn-sm" href="#" data-sample>Download a template</a></div>
        <input type="file" id="imp-file" class="input" accept=".xlsx,.csv,.tsv,.txt">
        <div id="imp-out" style="margin-top:14px"></div>
      </div>
      <div class="row" style="justify-content:flex-end;gap:8px;margin-top:18px"><button class="btn btn-ghost" data-close-drawer>Cancel</button><button class="btn btn-primary" id="imp-go" disabled>Preview</button></div>`,
    (el) => {
      const out = $('#imp-out', el), go = $('#imp-go', el);
      $('#imp-file', el).addEventListener('change', (ev) => { file = ev.target.files[0] || null; parsed = null; go.disabled = !file; go.textContent = 'Preview'; out.innerHTML = ''; });
      $('[data-sample]', el).addEventListener('click', (ev) => {
        ev.preventDefault();
        const csv = 'Category,Service,Description,Price,Unit,Min,Max\nEntertainment,DJ / MC,5 hours of coverage,1200,flat,,\nEntertainment,Photo Booth,3 hour open-air booth,800,flat,,\nLighting,Uplighting,Per fixture,25,per unit,8,40\n';
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = 'catalog-template.csv'; a.click();
      });
      go.addEventListener('click', async () => {
        if (!file) return;
        const mode = ($('[name=imp-mode]:checked', el) || {}).value || 'merge';
        go.disabled = true; go.textContent = parsed ? 'Importing…' : 'Reading…';
        try {
          const data = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(file); });
          const r = await api('POST', '/services/import', { filename: file.name, data, mode, confirm: !!parsed });
          if (r.preview) {
            parsed = r;
            out.innerHTML = previewHtml(r);
            go.textContent = 'Import';
          } else {
            A.toast(`Imported ${r.added} new and ${r.updated} updated service${r.added + r.updated === 1 ? '' : 's'}${r.bundles ? `, ${r.bundles} bundle${r.bundles === 1 ? '' : 's'}` : ''}${r.packages_hidden ? `. ${r.packages_hidden} ready-made package${r.packages_hidden === 1 ? ' was' : 's were'} hidden, because the bundle prices now cover them` : ''}`);
            A.closeDrawer(); A.render();
            return;
          }
        } catch (err) { out.innerHTML = `<div class="warn-box">${esc(err.message)}</div>`; go.textContent = 'Preview'; parsed = null; }
        go.disabled = false;
      });
    });
  }

  function previewHtml(r) {
    const svc = r.services.map((s) => `<tr><td>${esc(s.category || '')}</td><td>${esc(s.name)}</td><td>${A.money(s.base_price)}</td><td class="small muted">${s.pricing_type === 'per_unit' ? `per ${esc(s.unit_label || 'unit')} (${s.min_qty}–${s.max_qty})` : 'flat'}</td></tr>`).join('');
    const bun = r.bundles.map((b) => `<tr><td>${esc(b.name)}</td><td class="small">${esc((b.service_names || []).join(', ')) || `any ${b.min_services} services`}</td><td>${b.type === 'percent' ? `${b.value}% off` : b.type === 'amount' ? `${A.money(b.value)} off` : A.money(b.value)}</td></tr>`).join('');
    return `${r.warnings.length ? `<div class="warn-box" style="margin-bottom:12px"><b>Check these:</b><ul style="margin:6px 0 0 16px">${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}
      <h3 style="margin:0 0 6px">${r.services.length} service${r.services.length === 1 ? '' : 's'}</h3>
      ${svc ? `<div class="table-wrap"><table class="t"><thead><tr><th>Category</th><th>Service</th><th>Price</th><th>Pricing</th></tr></thead><tbody>${svc}</tbody></table></div>` : '<p class="muted small">None found.</p>'}
      ${bun ? `<h3 style="margin:16px 0 6px">${r.bundles.length} bundle${r.bundles.length === 1 ? '' : 's'}</h3><div class="table-wrap"><table class="t"><thead><tr><th>Bundle</th><th>Applies to</th><th>Price / discount</th></tr></thead><tbody>${bun}</tbody></table></div>
        <p class="small muted" style="margin-top:6px">Importing bundles replaces the bundle list in Settings → Quotes.</p>` : ''}
      <div class="panel" style="padding:12px;margin-top:16px"><label class="label">What should happen to services already in your catalog?</label>
        <label class="check"><input type="radio" name="imp-mode" value="merge" checked><span>Update matching names, keep everything else</span></label>
        <label class="check"><input type="radio" name="imp-mode" value="replace"><span>Also hide services that are not in this file</span></label></div>`;
  }

  A.route('/catalog', {
    title: 'Quote catalog',
    async render() {
      const [rows, biz] = await Promise.all([api('GET', '/services'), api('GET', '/business')]);
      A.cache.services = rows;
      const qs = biz.settings.quote;
      return `<div class="topbar"><div><h1>Quote catalog</h1><div class="sub">Services, packages and add-ons customers can build a quote from.</div></div>
        <div class="tools"><a class="btn btn-ghost" href="/b/${esc(A.me.business.slug)}/quote" target="_blank">Preview builder</a>${isAdmin() ? '<button class="btn btn-ghost" data-import>Import spreadsheet</button><button class="btn btn-primary" data-new>+ Add service</button>' : ''}</div></div>
        ${qs.enabled ? '' : '<div class="warn-box" style="margin-bottom:16px">The quote builder is turned off. Turn it on in <a href="#/settings/quote">Settings → Quotes</a>.</div>'}
        <div class="panel" style="padding:0">${rows.length ? rows.map((s, i) => `<div class="svc-row"><div class="row" style="flex-direction:column;gap:0">${isAdmin() ? `<button class="icon-x" data-up="${i}" ${i === 0 ? 'disabled' : ''} title="Move up">↑</button><button class="icon-x" data-down="${i}" ${i === rows.length - 1 ? 'disabled' : ''} title="Move down">↓</button>` : ''}</div>
          <div class="grow"><div class="row"><b>${esc(s.name)}</b>${s.badge ? `<span class="pill quoted">${esc(s.badge)}</span>` : ''}${s.active ? '' : '<span class="pill">Hidden</span>'}</div>
            <div class="small muted">${esc(s.category || 'No category')} · ${esc(PRICING[s.pricing_type])} · ${s.option_groups.reduce((a, g) => a + g.choices.length, 0)} options · ${s.addons.length} add-ons</div></div>
          <div class="num"><b>from ${A.money(window.BLPricing.startingPrice(s))}</b></div>
          ${isAdmin() ? `<button class="btn btn-ghost btn-sm" data-edit="${s.id}">Edit</button><button class="icon-x" data-del="${s.id}" title="Delete">×</button>` : ''}</div>`).join('')
          : '<div class="empty-state"><h3>No services yet</h3><p>Add your first service with its packages and add-ons.</p></div>'}</div>
        <div class="panel"><div class="panel-head"><div><h2>Pricing rules</h2><p class="desc" style="margin:0">Tax ${Number(qs.tax_rate) || 0}% · Deposit ${qs.deposit_type === 'flat' ? A.money(qs.deposit_value) : (Number(qs.deposit_value) || 0) + '%'} · ${esc(((qs.bundles || []).map((b) => b.name || (b.type === 'price' ? 'Bundle price' : 'Bundle discount')).concat((qs.bundle_discounts || []).map((b) => `${Number(b.percent)}% off ${Number(b.min_services)}+`))).join(', ') || 'No bundles')}</p></div><a class="btn btn-ghost btn-sm" href="#/settings/quote">Edit rules</a></div></div>`;
    },
    mount(root) {
      root.addEventListener('click', async (e) => {
        const rows = A.cache.services;
        const t = e.target.closest('button'); if (!t) return;
        if (t.hasAttribute('data-import')) importDrawer();
        if (t.hasAttribute('data-new')) serviceEditor({ name: '', category: '', description: '', pricing_type: 'flat', base_price: 0, unit_label: '', min_qty: 1, max_qty: 1, default_qty: 1, option_groups: [], addons: [], active: true, badge: '' });
        if (t.dataset.edit) serviceEditor(rows.find((s) => String(s.id) === t.dataset.edit));
        if (t.dataset.del && confirm('Delete this service? Existing quotes keep their line items.')) { await A.guard(() => api('DELETE', `/services/${t.dataset.del}`), 'Deleted'); A.render(); }
        if (t.dataset.up || t.dataset.down) {
          const i = Number(t.dataset.up || t.dataset.down), j = t.dataset.up ? i - 1 : i + 1;
          const ids = rows.map((s) => s.id); [ids[i], ids[j]] = [ids[j], ids[i]];
          await A.guard(() => api('POST', '/services/reorder', { ids })); A.render();
        }
      });
    },
  });

  // ---------- Team ----------
  // ---------- Log in as a teammate ----------
  A.canActAs = (person) => isAdmin() && person && person.id !== A.me.user.id && (person.status || 'active') === 'active'
    && (person.role !== 'owner' || A.me.business.role === 'owner') && !person.super_admin && !A.me.acting_as;
  A.loginAs = async (id, name) => {
    if (!confirm(`Log in as ${name}?\n\nYou will see Availvo exactly as they do and can change their hours, booking pages and calls. Everything you change is recorded under your name, and they can see it on their Account page. It ends by itself after 2 hours, or press "Back to my account".`)) return;
    await A.guard(() => api('POST', `/team/${id}/login-as`, {}));
    A.me = await api('GET', '/auth/me');
    A.go('#/');
  };

  // ---------- A teammate's calendars, set up by an admin ----------
  const SHARE_HELP = `<ol class="small" style="margin:6px 0 0;padding-left:18px;line-height:1.6">
      <li>In Outlook, they right-click their calendar, then <b>Sharing and permissions</b> (on the web: <b>Share</b>).</li>
      <li>They add you and choose <b>Can edit</b>, then Share.</li>
      <li>Come back here and press <b>Check again</b>.</li></ol>
    <p class="small muted" style="margin:8px 0 0">As the Microsoft 365 admin you can also grant this yourself in Exchange admin, without asking them. Without sharing, Availvo still sees when they are busy but cannot add bookings to their calendar.</p>`;

  A.teamCalendars = async (userId, done) => {
    let d;
    try { d = await api('GET', `/team/${userId}/calendars`); } catch (e) { A.toast(e.message, true); return; }
    const conns = (list) => (list.length ? `<div class="stack" style="gap:10px">${list.map((c) => `<div style="border:1px solid var(--line);border-radius:12px;padding:12px 14px">
        <div class="row between" style="gap:10px;align-items:flex-start"><div><b>${esc(c.account_email || c.provider)}</b>
          <div class="small muted">${c.shared ? `Through ${esc(c.via_name || 'an admin')}'s Outlook${c.via_email ? ` (${esc(c.via_email)})` : ''}` : `${c.provider === 'google' ? 'Google Calendar' : 'Outlook'}, signed in by ${esc(d.person.name)}`}</div></div>${A.accessPill(c.access_level)}</div>
        ${c.last_error ? `<div class="small" style="margin-top:6px;color:${c.shared && c.access_level && c.access_level !== 'none' ? 'var(--warn)' : 'var(--err)'}">${esc(c.last_error)}</div>` : ''}
        <div class="row" style="gap:18px;flex-wrap:wrap;margin-top:10px">${A.toggle('_', c.check_busy, 'Check for conflicts').replace('data-bind="_"', `data-tconn="${c.id}" data-k="check_busy"`)}
          ${A.toggle('_', c.write_events, 'Add new bookings here').replace('data-bind="_"', `data-tconn="${c.id}" data-k="write_events"`)}</div>
        <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:10px">${c.shared ? `<button type="button" class="btn btn-ghost btn-sm" data-tcheck="${c.id}">Check again</button>` : ''}<button type="button" class="btn btn-ghost btn-sm" data-tbusy="${c.id}">What is it blocking?</button><button type="button" class="btn btn-danger btn-sm" data-tremove="${c.id}">Remove</button></div>
      </div>`).join('')}</div>` : `<p class="muted">${esc(d.person.name)} has no calendar connected, so only their weekly hours and existing bookings decide when they are free.</p>`);
    const linkForm = () => {
      if (!d.microsoft_ready) return '<div class="warn-box">Outlook is not set up on this server.</div>';
      if (!d.sources.length) return `<div class="warn-box">First connect your own Outlook on <a href="#/calendars">Calendars</a>. Their calendar is then reached through yours, with no password of theirs.</div>`;
      return `<form id="share-form" class="stack">
        ${A.field('Their Outlook address', `<input class="input" name="mailbox" type="email" value="${esc(d.person.email)}">`)}
        ${d.sources.length > 1 ? A.field('Through your Outlook', `<select class="select" name="source_id">${d.sources.map((x) => `<option value="${x.id}">${esc(x.account_email || 'Outlook')}</option>`).join('')}</select>`) : `<input type="hidden" name="source_id" value="${d.sources[0].id}"><p class="small muted" style="margin:0">Through your Outlook, ${esc(d.sources[0].account_email || '')}.</p>`}
        <div><button class="btn btn-primary">Link their calendar</button></div></form>`;
    };
    const paint = (el) => {
      el.innerHTML = `<div class="drawer-head"><div><div class="small muted">Calendars</div><h2>${esc(d.person.name)}</h2></div><button class="icon-x" data-close-drawer aria-label="Close">&times;</button></div>
        <div class="panel"><h3 style="margin-top:0">Connected</h3>${conns(d.connections)}<div data-tbusy-out style="margin-top:12px"></div></div>
        <div class="panel"><h3 style="margin-top:0">Link their Outlook through yours</h3>
          <p class="desc">For people on your Microsoft 365. Availvo reads their busy times and puts their bookings on their calendar using your Outlook sign-in, so they never have to sign in and nothing breaks if their password changes.</p>
          ${linkForm()}<details style="margin-top:12px"><summary class="small"><b>How they share their calendar with you</b></summary>${SHARE_HELP}</details></div>
        <div class="panel"><h3 style="margin-top:0">Or have them connect it</h3><p class="desc" style="margin:0">${esc(d.person.name)} can connect Google or Outlook themselves on Calendars${A.canActAs({ id: d.person.id, role: 'host' }) ? ', or you can log in as them and do it with their sign-in' : ''}.</p></div>`;
    };
    A.drawer('', (el) => {
      paint(el);
      const refresh = (r) => { if (r && r.connections) d.connections = r.connections; paint(el); if (done) done(); };
      el.addEventListener('submit', async (e) => {
        if (e.target.id !== 'share-form') return;
        e.preventDefault();
        const body = Object.fromEntries(new FormData(e.target));
        body.source_id = Number(body.source_id);
        try {
          const r = await api('POST', `/team/${userId}/calendars/shared`, body);
          A.toast(r.access === 'edit' ? 'Linked. Bookings will go on their calendar.' : r.ok === false ? `Saved, but: ${r.error}` : 'Linked. See the note about sharing.', r.ok === false || r.access === 'none');
          refresh(r);
        } catch (err) { A.toast(err.message, true); A.showErrors(e.target, err.details); }
      });
      el.addEventListener('change', async (e) => {
        const c = e.target.dataset.tconn;
        if (!c) return;
        try { refresh(await api('PATCH', `/team/${userId}/calendars/${c}`, { [e.target.dataset.k]: e.target.checked })); A.toast('Updated'); } catch (err) { A.toast(err.message, true); paint(el); }
      });
      el.addEventListener('click', async (e) => {
        const ck = e.target.closest('[data-tcheck]');
        if (ck) {
          ck.disabled = true; ck.textContent = 'Checking…';
          try { const r = await api('POST', `/team/${userId}/calendars/${ck.dataset.tcheck}/check`, {}); A.toast(r.ok === false ? r.error : r.access === 'edit' ? 'Shared with edit rights. All set.' : (r.note || 'Checked'), r.ok === false); refresh(r); } catch (err) { A.toast(err.message, true); paint(el); }
          return;
        }
        const rm = e.target.closest('[data-tremove]');
        if (rm) {
          if (!confirm(`Remove this calendar from ${d.person.name}?`)) return;
          try { refresh(await api('DELETE', `/team/${userId}/calendars/${rm.dataset.tremove}`)); A.toast('Removed'); } catch (err) { A.toast(err.message, true); }
          return;
        }
        const b = e.target.closest('[data-tbusy]');
        if (b) {
          const out = $('[data-tbusy-out]', el);
          out.innerHTML = '<p class="muted">Reading their calendar…</p>';
          try { out.innerHTML = A.busyReport(await api('GET', `/team/${userId}/calendars/${b.dataset.tbusy}/busy?days=14`)); } catch (err) { out.innerHTML = `<div class="warn-box">${esc(err.message)}</div>`; }
        }
      });
    });
  };

  A.route('/team', {
    title: 'People',
    async render() {
      const rows = await api('GET', '/team');
      return `<div class="topbar"><div><h1>People</h1><div class="sub">Who can take calls or manage this business. Group them into teams on <a href="#/org">Teams &amp; types</a>. Level decides who gets sales calls: 3 or more services go to Senior staff, 2 to Junior staff, 1 to Staff, stepping down a level when nobody is free. Senior staff can also create booking pages of their own, with their own link to hand out.</div></div></div>
        <div class="stack"><div class="panel" style="padding-bottom:6px"><div class="table-wrap"><table class="t"><thead><tr><th>Person</th><th>Role</th><th>Level</th><th>Teams</th><th>Setup</th><th></th></tr></thead><tbody>
          ${rows.map((m) => `<tr><td><b>${esc(m.name)}</b>${m.id === A.me.user.id ? ' <span class="small muted">(you)</span>' : ''}${m.status === 'invited' ? ' <span class="pill partial">Invite pending</span>' : ''}${m.super_admin ? ' <span class="pill booked" title="Can do anything, in every company on Availvo">Super admin</span>' : ''}<div class="small muted">${esc(m.email)}</div>
              ${isAdmin() ? `<input class="input btn-sm" style="margin-top:4px;max-width:190px" type="tel" data-phone="${m.id}" value="${esc(m.phone || '')}" placeholder="Mobile number" title="For the after-call text asking how the call went">` : (m.phone ? `<div class="small muted">${esc(m.phone)}</div>` : '')}</td>
            <td>${isAdmin() ? `<select class="select btn-sm" data-role="${m.id}" style="width:auto">${['host', 'admin', 'owner'].map((r) => `<option ${m.role === r ? 'selected' : ''}>${r}</option>`).join('')}</select>` : A.pill(m.role)}</td>
            <td>${isAdmin() ? `<select class="select btn-sm" data-level="${m.id}" style="width:auto" title="Decides who gets sales calls by how many services were picked">${[['senior', 'Senior staff'], ['junior', 'Junior staff'], ['staff', 'Staff']].map(([v, l]) => `<option value="${v}" ${(m.level || 'staff') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>` : `<span class="small">${esc({ senior: 'Senior staff', junior: 'Junior staff' }[m.level] || 'Staff')}</span>`}</td>
            <td class="small">${(m.teams || []).length ? m.teams.map((t) => `<span class="pill">${esc(t.name)}</span>`).join(' ') : '<span class="muted">—</span>'}</td>
            <td class="small">${m.has_hours ? '<span class="pill booked">Hours set</span>' : '<span class="pill partial">No hours</span>'} ${m.calendars.length ? `<span class="pill booked">${m.calendars.length} calendar</span>` : '<span class="pill">No calendar</span>'}</td>
            <td class="num">${isAdmin() ? `<div class="row" style="gap:6px;flex-wrap:wrap;justify-content:flex-end;min-width:150px"><a class="btn btn-ghost btn-sm" href="#/availability?user_id=${m.id}">Hours</a> <button type="button" class="btn btn-ghost btn-sm" data-cals="${m.id}">Calendars</button>${A.canActAs(m) ? ` <button type="button" class="btn btn-ghost btn-sm" data-loginas="${m.id}" data-name="${esc(m.name)}">Log in as</button>` : ''}${m.id !== A.me.user.id ? ` <button class="icon-x" data-remove="${m.id}" title="Remove">×</button>` : ''}</div>` : ''}</td></tr>`).join('')}</tbody></table></div></div>
        ${isAdmin() ? `<form class="panel" id="invite" style="max-width:560px"><h2>Invite a team member</h2><p class="desc">They get an email link to join and set their own password.</p>
          ${A.field('Name', '<input class="input" name="name">')}${A.field('Email', '<input class="input" name="email" type="email">')}
          ${A.field('Role', '<select class="select" name="role"><option value="host">Host (takes calls, sees leads)</option><option value="admin">Admin (manages settings)</option><option value="owner">Owner</option></select>')}
          <button class="btn btn-primary">Send invite</button><div id="invite-out" style="margin-top:12px"></div></form>` : ''}</div>`;
    },
    mount(root) {
      const f = $('#invite', root);
      if (f) f.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const r = await api('POST', '/team', Object.fromEntries(new FormData(f)));
          $('#invite-out', root).innerHTML = r.invite_url
            ? `<div class="warn-box">Invite created, but email is not set up on the server, so send them this link yourself:<div class="copy-row" style="margin-top:8px"><input class="input" readonly value="${esc(r.invite_url)}"><button type="button" class="btn btn-ghost btn-sm" data-copy="${esc(r.invite_url)}">Copy</button></div></div>`
            : '<div class="ok-box">Invite sent. They will show up here once they accept.</div>';
          if (!r.invite_url) setTimeout(() => A.render(), 1500);
        } catch (err) { A.toast(err.message, true); A.showErrors(f, err.details); }
      });
      root.addEventListener('change', async (e) => { const ph = e.target.dataset.phone; if (ph) { await A.guard(() => api('PATCH', `/team/${ph}`, { phone: e.target.value }), e.target.value.trim() ? 'Mobile number saved' : 'Mobile number removed').catch(() => {}); return; } const lv = e.target.dataset.level; if (lv) { await A.guard(() => api('PATCH', `/team/${lv}`, { level: e.target.value }), 'Level updated').catch(() => A.render()); return; } const r = e.target.dataset.role; if (r) { await A.guard(() => api('PATCH', `/team/${r}`, { role: e.target.value }), 'Role updated').catch(() => A.render()); } });
      root.addEventListener('click', async (e) => {
        const cal = e.target.closest('[data-cals]');
        if (cal) return A.teamCalendars(Number(cal.dataset.cals), () => {});
        const la = e.target.closest('[data-loginas]');
        if (la) return A.loginAs(Number(la.dataset.loginas), la.dataset.name);
        const r = e.target.closest('[data-remove]'); if (r && confirm('Remove this person from the business?')) { await A.guard(() => api('DELETE', `/team/${r.dataset.remove}`), 'Removed'); A.render(); } });
    },
  });

  // ---------- Settings ----------
  const TABS = { general: 'Business & page', brand: 'Brand kit', domain: 'Domain & email', leads: 'Leads & alerts', quote: 'Quotes', integrations: 'Integrations', emails: 'Email log' };
  const lines = (arr) => (arr || []).join('\n');

  async function settingsView(p) {
    const tab = p.tab || 'general';
    const b = await api('GET', '/business');
    A.cache.biz = b;
    const s = b.settings;
    const tabs = `<div class="tabs">${Object.entries(TABS).map(([k, v]) => `<a href="#/settings/${k}" class="${k === tab ? 'on' : ''}">${v}</a>`).join('')}</div>`;
    let body = '';
    let providerHost = '';
    if (tab === 'general') {
      body = `<div class="cols-even"><div class="panel"><h2>Business</h2>
        ${A.field('Business name', A.input('name', b.name))}
        ${A.field('Page link', `<div class="copy-row"><span class="small muted">/b/</span>${A.input('slug', b.slug)}</div>`, 'Changing this breaks links you already shared.')}
        ${A.field('Timezone', A.tzSelect('timezone', b.timezone))}
        <div class="grid-2">${A.field('Public email', A.input('email', b.email))}${A.field('Phone', A.input('phone', b.phone))}</div>
        ${A.field('Website', A.input('website', b.website))}
        <p class="help">Your logo, colours and fonts are on the <a href="#/settings/brand">Brand kit</a> tab.</p></div>
        <div class="panel"><h2>Page copy</h2>
        ${A.field('Tagline', A.input('settings.tagline', s.tagline))}
        ${A.field('Urgency message (optional)', A.input('settings.urgency_text', s.urgency_text, 'placeholder="Only 4 spots left this week"'))}
        ${A.field('Trust points (one per line)', `<textarea class="textarea" rows="3" data-bind="settings.trust_points" data-type="lines">${esc(lines(s.trust_points))}</textarea>`)}
        ${A.field('Privacy note', A.input('settings.privacy_note', s.privacy_note))}
        ${A.field('SMS consent text', A.textarea('settings.sms_consent_text', s.sms_consent_text, 'rows="3"'))}</div>
        <div class="panel"><h2>Check a date</h2><p class="desc">Adds a box under the calendar on booking pages and forms, so people can check one date without booking.</p>
        <div class="stack" style="margin-bottom:12px">${A.toggle('settings.date_check.meeting', s.date_check.meeting, 'Check a date for a meeting')}
        ${A.toggle('settings.date_check.event', s.date_check.event, 'Check a date for an event')}</div>
        <p class="help">Meetings use your real open times. Events use the booked event dates on the <a href="#/availability">Availability</a> page, so any date not on that list comes back as open. Keep the list up to date before turning this on.</p>
        ${A.field('When an event date is open (optional)', A.input('settings.date_check.available_text', s.date_check.available_text, 'maxlength="300"'), 'Use {date} for the date they picked.')}
        ${A.field('When an event date is booked (optional)', A.input('settings.date_check.taken_text', s.date_check.taken_text, 'maxlength="300"'), 'Leave these empty to use the standard wording.')}</div></div>`;
    } else if (tab === 'brand') {
      body = brandTab(b, await api('GET', '/brand/options'));
    } else if (tab === 'leads') {
      const L = s.leads, N = s.notifications;
      body = `<div class="cols-even"><div class="panel"><h2>Partial leads</h2><p class="desc">When someone stops partway, we keep what they entered and can alert you.</p>
        <div class="stack">${A.toggle('settings.leads.notify_team_on_partial', L.notify_team_on_partial, 'Email the team about partial leads')}
        ${A.toggle('settings.leads.partial_requires_contact', L.partial_requires_contact, 'Only alert when we have an email or phone')}
        ${A.field('Treat as abandoned after (minutes idle)', A.input('settings.leads.abandoned_after_min', L.abandoned_after_min, 'type="number" min="5" data-type="number"'))}
        ${A.toggle('settings.leads.send_recovery_email', L.send_recovery_email, 'Email the customer a “finish where you left off” link')}
        ${A.field('Send that email after (minutes idle)', A.input('settings.leads.recovery_delay_min', L.recovery_delay_min, 'type="number" min="10" data-type="number"'))}</div></div>
        <div class="panel"><h2>Notifications</h2>
        ${A.field('Team emails (one per line)', `<textarea class="textarea" rows="3" data-bind="settings.notifications.team_emails" data-type="lines">${esc(lines(N.team_emails))}</textarea>`, 'Leave blank to use the business email and owners.')}
        ${A.field('Contract requests go to (one per line)', `<textarea class="textarea" rows="2" data-bind="settings.notifications.contract_emails" data-type="lines">${esc(lines(N.contract_emails))}</textarea>`, 'When someone builds a quote and requests a contract. Leave blank to use the team emails.')}
        ${A.field('Text replies go to (one per line)', `<textarea class="textarea" rows="2" data-bind="settings.notifications.reply_emails" data-type="lines">${esc(lines(N.reply_emails))}</textarea>`, 'When a customer texts back, for example asking for a proposal. Leave blank to use the team emails.')}
        ${A.field('Unfinished leads go to (one per line)', `<textarea class="textarea" rows="2" data-bind="settings.notifications.partial_emails" data-type="lines">${esc(lines(N.partial_emails))}</textarea>`, 'Someone who started a booking, quote or form and left. Leave blank to use the team emails.')}
        ${A.field('Booking emails go to', A.select('settings.notifications.booking_emails_to', N.booking_emails_to === 'team' ? 'team' : 'host', { host: 'Only the person the call is with', team: 'That person and the team emails above' }), 'New, rescheduled and cancelled calls. People on a page\'s Always invite list get them either way.')}
        <div class="stack">${A.toggle('settings.notifications.notify_on_booking', N.notify_on_booking, 'New bookings')}${A.toggle('settings.notifications.notify_on_quote', N.notify_on_quote, 'New quotes')}
        ${A.toggle('settings.notifications.notify_on_contract', N.notify_on_contract, 'Contract requests')}${A.toggle('settings.notifications.notify_on_callback', N.notify_on_callback, 'Call back requests')}</div></div></div>`;
    } else if (tab === 'quote') {
      const Q = s.quote;
      const ets = (await api('GET', '/event-types')).event_types;
      const svcs = await api('GET', '/services');
      body = `<div class="cols-even"><div class="panel"><h2>Quote builder</h2>
        <div class="stack" style="margin-bottom:14px">${A.toggle('settings.quote.enabled', Q.enabled, 'Quote builder is live')}${A.toggle('settings.quote.require_event_date', Q.require_event_date, 'Require an event date')}</div>
        ${A.field('Title', A.input('settings.quote.title', Q.title))}${A.field('Intro', A.textarea('settings.quote.intro', Q.intro, 'rows="2"'))}
        ${A.field('Ask for contact info', A.select('settings.quote.contact_step_position', Q.contact_step_position, { before_review: 'After services, before showing the full quote', first: 'First step (captures the most leads)' }))}
        ${A.field('Event types (one per line)', `<textarea class="textarea" rows="4" data-bind="settings.quote.event_types" data-type="lines">${esc(lines(Q.event_types))}</textarea>`)}
        <div class="grid-2">${A.field('Cities / areas (one per line)', `<textarea class="textarea" rows="4" data-bind="settings.quote.cities" data-type="lines">${esc(lines(Q.cities))}</textarea>`, 'Blank = free text')}${A.field('Guest count ranges', `<textarea class="textarea" rows="4" data-bind="settings.quote.guest_ranges" data-type="lines">${esc(lines(Q.guest_ranges))}</textarea>`)}</div>
        ${A.field('Terms shown under the quote', A.textarea('settings.quote.terms', Q.terms, 'rows="3"'))}</div>
        <div class="panel"><div class="panel-head"><div><h2>Questions on the first step</h2><p class="desc" style="margin:0">Add, remove or reorder what the quote builder asks before showing services.</p></div>
          <button type="button" class="btn btn-ghost btn-sm" data-add-qf>+ Question</button></div>
          <div id="qfields" class="stack" style="gap:10px;margin-top:10px">${(Q.fields || []).map((f) => qfieldRow(f)).join('')}</div></div>
        <div class="panel"><h2>Contact step</h2><p class="desc">Which contact details the quote builder asks for.</p>
          <div class="stack" style="margin-top:10px">${A.toggle('settings.quote.ask_last_name', Q.ask_last_name !== false, 'Ask for last name')}${A.toggle('settings.quote.ask_phone', Q.ask_phone !== false, 'Ask for phone')}${A.toggle('settings.quote.require_phone', !!Q.require_phone, 'Phone is required')}${A.toggle('settings.quote.ask_company', !!Q.ask_company, 'Ask for company')}</div></div>
        <div class="stack"><div class="panel"><h2>Pricing rules</h2>
          <div class="grid-2">${A.field('Currency', A.select('settings.quote.currency', Q.currency, { USD: 'USD', CAD: 'CAD', MXN: 'MXN', EUR: 'EUR', GBP: 'GBP', AUD: 'AUD' }))}${A.field('Tax rate %', A.input('settings.quote.tax_rate', Q.tax_rate, 'type="number" step="0.01" min="0" data-type="number"'))}</div>
          <div class="grid-2">${A.field('Deposit type', A.select('settings.quote.deposit_type', Q.deposit_type, { percent: 'Percent of total', flat: 'Flat amount' }))}${A.field('Deposit value', A.input('settings.quote.deposit_value', Q.deposit_value, 'type="number" step="0.01" min="0" data-type="number"'))}</div>
          ${A.field('Quote valid for (days)', A.input('settings.quote.expires_days', Q.expires_days, 'type="number" min="1" data-type="number"'))}
          <label class="label">Bundles</label><p class="desc" style="margin:2px 0 8px">Pick the services a bundle covers, or leave them all unticked and set a minimum count. When several bundles match, the customer gets the best one.</p>
          <div id="bundles" class="stack" style="gap:10px;margin:8px 0">${legacyBundles(Q).map((t) => bundleRow(t, svcs)).join('')}</div><button type="button" class="btn btn-link btn-sm" data-add-bundle>+ Add bundle</button></div>
        <div class="panel"><h2>Next steps offered</h2><div class="stack">${A.toggle('settings.quote.next_steps.contract', Q.next_steps.contract, 'Request a contract')}${A.toggle('settings.quote.next_steps.book_call', Q.next_steps.book_call, 'Book a call')}${A.toggle('settings.quote.next_steps.callback', Q.next_steps.callback, 'Have us call me')}</div>
          <div style="margin-top:14px">${A.field('Call type used for “Book a call”', A.select('settings.quote.call_event_type_id', Q.call_event_type_id || '', Object.assign({ '': 'First active call type' }, Object.fromEntries(ets.map((e) => [e.id, e.name])))))}</div>
          <label class="label">Ask for in the contract request</label><div class="stack" style="margin-top:8px">${Object.entries({ billing_address: 'Billing address', venue_address: 'Venue address', event_start_time: 'Start time', event_end_time: 'End time', planner_name: 'Planner name' }).map(([k, v]) => A.toggle(`settings.quote.contract_fields.${k}`, Q.contract_fields[k], v)).join('')}</div></div></div></div>`;
    } else if (tab === 'integrations') {
      const BB = s.integrations.boothbook, W = s.integrations.webhook;
      // Twilio and Resend live above BoothBook. Twilio is this company's own account and Resend is
      // platform-wide; both have their own
      // save buttons, so they are filled in after paint rather than riding the settings form.
      providerHost = '<div id="provider-cards"></div><div id="crm-booked"></div>';
      const events = ['lead.sales', 'lead.partial', 'lead.completed', 'booking.created', 'booking.cancelled', 'quote.submitted', 'contract.requested', 'callback.requested'];
      body = `${providerHost}<div class="cols-even"><div class="panel"><h2>BoothBook</h2><p class="desc">Send contract requests to BoothBook as leads. BoothBook's API is invite only, so confirm the endpoint and field names with BoothBook support, then test here.</p>
        <div class="stack" style="margin-bottom:12px">${A.toggle('settings.integrations.boothbook.enabled', BB.enabled, 'Push contract requests to BoothBook')}</div>
        ${A.field('Endpoint URL', A.input('settings.integrations.boothbook.url', BB.url, 'placeholder="https://booking.yourdomain.com/api/…/leads"'))}
        <div class="grid-2">${A.field('Client key', A.input('settings.integrations.boothbook.key', BB.key))}${A.field('Client secret', A.input('settings.integrations.boothbook.secret', BB.secret, 'type="password" autocomplete="off"'))}</div>
        ${A.field('Send as', A.select('settings.integrations.boothbook.format', BB.format, { form: 'Form fields (key, secret, …)', json: 'JSON body' }))}
        ${A.field('Field mapping (our field → BoothBook field)', `<textarea class="textarea code" style="background:#16131f;color:#eee" rows="8" data-bind="settings.integrations.boothbook.field_map" data-type="json">${esc(JSON.stringify(BB.field_map, null, 2))}</textarea>`, 'Available: first_name, last_name, email, phone, event_date, event_type, venue, guests, notes, quote_total, quote_url, event_start_time, event_end_time, venue_address, billing_address, source')}
        ${A.field('Extra static fields (JSON)', `<textarea class="textarea code" style="background:#16131f;color:#eee" rows="3" data-bind="settings.integrations.boothbook.static_fields" data-type="json">${esc(JSON.stringify(BB.static_fields, null, 2))}</textarea>`)}
        <div class="row"><button type="button" class="btn btn-ghost btn-sm" data-test="boothbook" data-dry="1">Preview payload</button><button type="button" class="btn btn-ghost btn-sm" data-test="boothbook">Send test lead</button></div><div id="bb-out" style="margin-top:10px"></div></div>
        <div class="stack"><div class="panel"><h2>Webhook (Zapier, Make, your CRM)</h2><p class="desc">We POST JSON for each event you pick. Works with Zapier's “Catch Hook”, including Zapier's BoothBook “Create Lead” action. <b>lead.sales</b> is the one for a CRM: every sales form, sales booking, unfinished sales enquiry and quote, once per person, never planning pages or planning forms.</p>
          <div class="stack" style="margin-bottom:12px">${A.toggle('settings.integrations.webhook.enabled', W.enabled, 'Send webhooks')}</div>
          ${A.field('URL', A.input('settings.integrations.webhook.url', W.url, 'placeholder="https://hooks.zapier.com/…"'))}
          ${A.field('Signing secret (optional)', A.input('settings.integrations.webhook.secret', W.secret, 'type="password" autocomplete="off"'), 'Signed as X-Booklane-Signature: sha256=HMAC(body)')}
          <label class="label">Events</label><div class="mini-grid" style="margin:8px 0 12px">${events.map((ev) => `<label class="check"><input type="checkbox" data-wh="${ev}" ${W.events.includes(ev) ? 'checked' : ''}><span>${ev}</span></label>`).join('')}</div>
          <button type="button" class="btn btn-ghost btn-sm" data-test="webhook">Send test webhook</button><div id="wh-out" style="margin-top:10px"></div></div>
        <div class="panel"><h2>Email delivery</h2>${A.me.app.email_provider === 'resend' ? '<div class="ok-box">Sending through Resend.</div>' : '<div class="warn-box">No email provider set, so emails are only logged. Add RESEND_API_KEY and EMAIL_FROM to your server environment to send real emails.</div>'}
          <button type="button" class="btn btn-ghost btn-sm" style="margin-top:10px" data-test="email">Send me a test email</button></div></div></div>`;
    } else if (tab === 'domain') {
      body = await domainTab();
    } else if (tab === 'emails') {
      const rows = await api('GET', '/emails');
      body = `<div class="panel">${rows.length ? `<div class="table-wrap"><table class="t"><thead><tr><th>Sent</th><th>To</th><th>Subject</th><th>Status</th></tr></thead><tbody>${rows.map((e) => `<tr class="click" data-email="${e.id}"><td class="small muted">${esc(A.dt(e.created_at))}</td><td class="small">${esc(e.to_addr)}</td><td>${esc(e.subject)}${e.error ? `<div class="small" style="color:var(--err)">${esc(e.error.slice(0, 160))}</div>` : ''}</td><td>${A.pill(e.status === 'sent' ? 'booked' : e.status === 'failed' ? 'failed' : 'partial').replace(/>[^<]+</, `>${esc(e.status)}<`)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty-state">No emails yet.</div>'}</div>`;
    }
    const savable = !['emails', 'domain'].includes(tab);
    return `<div class="topbar"><div><h1>Settings</h1><div class="sub">${esc(b.name)}</div></div>${savable && isAdmin() ? '<div class="tools"><button class="btn btn-primary" data-save-settings>Save changes</button></div>' : ''}</div>${tabs}<form id="settings-form" onsubmit="return false">${body}</form>`;
  }
  // ---------- Domain & email ----------
  // Saved on its own, not with the settings form: the domain changes where every link points, so it
  // gets its own button and its own confirmation of what will happen.
  const STATUS_WORDS = {
    verified: ['booked', 'Verified in Resend. Emails send from this address.'],
    pending: ['partial', 'Waiting on DNS. Add the records below, then Resend checks again on its own.'],
    not_started: ['partial', 'Added to Resend but not checked yet. Add the records below.'],
    failed: ['lost', 'Resend could not verify it. Check the records below match exactly.'],
    not_added: ['lost', 'This domain is not in your Resend account yet, so emails from it will be refused. Add it in Resend first.'],
    unknown: ['partial', 'The Resend key cannot read domains, so this cannot be checked here. Send a test email to be sure.'],
    no_key: ['lost', 'No Resend key is saved yet (Settings, Integrations), so nothing sends.'],
    error: ['lost', 'Could not reach Resend to check.'],
  };
  async function domainTab() {
    const d = await api('GET', '/business/domain');
    A.cache.domain = d;
    if (d.locked) {
      return `<div class="panel stack"><h2>Your domain and email</h2>
        <p class="desc">Your pages are at <b>${esc(d.page_url)}</b> and emails go out from ${esc(d.email_from_effective || 'Availvo')} with your company's name on them.</p>
        <p class="desc">Using your own domain, your own send-from address and text messages are turned on after your account is approved. Email <a href="mailto:${esc((window.__BL__ || {}).supportEmail || '')}">support</a> to ask.</p></div>`;
    }
    const owner = A.me.business.role === 'owner';
    const st = d.email_domain ? (STATUS_WORDS[d.email_domain.status] || ['partial', d.email_domain.status]) : null;
    const recs = (d.email_domain && d.email_domain.records) || [];
    return `<div class="cols-even"><div class="panel stack"><h2>Your domain</h2>
        <p class="desc" style="margin:0">Your booking pages live here, and every link Availvo sends for ${esc(A.me.business.name)} points here: confirmations, reminders, quotes and staff invites. Your team can also log in at this address.</p>
        ${A.field('Domain', `<input class="input" data-dom="custom_domain" value="${esc(d.custom_domain || '')}" placeholder="book.yourcompany.com" ${owner ? '' : 'disabled'} spellcheck="false" autocomplete="off">`, 'A subdomain works best, like book.yourcompany.com. Leave blank to use the Availvo address.')}
        <div class="small">Your pages are at <a href="${esc(d.page_url)}" target="_blank" rel="noopener"><b>${esc(d.page_url)}</b></a></div>
        <div class="ok-box small"><b>To connect a domain</b><ol style="margin:6px 0 0 18px;padding:0">
          <li>Save it here first.</li>
          <li>In Railway, open the booklane service, go to <b>Settings, Networking, Custom domain</b>, and add the same domain.</li>
          <li>Railway shows two DNS records: a <b>CNAME</b> for the domain and a <b>TXT</b> record starting <code>_railway-verify</code>. Add both where the domain's DNS lives.</li>
          <li>Wait for Railway to show the certificate as active, usually a few minutes, then open the address.</li></ol></div>
      </div>
      <div class="panel stack"><h2>Emails come from</h2>
        <p class="desc" style="margin:0">The address customers see on confirmations, reminders and automations for ${esc(A.me.business.name)}. Replies go to the business email on the Branding tab.</p>
        ${A.field('Send from', `<input class="input" data-dom="email_from" value="${esc(d.email_from || '')}" placeholder="${esc(A.me.business.name)} &lt;bookings@yourcompany.com&gt;" ${owner ? '' : 'disabled'} spellcheck="false" autocomplete="off">`, d.email_from_is_own ? 'This company\'s own address. Blank goes back to the platform address.' : `Blank uses the platform address: ${esc(d.email_from_effective || 'none set')}`)}
        ${st ? `<div><span class="pill ${st[0]}">${esc(d.email_domain.domain)}</span> <span class="small">${esc(st[1])}</span></div>` : ''}
        ${recs.length ? `<div class="table-wrap"><table class="t"><thead><tr><th>Type</th><th>Name</th><th>Value</th><th>Status</th></tr></thead><tbody>${recs.map((r) => `<tr><td>${esc(r.type)}</td><td class="small"><code>${esc(r.name)}</code></td><td class="small" style="max-width:260px;word-break:break-all"><code>${esc(r.value)}</code>${r.priority ? ` <span class="muted">(priority ${esc(String(r.priority))})</span>` : ''}</td><td>${A.pill(String(r.status || '').toLowerCase())}</td></tr>`).join('')}</tbody></table></div>` : ''}
        <p class="help" style="margin:0">To send from a new domain, add it in Resend (Domains, Add domain), put the records it gives you in that domain's DNS, and it shows as verified here.</p>
      </div></div>
      ${owner ? '<div class="row" style="justify-content:flex-end"><button class="btn btn-primary" data-save-domain>Save domain and email</button></div>' : '<p class="muted small">Only the owner can change these.</p>'}`;
  }

  const QFIELD_TYPES = { text: 'Short text', textarea: 'Paragraph', choice: 'Choose one (cards)', choice_select: 'Choose one (dropdown)', multi: 'Choose several', date: 'Date', number: 'Number', email: 'Email', phone: 'Phone' };

  function qfieldRow(f) {
    f = f || { id: '', label: '', type: 'text', options: [], required: false, full: true };
    const builtin = ['event_type', 'event_date', 'city', 'venue', 'guests'].includes(f.id);
    return `<div class="panel" data-qfield style="padding:12px" data-id="${esc(f.id)}">
      <div class="row" style="gap:6px;align-items:center;flex-wrap:nowrap">
        <input class="input" style="flex:1;min-width:90px" placeholder="Question" data-qf="label" value="${esc(f.label || '')}">
        <select class="input" style="width:150px;flex:none" data-qf="type">${Object.entries(QFIELD_TYPES).map(([k, v]) => `<option value="${k}" ${f.type === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        <button type="button" class="icon-x" data-qf-move="-1" title="Move up">&uarr;</button>
        <button type="button" class="icon-x" data-qf-move="1" title="Move down">&darr;</button>
        <button type="button" class="icon-x" data-rm-qfield title="Remove">&times;</button>
      </div>
      <div class="row" style="gap:14px;margin-top:8px;align-items:center">
        <label class="check"><input type="checkbox" data-qf="required" ${f.required ? 'checked' : ''}><span>Required</span></label>
        <label class="check"><input type="checkbox" data-qf="full" ${f.full ? 'checked' : ''}><span>Full width</span></label>
        ${builtin ? `<span class="small muted">Answers save as <code>${esc(f.id)}</code></span>` : ''}
      </div>
      <div data-qf-opts style="margin-top:8px;${['choice', 'choice_select', 'multi'].includes(f.type) ? '' : 'display:none'}">
        ${A.field('Choices (one per line)', `<textarea class="textarea" rows="3" data-qf="options">${esc((f.options || []).join('\n'))}</textarea>`, builtin ? 'Leave blank to use the list above' : '')}
      </div></div>`;
  }

  // Old percent-only tiers are shown as ordinary bundles so nothing is lost on save.
  function legacyBundles(Q) {
    const list = (Q.bundles || []).slice();
    for (const t of Q.bundle_discounts || []) list.push({ name: '', type: 'percent', value: t.percent, service_ids: [], min_services: t.min_services, label: t.label || '' });
    return list.length ? list : [];
  }

  function bundleRow(t, svcs) {
    t = t || { name: '', type: 'price', value: 0, service_ids: [], min_services: 0, label: '' };
    const ids = (t.service_ids || []).map(Number);
    const types = { price: 'these services cost', amount: 'take this much off', percent: 'take this % off' };
    return `<div class="panel" data-bundle style="padding:12px">
      <div class="row" style="gap:6px;align-items:center;flex-wrap:nowrap">
        <input class="input" style="flex:1;min-width:90px" placeholder="Bundle name (shown on the quote)" data-bf="name" value="${esc(t.name || t.label || '')}">
        <select class="input" style="width:150px;flex:none" data-bf="type">${Object.entries(types).map(([k, v]) => `<option value="${k}" ${t.type === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        <input class="input" type="number" min="0" step="0.01" style="width:100px;flex:none" data-bf="value" value="${Number(t.value) || 0}">
        <button type="button" class="icon-x" data-rm-bundle title="Remove">&times;</button>
      </div>
      <div style="margin-top:8px"><label class="label">Applies when the customer picks</label>
        <div class="mini-grid" style="margin:6px 0">${(svcs || []).map((sv) => `<label class="check"><input type="checkbox" data-bsvc="${sv.id}" ${ids.includes(Number(sv.id)) ? 'checked' : ''}><span>${esc(sv.name)}</span></label>`).join('') || '<span class="small muted">Add services to your catalog first.</span>'}</div>
        <div class="row" style="gap:8px;align-items:center"><span class="small muted">or any</span><input class="input" type="number" min="0" max="50" style="width:80px" data-bf="min_services" value="${Number(t.min_services) || 0}"><span class="small muted">services (0 = off)</span></div>
      </div></div>`;
  }

  // ---------- Brand kit ----------
  // A colour that may be left blank (meaning "the standard one"): a swatch, the hex, and Reset.
  const kitColor = (bind, val, fallback) => `<div class="color-pick"><input type="color" data-kit-swatch value="${esc(val || fallback)}" aria-label="Pick a colour"><input class="input" data-bind="${bind}" data-kit-hex data-fallback="${esc(fallback)}" value="${esc(val || '')}" placeholder="Standard" maxlength="7"><button type="button" class="btn btn-link btn-sm" data-kit-reset title="Use the standard colour">Reset</button></div>`;
  const kitFontFile = (which, k) => {
    const url = k[`${which}_file`], name = k[`${which}_file_name`];
    return `<div class="kit-file" data-kit-font="${which}">
      <input type="hidden" data-bind="settings.brand.${which}_file" value="${esc(url || '')}"><input type="hidden" data-bind="settings.brand.${which}_file_name" value="${esc(name || '')}">
      ${url ? `<span class="small"><b>${esc(name || 'Your font file')}</b> is in use instead of the font above.</span> <button type="button" class="btn btn-link btn-sm" data-kit-font-clear>Remove</button>` : '<button type="button" class="btn btn-ghost btn-sm" data-kit-font-upload>Upload your own font file</button>'}
    </div>`;
  };
  function brandTab(b, opt) {
    const k = b.settings.brand;
    const fonts = Object.fromEntries(opt.fonts.map((f) => [f.name, f.name]));
    const L = opt.logo;
    return `<div class="cols-even brand-kit"><div>
      <div class="panel"><h2>Logo</h2><p class="desc">Shown on every booking page, form and quote.</p>
        <div class="kit-logo"><div class="kit-logo-thumb ${b.logo_url ? '' : 'empty'}" data-kit-logo-thumb>${b.logo_url ? `<img src="${esc(b.logo_url)}" alt="">` : '<span>No logo yet</span>'}</div>
          <div class="kit-logo-main"><div class="row" style="gap:6px"><button type="button" class="btn btn-primary btn-sm" data-kit-logo-upload>${b.logo_url ? 'Replace logo' : 'Upload logo'}</button>${b.logo_url ? '<button type="button" class="btn btn-link btn-sm" data-kit-logo-clear>Remove</button>' : ''}</div>
          <ul class="kit-rules"><li><b>Shape:</b> square, or wider than it is tall (up to ${L.max_ratio} times as wide).</li><li><b>Size:</b> at least ${L.min_side} pixels on the shorter side. ${esc(L.square)} is ideal for a square logo, ${esc(L.wide)} for a wide one.</li><li><b>File:</b> PNG, JPG, GIF or WebP. A PNG with a see-through background looks best.</li><li>A logo that is too small or the wrong shape is not accepted. One that is very large is shrunk for you.</li></ul></div></div>
        ${A.field('Or the address of a logo on your website', A.input('logo_url', b.logo_url, 'placeholder="https://…/logo.png" data-kit-logo-url'), 'Uploading is better: an uploaded logo is checked for size and cannot go missing.')}
        ${A.field('How the logo sits', A.select('settings.brand.logo_style', k.logo_style, { plain: 'As it is, in its own shape (best for most logos)', tile: 'Cropped into a rounded square on your accent colour' }))}</div>
      <div class="panel"><h2>Colours</h2><p class="desc">Leave any of these on Standard to keep the built-in colour.</p>
        <div class="grid-2">${A.field('Accent (buttons, links, selected choices)', `<div class="color-pick"><input type="color" data-kit-swatch value="${esc(b.brand_color)}" aria-label="Pick a colour"><input class="input" data-bind="brand_color" name="brand_color" data-kit-hex data-required value="${esc(b.brand_color)}" maxlength="7"></div>`)}
        ${A.field('Text on buttons', kitColor('settings.brand.button_text', k.button_text, '#ffffff'), 'Standard picks black or white to suit the accent.')}
        ${A.field('Page background', kitColor('settings.brand.background', k.background, '#f6f4f1'))}
        ${A.field('Card (the box the page sits in)', kitColor('settings.brand.surface', k.surface, '#ffffff'))}
        ${A.field('Text', kitColor('settings.brand.text', k.text, '#1c1a22'))}
        ${A.field('Headings', kitColor('settings.brand.heading_color', k.heading_color, k.text || '#1c1a22'), 'Standard matches the text.')}</div></div>
      <div class="panel"><h2>Fonts</h2>
        <div class="grid-2"><div>${A.field('Text font', A.select('settings.brand.font', k.font, fonts))}${kitFontFile('font', k)}</div>
        <div>${A.field('Heading font', A.select('settings.brand.heading_font', k.heading_font, Object.assign({ '': 'Same as the text' }, fonts)))}${kitFontFile('heading_font', k)}</div>
        ${A.field('Text size (px)', A.input('settings.brand.font_size', k.font_size, 'type="number" min="12" max="22" data-type="number"'), '15 is the standard.')}
        ${A.field('Heading size (px)', A.input('settings.brand.heading_size', k.heading_size, 'type="number" min="14" max="48" data-type="number"'), '26 is the standard.')}</div>
        <p class="help">Have a brand font that is not in the list? Upload its file (.woff2, .woff, .ttf or .otf, up to 2MB). Make sure your licence covers use on a website.</p></div>
      <div class="panel"><h2>When embedded on your website</h2><p class="desc">What sits behind a booking page or form that is embedded on another site.</p>
        ${A.field('Background', A.select('settings.brand.embed_background', k.embed_background, { transparent: 'See-through, so your website shows behind it', page: 'The page background colour above', custom: 'Its own colour' }))}
        <div data-kit-embed-color ${k.embed_background === 'custom' ? '' : 'hidden'}>${A.field('Embed background colour', kitColor('settings.brand.embed_color', k.embed_color, '#ffffff'))}</div>
        <p class="help">The card itself always keeps its own colour. A single page can do something different in its own Look.</p></div>
      </div>
      <div class="kit-preview-col"><div class="panel"><div class="row between" style="margin-bottom:10px"><h2 style="margin:0">Preview</h2>
        <div class="seg" role="group" aria-label="Preview as"><button type="button" class="on" data-kit-view="page">Its own page</button><button type="button" data-kit-view="embed">Embedded</button></div></div>
        <div class="kit-stage" data-kit-stage><div class="kit-site" aria-hidden="true"><span></span><span></span><span></span></div>
          <div class="kit-page"><div class="card kit-card">
            <div class="biz"><span data-kit-logo-slot></span><div class="biz-name">${esc(b.name)}</div></div>
            <div class="step-head"><h2>Pick a time that suits you</h2><p class="kit-text">A quick call so we can hear about your day and answer your questions.</p></div>
            <div class="options"><label class="opt radio is-on"><span class="tick"></span><span>Photography</span></label><label class="opt radio"><span class="tick"></span><span>DJ / MC</span></label></div>
            <div class="field" style="margin-top:12px"><label>Your name</label><input class="input" value="Jordan Avery" readonly tabindex="-1"></div>
            <div class="row between"><a href="#/settings/brand" onclick="return false">A link</a><button type="button" class="btn btn-primary" tabindex="-1">Continue</button></div>
          </div></div></div>
        <p class="help" style="margin-top:10px">A sketch of how your pages will look. Nothing changes for customers until you press Save. Every page follows this kit unless its own Look says otherwise.</p></div></div>
      </div>`;
  }

  /** Wires the Brand kit tab: uploads, colour swatches and the live preview. */
  function brandMount(root, opt) {
    const info = Object.fromEntries(opt.fonts.map((f) => [f.name, f]));
    const val = (bind) => { const el = $(`[data-bind="${bind}"]`, root); return el ? el.value.trim() : ''; };
    const hexOk = (v) => /^#[0-9a-f]{6}$/i.test(v);
    const SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    const stack = (f) => (!f || f === 'System' ? SANS : `"${f}", ${info[f] && info[f].kind === 'serif' ? 'Georgia, serif' : info[f] && info[f].kind === 'script' ? 'cursive' : SANS}`);
    const ensureFont = (f) => {
      if (!f || !info[f] || !info[f].weights || f === 'Plus Jakarta Sans') return;
      const id = 'kitfont-' + f.replace(/\W+/g, '-');
      if (document.getElementById(id)) return;
      const l = document.createElement('link'); l.id = id; l.rel = 'stylesheet';
      l.href = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(f).replace(/%20/g, '+')}:wght@${info[f].weights}&display=swap`;
      document.head.appendChild(l);
    };
    const rgb = (h) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
    const light = (h) => { const [r, g, b] = rgb(h).map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.45; };
    let view = 'page';

    function paint() {
      const stage = $('[data-kit-stage]', root);
      if (!stage) return;
      const st = stage.style;
      st.cssText = '';
      const accent = hexOk(val('brand_color')) ? val('brand_color') : '#6d4aff';
      const g = (k) => { const v = val(`settings.brand.${k}`); return hexOk(v) ? v : ''; };
      st.setProperty('--brand', accent); st.setProperty('--brand-rgb', rgb(accent).join(','));
      st.setProperty('--btn-ink', g('button_text') || (light(accent) ? '#1c1a22' : '#ffffff'));
      st.setProperty('--bg', g('background') || '#f6f4f1');
      st.setProperty('--surface', g('surface') || '#ffffff');
      const ink = g('text') || '#1c1a22';
      st.setProperty('--ink', ink); st.setProperty('--ink-2', `color-mix(in srgb, ${ink} 80%, transparent)`); st.setProperty('--muted', `color-mix(in srgb, ${ink} 60%, transparent)`);
      st.setProperty('--line', 'color-mix(in srgb, var(--ink) 12%, var(--surface))'); st.setProperty('--line-2', 'color-mix(in srgb, var(--ink) 22%, var(--surface))');
      st.setProperty('--heading-ink', g('heading_color') || ink);
      // Fonts: an uploaded file wins over the name in the list.
      const font = val('settings.brand.font'), hfont = val('settings.brand.heading_font');
      const file = val('settings.brand.font_file'), hfile = val('settings.brand.heading_font_file');
      ensureFont(font); ensureFont(hfont);
      let tag = document.getElementById('kit-faces');
      if (!tag) { tag = document.createElement('style'); tag.id = 'kit-faces'; document.head.appendChild(tag); }
      const safe = (u) => (/^\/u\/\d+\/[0-9a-f]{24}\.(woff2|woff|ttf|otf)$/.test(u) ? u : '');
      tag.textContent = (safe(file) ? `@font-face{font-family:"Kit Text";src:url("${safe(file)}")}` : '') + (safe(hfile) ? `@font-face{font-family:"Kit Heading";src:url("${safe(hfile)}")}` : '');
      st.setProperty('--font', safe(file) ? `"Kit Text", ${stack(font)}` : stack(font));
      st.setProperty('--heading-font', safe(hfile) ? `"Kit Heading", ${stack(hfont || font)}` : hfont ? stack(hfont) : 'var(--font)');
      st.setProperty('--fs', `${Math.min(22, Math.max(12, Number(val('settings.brand.font_size')) || 15))}px`);
      st.setProperty('--hs', `${Math.min(48, Math.max(14, Number(val('settings.brand.heading_size')) || 26))}px`);
      // Embedded: the website shows behind unless the kit fills it in.
      const mode = val('settings.brand.embed_background');
      const embedBg = mode === 'custom' ? (g('embed_color') || 'transparent') : mode === 'page' ? 'var(--bg)' : 'transparent';
      stage.classList.toggle('as-embed', view === 'embed');
      st.setProperty('--kit-page-bg', view === 'embed' ? embedBg : 'var(--bg)');
      const hold = $('[data-kit-embed-color]', root); if (hold) hold.hidden = mode !== 'custom';
      // Logo
      const url = val('logo_url');
      const plain = val('settings.brand.logo_style') === 'plain';
      const name = (A.me.business.name || '?').trim().charAt(0).toUpperCase();
      $('[data-kit-logo-slot]', root).innerHTML = url ? `<div class="biz-logo${plain ? ' plain' : ''}"><img src="${esc(url)}" alt=""></div>` : `<div class="biz-logo">${esc(name)}</div>`;
      const thumb = $('[data-kit-logo-thumb]', root);
      thumb.classList.toggle('empty', !url);
      thumb.innerHTML = url ? `<img src="${esc(url)}" alt="">` : '<span>No logo yet</span>';
    }

    root.addEventListener('input', (e) => {
      const t = e.target;
      if (!t.closest('.brand-kit')) return;
      if (t.matches('[data-kit-swatch]')) { const box = $('[data-kit-hex]', t.closest('.color-pick')); if (box) box.value = t.value; }
      if (t.matches('[data-kit-hex]') && hexOk(t.value.trim())) { const sw = $('[data-kit-swatch]', t.closest('.color-pick')); if (sw) sw.value = t.value.trim(); }
      paint();
    });
    root.addEventListener('change', (e) => { if (e.target.closest('.brand-kit')) paint(); });
    root.addEventListener('click', async (e) => {
      const t = e.target;
      if (!t.closest('.brand-kit')) return;
      const reset = t.closest('[data-kit-reset]');
      if (reset) { const pick = reset.closest('.color-pick'); const box = $('[data-kit-hex]', pick); box.value = ''; $('[data-kit-swatch]', pick).value = box.dataset.fallback; return paint(); }
      const v = t.closest('[data-kit-view]');
      if (v) { view = v.dataset.kitView; $$('[data-kit-view]', root).forEach((b) => b.classList.toggle('on', b === v)); return paint(); }
      if (t.closest('[data-kit-logo-upload]')) {
        const r = await A.pickUpload({ kind: 'logo', quiet: true });
        if (!r) return;
        $('[data-bind="logo_url"]', root).value = r.url;
        // A wide logo cropped into a square tile loses its ends, so it is shown as it is.
        if (r.shape === 'wide') $('[data-bind="settings.brand.logo_style"]', root).value = 'plain';
        A.toast(`Logo uploaded (${r.width} × ${r.height}). Press Save to use it.`);
        return paint();
      }
      if (t.closest('[data-kit-logo-clear]')) { $('[data-bind="logo_url"]', root).value = ''; return paint(); }
      const fu = t.closest('[data-kit-font-upload]'), fc = t.closest('[data-kit-font-clear]');
      if (fu || fc) {
        const box = (fu || fc).closest('[data-kit-font]');
        const which = box.dataset.kitFont;
        let url = '', name = '';
        if (fu) { const r = await A.pickUpload({ kind: 'font', quiet: true }); if (!r) return; url = r.url; name = r.name; }
        const k = { [`${which}_file`]: url, [`${which}_file_name`]: name };
        box.outerHTML = kitFontFile(which, k);
        if (fu) A.toast('Font uploaded. Press Save to use it.');
        return paint();
      }
    });
    paint();
  }

  function settingsMount(root, p) {
    const tab = p.tab || 'general';
    const form = $('#settings-form', root);
    if (tab === 'brand') api('GET', '/brand/options').then((opt) => brandMount(root, opt)).catch(() => {});
    // The provider cards manage global credentials with their own endpoints, so they are painted
    // separately and never travel with this form's PATCH.
    if (tab === 'integrations' && A.renderProviders) A.renderProviders($('#provider-cards', root));
    if (tab === 'integrations' && A.renderCrmBooked) A.renderCrmBooked($('#crm-booked', root));
    if (tab === 'domain') {
      root.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-save-domain]');
        if (!btn) return;
        const body = {};
        $$('[data-dom]', root).forEach((x) => { body[x.dataset.dom] = x.value.trim(); });
        const before = (A.cache.domain || {}).custom_domain || '';
        btn.disabled = true;
        try {
          const r = await A.guard(() => api('PUT', '/business/domain', body), 'Saved');
          // The admin's own links now use the new address; refresh what the rest of the app reads.
          if ((r.custom_domain || '') !== before) A.me = await api('GET', '/auth/me');
          A.render();
        } catch (err) { if (err.details) A.showErrors(root, err.details); } finally { btn.disabled = false; }
      });
    }
    root.addEventListener('change', (e) => {
      if (e.target.dataset.qf === 'type') {
        const card = e.target.closest('[data-qfield]');
        $('[data-qf-opts]', card).style.display = ['choice', 'choice_select', 'multi'].includes(e.target.value) ? '' : 'none';
      }
    });
    root.addEventListener('click', async (e) => {
      const t = e.target.closest('button'); if (!t) return;
      if (t.hasAttribute('data-add-qf')) $('#qfields', root).insertAdjacentHTML('beforeend', qfieldRow(null));
      if (t.hasAttribute('data-rm-qfield')) t.closest('[data-qfield]').remove();
      if (t.hasAttribute('data-qf-move')) {
        const card = t.closest('[data-qfield]'), dir = Number(t.dataset.qfMove);
        const sib = dir < 0 ? card.previousElementSibling : card.nextElementSibling;
        if (sib) card.parentNode.insertBefore(dir < 0 ? card : sib, dir < 0 ? sib : card);
      }
      if (t.hasAttribute('data-add-bundle')) { const sv = await api('GET', '/services'); $('#bundles', root).insertAdjacentHTML('beforeend', bundleRow(null, sv)); }
      if (t.hasAttribute('data-rm-bundle')) t.closest('[data-bundle]').remove();
      if (t.hasAttribute('data-save-settings') || t.dataset.test) {
        let body;
        try { body = A.collect(form); } catch (err) { return A.toast(err.message, true); }
        if (tab === 'brand') {
          const bad = $$('[data-kit-hex]', root).find((x) => (x.value.trim() || x.hasAttribute('data-required')) && !/^#[0-9a-f]{6}$/i.test(x.value.trim()));
          if (bad) { bad.focus(); return A.toast('Colours need to be a # and six letters or numbers, like #c9a227.', true); }
        }
        if (tab === 'quote') {
          body.settings.quote.fields = $$('[data-qfield]', root).map((r) => ({
            id: r.dataset.id || '', label: $('[data-qf=label]', r).value, type: $('[data-qf=type]', r).value,
            options: $('[data-qf=options]', r).value.split('\n').map((x) => x.trim()).filter(Boolean),
            required: $('[data-qf=required]', r).checked, full: $('[data-qf=full]', r).checked,
          })).filter((f) => f.label.trim());
          body.settings.quote.bundles = $$('[data-bundle]', root).map((r) => ({
            name: $('[data-bf=name]', r).value, type: $('[data-bf=type]', r).value, value: Number($('[data-bf=value]', r).value) || 0,
            service_ids: $$('[data-bsvc]', r).filter((x) => x.checked).map((x) => Number(x.dataset.bsvc)),
            min_services: Number($('[data-bf=min_services]', r).value) || 0, label: '',
          })).filter((b) => b.value > 0 && (b.service_ids.length || b.min_services));
          body.settings.quote.bundle_discounts = [];
          const cid = body.settings.quote.call_event_type_id; body.settings.quote.call_event_type_id = cid ? Number(cid) : null;
        }
        if (tab === 'integrations') body.settings.integrations.webhook.events = $$('[data-wh]', root).filter((x) => x.checked).map((x) => x.dataset.wh);
        try {
          if (savable(tab)) await api('PATCH', '/business', body);
          if (t.hasAttribute('data-save-settings')) { A.toast('Settings saved'); A.me = await api('GET', '/auth/me'); return A.render(); }
        } catch (err) { A.showErrors(form, err.details); return A.toast(err.message, true); }
        const r = await A.guard(() => api('POST', '/integrations/test', { type: t.dataset.test, dry_run: !!t.dataset.dry }));
        const out = t.dataset.test === 'boothbook' ? $('#bb-out', root) : t.dataset.test === 'webhook' ? $('#wh-out', root) : null;
        if (out) out.innerHTML = `${r.preview ? `<div class="small muted" style="margin-bottom:4px">Payload</div><div class="code">${esc(JSON.stringify(r.preview, null, 2))}</div>` : ''}${r.result ? `<div class="${r.result.ok ? 'ok-box' : 'warn-box'}" style="margin-top:8px">${r.result.ok ? 'Success' : 'Failed'}${r.result.status ? ` · HTTP ${r.result.status}` : ''}${r.result.error ? ` · ${esc(r.result.error)}` : ''}${r.result.response ? `<div class="small" style="margin-top:6px;word-break:break-all">${esc(r.result.response.slice(0, 400))}</div>` : ''}</div>` : ''}`;
        else if (r.result) A.toast(r.result.status === 'sent' ? 'Test email sent' : `Email ${r.result.status}${r.result.error ? ': ' + r.result.error : ' (logged only)'}`, r.result.status === 'failed');
      }
    });
    root.addEventListener('click', async (e) => {
      const row = e.target.closest('[data-email]');
      if (row) { const em = await api('GET', `/emails/${row.dataset.email}`); A.drawer(`<div class="drawer-head"><div><div class="small muted">${esc(em.to_addr)}</div><h2>${esc(em.subject)}</h2></div><button class="icon-x" data-close-drawer>×</button></div><iframe style="width:100%;height:80vh;border:0;border-radius:12px;background:#fff" sandbox srcdoc="${esc(em.html || '')}"></iframe>`); }
    });
  }
  const savable = (tab) => tab !== 'emails';
  A.route('/settings', { title: 'Settings', render: (p) => settingsView(p), mount: settingsMount });
  A.route('/settings/:tab', { title: 'Settings', render: (p) => settingsView(p), mount: settingsMount });
})();
A.start();
