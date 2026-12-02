// Isometric SVG engine. Geometry, shading and motion constants follow the
// "designed to scale" diagrams: 2:1 dimetric projection, rounded silhouettes,
// gradient faces with a sheen + bevel, soft drop shadows, and entities that
// drop in from above with a back-eased landing.

export const INK = '#211e1b';
const DROP = '#1c1a17';
export const NS = 'http://www.w3.org/2000/svg';

export const PAL = {
  orange: { top: ['#fee6cc', '#fcd4ad'], side: ['#f9c697', '#f3b47f'] },
  green: { top: ['#e2f2d7', '#d1e9c2'], side: ['#c3e1b2', '#b3d79f'] },
  blue: { top: ['#dfebf9', '#cde0f5'], side: ['#bcd3ef', '#a9c5e8'] },
  yellow: { top: ['#fff3d6', '#fee7b8'], side: ['#fcdb9c', '#f6cd82'] },
  purple: { top: ['#f2eaf9', '#e6dbf4'], side: ['#d9cbef', '#cbbae6'] },
  slab: { top: ['#f7f0e7', '#f0e7dc'], side: ['#ece2d5', '#e3d7c8'] },
  store: { top: ['#f6f1fa', '#ece4f4'], side: ['#e2d8ee', '#d6c9e6'] },
  red: { top: ['#fbe3de', '#f8d5cf'], side: ['#f1bfb6', '#e9a99e'] },
};
export const TONES = {
  paper: { bg: '#fbf6ef', fg: INK }, red: { bg: '#f8d5cf', fg: '#8f2a22' }, green: { bg: '#dcefd2', fg: '#24521c' },
  amber: { bg: '#fbe5bd', fg: '#6d4a0c' }, violet: { bg: '#e7ddf5', fg: '#47306f' }, gray: { bg: '#ebe5dc', fg: '#5f5850' },
  blue: { bg: '#d6e5f6', fg: '#1f4f80' },
};

// motion — identical timings to the reference
export const T = { exit: 420, move: 820, enter: 680, stagger: 130, draw: 560 };
export const ease = {
  inOut: (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2),
  out: (t) => 1 - (1 - t) ** 3,
  back: (t) => 1 + 2.35 * (t - 1) ** 3 + 1.35 * (t - 1) ** 2,
};
export const lerp = (a, b, t) => a + (b - a) * t;
export const clamp01 = (v) => Math.max(0, Math.min(1, v));
export const A = (v) => Math.round(v * 100) / 100;
export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// world (x, y, z) → screen. +y runs up-right, +x runs down-right, z is up.
export const P = (x, y, z = 0) => [A(14 * (x + y)), A(7 * (x - y) - z)];

export const textW = (s, size) => String(s).length * size * 0.6; // JetBrains Mono advance ≈ .6em

export function roundPath(pts, r) {
  const n = pts.length, rad = (i) => (Array.isArray(r) ? r[i] : r);
  const toward = (a, b, d) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1, k = Math.min(d, L / 2) / L;
    return [a[0] + dx * k, a[1] + dy * k];
  };
  let d = '';
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n], cur = pts[i], next = pts[(i + 1) % n];
    const a = toward(cur, prev, rad(i)), b = toward(cur, next, rad(i));
    d += `${i ? 'L' : 'M'}${A(a[0])},${A(a[1])} Q${A(cur[0])},${A(cur[1])} ${A(b[0])},${A(b[1])} `;
  }
  return d + 'Z';
}

export function smoothLine(pts, r = 10) {
  let d = `M${A(pts[0][0])},${A(pts[0][1])}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i], [cx, cy] = pts[i + 1];
    const l1 = Math.hypot(bx - ax, by - ay), l2 = Math.hypot(cx - bx, cy - by);
    if (l1 < 0.01 || l2 < 0.01) continue;
    const f = Math.min(r, l1 / 2, l2 / 2);
    d += ` L${A(bx + ((ax - bx) / l1) * f)},${A(by + ((ay - by) / l1) * f)} Q${A(bx)},${A(by)} ${A(bx + ((cx - bx) / l2) * f)},${A(by + ((cy - by) / l2) * f)}`;
  }
  const l = pts[pts.length - 1];
  return d + ` L${A(l[0])},${A(l[1])}`;
}

// Rounded iso box from x0..x1, y0..y1, standing on z with height h.
export function boxGeom({ x0, x1, y0, y1, z = 0, h, radius = 9 }) {
  const T_ = P(x0, y1, z + h), R = P(x1, y1, z + h), B = P(x1, y0, z + h), L = P(x0, y0, z + h);
  const Rd = P(x1, y1, z), Bd = P(x1, y0, z), Ld = P(x0, y0, z);
  const p = Math.max(1, Math.min(radius, h / 2 - 0.5));
  const ty = P((x0 + x1) / 2, (y0 + y1) / 2, z + h)[1];
  const outline = [T_, R, Rd, Bd, Ld, L];
  return {
    T: T_, R, B, L, Rd, Bd, Ld, ty, outline,
    sil: roundPath(outline, [radius + 1, p, p, radius + 3, p, p]),
    top: roundPath([T_, R, B, L], [radius + 1, p, 6, p]),
    sheen: roundPath([T_, R, B, L].map(([x, y]) => [x, y - 3 + (y - ty) * -0.25]), [radius + 1, p, 6, p]),
    right: roundPath([B, R, Rd, Bd], [6, p, p, radius + 3]),
    bevel: smoothLine([L, B, R], 8),
  };
}

export function boxFill(g, color, { stroke = INK, sw = 1.9 } = {}) {
  return `
    <path d="${g.sil}" fill="url(#g-${color}-side)"/>
    <path d="${g.right}" fill="#3a2a14" opacity=".05"/>
    <path d="${g.top}" fill="url(#g-${color}-top)"/>
    <path d="${g.sheen}" fill="#fff" opacity=".22" filter="url(#blur-sm)"/>
    <path d="${g.bevel}" transform="translate(0 1.4)" fill="none" stroke="#fff" stroke-opacity=".75" stroke-width="1.6" stroke-linecap="round"/>
    <path d="${g.bevel}" transform="translate(0 3.4)" fill="none" stroke="#5a4123" stroke-opacity=".07" stroke-width="2.4" stroke-linecap="round"/>
    <path d="${g.sil}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round"/>`;
}

// shadow fades as the thing lifts away from the floor
export const boxShadow = (g, h, lift, op) => {
  const off = Math.min(9, 3 + h * 0.15), a = 1 - Math.min(1, lift / 140) * 0.85;
  return `<path d="${g.sil}" transform="translate(0 ${A(off + lift)})" fill="#6b5236" opacity="${A(op * a)}" filter="url(#blur-lg)"/>`;
};

export function svgText(x, y, s, size = 13, weight = 800, fill = INK, anchor = 'middle') {
  return `<text x="${A(x)}" y="${A(y)}" text-anchor="${anchor}" font-size="${size}" font-weight="${weight}" fill="${fill}">${esc(s)}</text>`;
}

export function pill(x, y, text, { tone = 'paper', size = 10.5, dot = null } = {}) {
  const s = TONES[tone] || TONES.paper, di = dot ? 13 : 0;
  const tw = textW(text, size), w = tw + 18 + di, h = 21, px = x - w / 2, py = y - h / 2;
  return `<g class="pill">
    <rect x="${A(px)}" y="${A(py + 2)}" width="${A(w)}" height="${h}" rx="10.5" fill="${DROP}"/>
    <rect x="${A(px)}" y="${A(py)}" width="${A(w)}" height="${h}" rx="10.5" fill="${s.bg}" stroke="${INK}" stroke-width="1.3"/>
    ${dot ? `<circle cx="${A(px + 11)}" cy="${A(y)}" r="3.4" fill="${dot}" stroke="${INK}" stroke-width="1"/>` : ''}
    <text x="${A(px + 9 + di + tw / 2)}" y="${A(y + size * 0.36)}" text-anchor="middle" font-size="${size}" font-weight="700" fill="${s.fg}">${esc(text)}</text>
  </g>`;
}

// the reference's CPU pill, used for context fill
export function meterPill(x, y, frac, label = 'ctx') {
  const f = clamp01(frac), pct = Math.round(f * 100), col = f < 0.4 ? '#7fc278' : f < 0.75 ? '#efb041' : '#e5534b';
  const w = 98, h = 21, ox = x - w / 2, oy = y - h / 2, bx = ox + 33;
  return `<g class="pill">
    <rect x="${A(ox)}" y="${A(oy + 2)}" width="${w}" height="${h}" rx="10.5" fill="${DROP}"/>
    <rect x="${A(ox)}" y="${A(oy)}" width="${w}" height="${h}" rx="10.5" fill="#fbf6ef" stroke="${INK}" stroke-width="1.3"/>
    <text x="${A(ox + 9)}" y="${A(y + 3.4)}" font-size="9.5" font-weight="700" fill="#6f6961">${label}</text>
    <rect x="${A(bx)}" y="${A(y - 3.5)}" width="28" height="7" rx="3.5" fill="#e6ddd0"/>
    <rect x="${A(bx)}" y="${A(y - 3.5)}" width="${A(Math.max(3, 28 * f))}" height="7" rx="3.5" fill="${col}"/>
    <text x="${A(ox + w - 9)}" y="${A(y + 3.6)}" text-anchor="end" font-size="10.5" font-weight="800" fill="${INK}">${pct}%</text>
  </g>`;
}

// top-face glyphs, drawn in screen space at the top-face centre
export const GLYPH = {
  run: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="-11" y="-8" width="22" height="16" rx="3"/><path d="M-6 -2.5l3.5 2.5-3.5 2.5M0.5 3h5"/></g>`,
  read: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M-7 -9h9l5 5v13h-14z"/><path d="M2 -9v5h5M-3.5 1h7M-3.5 4.5h5"/></g>`,
  edit: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M-7 7l1.5-5 9-9 3.5 3.5-9 9z"/><path d="M1.5 -5l3.5 3.5"/></g>`,
  agent: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="-6" cy="0" r="2.6" fill="${INK}"/><path d="M-3.4 0h3c3 0 3-6 7-6M-0.4 0c3 0 3 6 7 6"/><circle cx="7.5" cy="-6" r="2"/><circle cx="7.5" cy="6" r="2"/></g>`,
  prompt: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M-9 -7h18v11h-10l-5 4v-4h-3z"/></g>`,
  say: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linecap="round"><path d="M-7 -4h14M-7 0h10M-7 4h12"/></g>`,
  other: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9"><circle r="6"/><circle r="1.6" fill="${INK}"/></g>`,
  compact: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M-8 -6l4 4-4 4M8 -6l-4 4 4 4"/></g>`,
  interrupt: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="#8f2a22" stroke-width="2.2" stroke-linecap="round"><rect x="-6" y="-6" width="4" height="12" rx="1"/><rect x="2" y="-6" width="4" height="12" rx="1"/></g>`,
  flag: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" stroke="${INK}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M-6 10V-11" fill="none"/><path d="M-6 -11h13l-3 5 3 5h-13z" fill="#e5534b"/></g>`,
  check: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="#24521c" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M-7 0l4.5 4.5L8 -5"/></g>`,
  blocked: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="#8f2a22" stroke-width="2.4" stroke-linecap="round"><circle r="7"/><path d="M-5 5L5 -5"/></g>`,
  pending: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="#8b847a" stroke-width="1.9" stroke-linecap="round"><circle r="6.5"/><path d="M0 -3.5V0l2.5 2"/></g>`,
  globe: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linecap="round"><circle r="8"/><ellipse rx="3.6" ry="8"/><path d="M-8 0h16M-6.5 -4.5h13M-6.5 4.5h13"/></g>`,
  db: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linecap="round"><ellipse cy="-6" rx="8" ry="3"/><path d="M-8 -6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V-6M-8 0c0 1.7 3.6 3 8 3s8-1.3 8-3"/></g>`,
  cache: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" stroke="${INK}" stroke-width="1.9" stroke-linejoin="round"><path d="M2 -10L-6 2h6l-2 8 8-12h-6z" fill="#e5534b"/></g>`,
  cloud: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linejoin="round"><path d="M-6 6h12a5 5 0 0 0 0-10a6.5 6.5 0 0 0-12.5 1.5A4.3 4.3 0 0 0-6 6z"/></g>`,
  disk: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linejoin="round"><path d="M-9 -6h6l2 2.5h10v10.5h-18z"/></g>`,
  queue: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linecap="round"><rect x="-9" y="-6" width="5" height="12" rx="1.5"/><rect x="-2.5" y="-6" width="5" height="12" rx="1.5"/><rect x="4" y="-6" width="5" height="12" rx="1.5"/></g>`,
  api: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M-4 -7l-5 7 5 7M4 -7l5 7-5 7"/></g>`,
  session: (x, y, k = 1) => `<g transform="translate(${A(x)} ${A(y)}) scale(${k})" fill="none" stroke="${INK}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="-11" y="-8" width="22" height="16" rx="3"/><path d="M-6 -2.5l3.5 2.5-3.5 2.5M0.5 3h5"/></g>`,
};

// A box entity: label on the front faces, glyph on top, pills stacked above.
export function renderBox(e) {
  const half = e.s / 2;
  const g = boxGeom({ x0: e.x - half, x1: e.x + half, y0: e.y - half, y1: e.y + half, z: e.z || 0, h: e.h, radius: e.radius ?? 9 });
  const lift = e.lift || 0, cx = g.T[0], ty = g.ty;
  const labels = e.label || [];
  const ly = ty + (e.s * 14 * 0.5 + e.h) * 0.4;
  let text = '';
  if (labels.length === 1) text = svgText(cx, ly + (e.sub ? 0 : 4.5), labels[0], e.fs || 13.5, 800) + (e.sub ? svgText(cx, ly + 14, e.sub, 10, 600, '#5f5850') : '');
  else if (labels.length === 2) text = svgText(cx, ly - 3.5, labels[0], e.fs || 13, 800) + svgText(cx, ly + 12, labels[1], e.fs || 13, 800);
  const glyphY = labels.length ? ty - 1 : ty + 1;
  const glyph = e.glyph && GLYPH[e.glyph] ? GLYPH[e.glyph](cx, glyphY, e.s >= 6 ? 1.15 : e.s < 3.5 ? 0.8 : 1) : '';
  const dead = e.dead || 0;
  const body = `
    <g opacity="${A(e.opacity ?? 1)}">
      ${e.noShadow ? '' : boxShadow(g, e.h, lift, e.shadow ?? 0.26)}
      <g transform="translate(0 ${A(-lift)})">
        ${e.heat > 0.01 ? `<g class="pulse"><path d="${g.sil}" fill="#7fc278" opacity="${A(e.heat * 0.8)}" filter="url(#glow)"/></g>` : ''}
        ${e.ring ? `<path d="${g.sil}" fill="none" stroke="#7fc278" stroke-width="5" opacity=".9"/>` : ''}
        ${boxFill(g, e.color || 'blue', { sw: e.sw || 1.9 })}
        ${dead > 0.01 ? `<path d="${g.sil}" fill="#e5534b" opacity="${A(dead * 0.25)}"/>` : ''}
        ${e.dim > 0.01 ? `<path d="${g.sil}" fill="#f4ebe0" opacity="${A(e.dim * 0.5)}"/>` : ''}
        <g opacity="${A(1 - (e.dim || 0) * 0.35)}">${glyph}${text}</g>
        ${dead > 0.5 ? `<g stroke="#c0392b" stroke-width="3" stroke-linecap="round"><path d="M${A(cx - 6)},${A(ty - 6)} L${A(cx + 6)},${A(ty + 6)} M${A(cx + 6)},${A(ty - 6)} L${A(cx - 6)},${A(ty + 6)}"/></g>` : ''}
      </g>
    </g>`;
  let over = '', py = g.T[1] - lift - 17;
  for (const t of e.tags || []) {
    over += `<g transform="translate(0 ${A(py)})">${t.meter != null ? meterPill(cx, 0, t.meter, t.text || 'ctx') : pill(cx, 0, t.text, t)}</g>`;
    py -= 26;
  }
  if (over) over = `<g opacity="${A((e.opacity ?? 1) * (e.tagFade ?? 1))}">${over}</g>`;
  return { body, over, top: [cx, g.T[1] + (g.B[1] - g.T[1]) / 2 - lift], poly: g.outline.map(([x, y]) => [x, y - lift]) };
}

// Project platform: a low slab with a name pill at its front corner.
export function renderSlab(e) {
  const g = boxGeom({ x0: e.x0, x1: e.x1, y0: e.y0, y1: e.y1, z: 0, h: 10, radius: 8 });
  const lift = e.lift || 0, [fx, fy] = P(e.x1, (e.y0 + e.y1) / 2, 0);
  const body = `<g opacity="${A(e.opacity ?? 1)}">
      ${boxShadow(g, 10, lift, 0.2)}
      <g transform="translate(0 ${A(-lift)})">${boxFill(g, e.active ? 'slab' : 'slab', { stroke: '#3b3631', sw: 1.5 })}
      ${e.active ? `<path d="${g.top}" fill="#b2d491" opacity=".18"/>` : ''}</g></g>`;
  const over = `<g opacity="${A(e.opacity ?? 1)}" transform="translate(0 ${A(-lift)})">${pill(fx, fy + 24, e.label, { tone: e.active ? 'green' : 'paper', dot: e.dot })}${e.more ? pill(fx, fy + 50, e.more, { tone: 'gray', size: 9.5 }) : ''}</g>`;
  return { body, over, poly: null };
}

// Route line between world points, drawn with the reference's rounded corners.
export function renderPath(e) {
  const pts = e.pts.map(([x, y, z]) => P(x, y, z || 0));
  const dash = e.style === 'dashed' ? 'stroke-dasharray="6 6"' : '';
  const col = e.color || INK;
  const arrow = e.arrow ? `marker-end="url(#${e.style === 'dashed' ? 'arrow-muted' : 'arrow'})"` : '';
  let over = '';
  if (e.label) { // pill at the apex (arcs) or the middle point
    const k = e.labelAt ?? Math.floor(pts.length / 2), [lx, ly] = pts[Math.min(pts.length - 1, k)];
    over = `<g opacity="${A(e.opacity ?? 1)}">${pill(lx, ly - 4, e.label, { tone: e.tone || 'paper', size: e.fs || 9.5, dot: e.dot || null })}</g>`;
  }
  return { body: `<path d="${smoothLine(pts, 12)}" fill="none" stroke="${col}" stroke-width="${e.width || 2}" stroke-linecap="round" stroke-linejoin="round" ${dash} ${arrow} opacity="${A((e.opacity ?? 1) * (e.alpha ?? 1))}"/>`, over, poly: null };
}

export const RENDER = { box: renderBox, slab: renderSlab, path: renderPath };

export function defs() {
  let g = '';
  for (const [k, v] of Object.entries(PAL))
    g += `<linearGradient id="g-${k}-top" x1="0" y1="0" x2="0.35" y2="1"><stop offset="0" stop-color="${v.top[0]}"/><stop offset="1" stop-color="${v.top[1]}"/></linearGradient>
      <linearGradient id="g-${k}-side" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${v.side[0]}"/><stop offset="1" stop-color="${v.side[1]}"/></linearGradient>`;
  return `${g}
    <filter id="blur-sm" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="2.2"/></filter>
    <filter id="blur-lg" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="6.5"/></filter>
    <filter id="glow" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="9"/></filter>
    <marker id="arrow" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="5.2" markerHeight="5.2" orient="auto-start-reverse" markerUnits="strokeWidth"><path d="M1,1.2 L9,5 L1,8.8 Z" fill="${INK}" stroke="${INK}" stroke-linejoin="round"/></marker>
    <marker id="arrow-muted" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="5.2" markerHeight="5.2" orient="auto-start-reverse" markerUnits="strokeWidth"><path d="M1,1.2 L9,5 L1,8.8 Z" fill="#a59c90" stroke="#a59c90" stroke-linejoin="round"/></marker>
    <pattern id="iso-grid" patternUnits="userSpaceOnUse" x="0" y="-7" width="28" height="14"><path d="M0 7 L14 0 L28 7 L14 14 Z" fill="none" stroke="#a8916f" stroke-opacity=".3" stroke-width=".8"/></pattern>
    <radialGradient id="grid-fade" gradientUnits="objectBoundingBox" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#fff"/><stop offset=".42" stop-color="#fff" stop-opacity=".92"/><stop offset=".78" stop-color="#fff" stop-opacity=".35"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
    <mask id="grid-mask" maskContentUnits="userSpaceOnUse"><rect class="grid-mask-rect" fill="url(#grid-fade)"/></mask>`;
}

const el = (tag, attrs = {}) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
};

/**
 * Stage: owns an SVG, a camera and a set of keyed entities.
 * setScene({id: spec}) diffs against what's on screen:
 *   new ids drop in (lift +120 → spec, back-eased, staggered 130ms),
 *   changed ids tween (820ms inOut), missing ids fade out (420ms).
 */
export class Stage {
  constructor(host, { onPick, onHover } = {}) {
    this.host = host;
    this.svg = el('svg', { class: 'stage-svg', preserveAspectRatio: 'xMidYMid meet' });
    this.svg.innerHTML = `<defs>${defs()}</defs>
      <rect class="stage-grid" fill="url(#iso-grid)" mask="url(#grid-mask)"/>
      <g class="layer-floor"></g><g class="layer-links"></g><g class="layer-ents"></g><g class="layer-fx"></g><g class="layer-bots"></g><g class="layer-over"></g>`;
    host.appendChild(this.svg);
    this.L = Object.fromEntries(['floor', 'links', 'ents', 'fx', 'bots', 'over'].map((k) => [k, this.svg.querySelector(`.layer-${k}`)]));
    this.grid = this.svg.querySelector('.stage-grid');
    this.gridMask = this.svg.querySelector('.grid-mask-rect');
    this.ents = new Map();
    this.cam = { x: -300, y: -200, w: 600, h: 400 };
    this.camTween = null;
    this.follow = null;
    this.tickers = new Set();
    this.onPick = onPick;
    this.onHover = onHover;
    this.userCam = false;
    this.last = performance.now();
    this.gestures();
    new ResizeObserver(() => this.applyCam()).observe(host);
    const loop = (t) => { this.tick(t); this.raf = requestAnimationFrame(loop); };
    this.raf = requestAnimationFrame(loop);
  }

  destroy() { cancelAnimationFrame(this.raf); this.svg.remove(); }

  // ---- entities ----------------------------------------------------------
  setScene(specs, { animate = true } = {}) {
    const now = performance.now();
    let k = 0;
    for (const [id, ent] of this.ents) {
      if (!specs[id] && !ent.leaving) {
        ent.leaving = true;
        ent.tween = { from: { ...ent.cur }, to: { ...ent.cur, opacity: 0, lift: (ent.cur.lift || 0) + 10 }, start: now, delay: 0, dur: T.exit, ease: ease.out, remove: true };
      }
    }
    // reference staggers 130ms per entity; with dozens of entities that would take
    // seconds, so the whole cascade is capped at ~900ms
    const fresh = Object.keys(specs).filter((id) => !this.ents.has(id)).length;
    const stagger = Math.min(T.stagger, 900 / Math.max(1, fresh));
    for (const [id, spec] of Object.entries(specs)) {
      const ent = this.ents.get(id);
      if (!ent) {
        const from = { ...spec, opacity: 0, lift: (spec.lift || 0) + (spec.type === 'slab' ? 26 : 120) };
        const e = this.addEnt(id, animate ? from : spec);
        if (animate) e.tween = { from, to: spec, start: now, delay: k++ * stagger, dur: T.enter, ease: ease.out, liftEase: ease.back };
        this.renderEnt(e);
      } else if (JSON.stringify(ent.target) !== JSON.stringify(spec) || ent.leaving) {
        ent.leaving = false;
        ent.target = spec;
        const numericChange = ['x', 'y', 'z', 'h', 'x0', 'x1', 'y0', 'y1'].some((f) => spec[f] !== ent.cur[f]);
        if (animate && numericChange) ent.tween = { from: { ...ent.cur, opacity: ent.cur.opacity ?? 1 }, to: spec, start: now, delay: 0, dur: T.move, ease: ease.inOut };
        else { ent.cur = { ...spec }; ent.tween = null; this.renderEnt(ent); }
      }
    }
    this.sortDepth();
  }

  addEnt(id, cur) {
    const g = el('g', { class: 'ent', 'data-id': id });
    const o = el('g', { class: 'ent-over', 'data-id': id });
    this.L.ents.appendChild(g);
    this.L.over.appendChild(o);
    const e = { id, cur: { ...cur }, target: cur, el: g, overEl: o, tween: null };
    this.ents.set(id, e);
    return e;
  }

  renderEnt(e) {
    const r = RENDER[e.cur.type](e.cur);
    e.el.innerHTML = r.body;
    e.overEl.innerHTML = r.over;
    e.top = r.top;
    e.el.classList.toggle('is-pickable', !!e.cur.pick);
  }

  sortDepth() {
    const depth = (c) => (c.type === 'slab' ? -1e4 : c.type === 'path' ? -5e3 : (c.x ?? 0) - (c.y ?? 0) + (c.z || 0) * 0.001);
    const list = [...this.ents.values()].sort((a, b) => depth(a.cur) - depth(b.cur));
    for (const e of list) this.L.ents.appendChild(e.el);
  }

  topOf(id) {
    const e = this.ents.get(id);
    return e?.top || null;
  }

  // ---- camera ------------------------------------------------------------
  boundsOf(ids) {
    let b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const id of ids || this.ents.keys()) {
      const e = this.ents.get(id);
      if (!e || e.leaving) continue;
      const bb = e.el.getBBox?.();
      const ob = e.overEl.getBBox?.();
      for (const r of [bb, ob]) if (r && r.width) b = [Math.min(b[0], r.x), Math.min(b[1], r.y), Math.max(b[2], r.x + r.width), Math.max(b[3], r.y + r.height)];
    }
    return Number.isFinite(b[0]) ? b : null;
  }

  // world-space box [x0,y0,x1,y1] → camera, tweened like the reference (820ms inOut)
  fit(b, { pad = 40, dur = T.move, minW = 520 } = {}) {
    if (!b) return;
    let w = Math.max(minW, b[2] - b[0] + pad * 2), h = b[3] - b[1] + pad * 2;
    const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
    this.flyTo({ x: cx - w / 2, y: cy - h / 2, w, h }, dur);
  }

  flyTo(cam, dur = T.move) {
    if (dur <= 0) { this.cam = cam; this.applyCam(); return; }
    this.camTween = { from: { ...this.cam }, to: cam, start: performance.now(), dur };
  }

  applyCam() {
    const W = this.host.clientWidth || 1, H = this.host.clientHeight || 1;
    let { x, y, w, h } = this.cam;
    const ar = W / H;
    if (w / h > ar) { const nh = w / ar; y -= (nh - h) / 2; h = nh; } else { const nw = h * ar; x -= (nw - w) / 2; w = nw; }
    this.view = { x, y, w, h, scale: W / w };
    this.svg.setAttribute('viewBox', `${A(x)} ${A(y)} ${A(w)} ${A(h)}`);
    const gx = x - w, gy = y - h;
    for (const r of [this.grid, this.gridMask]) {
      r.setAttribute('x', A(gx)); r.setAttribute('y', A(gy)); r.setAttribute('width', A(w * 3)); r.setAttribute('height', A(h * 3));
    }
    this.gridMask.setAttribute('x', A(x - w * 0.1)); this.gridMask.setAttribute('y', A(y - h * 0.1));
    this.gridMask.setAttribute('width', A(w * 1.2)); this.gridMask.setAttribute('height', A(h * 1.2));
  }

  gestures() {
    let drag = null;
    this.svg.addEventListener('pointerdown', (ev) => {
      drag = { x: ev.clientX, y: ev.clientY, cam: { ...this.cam }, moved: false };
    });
    window.addEventListener('pointermove', (ev) => {
      if (!drag) return;
      const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      if (Math.hypot(dx, dy) > 4) drag.moved = true;
      if (!drag.moved || !this.view) return;
      const s = this.view.scale;
      this.camTween = null; this.userCam = true;
      this.cam = { ...drag.cam, x: drag.cam.x - dx / s, y: drag.cam.y - dy / s };
      this.applyCam();
    });
    window.addEventListener('pointerup', (ev) => {
      if (drag && !drag.moved) {
        const id = ev.target.closest?.('[data-id]')?.dataset.id;
        if (id && this.onPick && this.svg.contains(ev.target)) this.onPick(id, ev);
      }
      drag = null;
    });
    this.svg.addEventListener('pointerover', (ev) => {
      const id = ev.target.closest?.('[data-id]')?.dataset.id || null;
      if (id !== this.hoverId) { this.hoverId = id; this.onHover?.(id); }
    });
    this.svg.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      if (!this.view) return;
      this.camTween = null; this.userCam = true;
      if (ev.ctrlKey || ev.metaKey) {
        const k = Math.exp(ev.deltaY * 0.01), r = this.svg.getBoundingClientRect();
        const mx = this.view.x + ((ev.clientX - r.left) / r.width) * this.view.w, my = this.view.y + ((ev.clientY - r.top) / r.height) * this.view.h;
        const w = Math.min(6000, Math.max(200, this.cam.w * k)), h = this.cam.h * (w / this.cam.w);
        this.cam = { x: mx - (mx - this.cam.x) * (w / this.cam.w), y: my - (my - this.cam.y) * (h / this.cam.h), w, h };
      } else {
        const s = this.view.scale;
        this.cam = { ...this.cam, x: this.cam.x + ev.deltaX / s, y: this.cam.y + ev.deltaY / s };
      }
      this.applyCam();
      this.onWheel?.();
    }, { passive: false });
  }

  // ---- fx (from the reference's fx-burst / spot keyframes) ------------------
  burst(x, y, kind = 'ok') {
    const g = el('g', { class: `fx fx--${kind}`, transform: `translate(${A(x)} ${A(y)})` });
    g.innerHTML = `<circle class="fx-ring" r="9"/>`;
    this.L.fx.appendChild(g);
    setTimeout(() => g.remove(), 700);
  }

  // A message in flight: a dot riding a link (world points), eased like the reference's packets,
  // bursting where it lands.
  packet(worldPts, { color = '#f3b47f', dur = 1100, reverse = false, size = 5.5, kind = 'ok', delay = 0, onDone } = {}) {
    const pts = worldPts.map(([x, y, z]) => P(x, y, z || 0));
    if (reverse) pts.reverse();
    const path = el('path', { d: smoothLine(pts, 12), fill: 'none', stroke: 'none' });
    this.L.fx.appendChild(path);
    const len = path.getTotalLength();
    const dot = el('g', { class: 'pkt' });
    dot.innerHTML = `<circle r="${size + 4}" fill="${color}" opacity=".25"/><circle r="${size}" fill="${color}" stroke="${INK}" stroke-width="1.5"/>`;
    dot.style.opacity = 0;
    this.L.fx.appendChild(dot);
    const t0 = performance.now() + delay;
    const f = (now) => {
      if (now < t0) return;
      dot.style.opacity = 1;
      const k = Math.min(1, (now - t0) / dur), p = path.getPointAtLength(ease.inOut(k) * len);
      dot.setAttribute('transform', `translate(${A(p.x)} ${A(p.y)})`);
      if (k >= 1) { this.tickers.delete(f); path.remove(); dot.remove(); this.burst(p.x, p.y, kind); onDone?.(); }
    };
    this.tickers.add(f);
  }

  // ---- frame -------------------------------------------------------------
  tick(t) {
    const dt = Math.min(0.05, (t - this.last) / 1000);
    this.last = t;
    if (this.camTween) {
      const c = this.camTween, k = ease.inOut(clamp01((t - c.start) / c.dur));
      this.cam = { x: lerp(c.from.x, c.to.x, k), y: lerp(c.from.y, c.to.y, k), w: lerp(c.from.w, c.to.w, k), h: lerp(c.from.h, c.to.h, k) };
      if (k >= 1) this.camTween = null;
      this.applyCam();
    } else if (!this.view) this.applyCam();
    let moved = false;
    for (const [id, e] of [...this.ents]) {
      const tw = e.tween;
      if (!tw) continue;
      const p = (t - tw.start - tw.delay) / tw.dur;
      if (p < 0) continue;
      const o = clamp01(p), s = tw.ease(o), cur = { ...tw.to };
      for (const k in tw.to) {
        const a = tw.from[k], b = tw.to[k];
        if (typeof a === 'number' && typeof b === 'number') cur[k] = lerp(a, b, k === 'lift' && tw.liftEase ? tw.liftEase(o) : s);
      }
      if (tw.to.tags && o < 0.5) cur.tags = tw.from.tags;
      e.cur = cur;
      this.renderEnt(e);
      moved = true;
      if (o >= 1) {
        if (tw.remove) { e.el.remove(); e.overEl.remove(); this.ents.delete(id); }
        else { e.cur = { ...tw.to }; e.tween = null; this.renderEnt(e); }
      }
    }
    if (moved) this.sortDepth();
    for (const f of this.tickers) f(t, dt);
  }
}
