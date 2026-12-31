/* A QR code as an SVG string, with no libraries: byte mode, error correction M, versions 1 to 10. */
(function (root) {
  'use strict';
  // Per version: [error correction bytes per block, blocks in group 1, data bytes each, blocks in group 2, data bytes each]
  const V = [null, [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0], [24, 2, 43, 0, 0], [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39], [22, 3, 36, 2, 37], [26, 4, 43, 1, 44]];
  const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  const EXP = [], LOG = [];
  for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
  const mul = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);

  function ecc(data, n) {
    let gen = [1];
    for (let i = 0; i < n; i++) { const next = new Array(gen.length + 1).fill(0); gen.forEach((c, j) => { next[j] ^= c; next[j + 1] ^= mul(c, EXP[i]); }); gen = next; }
    const rem = data.concat(new Array(n).fill(0));
    for (let i = 0; i < data.length; i++) { const f = rem[i]; if (f) for (let j = 0; j < gen.length; j++) rem[i + j] ^= mul(gen[j], f); }
    return rem.slice(data.length);
  }

  function encode(text) {
    const bytes = Array.from(new TextEncoder().encode(text));
    let v = 1;
    for (; v <= 10; v++) { const [, a, b, c, d] = V[v]; if (bytes.length * 8 + 4 + (v < 10 ? 8 : 16) <= (a * b + c * d) * 8) break; }
    if (v > 10) throw new Error('Too long for a QR code');
    const [n, g1, d1, g2, d2] = V[v], total = g1 * d1 + g2 * d2;
    let bits = '0100' + bytes.length.toString(2).padStart(v < 10 ? 8 : 16, '0') + bytes.map((b) => b.toString(2).padStart(8, '0')).join('');
    bits += '0'.repeat(Math.min(4, total * 8 - bits.length));
    bits += '0'.repeat((8 - (bits.length % 8)) % 8);
    const data = bits.match(/.{8}/g).map((b) => parseInt(b, 2));
    for (let i = 0; data.length < total; i++) data.push(i % 2 ? 0x11 : 0xec);
    const blocks = []; let at = 0;
    for (let i = 0; i < g1 + g2; i++) { const len = i < g1 ? d1 : d2; blocks.push(data.slice(at, at + len)); at += len; }
    const checks = blocks.map((b) => ecc(b, n)), out = [];
    for (let i = 0; i < Math.max(d1, d2); i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
    for (let i = 0; i < n; i++) for (const c of checks) out.push(c[i]);
    return { v, bits: out.map((b) => b.toString(2).padStart(8, '0')).join('') };
  }

  const MASK = [(r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0, (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0, (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0];
  const bch = (value, poly, len) => { let d = value << len; const top = poly.toString(2).length; while (d.toString(2).length >= top && d) d ^= poly << (d.toString(2).length - top); return (value << len) | d; };

  function matrix(text) {
    const { v, bits } = encode(text), size = 17 + v * 4;
    const m = Array.from({ length: size }, () => new Array(size).fill(null));
    const finder = (r, c) => { for (let i = -1; i < 8; i++) for (let j = -1; j < 8; j++) { const y = r + i, x = c + j; if (y < 0 || x < 0 || y >= size || x >= size) continue; const ring = Math.max(Math.abs(i - 3), Math.abs(j - 3)); m[y][x] = ring !== 2 && ring < 4; } };
    finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
    for (const r of ALIGN[v]) for (const c of ALIGN[v]) if (m[r][c] === null) for (let i = -2; i < 3; i++) for (let j = -2; j < 3; j++) m[r + i][c + j] = Math.max(Math.abs(i), Math.abs(j)) !== 1;
    for (let i = 8; i < size - 8; i++) { m[6][i] = i % 2 === 0; m[i][6] = i % 2 === 0; }
    const format = (g, mask) => {
      const f = bch(mask, 0x537, 10) ^ 0x5412; // error level M is 00
      for (let i = 0; i < 15; i++) {
        const on = ((f >> i) & 1) === 1;
        g[i < 6 ? i : i < 8 ? i + 1 : size - 15 + i][8] = on;
        g[8][i < 8 ? size - 1 - i : i < 9 ? 7 : 14 - i] = on;
      }
      g[size - 8][8] = true;
    };
    format(m, 0);
    if (v >= 7) { const f = bch(v, 0x1f25, 12); for (let i = 0; i < 18; i++) { const on = ((f >> i) & 1) === 1, a = Math.floor(i / 3), b = size - 11 + (i % 3); m[a][b] = on; m[b][a] = on; } }
    const spots = [];
    for (let c = size - 1, up = true; c > 0; c -= 2) {
      if (c === 6) c--;
      for (let k = 0; k < size; k++) { const r = up ? size - 1 - k : k; for (const x of [c, c - 1]) if (m[r][x] === null) spots.push([r, x]); }
      up = !up;
    }
    let best = null, low = Infinity;
    MASK.forEach((fn, k) => {
      const g = m.map((r) => r.slice());
      spots.forEach(([r, c], i) => { g[r][c] = (bits[i] === '1') !== fn(r, c); });
      format(g, k);
      const p = penalty(g);
      if (p < low) { low = p; best = g; }
    });
    return best;
  }
  function penalty(g) {
    const n = g.length; let p = 0, dark = 0;
    for (const t of [g, g[0].map((_, c) => g.map((r) => r[c]))]) {
      for (const row of t) {
        for (let i = 0, run = 1; i < n; i++) { if (i + 1 < n && row[i] === row[i + 1]) run++; else { if (run >= 5) p += run - 2; run = 1; } }
        const s = row.map((x) => (x ? 1 : 0)).join('');
        for (const pat of ['10111010000', '00001011101']) for (let i = s.indexOf(pat); i >= 0; i = s.indexOf(pat, i + 1)) p += 40;
      }
    }
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) { if (g[r][c]) dark++; if (r && c && g[r][c] === g[r - 1][c] && g[r][c] === g[r][c - 1] && g[r][c] === g[r - 1][c - 1]) p += 3; }
    return p + Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
  }

  function svg(text) {
    const g = matrix(text), n = g.length + 8;
    let d = '';
    g.forEach((row, r) => row.forEach((on, c) => { if (on) d += `M${c + 4} ${r + 4}h1v1h-1z`; }));
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  }
  root.BLQR = { matrix, svg };
  if (typeof module !== 'undefined') module.exports = root.BLQR;
})(typeof window !== 'undefined' ? window : {});
