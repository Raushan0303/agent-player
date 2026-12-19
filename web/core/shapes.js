// Shapes for Vesper Core: each builder turns the fleet's data into a scene the engine pours light
// into. Fleet core: a chip, one block per project and one pin per agent session. Project wheel:
// every project as an arc, its sessions written around the outside and placed on a ring by state.
// Work tree: one session's project, its parts and the files the agent changed (or, with no session
// chosen, every project and its sessions). The marks mean the same in every view: an amber diamond
// needs you, a teal dot is working, a white ring waits for your review, a small slate dot is quiet.
// Size never encodes anything.

import { TINT } from './engine.js';

const TAU = Math.PI * 2;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (t) => t * t * (3 - 2 * t);
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const cut = (s, n) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
};
export const hash = (str) => {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
};
const seeded = (seed) => {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
};
export const STATE_TINT = { needs: TINT.AMBER, working: TINT.TEAL, review: TINT.WHITE, idle: TINT.SLATE };

function flat(pts) {
  const out = new Float32Array(pts.length * 3);
  pts.forEach((p, i) => { out[3 * i] = p[0]; out[3 * i + 1] = p[1]; out[3 * i + 2] = p[2]; });
  return out;
}

export function bez(p0, p1, p2, p3, n = 24) {
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    out.push([a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1], a * p0[2] + b * p1[2] + c * p2[2] + d * p3[2]]);
  }
  return out;
}

/** Arc in the XY plane, from angle a0 to a1. */
const arcXY = (r, a0, a1, n = 32) => Array.from({ length: n + 1 }, (_, i) => {
  const a = lerp(a0, a1, i / n);
  return [Math.cos(a) * r, Math.sin(a) * r, 0];
});
const circleXY = (r, n = 96, cx = 0, cy = 0) => Array.from({ length: n + 1 }, (_, i) => [cx + Math.cos((i / n) * TAU) * r, cy + Math.sin((i / n) * TAU) * r, 0]);
const circleXZ = (r, y, n = 96) => Array.from({ length: n + 1 }, (_, i) => [Math.cos((i / n) * TAU) * r, y, Math.sin((i / n) * TAU) * r]);

/** Points every `step` along a polyline. */
function along(pts, step) {
  const out = [];
  let carry = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, y0, z0] = pts[i], [x1, y1, z1] = pts[i + 1];
    const len = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
    let s = carry;
    while (s < len) {
      const t = s / len;
      out.push([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, z0 + (z1 - z0) * t]);
      s += step;
    }
    carry = s - len;
  }
  return out;
}

export class Builder {
  constructor(cap = 3600) {
    this.cap = cap;
    this.p = new Float32Array(cap * 3);
    this.t = new Uint8Array(cap);
    this.a = new Float32Array(cap);
    this.s = new Uint8Array(cap);
    this.n = 0;
    this.lines = [];
    this.flows = [];
    this.labels = [];
    this.callouts = [];
    this.hits = [];
    this.leaders = [];
    this.anims = [];
    this.fills = [];
    this.objects = {};
  }

  get room() { return this.cap - this.n; }

  dot(x, y, z, tint = TINT.SLATE, alpha = 0.5, big = 0) {
    if (this.n >= this.cap) return -1;
    const i = this.n++;
    this.p[3 * i] = x; this.p[3 * i + 1] = y; this.p[3 * i + 2] = z;
    this.t[i] = tint; this.a[i] = alpha; this.s[i] = big;
    return i;
  }

  line(pts, style = {}) { if (pts.length > 1) this.lines.push({ pts: flat(pts), ...style }); }
  /** Separate segments: pairs of points, drawn as one batch. */
  segs(pairs, style = {}) { if (pairs.length) this.lines.push({ pts: flat(pairs), segs: true, ...style }); }
  flow(pts, style = {}) { if (pts.length > 1) this.flows.push({ pts: flat(pts), ...style }); }
  label(x, y, z, html, cls = '', extra = {}) { this.labels.push({ x, y, z, html, cls, ...extra }); }
  /** A solid face: a convex polygon, wound counter-clockwise seen from outside, that hides what lies
   *  behind it. `obj` names the object it belongs to; its lines carry the same obj. */
  fill(pts, style = {}) { if (pts.length > 2) this.fills.push({ pts: flat(pts), ...style }); }
  /** An object's anchor: objects are drawn back to front by how far their anchors are. */
  obj(id, x, y, z) { this.objects[id] = [x, y, z]; }
  /** A solid box: its top and four sides, the top in `top`, the sides in `side` (RGB 0-255). */
  box(x0, x1, y0, y1, z0, z1, { top, side, obj, key, delay } = {}) {
    const st = { obj, delay };
    this.fill([[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]], { ...st, rgb: top, key: key && key + ':ft' });
    this.fill([[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]], { ...st, rgb: side, key: key && key + ':fz0' });
    this.fill([[x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [x0, y0, z1]], { ...st, rgb: side, key: key && key + ':fz1' });
    this.fill([[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]], { ...st, rgb: side, key: key && key + ':fx1' });
    this.fill([[x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0]], { ...st, rgb: side, key: key && key + ':fx0' });
  }

  /** A box's outline: the top all round, then the posts and the bottom edges. A post or a bottom
   *  edge shows only while a side face it bounds looks at the camera (`faces`: +x 1, -x 2, +z 4,
   *  -z 8), so the back corner of a solid box stays hidden from any angle. Pass null to leave out
   *  the posts or the bottom. */
  edges(x0, x1, y0, y1, z0, z1, { top, post, bottom } = {}) {
    const k = (st, tag) => (st.key ? { ...st, key: st.key + tag } : st);
    if (top) this.line([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], [x0, y1, z0]], top);
    if (post) for (const [x, z, f] of [[x0, z0, 10], [x1, z0, 9], [x1, z1, 5], [x0, z1, 6]]) this.segs([[x, y0, z], [x, y1, z]], { ...k(post, ':' + f), faces: f });
    if (bottom) for (const [a, c, f] of [[[x0, y0, z0], [x1, y0, z0], 8], [[x1, y0, z0], [x1, y0, z1], 1], [[x1, y0, z1], [x0, y0, z1], 4], [[x0, y0, z1], [x0, y0, z0], 2]]) {
      this.segs([a, c], { ...k(bottom, ':' + f), faces: f });
    }
  }

  /** A slowly turning ball of points. */
  sphere(cx, cy, cz, r, n, tint = TINT.WHITE, alpha = 0.6, speed = 0.3) {
    const start = this.n, base = [];
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < n && this.room; i++) {
      const y = 1 - (i / (n - 1)) * 2, rr = Math.sqrt(1 - y * y), th = golden * i;
      const u = [Math.cos(th) * rr, y, Math.sin(th) * rr];
      base.push(u);
      this.dot(cx + u[0] * r, cy + u[1] * r, cz + u[2] * r, tint, alpha * (0.55 + 0.45 * Math.abs(u[2])));
    }
    this.anims.push((t, e) => {
      const a = t * speed, c = Math.cos(a), s = Math.sin(a), bb = Math.sin(t * 0.21) * 0.35, cb = Math.cos(bb), sb = Math.sin(bb);
      for (let k = 0; k < base.length; k++) {
        const [x, y, z] = base[k];
        const x1 = x * c - z * s, z1 = x * s + z * c;
        const y2 = y * cb - z1 * sb, z2 = y * sb + z1 * cb;
        const i = start + k;
        e.tx[i] = cx + x1 * r; e.ty[i] = cy + y2 * r; e.tz[i] = cz + z2 * r;
        e.ta[i] = alpha * (0.4 + 0.6 * (0.5 + 0.5 * z2));
      }
    });
    return [start, this.n - start];
  }

  scene(extra) {
    const anims = this.anims;
    return {
      points: this.p, tints: this.t, alphas: this.a, sizes: this.s, count: this.n,
      lines: this.lines, flows: this.flows, labels: this.labels, callouts: this.callouts, hits: this.hits, leaders: this.leaders,
      fills: this.fills, objects: this.objects,
      animate: anims.length ? (t, e) => { for (const f of anims) f(t, e); } : null,
      ...extra,
    };
  }
}

/** Waiting on you breathes: the points of `range` swell and fade once every 2 s. */
function breathe(b, [start, count], base) {
  b.anims.push((t, e) => {
    const a = base * (0.42 + 0.58 * (0.5 + 0.5 * Math.sin(t * Math.PI)));
    for (let i = start; i < start + count; i++) e.ta[i] = a;
  });
}

/** A mark drawn in the plane of the unit axes u and v around c: diamond (needs you), dot
 *  (working), ring (to review), small dot (quiet), square (a file the agent changed). */
function mark(b, kind, c, u, v, size, { dim = 1, hit, key, delay } = {}) {
  const [x, y, z] = c;
  const at = (a, r) => [x + (u[0] * Math.cos(a) + v[0] * Math.sin(a)) * r, y + (u[1] * Math.cos(a) + v[1] * Math.sin(a)) * r, z + (u[2] * Math.cos(a) + v[2] * Math.sin(a)) * r];
  if (kind === 'needs') {
    b.line([0, 1, 2, 3, 4].map((k) => at((k * Math.PI) / 2, size)), { tint: TINT.AMBER, alpha: 0.95 * dim, width: 1.3, glow: dim > 0.5, hit, key, delay });
    b.dot(x, y, z, TINT.AMBER, 0.95 * dim, 1);
  } else if (kind === 'working') {
    b.dot(x, y, z, TINT.TEAL, dim, 1);
  } else if (kind === 'review') {
    b.line(Array.from({ length: 19 }, (_, k) => at((k / 18) * TAU, size * 0.8)), { tint: TINT.WHITE, alpha: 0.85 * dim, width: 1.1, hit, key, delay });
    b.dot(x, y, z, TINT.WHITE, 0.75 * dim, 0);
  } else if (kind === 'square') {
    b.line([0, 1, 2, 3, 4].map((k) => at(Math.PI / 4 + (k * Math.PI) / 2, size * Math.SQRT2)), { tint: TINT.WHITE, alpha: 0.9 * dim, width: 1.1, hit, key, delay });
    b.dot(x, y, z, TINT.WHITE, 0.95 * dim, 1);
  } else if (kind === 'node') {
    b.line([0, 1, 2, 3, 4].map((k) => at(Math.PI / 4 + (k * Math.PI) / 2, size * Math.SQRT2)), { tint: TINT.WHITE, alpha: 0.75 * dim, width: 1, hit, key, delay });
  } else {
    b.dot(x, y, z, TINT.SLATE, 0.62 * dim, 0);
  }
}

// ---------------------------------------------------------------------------------------
// Fleet core. The chip on its mound: the die is Vesper, each block on it a project, each pin at
// the edge of the plate one agent session, its trace running from its project's block. A block
// whose session needs you lifts and breathes amber. A teal route joins two blocks when an agent in
// one project edited files in the other. The corner callouts say in words what each mark means.

const CHIP = { PLATE: 1.1, DIE: 0.5, R_TOP: 0.74, R_FOOT: 0.92, BASE: 0.24, TOP: 0.29 };
const BLOCK = {
  needs: { tint: TINT.AMBER, line: 0.95, dots: 0.62, width: 1.3, glow: true, lift: 0.075 },
  working: { tint: TINT.TEAL, line: 0.62, dots: 0.42, width: 1, glow: false, lift: 0.022 },
  review: { tint: TINT.WHITE, line: 0.5, dots: 0.32, width: 1, glow: false, lift: 0.022 },
  idle: { tint: TINT.SLATE, line: 0.36, dots: 0.2, width: 0.9, glow: false, lift: 0.014 },
};
const TRACE = {
  needs: { tint: TINT.AMBER, alpha: 0.8, width: 1.25, glow: true },
  working: { tint: TINT.TEAL, alpha: 0.55, width: 1.05, glow: false },
  review: { tint: TINT.WHITE, alpha: 0.4, width: 1, glow: false },
  idle: { tint: TINT.SLATE, alpha: 0.22, width: 0.9, glow: false },
};
// The plate's four edges: outward axis n and the axis t running along the edge (in x, z).
const SIDES = [
  { n: [1, 0], t: [0, 1] },
  { n: [0, 1], t: [-1, 0] },
  { n: [-1, 0], t: [0, -1] },
  { n: [0, -1], t: [1, 0] },
];

export function fleet(m) {
  const { PLATE, DIE, R_TOP, R_FOOT, BASE, TOP } = CHIP;
  const b = new Builder(m.cap);
  const domeY = (r) => (r <= R_TOP ? BASE : r >= R_FOOT ? 0 : BASE * (1 - smooth((r - R_TOP) / (R_FOOT - R_TOP))));
  const square = (h, y) => [[-h, y, -h], [h, y, -h], [h, y, h], [-h, y, h], [-h, y, -h]];
  const corners = (h, y0, y1) => [[-h, y0, -h], [-h, y1, -h], [h, y0, -h], [h, y1, -h], [h, y0, h], [h, y1, h], [-h, y0, h], [-h, y1, h]];

  // The plate, and the mound the die stands on.
  b.line(square(PLATE, 0), { tint: TINT.SLATE, alpha: 0.4, key: 'plate', delay: 0 });
  b.line(square(PLATE, -0.07), { tint: TINT.SLATE, alpha: 0.14, key: 'plate-b', delay: 0.05 });
  b.segs(corners(PLATE, -0.07, 0), { tint: TINT.SLATE, alpha: 0.18, key: 'plate-v', delay: 0.05 });
  for (let k = 0; k < 6; k++) {
    const r = lerp(R_FOOT, R_TOP + 0.012, k / 5), y = domeY(r), n = Math.round((TAU * r) / 0.042);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * TAU + k * 0.07;
      b.dot(Math.cos(a) * r, y, Math.sin(a) * r, TINT.SLATE, k === 0 ? 0.24 : 0.16);
    }
  }
  b.line(circleXZ(R_FOOT, 0, 120), { tint: TINT.SLATE, alpha: 0.2, key: 'foot', delay: 0.1 });
  b.line(circleXZ(R_TOP, BASE, 120), { tint: TINT.SLATE, alpha: 0.26, key: 'shelf', delay: 0.15 });
  // The die.
  b.line(square(DIE, TOP), { tint: TINT.WHITE, alpha: 0.4, key: 'die', delay: 0.2 });
  b.line(square(DIE, BASE), { tint: TINT.SLATE, alpha: 0.24, key: 'die-b', delay: 0.2 });
  b.segs(corners(DIE, BASE, TOP), { tint: TINT.SLATE, alpha: 0.3, key: 'die-v', delay: 0.2 });
  b.label(0, TOP, -DIE - 0.075, 'VESPER CORE', 'lbl-die', { along: [1, TOP, -DIE - 0.075] });

  // One block per project, all the same size. The most urgent sit nearest the viewer.
  const projects = m.projects.slice(0, 12);
  const n = projects.length;
  const cols = n <= 2 ? Math.max(1, n) : n <= 6 ? 2 : n <= 9 ? 3 : 4;
  const rows = Math.max(1, Math.ceil(n / cols));
  const M = 0.06, cw = (2 * DIE - 2 * M) / cols, cd = (2 * DIE - 2 * M) / rows;
  const bw = cw * 0.8, bd = cd * 0.76;
  const cells = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) cells.push({ x: -DIE + M + cw * (c + 0.5), z: -DIE + M + cd * (r + 0.5) });
  cells.sort((p, q) => (q.x - q.z) - (p.x - p.z) || p.z - q.z);
  const blocks = projects.map((p, i) => {
    const c = cells[i], L = BLOCK[p.state] || BLOCK.idle, y = TOP + L.lift;
    const hw = bw / 2, hd = bd / 2;
    const top = [[c.x - hw, y, c.z - hd], [c.x + hw, y, c.z - hd], [c.x + hw, y, c.z + hd], [c.x - hw, y, c.z + hd]];
    const id = 'p:' + p.name, delay = 0.3 + i * 0.12;
    b.line([...top, top[0]], { tint: L.tint, alpha: L.line, width: L.width, glow: L.glow, hit: id, key: 'blk:' + p.name, delay });
    b.segs(top.flatMap((q) => [[q[0], TOP, q[2]], q]), { tint: L.tint, alpha: L.line * 0.55, hit: id, key: 'blkv:' + p.name, delay });
    const gx = Math.max(3, Math.round(bw / 0.042)), gz = Math.max(3, Math.round(bd / 0.042));
    const start = b.n;
    for (let ix = 0; ix < gx; ix++) {
      for (let iz = 0; iz < gz; iz++) b.dot(c.x - hw + (bw * (ix + 0.5)) / gx, y + 0.003, c.z - hd + (bd * (iz + 0.5)) / gz, L.tint, L.dots);
    }
    const range = [start, b.n - start];
    if (p.state === 'needs') breathe(b, range, L.dots);
    b.hits.push({ id, kind: 'project', name: p.name, poly: flat(top), range });
    b.label(c.x, y + 0.004, c.z, esc(cut(p.name, 18).toUpperCase()), `lbl-block is-${p.state}`, { along: [c.x + 1, y + 0.004, c.z], delay: 0.5 + i * 0.12 });
    return { p, x: c.x, z: c.z, y, hw, hd };
  });

  // Each project's pins go to the edge nearest its block, keeping the four edges about even.
  const total = blocks.reduce((s, B) => s + B.p.sessions.length, 0);
  const cap = Math.ceil(total / 4) + 2;
  const load = [0, 0, 0, 0];
  for (const B of [...blocks].sort((x, y) => y.p.sessions.length - x.p.sessions.length)) {
    const near = [0, 1, 2, 3].map((k) => ({ k, d: SIDES[k].n[0] * B.x + SIDES[k].n[1] * B.z - load[k] * 0.002 })).sort((p, q) => q.d - p.d);
    const count = B.p.sessions.length;
    let pick = near[0].k;
    if (load[pick] + count > cap && load[near[1].k] + count <= cap) pick = near[1].k;
    B.side = pick;
    load[pick] += count;
  }

  const pins = new Map();
  const legs = [];
  let order = 0;
  for (let k = 0; k < 4; k++) {
    const S = SIDES[k];
    const P = (a, u, y) => [S.n[0] * a + S.t[0] * u, y, S.n[1] * a + S.t[1] * u];
    const group = blocks.filter((B) => B.side === k).map((B) => ({ B, u: S.t[0] * B.x + S.t[1] * B.z })).sort((p, q) => p.u - q.u);
    const GAP = 0.8;
    const slots = group.reduce((s, g) => s + g.B.p.sessions.length, 0) + Math.max(0, group.length - 1) * GAP;
    if (!slots) continue;
    const sp = Math.min(0.17, (2 * PLATE * 0.84) / Math.max(1, slots));
    let u = (-sp * (slots - 1)) / 2;
    for (const { B } of group) {
      const list = B.p.sessions, count = list.length;
      const ba = S.n[0] * B.x + S.n[1] * B.z, bu = S.t[0] * B.x + S.t[1] * B.z;
      const outHalf = S.n[0] ? B.hw : B.hd, alongHalf = S.n[0] ? B.hd : B.hw;
      const first = u;
      list.forEach((s, j) => {
        const uPin = u;
        u += sp;
        const u0 = bu + (count > 1 ? (j / (count - 1) - 0.5) * 2 * alongHalf * 0.72 : 0);
        const pts = [P(ba + outHalf, u0, B.y), P(DIE, u0, TOP), P(DIE + 0.004, u0, BASE)];
        const u2 = clamp(lerp(u0, uPin, 0.3), -0.62, 0.62);
        const aFoot = Math.sqrt(R_FOOT * R_FOOT - u2 * u2);
        for (let q = 1; q <= 10; q++) {
          const t = q / 10, a = lerp(DIE + 0.004, aFoot, t), uu = lerp(u0, u2, smooth(t));
          pts.push(P(a, uu, domeY(Math.hypot(a, uu))));
        }
        const a3 = Math.min(aFoot + 0.05, PLATE - 0.1);
        const a4 = Math.min(a3 + Math.abs(uPin - u2), PLATE - 0.05);
        pts.push(P(a3, u2, 0), P(a4, uPin, 0), P(PLATE, uPin, 0));
        const T = TRACE[s.state] || TRACE.idle, id = 's:' + s.sid, delay = 0.95 + order * 0.025;
        b.line(pts, { tint: T.tint, alpha: T.alpha, width: T.width, glow: T.glow, hit: id, key: 'tr:' + s.sid, delay });
        if (s.state === 'working') b.flow(pts, { tint: TINT.TEAL, alpha: 0.95, width: 1.5, period: 2.3, dur: 1.5, len: 0.16, phase: (order % 5) * 0.4 });
        for (const q of along(pts, 0.11)) b.dot(q[0], q[1] + 0.002, q[2], T.tint, T.alpha * 0.45);
        const pin = P(PLATE, uPin, 0);
        legs.push(pin, P(PLATE, uPin, -0.07));
        const tv = [S.t[0], 0, S.t[1]], up = [0, 1, 0], nv = [S.n[0], 0, S.n[1]];
        let target = pin;
        if (s.state === 'needs') {
          // The raised hand: a stem up from the pin with the amber diamond on top.
          const hand = P(PLATE, uPin, 0.17);
          b.line([pin, hand], { tint: TINT.AMBER, alpha: 0.7, width: 1.1, hit: id, key: 'stem:' + s.sid, delay });
          mark(b, 'needs', hand, tv, up, 0.032, { hit: id, key: 'mk:' + s.sid, delay });
          b.dot(pin[0], 0, pin[2], TINT.AMBER, 0.9, 1);
          target = hand;
        } else if (s.state === 'review') mark(b, 'review', pin, tv, nv, 0.05, { hit: id, key: 'mk:' + s.sid, delay });
        else mark(b, s.state, pin, tv, up, 0.03, { hit: id, key: 'mk:' + s.sid, delay });
        b.hits.push({ id, kind: 'session', sid: s.sid, x: target[0], y: target[1], z: target[2], r: 0.06 });
        pins.set(s.sid, target);
        order++;
      });
      // The project's name along the edge, beside its pins.
      const centre = (first + u - sp) / 2;
      const lp = P(PLATE + 0.15, centre, 0), la = P(PLATE + 0.15, centre + 1, 0);
      b.label(lp[0], 0, lp[2], esc(cut(B.p.name, 22).toUpperCase()), `lbl-edge is-${B.p.state}`, { along: la, delay: 1.4 });
      u += sp * GAP;
    }
  }
  b.segs(legs, { tint: TINT.SLATE, alpha: 0.3, key: 'legs', delay: 1.1 });

  // Routes: an agent in one project edited files in another.
  const byName = new Map(blocks.map((B) => [B.p.name, B]));
  for (const r of m.routes || []) {
    const A = byName.get(r.a), B = byName.get(r.b);
    if (!A || !B || A === B) continue;
    const h = TOP + 0.11;
    const pts = [[A.x, A.y, A.z], [A.x, h, A.z], [B.x, h, A.z], [B.x, h, B.z], [B.x, B.y, B.z]];
    const id = 'r:' + r.a + '|' + r.b;
    b.line(pts, { tint: TINT.TEAL, alpha: 0.6, width: 1.2, glow: true, hit: id, key: id, delay: 1.6 });
    b.flow(pts, { tint: TINT.TEAL, alpha: 0.95, width: 1.5, period: 3, dur: 1.7, len: 0.22 });
    b.hits.push({ id, kind: 'route', a: r.a, b: r.b, files: r.files, x: B.x, y: h, z: A.z, r: 0.05 });
  }

  // Each callout's leader goes to the pin of its kind nearest its corner of the screen.
  const screen = (q) => [0.814 * q[0] + 0.581 * q[2], 0.482 * q[0] - 0.676 * q[2] - 0.557 * q[1]];
  const toward = { tl: [-1, -1], tr: [1, -1], bl: [-1, 1], br: [1, 1] };
  for (const C of m.callouts || []) {
    const [wx, wy] = toward[C.corner];
    let p = null, best = -Infinity;
    for (const sid of C.sids || [C.sid]) {
      const q = pins.get(sid);
      if (!q) continue;
      const [x, y] = screen(q), v = wx * x + wy * y;
      if (v > best) { best = v; p = q; }
    }
    if (!p) continue;
    b.callouts.push({ corner: C.corner, x: p[0], y: p[1], z: p[2], big: C.big, small: C.small, tint: C.tint, cls: C.cls, sceneLeft: m.sceneLeft, sceneRight: m.sceneRight });
  }
  return scaled(b.scene({
    name: 'fleet', axis: 'y', radius: 1.5, drift: 0, pins,
    camera: { yaw: -0.62, tilt: 0.98, dist: 6, shift: m.shift, lift: -0.04 },
    dust: { r0: 2.4, r1: 4.6, y0: -1.2, y1: 1.8, alpha: 0.1 },
  }), m.k || 1);
}

/** The same scene, k times the size (for a smaller window). Only for scenes without animated
 *  positions. */
function scaled(scene, k) {
  if (Math.abs(k - 1) < 1e-3) return scene;
  const mul = (a) => { for (let i = 0; i < a.length; i++) a[i] *= k; return a; };
  mul(scene.points);
  for (const L of scene.lines) mul(L.pts);
  for (const F of scene.flows) mul(F.pts);
  for (const F of scene.fills || []) mul(F.pts);
  for (const id of Object.keys(scene.objects || {})) scene.objects[id] = scene.objects[id].map((v) => v * k);
  for (const L of scene.labels) { L.x *= k; L.y *= k; L.z *= k; if (L.along) L.along = L.along.map((v) => v * k); if (L.wy) L.wy = L.wy.map((v) => v * k); }
  for (const h of scene.hits) {
    if (h.poly) mul(h.poly);
    if (h.x != null) { h.x *= k; h.y *= k; h.z *= k; }
    if (h.r) h.r *= k;
  }
  for (const C of scene.callouts) { C.x *= k; C.y *= k; C.z *= k; }
  for (const L of scene.leaders) { L.x *= k; L.y *= k; L.z *= k; }
  for (const [sid, q] of scene.pins || []) scene.pins.set(sid, q.map((v) => v * k));
  scene.radius *= k;
  return scene;
}

// ---------------------------------------------------------------------------------------
// Project wheel. Each project is an arc; its sessions are written around the outside. Inside, the
// rings sort sessions by state: needs you outermost, then working, then to review, quiet nearest
// the centre. A curve joins a session to another project's arc when its agent edited files there.
// With a project chosen, it turns to face right and the others dim.

export const RING = { needs: 0.58, working: 0.49, review: 0.41, idle: 0.33 };
const RING_NAME = { needs: 'NEEDS YOU', working: 'WORKING', review: 'TO REVIEW', idle: 'QUIET' };
const ARC_LOOK = { needs: [TINT.AMBER, 0.9, 0.55], working: [TINT.TEAL, 0.62, 0.4], review: [TINT.WHITE, 0.5, 0.3], idle: [TINT.SLATE, 0.42, 0.2] };

export function wheel(m) {
  const b = new Builder(m.cap);
  const K = m.k || 1;
  const R0 = 0.66 * K, R1 = 0.72 * K, RL = 0.755 * K;
  const RG = Object.fromEntries(Object.entries(RING).map(([st, r]) => [st, r * K]));
  const focus = m.focus;
  const list = m.projects;
  const px = m.px || 1 / 290;          // world units per screen pixel
  const CH = 6.3 * px, CHR = 5.6 * px;  // one character of an arc's name, and of a ring's
  const GAP = 0.045;
  // The gap at the top holds each ring's name clear of the spokes on either side of it; in a
  // small wheel "to review" says just "review".
  const gapFor = (names) => Math.min(0.9, 2 * Math.max(0.17, ...Object.entries(RG).map(([st, r]) => Math.asin(Math.min(0.9, (names[st].length * CHR / 2 + 5 * px) / r)))));
  let ringName = RING_NAME, LEGEND = gapFor(ringName);
  if (LEGEND > 0.62) { ringName = { ...RING_NAME, review: 'REVIEW' }; LEGEND = gapFor(ringName); }
  const weight = (p) => (p.name === focus ? 2 : 1) * (1.4 + p.sessions.length);
  const free = TAU - LEGEND - GAP * list.length;
  // Arcs share the circle by sessions. Each first gets a line for every session written
  // outside it, and room for its own name (shortened past a point; less for the projects
  // around a chosen one).
  const RN = R0 - 0.035;
  const nameOf = (p) => cut(p.name, 20).toUpperCase();
  const minFor = (cap) => new Map(list.map((p) => [p, Math.max(
    (p.sessions.length * (p.name === focus ? 19 : 15) * px) / RL,
    Math.min(nameOf(p).length * CH + 18 * px, cap * px) / RN)]));
  let minSpan = minFor(Infinity);
  if ([...minSpan.values()].reduce((t, v) => t + v, 0) > free) minSpan = minFor(focus ? 60 : 86);
  const span = new Map();
  const sumMin = list.reduce((t, p) => t + minSpan.get(p), 0);
  if (sumMin >= free) for (const p of list) span.set(p, (free * minSpan.get(p)) / sumMin);
  else {
    const held = new Set();
    for (let pass = 0; pass <= list.length; pass++) {
      const restW = list.filter((p) => !held.has(p)).reduce((t, p) => t + weight(p), 0) || 1;
      const restFree = free - [...held].reduce((t, p) => t + minSpan.get(p), 0);
      let grew = false;
      for (const p of list) {
        if (held.has(p)) { span.set(p, minSpan.get(p)); continue; }
        const v = (restFree * weight(p)) / restW;
        if (v < minSpan.get(p)) { held.add(p); grew = true; }
        span.set(p, v);
      }
      if (!grew) break;
    }
  }
  const spanOf = (p) => span.get(p);

  // With a project chosen, the others fill the circle from 12 o'clock so that it lands at 3.
  let order = list;
  const f = focus ? list.find((p) => p.name === focus) : null;
  if (f) {
    const others = list.filter((p) => p !== f), before = [];
    let room = Math.PI / 2 - LEGEND / 2 - spanOf(f) / 2 - GAP;
    for (const p of others) {
      const need = spanOf(p) + GAP;
      if (need <= room + 1e-9) { before.push(p); room -= need; }
    }
    order = [...before, f, ...others.filter((p) => !before.includes(p))];
  }
  let a = Math.PI / 2 - LEGEND / 2;
  const arcs = order.map((p) => {
    const x = { p, a0: a, a1: a - spanOf(p) };
    a = x.a1 - GAP;
    x.mid = (x.a0 + x.a1) / 2;
    return x;
  });
  let rot = 0;
  if (f) rot = -arcs.find((x) => x.p === f).mid;
  for (const x of arcs) { x.a0 += rot; x.a1 += rot; x.mid += rot; }

  // The state rings, named on the spoke through the gap at the top.
  const spoke = Math.PI / 2 + rot;
  for (const [st, r] of Object.entries(RG)) {
    b.line(circleXY(r, 160), { tint: TINT.SLATE, alpha: 0.16, dash: true, key: 'ring:' + st, delay: 0.1 });
    b.label(Math.cos(spoke) * r, Math.sin(spoke) * r, 0, ringName[st], `lbl-ring is-${st}`, { delay: 0.6 });
  }

  const node = new Map();
  const spokes = [], faint = [];
  arcs.forEach((x, i) => {
    const p = x.p, dim = f && p !== f ? 0.3 : 1;
    const [tint, lineA, dotA] = ARC_LOOK[p.state] || ARC_LOOK.idle;
    const seg = Math.max(6, Math.round((x.a0 - x.a1) * 40));
    const outer = arcXY(R1, x.a0, x.a1, seg), inner = arcXY(R0, x.a1, x.a0, seg);
    const id = 'p:' + p.name, delay = 0.2 + i * 0.05;
    b.line([...outer, ...inner, outer[0]], { tint, alpha: lineA * dim, width: p.state === 'needs' ? 1.25 : 1, glow: p.state === 'needs' && dim === 1, hit: id, key: 'arc:' + p.name, delay });
    const start = b.n;
    for (const r of [R0 + 0.015, R0 + 0.03, R0 + 0.045]) {
      const count = Math.max(3, Math.round(((x.a0 - x.a1) * r) / 0.02));
      for (let k = 0; k < count; k++) {
        const ang = lerp(x.a0, x.a1, (k + 0.5) / count);
        b.dot(Math.cos(ang) * r, Math.sin(ang) * r, 0, tint, dotA * dim);
      }
    }
    const range = [start, b.n - start];
    if (p.state === 'needs' && dim === 1) breathe(b, range, dotA);
    b.hits.push({ id, kind: 'project', name: p.name, poly: flat([...arcXY(R1 + 0.015, x.a0, x.a1, 8), ...arcXY(R0 - 0.015, x.a1, x.a0, 8)]), range });
    const rr = RN, fit = Math.floor(((x.a0 - x.a1) * rr - 18 * px) / CH + 0.05);
    if (fit >= 4) b.label(Math.cos(x.mid) * rr, Math.sin(x.mid) * rr, 0, esc(cut(nameOf(p), fit)), `lbl-arc is-${p.state}${dim < 1 ? ' is-dim' : ''}`,
      { along: [Math.cos(x.mid - 0.02) * rr, Math.sin(x.mid - 0.02) * rr, 0], delay: delay + 0.4 });

    const count = p.sessions.length;
    p.sessions.forEach((s, j) => {
      const ang = lerp(x.a0, x.a1, (j + 0.5) / count), ca = Math.cos(ang), sa = Math.sin(ang);
      const r = RG[s.state] ?? RG.idle, nx = ca * r, ny = sa * r;
      (dim < 1 ? faint : spokes).push([nx, ny, 0], [ca * R0, sa * R0, 0]);
      const sid = 's:' + s.sid;
      mark(b, s.state, [nx, ny, 0], [1, 0, 0], [0, 1, 0], 0.024 * Math.max(0.8, K), { dim, hit: sid, key: 'mk:' + s.sid, delay: 0.7 + j * 0.02 });
      node.set(s.sid, [nx, ny, 0]);
      if (s.state === 'working' && dim === 1) b.flow([[nx, ny, 0], [ca * R0, sa * R0, 0]], { tint: TINT.TEAL, alpha: 0.9, width: 1.3, period: 2, dur: 1.1, len: 0.35, phase: j * 0.3 });
      const right = ca >= -1e-6;
      b.label(ca * RL, sa * RL, 0, esc(cut(s.label || s.title, 30)), `lbl-out ${right ? 'lbl-out-r' : 'lbl-out-l'} is-${s.state}${dim < 1 ? ' is-dim' : ''}`,
        { along: [ca * (RL + 0.3), sa * (RL + 0.3), 0], ax: right ? '0' : '-100%', ay: '-50%', delay: 0.8 + j * 0.02 });
      b.hits.push({ id: sid, kind: 'session', sid: s.sid, x: nx, y: ny, z: 0, r: 0.035 });
      const h = 0.018 * K, r1 = RL + 0.5;
      b.hits.push({ id: sid, kind: 'session', sid: s.sid, poly: flat([[ca * RL - sa * h, sa * RL + ca * h, 0], [ca * r1 - sa * h, sa * r1 + ca * h, 0], [ca * r1 + sa * h, sa * r1 - ca * h, 0], [ca * RL + sa * h, sa * RL - ca * h, 0]]) });
    });
  });
  b.segs(spokes, { tint: TINT.SLATE, alpha: 0.22, key: 'spokes', delay: 0.5 });
  b.segs(faint, { tint: TINT.SLATE, alpha: 0.07, key: 'spokes-dim', delay: 0.5 });

  // Links: a session's agent edited files in another project.
  const linkAt = new Map();
  for (const L of m.links || []) {
    const src = node.get(L.sid), to = arcs.find((x) => x.p.name === L.to);
    if (!src || !to) continue;
    const dim = f && L.from !== f.name && L.to !== f.name ? 0.3 : 1;
    const tx = Math.cos(to.mid) * R0, ty = Math.sin(to.mid) * R0;
    const pts = bez(src, [src[0] * 0.3, src[1] * 0.3, 0], [tx * 0.3, ty * 0.3, 0], [tx, ty, 0], 30);
    const id = 'l:' + L.sid + '>' + L.to;
    b.line(pts, { tint: TINT.TEAL, alpha: 0.5 * dim, width: 1.1, hit: id, key: id, delay: 1.2 });
    if (dim === 1) b.flow(pts, { tint: TINT.TEAL, alpha: 0.9, width: 1.4, period: 3.2, dur: 1.8, len: 0.2 });
    const mid = pts[15];
    b.hits.push({ id, kind: 'link', sid: L.sid, from: L.from, to: L.to, files: L.files, x: mid[0], y: mid[1], z: 0, r: 0.03 });
    linkAt.set(id, mid);
  }

  // Vesper at the centre.
  b.sphere(0, 0, 0, 0.1 * K, 190, TINT.WHITE, 0.5, 0.28);
  b.line(circleXY(0.14 * K, 64), { tint: TINT.SLATE, alpha: 0.3, key: 'orb', delay: 0.3 });
  b.hits.push({ id: 'core', kind: 'core', x: 0, y: 0, z: 0, r: 0.12 * K });

  // A callout about every arc or ring points at the one in the direction of its corner.
  const DIR = { tl: 0.75 * Math.PI, tr: 0.25 * Math.PI, bl: 1.25 * Math.PI, br: 1.75 * Math.PI };
  const target = (t, corner) => {
    if (!t) return null;
    const toward = DIR[corner] ?? spoke - 0.2;
    if (t.arc) {
      const x = t.arc === '*' ? arcs.reduce((a, q) => (Math.cos(q.mid - toward) > Math.cos(a.mid - toward) ? q : a), arcs[0]) : arcs.find((q) => q.p.name === t.arc);
      return x && [Math.cos(x.mid) * R1, Math.sin(x.mid) * R1, 0];
    }
    if (t.ring) return [Math.cos(toward) * RG[t.ring], Math.sin(toward) * RG[t.ring], 0];
    if (t.link) return linkAt.values().next().value || null;
    if (t.sid) return node.get(t.sid) || null;
    return null;
  };
  for (const C of m.callouts || []) {
    const p = target(C.target, C.corner);
    if (!p) continue;
    b.callouts.push({ corner: C.corner, x: p[0], y: p[1], z: p[2], big: C.big, small: C.small, tint: C.tint, cls: C.cls, sceneLeft: m.sceneLeft, sceneRight: m.sceneRight });
  }
  return b.scene({
    name: 'wheel', axis: 'z', radius: 1.1, drift: 0, links: linkAt.size,
    camera: { yaw: 0, tilt: 0.1, dist: 6.5, shift: m.shift, lift: 0.01 },
    dust: { r0: 2.2, r1: 4.4, y0: -1.6, y1: 1.6, alpha: 0.08 },
  });
}

// ---------------------------------------------------------------------------------------
// Work tree. A root at the top; a row of branches; leaves fanning down from each, their names
// written at the bottom. For one session: the root is the session, the branches are the parts of
// its project (and other repos it edited, on the right), the leaves are the files it changed, and
// faint dust is the rest of each part. With no session chosen: the root is Vesper, the branches
// are projects and the leaves are their sessions.

export function branches(m) {
  const b = new Builder(m.cap);
  const half = m.half || 1.25;
  const RY = 1.1, ROW = 0.42, LEAF = -0.2, NAMES = -0.44, X0 = -half, X1 = half;
  const px = m.px || 1 / 290;  // world units per screen pixel
  const NAME = 16 * px, SQ = 6 * px, MIN = 58 * px;
  const own = m.groups.filter((g) => !g.other), oth = m.groups.filter((g) => g.other);
  const all = [...own, ...oth];
  // Each branch asks for room for its named leaves; when there is not enough, everyone shrinks
  // alike and the leaves that no longer fit a name stay as unnamed squares.
  const want = (g) => Math.max(MIN, g.items.filter((it) => it.name).length * NAME + g.items.filter((it) => !it.name).length * SQ + 0.03);
  const gapW = own.length && oth.length ? 0.16 : 0, pad = 0.02;
  const avail = X1 - X0 - gapW - pad * Math.max(0, all.length - 1);
  const total = all.reduce((s, g) => s + want(g), 0) || 1;
  const k = total > avail ? avail / total : 1;
  const extra = total < avail ? (avail - total) / all.length : 0;
  let x = X0;
  all.forEach((g, i) => {
    if (i === own.length && i) x += gapW;
    g.x0 = x; g.x1 = x + want(g) * k + extra; g.xc = (g.x0 + g.x1) / 2;
    x = g.x1 + pad;
  });

  // The root.
  const R = m.root;
  const orbTint = R.state === 'needs' ? TINT.AMBER : R.state === 'working' ? TINT.TEAL : TINT.WHITE;
  const [os] = b.sphere(0, RY, 0, 0.08, 160, orbTint, 0.55, 0.3);
  b.line(circleXY(0.11, 64, 0, RY), { tint: R.state === 'needs' ? TINT.AMBER : TINT.SLATE, alpha: R.state === 'needs' ? 0.7 : 0.35, glow: R.state === 'needs', hit: R.hit, key: 'root' });
  b.label(0.15, RY, 0, esc(cut(R.title, m.titleMax || 52).toUpperCase()), 'lbl-core', { ax: '0', ay: '-50%' });
  b.hits.push({ id: R.hit, kind: 'root', sid: R.sid, x: 0, y: RY, z: 0, r: 0.1, range: [os, 160] });

  const leafAt = new Map(), stems = [], faint = [];
  const rowEnd = { up: -Infinity, down: -Infinity };
  const CHN = 6.4 * px, CHS = 5.4 * px;  // a character of a part's name, and of its counts
  const rank = (it) => ({ needs: 3, working: 2, review: 1 }[it.state] || 0) * 1e9 + (it.added || 0) + (it.removed || 0);
  all.forEach((g, i) => {
    const lit = g.items.length > 0;
    const tint = g.tint ?? TINT.WHITE;
    const fan = bez([0, RY - 0.09, 0], [0, RY - 0.38, 0], [g.xc, ROW + 0.3, 0], [g.xc, ROW + 0.025, 0], 26);
    b.line(fan, { tint: lit ? tint : TINT.SLATE, alpha: lit ? 0.42 : 0.14, width: lit ? 1.05 : 0.9, hit: g.id, key: 'fan:' + g.id, delay: 0.2 + i * 0.03 });
    if (lit) for (const q of along(fan, 0.08)) b.dot(q[0], q[1], q[2], tint, 0.26);
    if (g.flow) b.flow(fan, { tint: TINT.TEAL, alpha: 0.95, width: 1.5, period: 2.4, dur: 1.3, len: 0.2, phase: i * 0.37 });
    mark(b, 'node', [g.xc, ROW, 0], [1, 0, 0], [0, 1, 0], 0.016, { dim: lit ? 1 : 0.55, hit: g.id, key: 'node:' + g.id, delay: 0.5 });
    b.dot(g.xc, ROW, 0, lit ? tint : TINT.SLATE, lit ? 0.9 : 0.5, lit ? 1 : 0);
    b.hits.push({ id: g.id, kind: g.kind, group: g, x: g.xc, y: ROW, z: 0, r: 0.045 });
    // The part's name goes above its node or below, whichever row has room. A name that fits
    // neither drops its counts, then letters; the tooltip still names it.
    let name = cut(g.name, 18), sub = g.sub || '';
    const wide = (n, t) => Math.max(n.length * CHN, t.length * CHS);
    const fits = (row, w) => g.xc - w / 2 >= rowEnd[row] + 10 * px;
    const pref = i % 2 === 0 ? ['up', 'down'] : ['down', 'up'];
    let row = pref.find((r) => fits(r, wide(name, sub)));
    if (!row && (row = pref.find((r) => fits(r, wide(name, ''))))) sub = '';
    if (!row) {
      row = rowEnd.up <= rowEnd.down ? 'up' : 'down';
      const n = Math.floor((2 * (g.xc - rowEnd[row] - 10 * px)) / CHN);
      if (n >= 5) { name = cut(g.name, n); sub = ''; } else row = null;
    }
    if (row) {
      rowEnd[row] = g.xc + wide(name, sub) / 2;
      const up = row === 'up';
      b.label(g.xc, ROW + (up ? 0.028 : -0.03), 0, `${esc(name)}${sub ? `<small>${esc(sub)}</small>` : ''}`,
        `lbl-area${lit ? ' is-lit' : ''}${g.other ? ' is-other' : ''}${up ? '' : ' is-below'}${g.state ? ' is-' + g.state : ''}`,
        { ax: '-50%', ay: up ? '-100%' : '0', delay: 0.7 + i * 0.03 });
    }

    // Named leaves spread across the branch, never closer than a name's width; the busiest get
    // the names. The rest pack in at the right end as plain squares.
    const width = g.x1 - g.x0, usable = width - 0.03;
    const namedAll = g.items.filter((it) => it.name);
    const plainWOf = (r) => Math.min((g.items.length - r) * SQ, width * (r ? 0.4 : 0.9));
    let room = Math.min(namedAll.length, Math.floor(usable / NAME));
    while (room > 1 && room * NAME + plainWOf(room) > usable) room--;
    const pick = new Set([...namedAll].sort((p, q) => rank(q) - rank(p)).slice(0, room));
    const named = namedAll.filter((it) => pick.has(it));
    const plain = g.items.filter((it) => !pick.has(it));
    const plainW = plainWOf(named.length);
    const xs = new Map();
    named.forEach((it, j) => xs.set(it, lerp(g.x0 + 0.015, g.x1 - 0.015 - plainW, (j + 0.5) / named.length)));
    plain.forEach((it, j) => xs.set(it, named.length ? lerp(g.x1 - 0.015 - plainW, g.x1 - 0.015, (j + 0.5) / plain.length) : lerp(g.x0 + 0.015, g.x1 - 0.015, (j + 0.5) / plain.length)));
    g.items.forEach((it, j) => {
      const lx = xs.get(it), shown = named.includes(it);
      const ly = LEAF + ((hash(it.id) % 100) / 100) * 0.08 - 0.04;
      const curve = bez([g.xc, ROW - 0.02, 0], [g.xc, ROW - 0.22, 0], [lx, ly + 0.22, 0], [lx, ly + 0.025, 0], 18);
      const lt = it.tint ?? TINT.WHITE;
      b.line(curve, { tint: lt, alpha: it.dim ? 0.2 : 0.4, width: 1, hit: it.id, key: 'lf:' + it.id, delay: 0.85 + j * 0.01 });
      if (it.flow) b.flow(curve, { tint: TINT.TEAL, alpha: 0.95, width: 1.4, period: 2.2, dur: 1.2, len: 0.25, phase: j * 0.29 });
      mark(b, it.mark, [lx, ly, 0], [1, 0, 0], [0, 1, 0], it.mark === 'square' ? 0.013 : 0.02, { dim: it.dim ? 0.5 : 1, hit: it.id, key: 'lm:' + it.id, delay: 1 });
      if (shown) {
        stems.push([lx, ly - 0.025, 0], [lx, NAMES + 0.015, 0]);
        b.label(lx, NAMES, 0, esc(cut(it.name, 30)), `lbl-file is-${it.state || 'idle'}`, { ax: '-50%', ay: '0', delay: 1.2 + j * 0.01 });
      }
      b.hits.push({ id: it.id, kind: it.kind, item: it, group: g, x: lx, y: ly, z: 0, r: 0.025 });
      leafAt.set(it.id, [lx, ly, 0]);
    });

    // The rest of this part of the project: faint dust.
    const rnd = seeded(hash(g.id));
    const dn = Math.min(g.dust || 0, 70);
    for (let q = 0; q < dn; q++) {
      const dx = lerp(g.x0, g.x1, rnd()), dy = LEAF - 0.1 + rnd() * 0.24;
      b.dot(dx, dy, (rnd() - 0.5) * 0.08, TINT.SLATE, 0.12 + rnd() * 0.1);
      if (q < 16) faint.push([g.xc, ROW - 0.02, 0], [dx, dy, 0]);
    }
  });
  b.segs(stems, { tint: TINT.SLATE, alpha: 0.26, key: 'stems', delay: 1.1 });
  b.segs(faint, { tint: TINT.SLATE, alpha: 0.05, key: 'faint', delay: 0.9 });

  const where = (t) => (t === 'root' ? [0, RY + 0.085, 0] : leafAt.get(t) || null);
  for (const C of m.callouts || []) {
    const p = where(C.target);
    if (!p) continue;
    b.callouts.push({ corner: C.corner, x: p[0], y: p[1], z: p[2], big: C.big, small: C.small, tint: C.tint, cls: C.cls, sceneLeft: m.sceneLeft, sceneRight: m.sceneRight });
  }
  for (const L of m.leaders || []) {
    const p = where(L.target);
    if (p) b.leaders.push({ x: p[0], y: p[1], z: p[2], el: L.el, tint: L.tint, alpha: L.alpha });
  }
  return b.scene({
    name: 'tree', axis: 'y', radius: 1.3, drift: 0,
    camera: { yaw: 0, tilt: 0.05, dist: 6.5, shift: m.shift, lift: 0.05 },
    dust: { r0: 2.4, r1: 4.6, y0: -1.6, y1: 2, alpha: 0.08 },
  });
}

// ---------------------------------------------------------------------------------------
// Machine. The die is this Mac and each block on it one project window with a session On. Its
// outline says what the window needs from you (amber waiting, teal working, white ready to review,
// slate resting); a working block stands taller, with fins on its front faces, and its CPU and memory
// are written on it. Along its front-right face sit its agents, one lit tile per session; along its front-left
// face the helpers they started (sub-agents and Codex runs). The two front edges of the package are
// the quota gauges, Codex on the left and Claude on the right: light runs from a gauge into each
// window spending it, along a trace as wide as its share, and enters the face it feeds (Claude the
// agents, Codex the helpers), so two lines never cross. A window waiting on you raises a pin at a back
// edge, where its question hangs with its answers.

const MAC = { PLATE: 1.12, DIE: 0.9, TOP: 0.03, M: 0.028 };
export const MAC_TILT = 0.62;
// Who keeps a full label when two would cover each other: the working window first (questions have
// their cards), then questions, results to review, and resting windows last. No block label is ever
// hidden: the last resort is its name alone.
const MAC_PRIO = { working: 4, needs: 3, review: 2, idle: 1 };
const MAC_LOOK = {
  needs: { tint: TINT.AMBER, line: 0.95, width: 1.3, glow: true, lift: 0.012, dots: 0.55, top: [40, 26, 8], side: [26, 16, 5] },
  working: { tint: TINT.TEAL, line: 0.9, width: 1.25, glow: true, lift: 0, dots: 0.45, top: [8, 36, 35], side: [5, 23, 23] },
  review: { tint: TINT.WHITE, line: 0.85, width: 1.15, glow: false, lift: 0, dots: 0.3, top: [18, 22, 29], side: [11, 13, 17] },
  idle: { tint: TINT.SLATE, line: 0.72, width: 1, glow: false, lift: 0, dots: 0.2, top: [17, 21, 29], side: [10, 12, 17] },
};
const TILE = { needs: TINT.AMBER, working: TINT.TEAL, review: TINT.WHITE, idle: TINT.SLATE, done: TINT.WHITE, stopped: TINT.SLATE };

export function machine(m) {
  const { PLATE, DIE, TOP, M } = MAC;
  const b = new Builder(m.cap);
  const sq = (h, y) => [[-h, y, -h], [h, y, -h], [h, y, h], [-h, y, h], [-h, y, -h]];
  const posts = (h, y0, y1) => [[-h, y0, -h], [-h, y1, -h], [h, y0, -h], [h, y1, -h], [h, y0, h], [h, y1, h], [-h, y0, h], [-h, y1, h]];

  // The package, its bevel, and the die.
  b.line(sq(PLATE, 0), { tint: TINT.SLATE, alpha: 0.42, key: 'm-plate', delay: 0 });
  b.line(sq(PLATE, -0.06), { tint: TINT.SLATE, alpha: 0.14, key: 'm-plate-b', delay: 0.05 });
  b.segs(posts(PLATE, -0.06, 0), { tint: TINT.SLATE, alpha: 0.18, key: 'm-plate-v', delay: 0.05 });
  b.line(sq(PLATE - 0.035, 0.001), { tint: TINT.SLATE, alpha: 0.1, key: 'm-plate-i', delay: 0.06 });
  b.line(sq(DIE, TOP), { tint: TINT.WHITE, alpha: 0.26, key: 'm-die', delay: 0.12 });
  b.segs(posts(DIE, 0, TOP), { tint: TINT.SLATE, alpha: 0.3, key: 'm-die-v', delay: 0.12 });
  // Solid: the die over the package, so the board reads as one dark slab (the die first: at one depth
  // the face drawn first wins).
  b.box(-DIE, DIE, 0, TOP, -DIE, DIE, { top: [12, 16, 23], side: [9, 12, 17], key: 'm-die' });
  b.fill([[-PLATE, 0, -PLATE], [-PLATE, 0, PLATE], [PLATE, 0, PLATE], [PLATE, 0, -PLATE]], { rgb: [9, 12, 18], key: 'm-plate:f' });
  b.box(-PLATE, PLATE, -0.06, 0, -PLATE, PLATE, { top: [9, 12, 18], side: [7, 9, 13], key: 'm-plate' });
  // Package pins along the two back edges (the front edges carry the gauges).
  const legs = [];
  for (let u = -PLATE + 0.07; u <= PLATE - 0.07 + 1e-9; u += 0.056) {
    legs.push([-PLATE, 0, u], [-PLATE - 0.03, 0, u], [u, 0, PLATE], [u, 0, PLATE + 0.03]);
  }
  b.segs(legs, { tint: TINT.SLATE, alpha: 0.2, key: 'm-legs', delay: 0.2 });
  // Fan-out wiring from the die's back edges to pads on the package: a run, a 45° jog, a pad.
  const fan = [], pads = [], NF = 26;
  for (let k = 0; k < NF; k++) {
    const u = -DIE + 0.05 + ((2 * DIE - 0.1) * (k + 0.5)) / NF, run = 0.05 + (k % 3) * 0.018, jog = (k % 2 ? 1 : -1) * 0.026;
    const a1 = [-DIE - run, 0.002, u], a2 = [-DIE - run - 0.04, 0.002, u + jog];
    const b1 = [u, 0.002, DIE + run], b2 = [u + jog, 0.002, DIE + run + 0.04];
    fan.push([-DIE, 0.002, u], a1, a1, a2, [u, 0.002, DIE], b1, b1, b2);
    pads.push(a2, b2);
  }
  b.segs(fan, { tint: TINT.SLATE, alpha: 0.17, key: 'm-fan', delay: 0.16 });
  for (const p of pads) b.dot(p[0], p[1], p[2], TINT.SLATE, 0.42);

  // Cells: a square grid on the die, seen corner-on, so it reads as a diamond of diamonds.
  const list = (m.blocks || []).slice(0, 16);
  const n = list.length;
  const G = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  const c = (2 * (DIE - M)) / G;
  const cells = [];
  for (let i = 0; i < G; i++) for (let j = 0; j < G; j++) {
    const x = -DIE + M + c * (i + 0.5), z = -DIE + M + c * (j + 0.5);
    cells.push({ x, z, sx: x + z, sy: x - z, free: true });
  }
  // Die wiring along the gutters between cells, with a via where two cross.
  const wires = [];
  for (let k = 0; k <= G; k++) {
    const g = -DIE + M + c * k;
    wires.push([g, TOP, -DIE + M], [g, TOP, DIE - M], [-DIE + M, TOP, g], [DIE - M, TOP, g]);
  }
  b.segs(wires, { tint: TINT.SLATE, alpha: 0.1, key: 'm-wires', delay: 0.18 });
  // Circuit traces over the whole die, as on a real chip: runs along x or z with a 45° jog and a via
  // at the end. The blocks stand on top and hide what is under them. Seeded, so a redraw keeps them.
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const traces = [], vias = [], lim = DIE - 0.03, Y = TOP + 0.001;
  const inDie = (x, z) => Math.abs(x) <= lim && Math.abs(z) <= lim;
  for (let n = 0; n < 460; n++) {
    let x = lerp(-lim, lim, rnd()), z = lerp(-lim, lim, rnd());
    x = Math.round(x / 0.022) * 0.022; z = Math.round(z / 0.022) * 0.022;
    const alongX = rnd() < 0.5, sgn = rnd() < 0.5 ? -1 : 1, jogS = rnd() < 0.5 ? -1 : 1;
    const run1 = 0.04 + 0.16 * rnd(), jog = 0.022 * (1 + Math.floor(rnd() * 2)), run2 = 0.03 + 0.14 * rnd();
    const d = alongX ? [sgn, 0] : [0, sgn], o = alongX ? [0, jogS] : [jogS, 0];
    const p1 = [x + d[0] * run1, z + d[1] * run1];
    const p2 = [p1[0] + d[0] * jog + o[0] * jog, p1[1] + d[1] * jog + o[1] * jog];
    const p3 = [p2[0] + d[0] * run2, p2[1] + d[1] * run2];
    if (![p1, p2, p3].every(([px, pz]) => inDie(px, pz))) continue;
    traces.push([x, Y, z], [p1[0], Y, p1[1]], [p1[0], Y, p1[1]], [p2[0], Y, p2[1]], [p2[0], Y, p2[1]], [p3[0], Y, p3[1]]);
    vias.push([x, Y, z], [x, Y, z], [p3[0], Y, p3[1]], [p3[0], Y, p3[1]]);
  }
  b.segs(traces, { tint: TINT.SLATE, alpha: 0.2, key: 'm-traces', delay: 0.2 });
  b.segs(vias, { tint: TINT.SLATE, alpha: 0.36, width: 2.2, key: 'm-vias', delay: 0.3 });
  for (let i = 0; i <= G; i++) for (let j = 0; j <= G; j++) b.dot(-DIE + M + c * i, TOP, -DIE + M + c * j, TINT.SLATE, 0.5);

  const take = (score) => {
    let best = null, bs = -Infinity;
    for (const C of cells) if (C.free) { const v = score(C); if (v > bs) { bs = v; best = C; } }
    if (best) best.free = false;
    return best;
  };
  const heat = (a) => (a.cpu || 0) + 100 * (a.share || 0);
  const of = (st) => list.filter((a) => a.state === st);
  const placed = [];
  // The hottest worker in the middle (workers side by side across the screen: one tall block in front
  // of another would hide it); questions at the left and right corners, clear of the tall middle and
  // next to the back edges their pins rise from; results to review nearest you; resting windows at the
  // back, where the middle block stands in front of them.
  of('working').sort((p, q) => heat(q) - heat(p)).forEach((a) => placed.push([a, take((C) => -(C.x * C.x + C.z * C.z) - 0.3 * c * Math.abs(C.sy) + 0.0005 * C.sx)]));
  of('needs').forEach((a, i) => placed.push([a, take((C) => Math.abs(C.sx) - 0.6 * Math.abs(C.sy) - 0.2 * C.sy + 0.01 * (i % 2 ? C.sx : -C.sx))]));
  of('review').forEach((a) => placed.push([a, take((C) => C.sy - 0.5 * Math.abs(C.sx))]));
  of('idle').forEach((a) => placed.push([a, take((C) => -C.sy + 0.2 * Math.abs(C.sx))]));

  const half = c * 0.445;
  const TS = Math.min(0.026, c * 0.05), TG = TS * 0.55;
  const blocks = [];
  placed.forEach(([a, C], i) => {
    if (!C) return;
    const L = MAC_LOOK[a.state] || MAC_LOOK.idle;
    const tiles = a.sessions.length > 1 || a.helpers.length > 0;
    const hot = a.state === 'working' && a.open;
    // A working block stands taller, always the same: live CPU and memory change its words, never its
    // shape, so nothing on the chip shakes while you read it.
    const h = hot ? 0.09 : tiles ? TS + 0.024 : 0.022;
    const y0 = TOP, y1 = TOP + h + L.lift;
    const x0 = C.x - half, x1 = C.x + half, z0 = C.z - half, z1 = C.z + half;
    const top = [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]];
    const id = 'b:' + a.project, delay = 0.3 + i * 0.08, key = 'mb:' + a.project, obj = id;
    // A solid block: it hides the board and any block behind it, from whatever angle you look.
    b.obj(id, C.x, (y0 + y1) / 2, C.z);
    b.box(x0, x1, y0, y1, z0, z1, { top: L.top, side: L.side, obj, key, delay });
    b.line([...top, top[0]], { tint: L.tint, alpha: L.line, width: L.width, glow: L.glow, hit: id, key, delay, obj });
    b.edges(x0, x1, y0, y1, z0, z1, { post: { tint: L.tint, alpha: L.line * 0.5, hit: id, key: key + 'v', delay, obj },
      bottom: { tint: L.tint, alpha: L.line * 0.28, key: key + 'b', delay, obj } });
    const r = half * 0.9;
    b.line([[C.x - r, y1, C.z - r], [C.x + r, y1, C.z - r], [C.x + r, y1, C.z + r], [C.x - r, y1, C.z + r], [C.x - r, y1, C.z - r]],
      { tint: L.tint, alpha: L.line * 0.24, key: key + 'r', delay, obj });
    // Fins: the CPU its processes burn now, on the two faces that look at you, above the tiles.
    const band = tiles ? y0 + TS + 0.014 : y0;
    const fins = hot ? 18 : 0;
    if (fins && y1 - band > 0.02) {
      // on all four faces: the two turned to you show
      const fx = [[], [], [], []];
      for (let k = 1; k <= fins; k++) {
        const t = k / (fins + 1), u = lerp(z0, z1, t), v = lerp(x0, x1, t);
        fx[0].push([x1, band, u], [x1, y1, u]); fx[1].push([x0, band, u], [x0, y1, u]);
        fx[2].push([v, band, z1], [v, y1, z1]); fx[3].push([v, band, z0], [v, y1, z0]);
      }
      fx.forEach((f, i) => b.segs(f, { tint: TINT.TEAL, alpha: 0.42, key: key + 'f' + i, delay: delay + 0.1, obj, faces: 1 << i }));
    }
    // The top's die texture: fine dots, drawn as the block's own (so a block in front hides them).
    const gx = 6, td = [];
    for (let ix = 0; ix < gx; ix++) for (let iz = 0; iz < gx; iz++) {
      const p = [x0 + (2 * half * (ix + 0.5)) / gx, y1 + 0.002, z0 + (2 * half * (iz + 0.5)) / gx];
      td.push(p, p);
    }
    b.segs(td, { tint: L.tint, alpha: L.dots * 0.55, width: 1.7, key: key + 'd', delay, obj });
    const range = [b.n, 0];
    // Its agents along the front-right face (where Claude's light comes in), the helpers they started
    // along the front-left (where Codex's does), left to right as you read them.
    if (tiles) {
      const yc = y0 + 0.007 + TS / 2;
      const row = (items, face) => {
        const cap = Math.max(1, Math.floor((2 * half - TG) / (TS + TG)));
        const shown = items.slice(0, cap), w = shown.length * (TS + TG) - TG;
        shown.forEach((it, k) => {
          const t = TILE[it.state] ?? TINT.SLATE, s = (it.helper ? 0.78 : 1) * TS * 0.5;
          const u = -w / 2 + k * (TS + TG) + TS / 2;
          let pts, ctr;
          if (face === 'z') {
            const x = C.x + u, z = z0 - 0.003;
            pts = [[x - s, yc - s, z], [x + s, yc - s, z], [x + s, yc + s, z], [x - s, yc + s, z], [x - s, yc - s, z]];
            ctr = [x, yc, z];
          } else {
            const x = x1 + 0.003, z = C.z + u;
            pts = [[x, yc - s, z - s], [x, yc - s, z + s], [x, yc + s, z + s], [x, yc + s, z - s], [x, yc - s, z - s]];
            ctr = [x, yc, z];
          }
          const live = it.state === 'working' || it.state === 'needs';
          b.line(pts, { tint: t, alpha: live ? 0.95 : 0.62, width: 1, glow: live, hit: it.hit, key: `tl:${a.project}:${face}:${k}`, delay: delay + 0.2, obj, faces: face === 'z' ? 8 : 1 });
          const d = b.dot(ctr[0], ctr[1], ctr[2], t, live ? 1 : 0.55, live ? 1 : 0);
          if (it.state === 'needs' && d >= 0) breathe(b, [d, 1], 1);
          b.hits.push({ id: it.hit, kind: it.helper ? 'handoff' : 'agent', lid: it.lid, sid: it.sid, x: ctr[0], y: ctr[1], z: ctr[2], r: Math.max(0.02, TS * 0.75) });
        });
      };
      row(a.sessions.map((s) => ({ state: s.state, sid: s.sid, hit: 'a:' + s.id })), 'x');
      row(a.helpers.map((l) => ({ helper: true, state: l.state, lid: l.id, hit: 'l:' + l.id })), 'z');
    }
    b.hits.push({ id, kind: 'block', project: a.project, sid: a.lead?.sid, poly: flat(top), range });
    if (a.html) b.label(C.x, y1 + 0.004, C.z, a.html, `lbl-mac is-${a.state}`, { delay: delay + 0.3, prio: MAC_PRIO[a.state] + 0.5 * clamp(a.share || 0, 0, 1), keep: true, slot: id, dy: hot ? 6 : 0 });
    blocks.push({ a, C, x0, x1, z0, z1, y1 });
  });

  // The quota gauges: hatched bands along the two front edges, bright for what is used. The 5-hour
  // limit runs inside, the week outside.
  const railPt = (prov, u, row) => {
    const d = DIE + 0.05 + row * 0.066;
    return prov === 'codex' ? [u, 0.002, -d] : [d, 0.002, u];
  };
  for (const prov of ['codex', 'claude']) {
    const q = (m.quotas || {})[prov];
    [q?.fiveHour, q?.week].forEach((lim, row) => {
      if (!lim) return;
      const T = 60, lit = [], rest = [];
      const known = !lim.stale && lim.pct != null;
      const filled = known ? Math.round((clamp(lim.pct, 0, 100) / 100) * T) : 0;
      for (let k = 0; k < T; k++) {
        const u = lerp(-DIE + 0.02, DIE - 0.02, (k + 0.5) / T);
        const p0 = railPt(prov, u, row);
        const p1 = prov === 'codex' ? [p0[0] + 0.014, p0[1], p0[2] - 0.03] : [p0[0] + 0.03, p0[1], p0[2] + 0.014];
        (k < filled ? lit : rest).push(p0, p1);
      }
      const hot = known && lim.pct >= 90;
      if (lit.length) b.segs(lit, { tint: hot ? TINT.ROSE : TINT.WHITE, alpha: 0.85, glow: hot, key: `q:${prov}:${row}:on`, delay: 0.5 + row * 0.1 });
      b.segs(rest, { tint: TINT.SLATE, alpha: known ? 0.32 : 0.14, key: `q:${prov}:${row}`, delay: 0.5 + row * 0.1 });
    });
    if (q?.html) {
      const at = prov === 'codex' ? [-DIE * 0.34, 0, -PLATE - 0.09] : [PLATE + 0.09, 0, DIE * 0.34];
      const dir = prov === 'codex' ? [at[0] + 1, 0, at[2]] : [at[0], 0, at[2] + 1];
      b.label(at[0], at[1], at[2], q.html, `lbl-rail is-${prov}`, { along: dir, delay: 0.9 });
    }
  }

  // Light from a gauge into each window spending it: along the gutter beside the block, then into the
  // face it feeds. Each line is one thing to click: what flows along it.
  const used = new Map();
  const lane = (k) => { const v = used.get(k) || 0; used.set(k, v + 1); return (v % 3) * 0.014; };
  for (const B of blocks) {
    const a = B.a, feeds = [];
    if (a.share > 0.004 || a.claudeLive) feeds.push(['claude', clamp(a.share || 0, 0, 1), a.claudeLive, a.perMin]);
    if (a.codex) feeds.push(['codex', clamp(a.codex.share, 0.14, 1), a.codex.live, a.codex.perMin]);
    for (const [prov, s, live, perMin] of feeds) {
      const yIn = TOP + Math.min(0.026, (B.y1 - TOP) * 0.5);
      let pts;
      if (prov === 'codex') {
        const gx = B.C.x - c / 2 + lane('x' + B.C.x), gz = B.C.z - c / 2 + 0.012;
        pts = [railPt('codex', gx, 0), [gx, TOP, -DIE], [gx, TOP, gz], [B.C.x, TOP, gz], [B.C.x, TOP, B.z0], [B.C.x, yIn, B.z0]];
      } else {
        const gz = B.C.z + c / 2 - lane('z' + B.C.z), gx = B.C.x + c / 2 - 0.012;
        pts = [railPt('claude', gz, 0), [DIE, TOP, gz], [gx, TOP, gz], [gx, TOP, B.C.z], [B.x1, TOP, B.C.z], [B.x1, yIn, B.C.z]];
      }
      const id = `s:${prov}:${a.project}`;
      // A thick glowing tube while it flows, as wide as the share it takes.
      b.line(pts, { tint: TINT.TEAL, alpha: live ? 0.62 + 0.38 * s : 0.3 + 0.3 * s, width: live ? 2.2 + 3 * s : 1.2 + 1.4 * s, glow: live || s > 0.3,
        hit: id, key: 'st:' + prov + ':' + a.project, delay: 1, obj: 'b:' + a.project });
      if (live) {
        const k = 2 + Math.round(3 * s);
        const period = clamp(3.1 - 0.5 * Math.log10(Math.max(perMin || 1, 1)), 0.9, 3.1);
        for (let j = 0; j < k; j++) b.flow(pts, { tint: TINT.TEAL, alpha: 1, width: 2 + 2.2 * s, period, dur: period * 0.7, len: 0.09, phase: (j * period) / k });
      }
      for (const p of along(pts, 0.045)) b.hits.push({ id, kind: 'stream', prov, project: a.project, x: p[0], y: p[1], z: p[2], r: 0.034 });
    }
  }

  // Questions: the pin rises at the back edge nearest the block, where its card hangs.
  const sides = { l: [], r: [] };
  for (const B of blocks.filter((x) => x.a.needs?.length)) {
    let s = B.C.sx <= 0 ? 'l' : 'r';
    if (sides[s].length > sides[s === 'l' ? 'r' : 'l'].length) s = s === 'l' ? 'r' : 'l';
    sides[s].push(B);
  }
  for (const s of ['l', 'r']) {
    sides[s].slice(0, 1).forEach((B, j) => {
      const a = B.a, ask = a.needs[0], id = 'a:' + ask.id;
      let pts, pin;
      if (s === 'l') {
        const gx = B.C.x - c / 2, gz = B.C.z + c / 2 - j * 0.014;
        pts = [[B.x0, B.y1, B.C.z], [B.x0, TOP, B.C.z], [gx, TOP, B.C.z], [gx, TOP, gz], [-DIE, TOP, gz], [-DIE - 0.004, 0, gz], [-PLATE, 0, gz]];
        pin = [-PLATE, 0, gz];
      } else {
        const gz = B.C.z + c / 2, gx = B.C.x + c / 2 - j * 0.014;
        pts = [[B.C.x, B.y1, B.z1], [B.C.x, TOP, B.z1], [B.C.x, TOP, gz], [gx, TOP, gz], [gx, TOP, DIE], [gx, 0, DIE + 0.004], [gx, 0, PLATE]];
        pin = [gx, 0, PLATE];
      }
      b.line(pts, { tint: TINT.AMBER, alpha: 0.85, width: 1.25, glow: true, hit: id, key: 'ask:' + ask.id, delay: 0.9, obj: 'b:' + a.project });
      b.flow(pts, { tint: TINT.AMBER, alpha: 0.9, width: 1.4, period: 2.8, dur: 1.6, len: 0.1, phase: j * 0.7 });
      const hand = [pin[0], 0.17 + j * 0.05, pin[2]];
      b.line([pin, hand], { tint: TINT.AMBER, alpha: 0.75, width: 1.1, hit: id, key: 'stem:' + ask.id, delay: 1.1 });
      mark(b, 'needs', hand, s === 'l' ? [0, 0, 1] : [1, 0, 0], [0, 1, 0], 0.032, { hit: id, key: 'mk:' + ask.id, delay: 1.1 });
      b.dot(pin[0], 0, pin[2], TINT.AMBER, 0.9, 1);
      b.hits.push({ id, kind: 'agent', aid: ask.id, sid: ask.sid, x: hand[0], y: hand[1], z: hand[2], r: 0.06 });
      if (j === 0 && a.ask) {
        b.callouts.push({ corner: s === 'l' ? 'tl' : 'tr', at: m.askAt?.[s], x: hand[0], y: hand[1], z: hand[2], big: a.ask.big,
          small: a.ask.small,
          tint: TINT.AMBER, cls: 'is-needs co-ask', slot: 'ask:' + ask.id, sceneLeft: m.sceneLeft, sceneRight: m.sceneRight });
      }
    });
  }

  return scaled(b.scene({
    name: 'machine', axis: 'y', radius: 1.55, drift: 0, parallax: 0.2,
    camera: { yaw: -Math.PI / 4, tilt: MAC_TILT, dist: 9 * (m.k || 1), shift: m.shift, lift: m.lift ?? -0.008 },
    dust: { r0: 2.4, r1: 4.6, y0: -1.2, y1: 1.8, alpha: 0.08 },
  }), m.k || 1);
}

// ---------------------------------------------------------------------------------------
// Agent close-up (Work). One session's agent as a chip on its package, seen corner-on. The 4×4
// tiles on top are its last sixteen tool calls (teal worked, rose failed, the newest at the front
// corner). The ring around it is its last twelve moves, the current one lit at the top. Outside,
// five arcs say how it is going: calls that failed, your interrupts, checks (tests, lint, builds),
// the same failing command repeated, and how full its context is. The boxes around are what it
// works with: folders, commands, the browser, sub-agents; each one's trace carries light the way
// the work flows (into the core for what it reads, out for what it writes or starts).

export const AG = { PLATE: 0.5, BODY: 0.37, BASE: 0.04, TOP: 0.3, NODE: 0.16, RS: 1.04, RH: 1.36 };
export const AG_TILT = 0.78;
export const AG_DIST = 12;
const NODE_LOOK = { live: [TINT.TEAL, 0.95, true], bad: [TINT.ROSE, 0.92, true], ok: [TINT.WHITE, 0.62, false], idle: [TINT.SLATE, 0.5, false] };
// The five arcs, by the angle on screen (counter-clockwise from the right, in radians).
const ARC_AT = { top: [0.2, 0.8], left: [0.9, 1.1], right: [-0.1, 0.1], bl: [1.18, 1.4], br: [1.6, 1.82] };
const ARC_LABEL = {
  top: { ax: '-50%', ay: '-100%', dy: -10 }, left: { ax: '-100%', ay: '-50%', dx: -14 }, right: { ax: '0', ay: '-50%', dx: 14 },
  bl: { ax: '-100%', ay: '0', dx: -10, dy: 6 }, br: { ax: '0', ay: '0', dx: 10, dy: 6 },
};
const SLOT_AT = { tl: [-1, -1], tr: [1, -1], bl: [-1, 1], br: [1, 1], b: [0, 1.72] };

/** A polyline on the floor moved sideways by d (to its left), with mitred corners. */
function offsetPath(pts, d) {
  const n = pts.length, out = [];
  const nrm = (a, c) => { const dx = c[0] - a[0], dz = c[2] - a[2], L = Math.hypot(dx, dz) || 1; return [-dz / L, dx / L]; };
  for (let i = 0; i < n; i++) {
    let nx, nz;
    if (i === 0) [nx, nz] = nrm(pts[0], pts[1]);
    else if (i === n - 1) [nx, nz] = nrm(pts[n - 2], pts[n - 1]);
    else {
      const [ax, az] = nrm(pts[i - 1], pts[i]), [bx, bz] = nrm(pts[i], pts[i + 1]);
      let mx = ax + bx, mz = az + bz;
      const L = Math.hypot(mx, mz) || 1;
      mx /= L; mz /= L;
      const k = 1 / Math.max(0.3, mx * ax + mz * az);
      nx = mx * k; nz = mz * k;
    }
    out.push([pts[i][0] + nx * d, pts[i][1], pts[i][2] + nz * d]);
  }
  return out;
}

// Solid colours (RGB 0-255) for the core by the session's state, and for the boxes around it.
const AG_SOLID = {
  working: { top: [9, 24, 26], side: [6, 16, 18] }, needs: { top: [28, 19, 8], side: [19, 13, 5] },
  review: { top: [16, 19, 25], side: [11, 13, 17] }, idle: { top: [14, 17, 23], side: [10, 12, 16] },
};
const NODE_SOLID = { live: { top: [8, 40, 38], side: [5, 25, 24] }, bad: { top: [52, 14, 22], side: [32, 9, 14] },
  ok: { top: [18, 22, 29], side: [11, 13, 17] }, idle: { top: [14, 17, 23], side: [9, 11, 15] } };
const mixRGB = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
const dimRGB = (a, k) => a.map((v) => Math.round(v * k));

export function agentCore(m) {
  const { PLATE, BODY, BASE, TOP, NODE, RS, RH } = AG;
  const k = m.k || 1, T = AG_TILT, S = m.S * k, dist = AG_DIST;
  const b = new Builder(m.cap);
  const sq = (h, y, cx = 0, cz = 0) => [[cx - h, y, cz - h], [cx + h, y, cz - h], [cx + h, y, cz + h], [cx - h, y, cz + h], [cx - h, y, cz - h]];
  const circle = (x, y, z, r, n = 20) => Array.from({ length: n + 1 }, (_, i) => [x + r * Math.cos((i / n) * TAU), y, z + r * Math.sin((i / n) * TAU)]);
  // The floor point the camera shows `sx`, `sy` px from the centre, perspective included.
  const ground = (sx, sy) => {
    const a = Math.SQRT1_2 * Math.sin(T), c = Math.SQRT1_2 * Math.cos(T);
    const q = (sy * dist) / (a * dist * S + sy * c);
    const s = (dist * S) / (dist - c * q);
    const p = sx / (Math.SQRT1_2 * s);
    return [(p + q) / 2, 0, (p - q) / 2];
  };
  // A point on a floor circle at screen angle psi (the circle shows as an ellipse).
  const ell = (R, psi, y = 0) => { const th = psi + Math.PI / 4; return [R * Math.cos(th), y, R * Math.sin(th)]; };
  const arc = (R, p0, p1, y = 0, n) => {
    const c = n || Math.max(8, Math.ceil(Math.abs(p1 - p0) / 0.04));
    return Array.from({ length: c + 1 }, (_, i) => ell(R, p0 + ((p1 - p0) * i) / c, y));
  };
  // Vertical strokes on the four side faces of a box, each face's own (only the ones you see show).
  const faceLines = (x0, x1, z0, z1, y0, y1, n, style, inset = 0) => {
    const fx = [[], [], [], []];
    for (let i = 1; i <= n; i++) {
      const t = i / (n + 1), u = lerp(z0 + inset, z1 - inset, t), v = lerp(x0 + inset, x1 - inset, t);
      fx[0].push([x1, y0, u], [x1, y1, u]); fx[1].push([x0, y0, u], [x0, y1, u]);
      fx[2].push([v, y0, z1], [v, y1, z1]); fx[3].push([v, y0, z0], [v, y1, z0]);
    }
    fx.forEach((f, i) => b.segs(f, { ...style, key: style.key + ':' + i, faces: 1 << i }));
  };
  const live = m.state === 'working';
  const tint = m.state === 'needs' ? TINT.AMBER : m.state === 'working' ? TINT.TEAL : m.state === 'review' ? TINT.WHITE : TINT.SLATE;
  const okTint = tint === TINT.SLATE || tint === TINT.AMBER ? TINT.WHITE : tint;
  const solid = AG_SOLID[m.state] || AG_SOLID.idle;
  const OBJ = 'core';
  b.obj(OBJ, 0, TOP / 2, 0);

  // The tiles: its last sixteen calls, the newest at the front corner. Solid, so they are drawn
  // before the body they stand on (at one depth the face drawn first wins).
  const G = 4, inner = BODY * 0.88, pitch = (2 * inner) / G, th = pitch * 0.39, ty = TOP + 0.026;
  const cells = [];
  for (let i = 0; i < G; i++) for (let j = 0; j < G; j++) cells.push({ x: -inner + pitch * (i + 0.5), z: -inner + pitch * (j + 0.5), f: i - j + 0.01 * i });
  cells.sort((p, q) => p.f - q.f);
  const tiles = (m.tiles || []).slice(-16), skip = 16 - tiles.length;
  const tealTile = okTint === TINT.TEAL;
  cells.forEach((C, n) => {
    const it = tiles[n - skip];
    const bad = it && it.ok === false, last = it && n === 15;
    const t = !it ? TINT.SLATE : bad ? TINT.ROSE : okTint;
    const a = !it ? 0.2 : bad ? 0.95 : 0.34 + 0.6 * it.fresh;
    const top = !it ? [16, 20, 27] : bad ? [92, 22, 36]
      : tealTile ? mixRGB([10, 36, 35], [20, 104, 94], it.fresh) : mixRGB([22, 26, 33], [56, 62, 72], it.fresh);
    const key = 'w-tile:' + n, delay = 0.3 + n * 0.015;
    b.box(C.x - th, C.x + th, TOP, ty, C.z - th, C.z + th, { top, side: dimRGB(top, 0.55), obj: OBJ, key, delay });
    b.edges(C.x - th, C.x + th, TOP, ty, C.z - th, C.z + th, {
      top: { tint: t, alpha: a, width: last ? 1.6 : 1, glow: bad || last, hit: it?.hit, key, delay, obj: OBJ },
      post: { tint: t, alpha: a * 0.45, key: key + 'v', delay, obj: OBJ } });
    b.line(sq(th * 0.52, ty + 0.001, C.x, C.z), { tint: t, alpha: a * 0.6, key: key + 'i', delay: delay + 0.02, obj: OBJ });
    if (it) b.hits.push({ id: it.hit, kind: 'wcall', i: it.i, x: C.x, y: ty, z: C.z, r: th * 1.25 });
  });

  // The core: its body on the package, fins on its sides, light running down them while it works.
  b.box(-BODY, BODY, BASE, TOP, -BODY, BODY, { top: solid.top, side: solid.side, obj: OBJ, key: 'w-body' });
  b.box(-PLATE, PLATE, 0, BASE, -PLATE, PLATE, { top: [11, 14, 20], side: [8, 10, 14], obj: OBJ, key: 'w-plate' });
  b.edges(-BODY, BODY, BASE, TOP, -BODY, BODY, {
    top: { tint, alpha: 0.95, width: 1.4, glow: m.state !== 'idle', hit: 'core', key: 'w-body-t', delay: 0.15, obj: OBJ },
    post: { tint, alpha: 0.6, key: 'w-body-v', delay: 0.15, obj: OBJ },
    bottom: { tint, alpha: 0.35, key: 'w-body-b', delay: 0.15, obj: OBJ } });
  b.line(sq(BODY * 0.95, TOP + 0.001), { tint, alpha: 0.2, key: 'w-body-r', delay: 0.2, obj: OBJ });
  const fy0 = BASE + 0.026, fy1 = TOP - 0.018;
  faceLines(-BODY, BODY, -BODY, BODY, fy0, fy1, 22, { tint, alpha: live ? 0.3 : 0.15, key: 'w-fins', delay: 0.25, obj: OBJ }, 0.01);
  if (live) {
    for (let n = 0; n < 12; n++) {
      const u = lerp(-BODY + 0.01, BODY - 0.01, (3 * (n % 6) + 2) / 19), face = n % 4;
      const pts = face === 0 ? [[BODY, fy1, u], [BODY, fy0, u]] : face === 1 ? [[-BODY, fy1, u], [-BODY, fy0, u]]
        : face === 2 ? [[u, fy1, BODY], [u, fy0, BODY]] : [[u, fy1, -BODY], [u, fy0, -BODY]];
      b.flow(pts, { tint: TINT.TEAL, alpha: 0.9, width: 1.2, period: 1.7 + 0.35 * (n % 3), dur: 0.9, len: 0.4, phase: n * 0.29, obj: OBJ, faces: 1 << face });
    }
  }
  b.hits.push({ id: 'core', kind: 'wcore', poly: flat(sq(BODY, TOP).slice(0, 4)) });

  // The package: a thin plate with pins on its four sides.
  b.edges(-PLATE, PLATE, 0, BASE, -PLATE, PLATE, {
    top: { tint: TINT.SLATE, alpha: 0.55, key: 'w-plate', delay: 0, obj: OBJ },
    post: { tint: TINT.SLATE, alpha: 0.3, key: 'w-plate-v', delay: 0.04, obj: OBJ },
    bottom: { tint: TINT.SLATE, alpha: 0.22, key: 'w-plate-b', delay: 0.04, obj: OBJ } });
  const pins = [];
  for (let u = -PLATE + 0.05; u <= PLATE - 0.05 + 1e-9; u += 0.038) {
    pins.push([-PLATE, 0.002, u], [-PLATE - 0.034, 0.002, u], [PLATE, 0.002, u], [PLATE + 0.034, 0.002, u],
      [u, 0.002, -PLATE], [u, 0.002, -PLATE - 0.034], [u, 0.002, PLATE], [u, 0.002, PLATE + 0.034]);
  }
  b.segs(pins, { tint: TINT.SLATE, alpha: 0.24, key: 'w-pins', delay: 0.1 });

  // The ring of moves: the current one at the top, the ones before it going round to the left.
  b.line(arc(RS, 0, TAU, 0.004, 140), { tint: TINT.SLATE, alpha: 0.26, key: 'w-ring', delay: 0.2 });
  const moves = (m.moves || []).slice(-12), nM = moves.length, STEP = TAU / 12;
  if (nM > 1) b.line(arc(RS, Math.PI / 2, Math.PI / 2 + (nM - 1) * STEP, 0.004), { tint: okTint, alpha: 0.36, key: 'w-ring-on:' + nM, delay: 0.3 });
  moves.forEach((mv, n) => {
    const back = nM - 1 - n, cur = back === 0;
    const [x, y, z] = ell(RS, Math.PI / 2 + back * STEP, 0.004);
    const t = mv.fails ? TINT.ROSE : okTint;
    const i = b.dot(x, y, z, t, cur ? 1 : Math.max(0.35, 0.9 - back * 0.05), cur || mv.fails ? 1 : 0);
    b.line(circle(x, y, z, cur ? 0.042 : 0.024), { tint: t, alpha: cur ? 0.95 : Math.max(0.25, 0.6 - back * 0.03), width: cur ? 1.4 : 1, glow: cur, hit: mv.hit, key: 'w-mv:' + back, delay: 0.35 + back * 0.02 });
    if (cur && live && mv.running && i >= 0) breathe(b, [i, 1], 1);
    b.hits.push({ id: mv.hit, kind: 'wmove', mid: mv.id, x, y, z, r: 0.055 });
  });
  if (m.now) {
    const [x, y, z] = ell(RS, Math.PI / 2, 0.004);
    b.label(x, y, z, m.now, `lbl-wnow is-${m.state}`, { ay: '0', dy: 14, slot: 'w-now', prio: 3, still: true, occlude: true });
  }

  // The health arcs.
  for (const h of m.health || []) {
    const [a0, a1] = ARC_AT[h.at], p0 = a0 * Math.PI, p1 = a1 * Math.PI, id = 'h:' + h.key;
    b.line(arc(RH, p0, p1), { tint: TINT.SLATE, alpha: 0.42, hit: id, key: id + ':i', delay: 0.45 });
    b.line(arc(RH + 0.075, p0, p1), { tint: TINT.SLATE, alpha: 0.16, key: id + ':o', delay: 0.47 });
    const n = h.ticks.length, off = [], on = [], bad = [];
    h.ticks.forEach((tk, i) => {
      const psi = p0 + ((p1 - p0) * (i + 0.5)) / n;
      (tk === 'bad' ? bad : tk ? on : off).push(ell(RH + 0.01, psi), ell(RH + (tk ? 0.075 : 0.045), psi));
    });
    if (off.length) b.segs(off, { tint: TINT.SLATE, alpha: 0.32, key: id + ':t0', delay: 0.5 });
    if (on.length) b.segs(on, { tint: h.tone === 'ok' ? okTint : TINT.WHITE, alpha: 0.85, key: id + ':t1', delay: 0.5 });
    if (bad.length) b.segs(bad, { tint: TINT.ROSE, alpha: 0.95, width: 1.3, glow: true, key: id + ':t2', delay: 0.5 });
    for (const psi of [p0, p1]) {
      const [x, y, z] = ell(RH + 0.0375, psi);
      b.line(circle(x, y, z, 0.013, 12), { tint: TINT.SLATE, alpha: 0.55, key: `${id}:c${psi.toFixed(2)}`, delay: 0.5 });
    }
    for (const p of arc(RH + 0.04, p0, p1, 0, 10)) b.hits.push({ id, kind: 'whealth', key: h.key, x: p[0], y: 0, z: p[2], r: 0.075 });
    const mid = (p0 + p1) / 2, [lx, ly, lz] = ell(RH + 0.11, mid);
    b.label(lx, ly, lz, h.html, `lbl-wh is-${h.tone} at-${h.at}`, { ...ARC_LABEL[h.at], slot: id, prio: 2.5, still: true, occlude: true });
  }

  // What it works with: solid boxes, and the traces to them.
  const P = PLATE + 0.012, NH = 0.05;
  for (const nd of m.nodes || []) {
    const [ux, uy] = SLOT_AT[nd.slot];
    // the one below sits under the ring, between the two lower arcs
    const [cx, , cz] = nd.slot === 'b' ? ground(0, m.nodeB ?? uy * m.nodeY) : ground(ux * m.nodeX, uy * m.nodeY);
    const [t, a, glow] = NODE_LOOK[nd.state] || NODE_LOOK.idle;
    const look = NODE_SOLID[nd.state] || NODE_SOLID.idle;
    const id = 'n:' + nd.id, delay = 0.55;
    const x0 = cx - NODE, x1 = cx + NODE, z0 = cz - NODE, z1 = cz + NODE;
    b.obj(id, cx, NH / 2, cz);
    b.box(x0, x1, 0, NH, z0, z1, { top: look.top, side: look.side, obj: id, key: id + ':f', delay });
    b.edges(x0, x1, 0, NH, z0, z1, {
      top: { tint: t, alpha: a, width: 1.2, glow, hit: id, key: id + ':t', delay, obj: id },
      post: { tint: t, alpha: a * 0.5, key: id + ':v', delay, obj: id },
      bottom: { tint: t, alpha: a * 0.3, key: id + ':b', delay, obj: id } });
    b.line(sq(NODE * 0.82, NH + 0.001, cx, cz), { tint: t, alpha: a * 0.32, key: id + ':r', delay: delay + 0.02, obj: id });
    faceLines(x0, x1, z0, z1, 0.008, NH - 0.012, 9, { tint: t, alpha: a * 0.32, key: id + ':p', delay: delay + 0.04, obj: id });
    b.hits.push({ id, kind: 'wnode', node: nd.id, poly: flat(sq(NODE, NH, cx, cz).slice(0, 4)) });
    b.label(cx, NH, cz, nd.icon, `lbl-wi is-${nd.state}`, { slot: id + ':i', obj: id, occlude: true });
    const up = (nd.slot === 'tl' || nd.slot === 'tr') && m.labelsUp !== false;
    b.label(cx, NH, cz, nd.html, `lbl-wn is-${nd.state}`, { ay: up ? '-100%' : '0', dy: up ? -12 : 6, wy: up ? [-NODE * Math.SQRT2, 0] : [NODE * Math.SQRT2, NH], slot: id + ':n', obj: id, prio: 2, still: true, occlude: true });

    // The route: level across the screen, then a 45° run into the side of the package that faces it.
    let route;
    if (nd.slot === 'tl') { const zt = 0.04, s0 = [cx + NODE, 0.003, cz + NODE], d = zt - s0[2]; route = [s0, [s0[0] + d, 0.003, zt], [-P, 0.003, zt]]; }
    else if (nd.slot === 'tr') { const xt = 0.04, s0 = [cx - NODE, 0.003, cz - NODE], d = s0[0] - xt; route = [s0, [xt, 0.003, s0[2] - d], [xt, 0.003, P]]; }
    else if (nd.slot === 'bl') { const xt = -0.04, s0 = [cx + NODE, 0.003, cz + NODE], d = xt - s0[0]; route = [s0, [xt, 0.003, s0[2] + d], [xt, 0.003, -P]]; }
    else if (nd.slot === 'br') { const zt = -0.04, s0 = [cx - NODE, 0.003, cz - NODE], d = s0[2] - zt; route = [s0, [s0[0] - d, 0.003, zt], [P, 0.003, zt]]; }
    else route = [[cx - NODE, 0.003, cz + NODE], [P, 0.003, -P]];
    const la = a * (nd.state === 'idle' ? 0.5 : 0.8);
    b.line(offsetPath(route, 0.014), { tint: t, alpha: la, glow, hit: id, key: id + ':l1', delay: delay + 0.1 });
    b.line(offsetPath(route, -0.014), { tint: t, alpha: la, glow, hit: id, key: id + ':l2', delay: delay + 0.1 });
    // Light runs the way the work goes: in for what it reads, out for what it writes or starts.
    if (nd.state === 'live' || nd.state === 'bad') {
      const fl = { tint: t, alpha: 0.95, width: 1.6, period: 2.4, dur: 1.4, len: 0.2 };
      if (nd.dir !== 'out') b.flow(route, { ...fl, phase: 0 });
      if (nd.dir !== 'in') b.flow([...route].reverse(), { ...fl, phase: 1.2 });
    }
    // Chevrons on each run say the same at rest.
    if (nd.dir !== 'both') {
      const chev = [], path = nd.dir === 'in' ? route : [...route].reverse();
      for (let i = 0; i < path.length - 1; i++) {
        const [xa, , za] = path[i], [xb, , zb] = path[i + 1], L = Math.hypot(xb - xa, zb - za);
        if (L < 0.25) continue;
        const dx = (xb - xa) / L, dz = (zb - za) / L, mx = (xa + xb) / 2, mz = (za + zb) / 2;
        const tip = [mx + dx * 0.022, 0.004, mz + dz * 0.022];
        chev.push([mx - dx * 0.014 - dz * 0.024, 0.004, mz - dz * 0.014 + dx * 0.024], tip, [mx - dx * 0.014 + dz * 0.024, 0.004, mz - dz * 0.014 - dx * 0.024], tip);
      }
      if (chev.length) b.segs(chev, { tint: t, alpha: Math.min(1, a + 0.1), key: id + ':ch:' + nd.dir, delay: delay + 0.2 });
    }
    for (const p of along(route, 0.06)) b.hits.push({ id, kind: 'wnode', node: nd.id, x: p[0], y: 0, z: p[2], r: 0.045 });
  }

  return scaled(b.scene({
    name: 'agent', axis: 'y', radius: 2.1, drift: 0, parallax: 0.2,
    camera: { yaw: -Math.PI / 4, tilt: T, dist: dist * k, shift: m.shift ?? 0.5, fit: m.fit ?? 1, lift: m.lift ?? -0.02 },
    dust: { r0: 2.6, r1: 4.8, y0: -1.2, y1: 1.8, alpha: 0.07 },
  }), k);
}

// ---- the app (mock-3): the project as a system, and one request's way through it ----------------
// The project's plate in the middle; its parts on plates behind it, each grown into small trees (its
// folders, or its endpoints by path); the stores its endpoints use in front; and round it all, the
// way one request goes: the handler, then each step at its file:line, rose where one fails. What
// this session changed is teal, from the middle out to the files' names.
export const APP_TILT = 0.62;
const APP_DIST = 12;
export const AP = { ROOT: 0.32, AREA: 0.23, STORE: 0.14, RH: 0.06, AH: 0.045, SH: 0.05 };
const APP_LOOK = {
  root: { top: [13, 17, 24], side: [9, 11, 16] }, area: { top: [13, 16, 22], side: [9, 11, 15] },
  hot: { top: [8, 34, 33], side: [5, 22, 21] }, store: { top: [14, 17, 23], side: [9, 11, 15] },
};

export function appMap(m) {
  const k = m.k || 1, T = APP_TILT, S = m.S * k, dist = APP_DIST, W = m.W, H = m.H;
  const b = new Builder(m.cap);
  const sa = Math.SQRT1_2 * Math.sin(T), ca = Math.SQRT1_2 * Math.cos(T);
  // The floor point the camera shows `sx`, `sy` px from the middle (perspective included), and back.
  const ground = (sx, sy) => {
    const q = (sy * dist) / (sa * dist * S + sy * ca), p = (sx * (dist - ca * q)) / (Math.SQRT1_2 * dist * S);
    return [(p + q) / 2, 0.004, (p - q) / 2];
  };
  const unit = (P) => (S * dist) / (dist - ca * (P[0] - P[2])); // px per world unit at a floor point
  const screen = (P) => { const u = unit(P); return [Math.SQRT1_2 * (P[0] + P[2]) * u, (P[0] - P[2]) * sa * u]; };
  const floor = (pts) => pts.map(([x, y]) => ground(x, y));
  const bez2 = (p0, p1, p2, p3, n) => bez([...p0, 0], [...p1, 0], [...p2, 0], [...p3, 0], n).map((p) => [p[0], p[1]]);
  const ex = [Math.SQRT1_2, 0, Math.SQRT1_2]; // across the screen, on the floor
  const sq = (cx, cz, h, y) => [[cx - h, y, cz - h], [cx + h, y, cz - h], [cx + h, y, cz + h], [cx - h, y, cz + h], [cx - h, y, cz - h]];
  const ring = (x, z, r, n = 18, y = 0.004) => Array.from({ length: n + 1 }, (_, i) => [x + r * Math.cos((i / n) * TAU), y, z + r * Math.sin((i / n) * TAU)]);
  // the point on a square plate's edge (centre c, half size h) that faces p
  const toward = (c, h, p) => {
    const dx = p[0] - c[0], dz = p[2] - c[2], s = h / Math.max(Math.abs(dx), Math.abs(dz), 1e-6);
    return [c[0] + dx * s, 0.004, c[2] + dz * s];
  };
  // a floor curve out of one plate (centre c0) and into another (centre c1)
  const curve = (p0, c0, p1, c1, n = 28) => {
    const L = Math.hypot(p1[0] - p0[0], p1[2] - p0[2]) * 0.42;
    const d0 = [p0[0] - c0[0], p0[2] - c0[2]], d1 = [p1[0] - c1[0], p1[2] - c1[2]];
    const n0 = L / (Math.hypot(...d0) || 1), n1 = L / (Math.hypot(...d1) || 1);
    return bez(p0, [p0[0] + d0[0] * n0, 0.004, p0[2] + d0[1] * n0], [p1[0] + d1[0] * n1, 0.004, p1[2] + d1[1] * n1], p1, n);
  };
  const bundle = (pts, n, gap, style) => {
    for (let i = 0; i < n; i++) b.line(offsetPath(pts, (i - (n - 1) / 2) * gap), { ...style, key: style.key + ':' + i });
  };
  const plate = (id, c, h, ht, look, t, a, glow, delay) => {
    const [cx, , cz] = c;
    b.obj(id, cx, ht / 2, cz);
    b.box(cx - h, cx + h, 0, ht, cz - h, cz + h, { top: look.top, side: look.side, obj: id, key: id + ':f', delay });
    b.edges(cx - h, cx + h, 0, ht, cz - h, cz + h, {
      top: { tint: t, alpha: a, width: 1.2, glow, hit: id, key: id + ':t', delay, obj: id },
      post: { tint: t, alpha: a * 0.5, key: id + ':v', delay, obj: id },
      bottom: { tint: t, alpha: a * 0.3, key: id + ':b', delay, obj: id } });
    b.line(sq(cx, cz, h * 0.88, ht + 0.001), { tint: t, alpha: a * 0.28, key: id + ':r', delay: delay + 0.02, obj: id });
  };
  // A tree standing on the floor, facing the camera: a trunk, its branches, a mark on each tip.
  const dendrite = (base, n, Ht, Wt, seed, style, key, obj, delay) => {
    const rnd = seeded(seed);
    const P = (u, y) => [base[0] + ex[0] * u, y, base[2] + ex[2] * u];
    const segs = [], marks = [], tips = [];
    const y1 = Ht * (0.28 + 0.1 * rnd());
    segs.push(P(0, 0.004), P(0, y1));
    const nc = n <= 3 ? 1 : n <= 8 ? 2 : 3;
    const per = Array.from({ length: nc }, (_, c) => Math.floor(n / nc) + (c < n % nc ? 1 : 0));
    const uc = per.map((_, c) => (nc === 1 ? 0 : lerp(-Wt * 0.62, Wt * 0.62, c / (nc - 1))));
    if (nc > 1) segs.push(P(uc[0], y1), P(uc[nc - 1], y1));
    let leaf = 0;
    per.forEach((cnt, c) => {
      const y2 = y1 + Ht * (0.16 + 0.12 * rnd()), w = nc === 1 ? Wt : Wt * 0.34;
      segs.push(P(uc[c], y1), P(uc[c], y2));
      if (cnt > 1) segs.push(P(uc[c] - w, y2), P(uc[c] + w, y2));
      for (let j = 0; j < cnt; j++) {
        const u = cnt === 1 ? uc[c] : uc[c] - w + (2 * w * j) / (cnt - 1), y3 = y2 + Ht * (0.16 + 0.38 * rnd());
        segs.push(P(u, y2), P(u, y3));
        const r = 0.013;
        if (leaf++ % 3 !== 1) {
          for (let q = 0; q < 10; q++) {
            const a0 = (q / 10) * TAU, a1 = ((q + 1) / 10) * TAU;
            marks.push(P(u + r * Math.cos(a0), y3 + r + r * Math.sin(a0)), P(u + r * Math.cos(a1), y3 + r + r * Math.sin(a1)));
          }
        } else {
          const d = r * 1.3, pts = [P(u, y3), P(u + d, y3 + d), P(u, y3 + 2 * d), P(u - d, y3 + d)];
          for (let q = 0; q < 4; q++) marks.push(pts[q], pts[(q + 1) % 4]);
        }
        tips.push(P(u, y3 + 2 * r));
      }
    });
    b.segs(segs, { ...style, key, delay, obj });
    b.segs(marks, { ...style, alpha: Math.min(1, style.alpha * 1.15), key: key + ':m', delay: delay + 0.05, obj });
    return { tips };
  };
  // A part this session changed: its trunk up to a ring, then a branch up to each file it changed.
  const fork = (base, n, gap, Ht, style, key, obj, delay, drop = 0) => {
    const P = (u, y) => [base[0] + ex[0] * u, y, base[2] + ex[2] * u];
    const yN = Ht * 0.4, rN = 0.026, d = 0.018, yT = Ht - 2 * d;
    b.line([P(0, 0.004), P(0, yN - rN)], { ...style, key: key + ':s', delay, obj });
    b.line(Array.from({ length: 25 }, (_, i) => P(rN * Math.cos((i / 24) * TAU), yN + rN * Math.sin((i / 24) * TAU))), { ...style, key: key + ':n', delay: delay + 0.03, obj });
    const node = P(0, yN), tips = [];
    b.dot(node[0], node[1], node[2], style.tint, 1, 1);
    for (let i = 0; i < n; i++) {
      const u = (i - (n - 1) / 2) * gap, yt = yT - (n > 1 && i === n - 1 ? drop : 0);
      b.line(bez(P(0, yN + rN), P(0, yN + (yt - yN) * 0.55), P(u, yN + (yt - yN) * 0.3), P(u, yt), 18), { ...style, key: key + ':b' + i, delay: delay + 0.06, obj });
      b.line([P(u, yt), P(u + d, yt + d), P(u, yt + 2 * d), P(u - d, yt + d), P(u, yt)], { ...style, key: key + ':d' + i, delay: delay + 0.1, obj });
      tips.push(P(u, yt + 2 * d));
    }
    return { tips, node };
  };

  // ---- where everything goes, worked out on the screen (px from the middle) ----
  // Each thing drawn claims a box; a tree goes where it covers none of them.
  const top = -0.56 * H, bot = 0.44 * H, half = W / 2;
  const taken = [];
  const cover = (r) => {
    let n = 0;
    for (const q of taken) {
      const w = Math.min(r[2], q[2]) - Math.max(r[0], q[0]), h = Math.min(r[3], q[3]) - Math.max(r[1], q[1]);
      if (w > 0 && h > 0) n += w * h;
    }
    return n;
  };
  const grow = (r, g) => [r[0] - g, r[1] - g, r[2] + g, r[3] + g];
  const plateBox = (c, h, ht) => {
    const v = [[-h, -h], [h, -h], [h, h], [-h, h]].map(([dx, dz]) => screen([c[0] + dx, 0, c[2] + dz]));
    return [Math.min(...v.map((p) => p[0])), Math.min(...v.map((p) => p[1])) - ht * Math.cos(T) * S, Math.max(...v.map((p) => p[0])), Math.max(...v.map((p) => p[1]))];
  };
  // the words of a label (or of one tag in it), to size it: about 0.6 em a letter in mono
  const txt = (html, tag) => {
    const s = tag ? (String(html || '').match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)) || [])[1] || '' : String(html || '');
    return s.replace(/<[^>]*>/g, '').replace(/&[#\w]+;/g, '_');
  };

  const R = AP.ROOT, root = [0, 0, 0];
  taken.push(grow(plateBox(root, R, AP.RH), 10));

  // The parts, on an arc behind the middle.
  const nA = m.areas.length, rxA = 0.215 * W, ryA = Math.max(0.26 * H, 0.62 * S + 24);
  const areas = m.areas.map((A, i) => {
    const th = (nA === 1 ? 90 : lerp(150, 30, i / (nA - 1))) * (Math.PI / 180);
    const ax = rxA * Math.cos(th), ay = -ryA * Math.sin(th), c = ground(ax, ay);
    taken.push(Object.assign(grow(plateBox(c, AP.AREA, AP.AH), 8), { own: A.id }));
    return { A, ax, ay, c, i };
  });

  // The stores its endpoints use, in front of the middle.
  const nS = m.stores.length, SP = AP.STORE;
  const stores = m.stores.map((st, i) => {
    const th = (nS === 1 ? 270 : lerp(205, 335, i / (nS - 1))) * (Math.PI / 180);
    const sx = 0.27 * W * Math.cos(th), sy = -0.17 * H * Math.sin(th), c = ground(sx, sy);
    const pb = plateBox(c, SP, AP.SH), lw = 7.6 * txt(st.html).length;
    taken.push(grow(pb, 6), [sx - lw / 2 - 4, pb[3], sx + lw / 2 + 4, pb[3] + 28]);
    return { st, sx, sy, c, i };
  });
  const storeAt = new Map(stores.map((x) => [x.st.id, x]));

  // One request's way round it all: in at the top left, down the side, along the front, and up
  // the right into the store it ends in (when that one sits on the right).
  const C = m.chain;
  let L = null;
  if (C) {
    const xl = -half + 0.014 * W, xr = half - 0.022 * W, yS = top + 62, yM = 0.02 * H, yB = bot - 56;
    const cx = (xl + xr) / 2, rx = (xr - xl) / 2, ry = yB - yM, e = 0.72;
    const main = [], nV = Math.max(2, Math.round((yM - yS) / 14));
    for (let i = 0; i <= nV; i++) main.push([xl, lerp(yS, yM, i / nV)]);
    for (let i = 1; i <= 180; i++) {
      const th = Math.PI * (1 + i / 180), c = Math.cos(th), s = Math.sin(th);
      main.push([cx + rx * Math.sign(c) * Math.abs(c) ** e, yM - ry * Math.sign(s) * Math.abs(s) ** e]);
    }
    const es = storeAt.get(C.steps.filter((st) => st.store).pop()?.store);
    const into = es && es.sx > 0 && stores.every((x) => x === es || x.sx < es.sx) ? es : null; // only the rightmost: nothing in its way
    let tail;
    if (into) {
      const ep = screen([into.c[0], 0, into.c[2] + SP + 0.014]);
      tail = bez2([xr, yM], [xr, yM - 0.13 * H], [ep[0] + 0.11 * W, ep[1] - 0.15 * H], ep, 28).slice(1);
    } else {
      tail = [[xr, yM - 0.05 * H], [xr, yM - 0.1 * H]];
    }
    const all = main.concat(tail);
    const cum = [0];
    for (let i = 1; i < all.length; i++) cum.push(cum[i - 1] + Math.hypot(all[i][0] - all[i - 1][0], all[i][1] - all[i - 1][1]));
    const len = cum[cum.length - 1];
    const pick = (s) => {
      let i = 1;
      while (i < all.length - 1 && cum[i] < s) i++;
      const t = (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
      return { p: [lerp(all[i - 1][0], all[i][0], t), lerp(all[i - 1][1], all[i][1], t)], d: [all[i][0] - all[i - 1][0], all[i][1] - all[i - 1][1]] };
    };
    // its steps, evenly along it; each one's words inside the loop on the sides, under it in front
    const n = C.steps.length, span = into ? cum[main.length - 1] : len;
    const steps = C.steps.map((st, i) => {
      const { p, d } = pick((span * (i + 1)) / (n + 1));
      const lw = Math.max(9.1 * txt(st.html, 'b').length, 7 * txt(st.html, 'small').length) + 6;
      const side = Math.abs(d[1]) > Math.abs(d[0]) * 1.2;
      let pos, box;
      if (side && p[0] < 0) { pos = { ax: '0', ay: '-50%', dx: 18 }; box = [p[0] + 14, p[1] - 21, p[0] + 22 + lw, p[1] + 21]; }
      else if (side) { pos = { ax: '-100%', ay: '-50%', dx: -18 }; box = [p[0] - 22 - lw, p[1] - 21, p[0] - 14, p[1] + 21]; }
      else if (p[0] - lw / 2 < -half + 6) { pos = { ax: '0', ay: '0', dx: -14, dy: 16 }; box = [p[0] - 18, p[1] + 12, p[0] + lw - 10, p[1] + 54]; }
      else if (p[0] + lw / 2 > half - 6) { pos = { ax: '-100%', ay: '0', dx: 14, dy: 16 }; box = [p[0] - lw + 10, p[1] + 12, p[0] + 18, p[1] + 54]; }
      else { pos = { ax: '-50%', ay: '0', dy: 16 }; box = [p[0] - lw / 2 - 4, p[1] + 12, p[0] + lw / 2 + 4, p[1] + 54]; }
      taken.push(box);
      return { st, i, p, pos };
    });
    for (let i = 0; i < all.length - 1; i += 6) {
      const seg = all.slice(i, i + 7), xs = seg.map((q) => q[0]), ys = seg.map((q) => q[1]);
      taken.push([Math.min(...xs) - 14, Math.min(...ys) - 14, Math.max(...xs) + 14, Math.max(...ys) + 14]);
    }
    const sw = 6.7 * txt(C.startHtml, 'i').length + 26 + 8.2 * txt(C.startHtml, 'em').length;
    taken.push([xl - 14, yS - 46, xl - 8 + sw, yS - 8]);
    // where it ends: a mark at the end of the side, or on the store's edge with a word over the bend
    const endP = all[all.length - 1];
    let end;
    if (into) {
      const apex = tail.reduce((a, q) => (q[1] < a[1] ? q : a), tail[0]);
      const lw = 7 * txt(C.endNote).length + 8;
      end = { p: endP, html: `<small>${C.endNote}</small>`, at: apex, pos: { ax: '-50%', ay: '-100%', dy: -12 } };
      taken.push([apex[0] - lw / 2, apex[1] - 34, apex[0] + lw / 2, apex[1] - 6]);
    } else {
      const lw = Math.max(9.1 * txt(C.endHtml, 'b').length, 7 * txt(C.endHtml, 'small').length) + 6;
      end = { p: endP, html: C.endHtml, at: endP, pos: { ax: '-100%', ay: '-50%', dx: -18 } };
      taken.push([endP[0] - 22 - lw, endP[1] - 21, endP[0] - 14, endP[1] + 21]);
    }
    L = { all, steps, end, start: [xl, yS], into };
  }

  // Each part's trees, in its own stretch of the width: the request's first, then the changed ones,
  // then the biggest. Each goes as near its part as it can while covering nothing, its way to its
  // part crossing as little as it can. One with no room shrinks once, then is left out (its part's
  // panel still lists it).
  const lim0 = -half + 0.02 * W, lim1 = half - 0.012 * W;
  areas.forEach((a, i) => {
    a.s0 = i === 0 ? lim0 : (areas[i - 1].ax + a.ax) / 2;
    a.s1 = i === nA - 1 ? lim1 : (a.ax + areas[i + 1].ax) / 2;
  });
  const req = C?.group || null, home = C?.home || null;
  const jobs = areas.flatMap((a) => a.A.groups.map((G) => ({ a, G })));
  jobs.sort((x, y) => (y.G.id === home) - (x.G.id === home) || (y.G.hot ? 1 : 0) - (x.G.hot ? 1 : 0) || y.G.count - x.G.count);
  // does the segment from (x0, y0) to (x1, y1) cross box r
  const cuts = (x0, y0, x1, y1, r) => {
    let t0 = 0, t1 = 1;
    const dx = x1 - x0, dy = y1 - y0;
    for (const [p, q] of [[-dx, x0 - r[0]], [dx, r[2] - x0], [-dy, y0 - r[1]], [dy, r[3] - y0]]) {
      if (Math.abs(p) < 1e-9) { if (q < 0) return false; continue; }
      const t = q / p;
      if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
    }
    return true;
  };
  const crossings = (x0, y0, x1, y1, own) => taken.reduce((n, q) => n + (q.own !== own && cuts(x0, y0, x1, y1, q) ? 1 : 0), 0);
  const claim = (pts, pad, own) => {
    for (let i = 0; i < pts.length - 1; i += 3) {
      const seg = pts.slice(i, i + 4), xs = seg.map((q) => q[0]), ys = seg.map((q) => q[1]);
      taken.push(Object.assign([Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad], { own }));
    }
  };
  // the way in: from the request's mark, across and down, into the foot of its endpoints' tree
  // from the left, so it runs under that tree's name
  const inWay = (to, flat) => {
    const [sx, sy] = L.start, e = [to[0] - flat, to[1]], run = e[0] - sx;
    return bez2([sx, sy], [sx + 0.5 * run, sy], [e[0] - Math.max(0.35 * run, 60), e[1]], e, 26).concat([to]);
  };
  // a tree's size at scale k, and the box it needs round its foot at bx
  const size = (J, k) => {
    const { a, G } = J, lw = (J.lw = 7.9 * txt(G.html, 'em').length + 11 + 7.3 * txt(G.html, 'small').length);
    if (G.hot && G.leaves?.length) {
      const leaves = G.leaves.slice(0, 2), lws = leaves.map((h) => 8.5 * txt(h).length + 6);
      let gap = leaves.length > 1 ? (lws[0] + lws[1]) / 2 + 18 : 0, drop = 0;
      if (gap > 0.62 * S) { gap = 0.42 * S; drop = 24; } // long names: the second one a line lower
      J.fork = { leaves, gap, drop };
      J.hp = 0.36 * S * k;
      const fb = [Math.min(-gap / 2 - lws[0] / 2, -lw - 26) - 4, -J.hp - 30, gap / 2 + lws[lws.length - 1] / 2 + 4, 10];
      return () => fb;
    }
    J.fork = null;
    J.hp = S * k * clamp(0.18 + 0.02 * Math.log2(1 + G.count), 0.2, 0.3);
    J.wp = S * k * clamp(0.1 + 0.018 * Math.log2(1 + G.count), 0.12, 0.24);
    const w = J.wp + 8, ln = lw + 16;
    // its name beside the foot of its trunk, on the side its way to its part does not leave by
    return (bx) => (G.id === home || a.ax >= bx - 20 ? [-Math.max(w, ln), -J.hp - 12, w, 12] : [-w, -J.hp - 12, Math.max(w, ln), 12]);
  };
  const place = (J, k) => {
    const { a, G } = J, box = size(J, k), pref = lerp(Math.atan2(a.ay, a.ax), -Math.PI / 2, 0.4);
    let best = null;
    for (let d = 0.45 * S; d <= 2.4 * S; d += 0.05 * S) {
      for (let ang = -Math.PI - 0.6; ang <= 0.6; ang += 0.06) {
        const bx = a.ax + d * Math.cos(ang), by = a.ay + 0.8 * d * Math.sin(ang), bb = box(bx);
        const r = [bx + bb[0], by + bb[1], bx + bb[2], by + bb[3]];
        if (r[0] < lim0 || r[2] > lim1 || r[1] < top + 2 || by > a.ay + 0.45 * S) continue;
        if (bx < a.s0 - 0.3 * S || bx > a.s1 + 0.3 * S || cover(r) > 0) continue;
        const e = screen(toward(a.c, AP.AREA + 0.01, ground(bx, by)));
        let cost = d / S + 1.1 * Math.abs(ang - pref) + (4 * Math.max(0, a.s0 - bx, bx - a.s1)) / S + 60 * crossings(bx, by, e[0], e[1], a.A.id);
        if (G.id === home && L) cost += 25 * crossings(L.start[0], L.start[1], bx - 0.3 * S, by, null);
        if (!best || cost < best.cost) best = { cost, bx, by, r, e };
      }
    }
    return best;
  };
  for (const J of jobs) {
    const best = place(J, 1) || place(J, 0.72);
    if (!best) { J.skip = true; continue; }
    Object.assign(J, best, { left: J.G.id === home || J.a.ax >= best.bx - 20 });
    taken.push(best.r);
    // its way to its part, claimed so a later one does not cross it
    claim(Array.from({ length: 10 }, (_, i) => [lerp(best.bx, best.e[0], i / 9), lerp(best.by, best.e[1], i / 9)]), 6, J.a.A.id);
    if (J.G.id === home && L) claim(inWay([J.bx, J.by], J.fork ? 40 : J.lw + 30), 10, 'in');
  }

  // ---- drawing ----
  // The middle: the project, a plate with pins round it, faint rings and traces on the floor.
  plate('a-root', root, R, AP.RH, APP_LOOK.root, TINT.WHITE, 0.75, false, 0);
  b.hits.push({ id: 'a-root', kind: 'aroot', poly: flat(sq(0, 0, R, AP.RH).slice(0, 4)) });
  b.label(0, AP.RH, 0, m.root.html, 'lbl-aroot', { obj: 'a-root', keep: true, slot: 'a-root' });
  const pins = [];
  for (let u = -R + 0.05; u <= R - 0.05 + 1e-9; u += 0.04) {
    pins.push([-R, 0.003, u], [-R - 0.03, 0.003, u], [R, 0.003, u], [R + 0.03, 0.003, u], [u, 0.003, -R], [u, 0.003, -R - 0.03], [u, 0.003, R], [u, 0.003, R + 0.03]);
  }
  b.segs(pins, { tint: TINT.SLATE, alpha: 0.22, key: 'a-pins', delay: 0.1 });
  b.line(ring(0, 0, R * 1.9, 120), { tint: TINT.SLATE, alpha: 0.11, key: 'a-ring1', delay: 0.1 });
  const dash = [], r2 = R * 2.7;
  for (let i = 0; i < 90; i++) if (i % 2 === 0) dash.push([r2 * Math.cos((i / 90) * TAU), 0.003, r2 * Math.sin((i / 90) * TAU)], [r2 * Math.cos(((i + 1) / 90) * TAU), 0.003, r2 * Math.sin(((i + 1) / 90) * TAU)]);
  b.segs(dash, { tint: TINT.SLATE, alpha: 0.09, key: 'a-ring2', delay: 0.12 });
  b.line(ring(0, 0, R * 3.6, 140), { tint: TINT.SLATE, alpha: 0.05, key: 'a-ring3', delay: 0.14 });
  const decor = [], pads = [], rnd = seeded(7);
  for (let i = 0; i < 18; i++) {
    const side = i % 4, u = lerp(-R * 0.8, R * 0.8, rnd()), len = 0.25 + 0.45 * rnd(), bend = 0.12 + 0.12 * rnd(), sg = rnd() < 0.5 ? -1 : 1;
    const out = [[1, 0], [-1, 0], [0, 1], [0, -1]][side], acr = [out[1], out[0]];
    const p0 = [out[0] * (R + 0.05) + acr[0] * u, 0.003, out[1] * (R + 0.05) + acr[1] * u];
    const p1 = [p0[0] + out[0] * len, 0.003, p0[2] + out[1] * len];
    const p2 = [p1[0] + (out[0] + acr[0] * sg) * bend, 0.003, p1[2] + (out[1] + acr[1] * sg) * bend];
    decor.push(p0, p1, p1, p2);
    for (let q = 0; q < 8; q++) pads.push([p2[0] + 0.012 * Math.cos((q / 8) * TAU), 0.003, p2[2] + 0.012 * Math.sin((q / 8) * TAU)], [p2[0] + 0.012 * Math.cos(((q + 1) / 8) * TAU), 0.003, p2[2] + 0.012 * Math.sin(((q + 1) / 8) * TAU)]);
  }
  b.segs(decor, { tint: TINT.SLATE, alpha: 0.12, key: 'a-decor', delay: 0.2 });
  b.segs(pads, { tint: TINT.SLATE, alpha: 0.16, key: 'a-pads', delay: 0.25 });

  // The parts, each joined to the middle by a bundle of traces: teal and lit where this session
  // works, white and flowing where the request comes in.
  for (const { A, c, i } of areas) {
    const id = 'aa:' + A.id, delay = 0.25 + i * 0.06, t = A.hot ? TINT.TEAL : TINT.WHITE;
    const inReq = !!req && A.groups.some((G) => G.id === req);
    plate(id, c, AP.AREA, AP.AH, A.hot ? APP_LOOK.hot : APP_LOOK.area, t, A.hot ? 0.95 : 0.6, A.hot, delay);
    b.hits.push({ id, kind: 'aarea', area: A.id, poly: flat(sq(c[0], c[2], AP.AREA, AP.AH).slice(0, 4)) });
    b.label(c[0], AP.AH, c[2], A.html, `lbl-aarea${A.hot ? ' is-hot' : ''}`, { obj: id, keep: true, slot: id });
    const path = curve(toward(c, AP.AREA + 0.01, root), c, toward(root, R + 0.035, c), root);
    bundle(path, 4, 0.022, { tint: t, alpha: A.hot ? 0.8 : inReq ? 0.5 : 0.26, glow: A.hot || inReq, hit: id, key: id + ':bus', delay: delay + 0.1 });
    if (A.hot) for (let q = 0; q < 2; q++) b.flow(offsetPath(path, (q - 0.5) * 0.022).reverse(), { tint: TINT.TEAL, alpha: 0.95, width: 1.6, period: 2.6, dur: 1.6, len: 0.22, phase: q * 1.3 });
    if (inReq) b.flow(path, { tint: TINT.WHITE, alpha: 0.9, width: 1.5, period: 3.2, dur: 1.8, len: 0.2, phase: 1.1 });
  }

  // Their trees: a changed one forks up to the names of the files changed in it.
  jobs.forEach((J, n) => {
    if (J.skip) return;
    const { a, G } = J, base = ground(J.bx, J.by), u = unit(base), tid = 'ag:' + G.id, tdel = 0.4 + n * 0.035;
    const onReq = G.id === req;
    const style = G.hot ? { tint: TINT.TEAL, alpha: J.fork ? 0.95 : 0.8, width: 1.2, glow: true }
      : onReq ? { tint: TINT.WHITE, alpha: 0.72, width: 1.1 } : { tint: TINT.SLATE, alpha: 0.55, width: 1 };
    const Ht = J.hp / (Math.cos(T) * u);
    b.obj(tid, base[0], 0.05, base[2]);
    let tips;
    if (J.fork) {
      const f = fork(base, J.fork.leaves.length, J.fork.gap / u, Ht, style, tid, tid, tdel, J.fork.drop / (Math.cos(T) * u));
      tips = f.tips;
      J.fork.leaves.forEach((html, q) => b.label(tips[q][0], tips[q][1], tips[q][2], html, 'lbl-aleaf', { ay: '-100%', dy: -6, slot: tid + ':leaf' + q, obj: tid, prio: 2.6, still: true }));
      b.label(f.node[0], f.node[1], f.node[2], G.html, 'lbl-agrp is-hot', { ax: '-100%', ay: '-50%', dx: -14, slot: tid, obj: tid, prio: 2, still: true });
      b.hits.push({ id: tid, kind: 'agroup', area: a.A.id, group: G.id, x: f.node[0], y: f.node[1], z: f.node[2], r: 0.05 });
    } else {
      tips = dendrite(base, clamp(G.count, 2, 12), Ht, J.wp / u, hash(G.id), style, tid, tid, tdel).tips;
      b.label(base[0], 0, base[2], G.html, `lbl-agrp${G.hot ? ' is-hot' : onReq ? ' is-req' : ''}`, { ...(onReq && J.left ? { ax: '-100%', ay: '-100%', dx: -12, dy: -3 } : J.left ? { ax: '-100%', ay: '-50%', dx: -10 } : { ax: '0', ay: '-50%', dx: 10 }), slot: tid, obj: tid, prio: 2, still: true, occlude: true });
    }
    // to its part's plate
    const q0 = toward(a.c, AP.AREA + 0.01, base);
    const way = curve(base, [base[0] - (q0[0] - base[0]), 0, base[2] - (q0[2] - base[2])], q0, a.c, 16);
    bundle(way, G.hot ? 3 : 2, 0.012, { tint: G.hot ? TINT.TEAL : onReq ? TINT.WHITE : TINT.SLATE, alpha: G.hot ? 0.8 : onReq ? 0.55 : 0.3, glow: G.hot || onReq, hit: tid, key: tid + ':w', delay: tdel });
    if (G.hot) b.flow(way.slice().reverse(), { tint: TINT.TEAL, alpha: 0.9, width: 1.4, period: 2.2, dur: 1.2, len: 0.2, phase: 0.6 });
    if (onReq) b.flow(way, { tint: TINT.WHITE, alpha: 0.9, width: 1.4, period: 3.2, dur: 1.4, len: 0.2, phase: 0.5 });
    b.hits.push({ id: tid, kind: 'agroup', area: a.A.id, group: G.id, x: base[0], y: 0, z: base[2], r: 0.06 });
    for (const p of tips) b.hits.push({ id: tid, kind: 'agroup', area: a.A.id, group: G.id, x: p[0], y: p[1], z: p[2], r: 0.04 });
  });

  // The stores, each joined to the middle.
  for (const { st, c, i } of stores) {
    const id = 'ast:' + st.id, delay = 0.4 + i * 0.05, t = st.used ? TINT.WHITE : TINT.SLATE;
    plate(id, c, SP, AP.SH, APP_LOOK.store, t, st.used ? 0.7 : 0.45, false, delay);
    b.hits.push({ id, kind: 'astore', store: st.id, poly: flat(sq(c[0], c[2], SP, AP.SH).slice(0, 4)) });
    b.label(c[0], AP.SH, c[2], st.icon, `lbl-wi is-${st.used ? 'ok' : 'idle'}`, { slot: id + ':i', obj: id, occlude: true });
    b.label(c[0], AP.SH, c[2], st.html, `lbl-astore${st.used ? ' is-used' : ''}`, { ay: '0', dy: 6, wy: [SP * Math.SQRT2, AP.SH], slot: id, obj: id, keep: true });
    bundle(curve(toward(root, R + 0.035, c), root, toward(c, SP + 0.01, root), c, 20), 2, 0.014, { tint: t, alpha: st.used ? 0.5 : 0.2, hit: id, key: id + ':w', delay: delay + 0.05 });
  }

  // The request's way.
  if (L) {
    const path = floor(L.all);
    b.line(path, { tint: TINT.WHITE, alpha: 0.5, width: 1.5, glow: true, key: 'a-loop', delay: 0.5 });
    b.line(offsetPath(path, 0.035), { tint: TINT.SLATE, alpha: 0.14, key: 'a-loop-o', delay: 0.55 });
    const ticks = [], ev = along(path, 0.06);
    for (let i = 1; i < ev.length - 1; i++) {
      const p = ev[i], q = ev[i + 1], dx = q[0] - p[0], dz = q[2] - p[2], l = Math.hypot(dx, dz) || 1;
      ticks.push([p[0] + (dz / l) * 0.02, 0.004, p[2] - (dx / l) * 0.02], [p[0] + (dz / l) * 0.045, 0.004, p[2] - (dx / l) * 0.045]);
    }
    b.segs(ticks, { tint: TINT.SLATE, alpha: 0.2, key: 'a-loop-t', delay: 0.6 });
    for (let q = 0; q < 3; q++) b.flow(path, { tint: TINT.WHITE, alpha: 0.9, width: 1.4, period: 6, dur: 4.4, len: 0.12, phase: q * 2 });
    const mark = (p, id, tone, big, hit, extra) => {
      const t = tone === 'bad' ? TINT.ROSE : tone === 'hot' ? TINT.TEAL : TINT.WHITE;
      b.line(ring(p[0], p[2], big ? 0.042 : 0.032, 20, 0.006), { tint: t, alpha: 0.95, width: 1.4, glow: tone !== 'ok', hit, key: id, delay: 0.65 });
      b.line(ring(p[0], p[2], big ? 0.022 : 0.016, 14, 0.006), { tint: t, alpha: 0.7, key: id + ':i', delay: 0.68 });
      b.dot(p[0], 0.008, p[2], t, 1, 1);
      b.hits.push({ id: hit, kind: 'astep', x: p[0], y: 0, z: p[2], r: 0.06, ...extra });
    };
    const p0 = ground(...L.start);
    mark(p0, 'a-start', 'ok', true, 'as:start', { step: 'start' });
    b.label(p0[0], 0, p0[2], C.startHtml, 'lbl-astart', { ax: '0', ay: '-100%', dy: -16, dx: -12, slot: 'a-start', prio: 3, still: true });
    for (const { st, i, p, pos } of L.steps) {
      const P = ground(...p);
      mark(P, 'a-step:' + i, st.tone, false, 'as:' + i, { step: i });
      b.label(P[0], 0, P[2], st.html, `lbl-astep is-${st.tone}`, { ...pos, slot: 'a-step:' + i, prio: 3, still: true });
      const sc = st.store && storeAt.get(st.store);
      if (sc && !(L.into && st.store === L.into.st.id && i === L.steps.length - 1)) b.line([P, toward(sc.c, SP + 0.01, P)], { tint: TINT.WHITE, alpha: 0.22, key: 'a-step-s:' + i, delay: 0.7 });
    }
    const pe = ground(...L.end.p), pa = ground(...L.end.at);
    mark(pe, 'a-end', 'ok', true, 'as:end', { step: 'end' });
    b.label(pa[0], 0, pa[2], L.end.html, 'lbl-astep is-end', { ...L.end.pos, slot: 'a-end', prio: 3, still: true });
    // the way in: from the request to its endpoints' tree (or the API itself)
    const api = areas.find((x) => x.A.kind === 'api');
    const RJ = req && jobs.find((J) => J.G.id === req && !J.skip);
    const inPx = RJ ? inWay([RJ.bx, RJ.by], RJ.fork || !RJ.left ? 40 : RJ.lw + 30) : api ? inWay(screen(toward(api.c, AP.AREA + 0.01, p0)), 40) : null;
    if (inPx) {
      const way = floor(inPx);
      b.line(way, { tint: TINT.WHITE, alpha: 0.45, width: 1.3, glow: true, key: 'a-in', delay: 0.6 });
      b.flow(way, { tint: TINT.WHITE, alpha: 0.9, width: 1.4, period: 3.2, dur: 1.8, len: 0.18, phase: 0 });
    }
  }

  return scaled(b.scene({
    name: 'app', axis: 'y', radius: 2.6, drift: 0, parallax: 0.15,
    camera: { yaw: -Math.PI / 4, tilt: T, dist: dist * k, shift: m.shift ?? 0.5, fit: m.fit ?? 1, lift: m.lift ?? 0 },
    dust: { r0: 3, r1: 5.4, y0: -1.2, y1: 2, alpha: 0.06 },
  }), k);
}

// ---------------------------------------------------------------------------------------
// Day. The day as a board seen a little from the side: time runs left to right, from the first
// hour you were at the Mac to two hours after now. Each goal is a lane, named at its left end, and
// its stretches of work are raised bars of light: teal while it is open, white once it is done.
// In front of the goals, set a little apart, the time on none of them (rose) and in tools (slate).
// The bright line across the board is now: the lane you are on carries light up to it, and past it
// each lane holds the tabs open for it, one small tile each. With no goals set, the lanes are the
// apps you used most.

export const DAY_TILT = 0.66;
export const DAY_YAW = -0.16;
export const DY = { LX: 1.38, PITCH: 0.28, BAR: 0.11, H: 0.044, TILE: 0.044, GAP: 0.016, SPLIT: 0.1 };
const DAY_LOOK = {
  goal: { tint: TINT.TEAL, alpha: 0.72, top: [8, 36, 35], side: [5, 23, 23], track: [11, 17, 22] },
  done: { tint: TINT.WHITE, alpha: 0.8, top: [26, 30, 38], side: [16, 19, 24], track: [13, 16, 22] },
  idle: { tint: TINT.SLATE, alpha: 0.5, top: [17, 21, 29], side: [10, 12, 17], track: [12, 15, 21] },
  elsewhere: { tint: TINT.ROSE, alpha: 0.74, top: [46, 16, 24], side: [29, 10, 15], track: [16, 13, 18] },
  other: { tint: TINT.SLATE, alpha: 0.62, top: [20, 24, 32], side: [12, 14, 19], track: [12, 15, 21] },
  unsorted: { tint: TINT.SLATE, alpha: 0.42, top: [15, 18, 24], side: [9, 11, 15], track: [12, 15, 21] },
  app: { tint: TINT.WHITE, alpha: 0.6, top: [22, 26, 34], side: [13, 15, 20], track: [12, 15, 21] },
};

/** Where each lane runs across the board (z), goals from the back, the rest set apart in front. */
export function dayLanes(lanes) {
  const { PITCH, SPLIT } = DY;
  const split = lanes.some((L) => L.kind === 'goal') && lanes.some((L) => L.kind !== 'goal');
  const deep = Math.max(lanes.length, 2) * PITCH + (split ? SPLIT : 0);
  let z = deep / 2 - PITCH / 2;
  const at = lanes.map((L, k) => {
    if (k && split && L.kind !== 'goal' && lanes[k - 1].kind === 'goal') z -= SPLIT;
    const here = z;
    z -= PITCH;
    return here;
  });
  return { at, deep, split };
}

/** The board's edges for lanes this deep. */
export const dayBoard = (deep) => ({ X0: -DY.LX - 0.08, X1: DY.LX + 0.08, Z0: -deep / 2 - 0.17, Z1: deep / 2 + 0.05 });

export function day(m) {
  const { LX, PITCH, BAR, H, TILE, GAP } = DY;
  const b = new Builder(m.cap);
  const lanes = (m.lanes || []).slice(0, 11);
  const { at, deep, split } = dayLanes(lanes);
  const { X0, X1, Z0, Z1 } = dayBoard(deep);
  const range = Math.max(60e3, m.t1 - m.t0);
  const X = (t) => -LX + 2 * LX * clamp((t - m.t0) / range, 0, 1);

  // The board: a dark slab with a bevel, as the Machine's package.
  const rect = (x0, x1, z0, z1, y) => [[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1], [x0, y, z0]];
  b.line(rect(X0, X1, Z0, Z1, 0), { tint: TINT.SLATE, alpha: 0.42, key: 'd-plate', delay: 0 });
  b.line(rect(X0, X1, Z0, Z1, -0.06), { tint: TINT.SLATE, alpha: 0.14, key: 'd-plate-b', delay: 0.05 });
  b.segs([[X0, -0.06, Z0], [X0, 0, Z0], [X1, -0.06, Z0], [X1, 0, Z0], [X1, -0.06, Z1], [X1, 0, Z1], [X0, -0.06, Z1], [X0, 0, Z1]],
    { tint: TINT.SLATE, alpha: 0.18, key: 'd-plate-v', delay: 0.05 });
  b.box(X0, X1, -0.06, 0, Z0, Z1, { top: [9, 12, 18], side: [7, 9, 13], key: 'd-plate' });

  // The ruler along the front edge: a tick every quarter hour, a longer one on the hour, the hours
  // written under it, and faint lines carrying each hour back across the lanes.
  const rz = Z0 + 0.06, minor = [], major = [], across = [];
  for (let t = Math.ceil(m.t0 / 900e3) * 900e3; t <= m.t1; t += 900e3) {
    const x = X(t), onHour = Math.round(t / 900e3) % 4 === 0;
    (onHour ? major : minor).push([x, 0.001, rz], [x, 0.001, rz - (onHour ? 0.05 : 0.022)]);
  }
  for (const h of m.hours || []) {
    const x = X(h.t);
    across.push([x, 0.001, rz + 0.02], [x, 0.001, Z1 - 0.03]);
    if (h.label) b.label(x, 0, rz - 0.05, esc(h.label), 'lbl-dhour', { ay: '0%', dy: 6, delay: 0.4 });
  }
  b.segs(minor, { tint: TINT.SLATE, alpha: 0.26, key: 'd-ruler', delay: 0.2 });
  b.segs(major, { tint: TINT.SLATE, alpha: 0.5, key: 'd-ruler-h', delay: 0.2 });
  b.segs(across, { tint: TINT.SLATE, alpha: 0.07, key: 'd-hours', delay: 0.25 });
  if (split) {
    const zs = at[lanes.findIndex((L) => L.kind !== 'goal')] + PITCH / 2 + DY.SPLIT / 2;
    b.line([[X0 + 0.03, 0.001, zs], [X1 - 0.03, 0.001, zs]], { tint: TINT.SLATE, alpha: 0.2, key: 'd-split', delay: 0.3 });
  }

  const xNow = X(m.now);
  const nowIn = m.now >= m.t0 && m.now <= m.t1;
  lanes.forEach((L, k) => {
    const z = at[k], look = DAY_LOOK[L.look] || DAY_LOOK.other, id = 'dl:' + L.id, delay = 0.25 + k * 0.06;
    const z0 = z - BAR / 2, z1 = z + BAR / 2;
    b.obj(id, 0, H / 2, z);
    // The lane: a track the length of the day, a little lighter than the board, dotted down its middle.
    b.fill([[-LX, 0.0006, z0], [-LX, 0.0006, z1], [LX, 0.0006, z1], [LX, 0.0006, z0]], { rgb: look.track, key: 'dtr:' + L.id });
    b.line(rect(-LX, LX, z0, z1, 0.001), { tint: look.tint, alpha: L.look === 'idle' ? 0.12 : 0.09, key: 'dt:' + L.id, delay });
    for (let x = -LX + 0.02; x < LX; x += 0.04) b.dot(x, 0.002, z, TINT.SLATE, 0.2);
    b.hits.push({ id, kind: 'dlane', lane: L.id, poly: flat([[X0, 0.002, z - PITCH / 2], [X1, 0.002, z - PITCH / 2], [X1, 0.002, z + PITCH / 2], [X0, 0.002, z + PITCH / 2]]) });
    // Its stretches of time: raised bars, solid, lit along the top.
    const bars = [];
    for (const [a, c] of L.spans || []) {
      const x0 = X(a), x1 = Math.max(X(c), x0 + 0.01);
      const last = bars[bars.length - 1];
      if (last && x0 - last[1] < 0.012) { last[1] = Math.max(last[1], x1); last[3] = c; } else bars.push([x0, x1, a, c]);
    }
    const shown = bars.slice(-140);
    shown.forEach(([x0, x1, a, c], j) => {
      const key = `ds:${L.id}:${j}`;
      const hot = L.now && j === shown.length - 1 && Math.abs(x1 - xNow) < 0.06;
      b.box(x0, x1, 0, H, z0, z1, { top: look.top, side: look.side, obj: id, key, delay: delay + 0.1 });
      b.line(rect(x0, x1, z0, z1, H), { tint: look.tint, alpha: hot ? 1 : look.alpha, width: hot ? 1.4 : 1, glow: hot, key, delay: delay + 0.1, obj: id });
      b.segs([[x0, 0, z0], [x0, H, z0], [x1, 0, z0], [x1, H, z0]], { tint: look.tint, alpha: look.alpha * 0.45, key: key + 'v', delay: delay + 0.1, obj: id, faces: 8 });
      b.hits.push({ id: id + ':' + j, kind: 'dspan', lane: L.id, from: a, to: c, poly: flat(rect(x0, x1, z0, z1, H).slice(0, 4)) });
    });
    // The lane you are on now: light runs along its last stretch up to the now line.
    if (L.now && nowIn) {
      const lastBar = shown[shown.length - 1];
      const from = lastBar && Math.abs(lastBar[1] - xNow) < 0.08 ? lastBar[0] : Math.max(-LX, xNow - 0.3);
      const path = [[from, H + 0.003, z], [xNow, H + 0.003, z]];
      if (xNow - from > 0.02) for (let j = 0; j < 3; j++) b.flow(path, { tint: look.tint, alpha: 1, width: 2.2, period: 2.6, dur: 1.7, len: 0.12, phase: j * 0.87 });
    }
    // Past now: one small tile for each tab open for it, the front tab of a window brighter.
    const tabs = L.tabs || [];
    if (tabs.length && nowIn) {
      const start = xNow + 0.08, room = Math.max(0, Math.floor((LX - start) / (TILE + GAP)));
      const cap = tabs.length > room ? Math.max(0, room - 1) : room;
      tabs.slice(0, cap).forEach((t, j) => {
        const x0 = start + j * (TILE + GAP), x1 = x0 + TILE, key = `dtb:${L.id}:${j}`, tid = `${id}:t${j}`;
        b.box(x0, x1, 0, 0.024, z - TILE / 2, z + TILE / 2, { top: look.top, side: look.side, obj: id, key, delay: delay + 0.3 });
        b.line(rect(x0, x1, z - TILE / 2, z + TILE / 2, 0.024), { tint: look.tint, alpha: t.active ? 0.95 : 0.55, glow: !!t.active, key, delay: delay + 0.3, obj: id });
        b.hits.push({ id: tid, kind: 'dtab', lane: L.id, i: j, x: (x0 + x1) / 2, y: 0.012, z, r: TILE * 0.8 });
      });
      if (tabs.length > cap) {
        const x = start + cap * (TILE + GAP) + 0.012;
        b.label(x, 0.012, z, `+${tabs.length - cap}`, `lbl-dmore is-${L.look}`, { ax: '0', delay: delay + 0.4, slot: id + ':more' });
        b.hits.push({ id: id + ':more', kind: 'dlane', lane: L.id, x: x + 0.03, y: 0.012, z, r: 0.04 });
      }
    }
    // Its name at its left end, its time today at its right.
    if (L.html) b.label(X0 - 0.03, 0, z, L.html, `lbl-day is-${L.look}${L.now ? ' is-now' : ''}`, { ax: '-100%', ay: '-50%', delay: delay + 0.2, keep: true, prio: 3, slot: id });
    if (L.timeHtml) b.label(X1 + 0.03, 0, z, L.timeHtml, `lbl-dtime is-${L.look}${L.now ? ' is-now' : ''}`, { ax: '0', ay: '-50%', delay: delay + 0.3, keep: true, prio: 2, slot: id + ':time' });
  });

  // Now: a bright line across every lane, rising at the front over the ruler, light running down it.
  if (nowIn) {
    const back = [xNow, 0.003, Z1 - 0.02], front = [xNow, 0.003, Z0 + 0.04];
    b.line([back, front], { tint: TINT.WHITE, alpha: 0.75, width: 1.2, glow: true, key: 'd-now', delay: 0.5 });
    b.line([front, [xNow, 0.07, Z0 + 0.04]], { tint: TINT.WHITE, alpha: 0.6, key: 'd-now-up', delay: 0.6 });
    b.flow([back, front], { tint: TINT.WHITE, alpha: 0.8, width: 1.6, period: 3.4, dur: 2.2, len: 0.16, phase: 0 });
    b.dot(xNow, 0.07, Z0 + 0.04, TINT.WHITE, 1, 1);
    if (m.nowHtml) b.label(xNow, 0.07, Z0 + 0.04, m.nowHtml, 'lbl-dnow', { ax: '-100%', ay: '-50%', dx: -9, delay: 0.7, slot: 'd-now' });
    b.hits.push({ id: 'd-now', kind: 'dnow', x: xNow, y: 0.07, z: Z0 + 0.04, r: 0.05 });
  }

  return scaled(b.scene({
    name: 'day', axis: 'y', radius: 1.6, drift: 0, parallax: 0.2,
    camera: { yaw: DAY_YAW, tilt: DAY_TILT, dist: 9 * (m.k || 1), shift: m.shift ?? 0.5, lift: m.lift ?? 0.02 },
    dust: { r0: 2.6, r1: 4.8, y0: -1.2, y1: 1.8, alpha: 0.07 },
  }), m.k || 1);
}
