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
  for (const L of scene.labels) { L.x *= k; L.y *= k; L.z *= k; if (L.along) L.along = L.along.map((v) => v * k); }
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
