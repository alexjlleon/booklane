/* The central page: every vendor a company's customers can book */
(function () {
  'use strict';
  const { esc } = BL;
  const D = BL.data, biz = D.business, list = D.vendors || [];
  const q = D.embed ? '?embed=1' : '';
  const cats = Array.from(new Set(list.map((v) => v.category || '')));
  const card = (v) => `<a class="vend-card" href="/b/${esc(biz.slug)}/${esc(v.slug)}${q}">
    <div class="vc-logo">${v.logo_url ? `<img src="${esc(v.logo_url)}" alt="">` : `<span class="cb-letter"${v.brand_color ? ` style="background:${esc(v.brand_color)}"` : ''}>${esc(v.name.charAt(0).toUpperCase())}</span>`}</div>
    <h2>${esc(v.name)}</h2>${v.blurb ? `<p class="muted small">${esc(v.blurb)}</p>` : ''}
    <p class="small muted">${esc(String(v.duration_min))} min ${esc(v.meeting)} · ${esc(v.address || '')}</p><span class="go">Book a ${esc(v.meeting)} →</span></a>`;
  document.getElementById('app').innerHTML = `<div class="shell"><div class="card profile">
    <div class="profile-hero">${BL.logo(biz)}<h1>${esc(D.title)}</h1><p>${esc(D.intro || 'Pick who you would like to meet, then choose a time that is open on their own calendar.')}</p></div>
    ${list.length ? cats.map((c) => `${cats.length > 1 ? `<div class="section-label">${esc(c || 'More')}</div>` : ''}<div class="vend-grid">${list.filter((v) => (v.category || '') === c).map(card).join('')}</div>`).join('')
    : `<p class="muted" style="text-align:center;padding:0 24px 40px">Nobody is open for booking here right now.${biz.phone ? ` Call us at ${esc(biz.phone)} and we will set it up for you.` : ''}</p>`}
  </div></div>${BL.powered()}`;
})();
