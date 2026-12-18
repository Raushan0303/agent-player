// Shapes for the Core: each builder turns our data into a scene the engine can pour light into.
// Fleet core (every project as a block on a chip), project wheel (one project lifted out of the
// ring, with bundles to the projects it touches), work tree (one agent and what hangs off it),
// and generic shapes (text, any SVG path, a sphere) so the particles can form anything.

import { TINT } from './engine.js';

const TAU = Math.PI * 2;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (t) => t * t * (3 - 2 * t);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const rand = (seed) => {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
};
const STATE_TINT = { needs: TINT.AMBER, working: TINT.TEAL, review: TINT.WHITE, failing: TINT.ROSE, idle: TINT.SLATE };

function flat(pts) {
  if (pts instanceof Float32Array) return pts;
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

/** Arc in the XY plane (z fixed). */
export function arc(r, a0, a1, n = 32, z = 0) {
  const out = [];
  for (let i = 0; i <= n; i++) {
    const a = lerp(a0, a1, i / n);
    out.push([Math.cos(a) * r, Math.sin(a) * r, z]);
  }
  return out;
}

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

  dots(pts, tint, alpha, big = 0) {
    const start = this.n;
    for (const p of pts) this.dot(p[0], p[1], p[2], tint, typeof alpha === 'function' ? alpha(p) : alpha, big);
    return [start, this.n - start];
  }

  line(pts, style = {}) { if (pts.length > 1) this.lines.push({ pts: flat(pts), ...style }); }
  /** Separate segments: pairs of points, drawn as one batch. */
  segs(pairs, style = {}) { if (pairs.length) this.lines.push({ pts: flat(pairs), segs: true, ...style }); }
  flow(pts, style = {}) { if (pts.length > 1) this.flows.push({ pts: flat(pts), ...style }); }
  label(x, y, z, html, cls = '', extra = {}) { this.labels.push({ x, y, z, html, cls, ...extra }); }

  /** A slowly turning ball of points: the AI core. */
  sphere(cx, cy, cz, r, n, tint = TINT.WHITE, alpha = 0.6, speed = 0.32) {
    const start = this.n, base = [];
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < n && this.room; i++) {
      const y = 1 - (i / (n - 1)) * 2, rr = Math.sqrt(1 - y * y), th = golden * i;
      const u = [Math.cos(th) * rr, y, Math.sin(th) * rr];
      base.push(u);
      this.dot(cx + u[0] * r, cy + u[1] * r, cz + u[2] * r, tint, alpha * (0.55 + 0.45 * Math.abs(u[2])));
    }
    this.anims.push((t, e) => {
      const a = t * speed, c = Math.cos(a), s = Math.sin(a), b = Math.sin(t * 0.21) * 0.35, cb = Math.cos(b), sb = Math.sin(b);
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

// ---------------------------------------------------------------------------------
// Fleet core: a chip. Projects are named blocks on the die; every session is a lead fanning
// out to the edge of the plate, lit by its state. A project waiting on you lifts and breathes
// amber. The four corner callouts say in words who needs you, what is working, what is ready
// for review and what is quiet. Amber is spent only on what needs you.

const BLOCK_LOOK = {
  needs: { tint: TINT.AMBER, alpha: 0.9, glow: true, width: 1.2 },
  working: { tint: TINT.TEAL, alpha: 0.46, glow: false, width: 1 },
  review: { tint: TINT.WHITE, alpha: 0.5, glow: false, width: 1 },
  idle: { tint: TINT.SLATE, alpha: 0.32, glow: false, width: 0.9 },
};
const LEAD_LOOK = {
  needs: { tint: TINT.AMBER, alpha: 0.8, head: 0.95, flow: 1.6 },
  working: { tint: TINT.TEAL, alpha: 0.5, head: 0.85, flow: 2.4 },
  review: { tint: TINT.WHITE, alpha: 0.46, head: 0.9, flow: 0 },
  idle: { tint: TINT.SLATE, alpha: 0.24, head: 0.42, flow: 0 },
};
const cut = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
export const needWords = (n) => (n === 1 ? '1 needs you' : `${n} need you`);

export function fleet(model, { cap = 3600 } = {}) {
  const b = new Builder(cap);
  const PLATE = 1.32, DIE = 0.64, BASE = 0.34, TOP = 0.45;
  const blocks = model.blocks.slice(0, 16);
  const nb = Math.max(1, blocks.length);
  const cols = Math.ceil(Math.sqrt(nb)), rows = Math.ceil(nb / cols);
  const A = DIE - 0.06, gap = 0.032;
  const cw = (2 * A - gap * (cols - 1)) / cols, ch = (2 * A - gap * (rows - 1)) / rows;
  const geo = [];
  const stateOf = new Map(blocks.map((x) => [x.name, x.state]));

  // plate
  const sq = (h, y) => [[-h, y, -h], [h, y, -h], [h, y, h], [-h, y, h], [-h, y, -h]];
  b.line(sq(PLATE, 0), { tint: TINT.SLATE, alpha: 0.42, key: 'plate' });
  b.line(sq(PLATE, -0.07), { tint: TINT.SLATE, alpha: 0.16, key: 'plate-b' });
  b.segs([[-PLATE, 0, -PLATE], [-PLATE, -0.07, -PLATE], [PLATE, 0, -PLATE], [PLATE, -0.07, -PLATE], [PLATE, 0, PLATE], [PLATE, -0.07, PLATE], [-PLATE, 0, PLATE], [-PLATE, -0.07, PLATE]],
    { tint: TINT.SLATE, alpha: 0.22, key: 'plate-v' });
  b.line(sq(PLATE - 0.07, 0.012), { tint: TINT.SLATE, alpha: 0.14, dash: true, key: 'plate-in' });
  b.line(arc(PLATE * 0.84, 0, TAU, 120).map(([x, z]) => [x, 0.006, z]), { tint: TINT.SLATE, alpha: 0.18, dash: true, key: 'ring' });
  b.dots(along(sq(PLATE, 0), 0.055), TINT.SLATE, 0.28);

  // die
  b.line(sq(DIE, TOP), { tint: TINT.WHITE, alpha: 0.6, key: 'die-top', width: 1.1 });
  b.line(sq(DIE, BASE), { tint: TINT.SLATE, alpha: 0.35, key: 'die-base' });
  b.segs([[-DIE, BASE, -DIE], [-DIE, TOP, -DIE], [DIE, BASE, -DIE], [DIE, TOP, -DIE], [DIE, BASE, DIE], [DIE, TOP, DIE], [-DIE, BASE, DIE], [-DIE, TOP, DIE]],
    { tint: TINT.SLATE, alpha: 0.45, key: 'die-v' });
  b.line(sq(DIE - 0.028, TOP + 0.001), { tint: TINT.SLATE, alpha: 0.22, dash: true, key: 'die-in' });
  b.label(-DIE * 0.35, TOP + 0.02, -DIE - 0.04, 'VESPER CORE', 'lbl-core', { along: [DIE, TOP + 0.02, -DIE - 0.04] });

  // blocks: one per project, named; a project waiting on you lifts, glows and breathes
  const budget = Math.max(400, Math.min(1150, b.room - 1700));
  const area = nb * cw * ch;
  const sp = Math.max(0.02, Math.sqrt(area / budget));
  blocks.forEach((blk, k) => {
    const c = k % cols, r = Math.floor(k / cols);
    const x0 = -A + c * (cw + gap), z0 = -A + r * (ch + gap), x1 = x0 + cw, z1 = z0 + ch;
    const needs = blk.state === 'needs';
    const y = TOP + 0.003 + (needs ? 0.06 : 0);
    const look = BLOCK_LOOK[blk.state] ?? BLOCK_LOOK.idle;
    const id = 'p:' + blk.name;
    const live = blk.state !== 'idle';
    const rect = [[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1], [x0, y, z0]];
    b.line(rect, { tint: look.tint, alpha: look.alpha, glow: look.glow, width: look.width, hit: id, key: 'blk-' + blk.name });
    if (needs) {
      b.segs([[x0, TOP, z0], [x0, y, z0], [x1, TOP, z0], [x1, y, z0], [x1, TOP, z1], [x1, y, z1], [x0, TOP, z1], [x0, y, z1]], { tint: TINT.AMBER, alpha: 0.5, key: 'lift-' + blk.name });
      const m = 0.022, yi = y + 0.001;
      b.line([[x0 + m, yi, z0 + m], [x1 - m, yi, z0 + m], [x1 - m, yi, z1 - m], [x0 + m, yi, z1 - m], [x0 + m, yi, z0 + m]], { tint: TINT.AMBER, alpha: 0.3, dash: true, key: 'blk-in-' + blk.name });
      b.flow(rect, { tint: TINT.AMBER, period: 3.4, dur: 2.4, len: 0.3, phase: k * 0.41 });
    }
    const start = b.n;
    const nx = Math.max(2, Math.floor((cw - 0.03) / sp)), nz = Math.max(2, Math.floor((ch - 0.03) / sp));
    const lit = clamp(0.18 + blk.activity * 0.82, 0.18, 1);
    const pick = rand(k * 977 + nx * 13);
    const onTint = needs ? TINT.AMBER : blk.state === 'working' ? TINT.TEAL : TINT.WHITE;
    const onAlpha = needs ? 0.9 : blk.state === 'working' ? 0.62 : live ? 0.6 : 0.4;
    for (let i = 0; i < nx; i++) {
      for (let j = 0; j < nz; j++) {
        const x = lerp(x0 + 0.018, x1 - 0.018, nx === 1 ? 0.5 : i / (nx - 1));
        const z = lerp(z0 + 0.018, z1 - 0.018, nz === 1 ? 0.5 : j / (nz - 1));
        const on = pick() < lit;
        b.dot(x, y + 0.002, z, on ? onTint : TINT.SLATE, on ? onAlpha : 0.14);
      }
    }
    const count = b.n - start;
    if (needs && count > 0) {
      // Breathe slowly (a 2 s cycle); never blink.
      const base = b.a.slice(start, start + count);
      b.anims.push((t, e) => {
        const w = 0.62 + 0.38 * (0.5 + 0.5 * Math.sin(t * Math.PI + k * 0.9));
        for (let i = 0; i < count; i++) e.ta[start + i] = base[i] * w;
      });
    }
    const cxk = (x0 + x1) / 2, czk = (z0 + z1) / 2;
    geo.push({ x0, z0, x1, z1, cx: cxk, cz: czk, y, blk });
    b.hits.push({ id, kind: 'project', name: blk.name, poly: new Float32Array([x0, y, z0, x1, y, z0, x1, y, z1, x0, y, z1]), range: [start, count] });
    b.label(cxk, y + 0.012, czk, esc(cut(blk.name.toUpperCase(), 13)), 'lbl-name is-' + blk.state, { dy: 0 });
  });

  // leads: one per session, fanning from the die to the plate edge, lit by state
  const leads = model.leads.slice(0, 132);
  const L = Math.max(48, Math.ceil(leads.length / 4) * 4);
  const per = L / 4;
  const pins = [];
  const pairs = [];
  const groupMid = new Map();
  for (let j = 0; j < L; j++) {
    const side = Math.floor(j / per), u = ((j % per) + 0.5) / per;
    const lead = leads[j];
    const lo = lerp(-PLATE * 0.93, PLATE * 0.93, u), ld = lerp(-DIE * 0.9, DIE * 0.9, u);
    // side frames: (normal, lateral) -> (x, z)
    const toXZ = (n, l) => side === 0 ? [l, -n] : side === 1 ? [n, l] : side === 2 ? [-l, n] : [-n, -l];
    const pts = [];
    const [ox, oz] = toXZ(PLATE - 0.015, lo);
    pts.push([ox, -0.045, oz], [ox, 0.012, oz]);
    const [fx, fz] = toXZ(PLATE - 0.15, lo);
    pts.push([fx, 0.012, fz]);
    for (let s = 1; s <= 12; s++) {
      const w = s / 12; // 0 at the foot, 1 at the die
      const n = lerp(PLATE - 0.15, DIE + 0.012, w);
      const l = lerp(lo, ld, smooth(w));
      const h = 0.012 + (BASE + 0.03 - 0.012) * Math.pow(Math.sin((w * Math.PI) / 2), 1.7);
      const [x, z] = toXZ(n, l);
      pts.push([x, h, z]);
    }
    const [dx, dz] = toXZ(DIE + 0.004, ld);
    pts.push([dx, BASE + 0.03, dz]);
    const st = lead ? (LEAD_LOOK[lead.state] ? lead.state : 'idle') : null;
    const look = st ? LEAD_LOOK[st] : null;
    const tint = look ? look.tint : TINT.SLATE;
    const alpha = !lead ? 0.1 : st === 'idle' && lead.hot ? 0.34 : look.alpha;
    b.line(pts, { tint, alpha, width: tint === TINT.SLATE ? 0.75 : 1, key: 'lead-' + j, hit: lead ? 'p:' + lead.project : null, delay: j * 0.006 });
    if (lead) {
      b.dot(ox, 0.012, oz, tint === TINT.SLATE ? TINT.WHITE : tint, st === 'idle' && lead.hot ? 0.6 : look.head, st === 'idle' ? 0 : 1);
      b.dot(dx, BASE + 0.03, dz, TINT.WHITE, 0.45);
      if (st === 'needs') b.line(arc(0.032, 0, TAU, 22).map(([x, z]) => [ox + x, 0.013, oz + z]), { tint: TINT.AMBER, alpha: 0.75, glow: true, key: 'halo-' + j });
      else if (st === 'review') b.line(arc(0.026, 0, TAU, 18).map(([x, z]) => [ox + x, 0.013, oz + z]), { tint: TINT.WHITE, alpha: 0.5, key: 'ring-' + j });
      if (look.flow) b.flow(pts, { tint, period: look.flow + (j % 5) * 0.6, dur: 1.5, len: 0.22, phase: (j * 0.37) % 2 });
      pins.push({ j, x: ox, z: oz, lead });
      if (!groupMid.has(lead.project)) groupMid.set(lead.project, []);
      groupMid.get(lead.project).push({ side, n: PLATE + 0.16, l: lo, toXZ });
    } else {
      b.dot(ox, 0.012, oz, TINT.SLATE, 0.2);
    }
    if (j % 2 === 0) {
      const m = pts[Math.min(pts.length - 1, 8)];
      b.dot(m[0], m[1], m[2], TINT.SLATE, 0.22);
    }
    pairs.push(pts);
  }
  // project names along the plate edge, one per group of leads
  for (const [name, list] of groupMid) {
    if (list.length < 2) continue;
    const mid = list[Math.floor(list.length / 2)];
    const [x, z] = mid.toXZ(mid.n, mid.l);
    const [ax, az] = mid.toXZ(mid.n, mid.l + 0.2);
    const st = stateOf.get(name);
    b.label(x, 0, z, esc(cut(name.toUpperCase(), 18)), 'lbl-edge' + (st && st !== 'idle' ? ' is-' + st : ''), { along: [ax, 0, az] });
  }

  // routes: projects that touch each other's files; teal only while one of them is busy
  const routes = model.routes.slice(0, 26);
  routes.forEach((r, i) => {
    const A1 = geo[r.a], B1 = geo[r.b];
    if (!A1 || !B1) return;
    const busy = [A1.blk.state, B1.blk.state].some((s) => s === 'working' || s === 'needs');
    const h = TOP + 0.07 + (i % 4) * 0.028;
    const off = ((i % 3) - 1) * 0.02;
    const pts = [[A1.cx + off, A1.y, A1.cz + off], [A1.cx + off, h, A1.cz + off], [B1.cx + off, h, A1.cz + off], [B1.cx + off, h, B1.cz + off], [B1.cx + off, B1.y, B1.cz + off]];
    const strong = busy && r.w > 0.35;
    b.line(pts, { tint: busy ? TINT.TEAL : TINT.SLATE, alpha: busy ? (strong ? 0.62 : 0.42) : 0.26, glow: strong, width: 1, key: `route-${r.aName}-${r.bName}` });
    if (busy) {
      b.flow(pts, { tint: TINT.TEAL, period: 2.6 + (i % 4) * 0.7, dur: 1.4, len: 0.25, phase: i * 0.29 });
      b.dots(along(pts, 0.05), TINT.TEAL, 0.4);
    }
  });

  // callouts: who needs you, what is working, what is ready for review, what is quiet
  const story = model.story || {};
  const { sceneLeft, sceneRight } = model;
  const blockAt = (name) => { const g = geo.find((x) => x.blk.name === name); return g ? { x: g.cx, y: g.y, z: g.cz } : null; };
  const pinAt = (sid) => { const p = pins.find((x) => x.lead.sid === sid); return p ? { x: p.x, y: 0.012, z: p.z } : null; };
  const more = (n) => (n > 0 ? `<br>and ${n} more` : '');
  const needsList = story.needs || [];
  if (needsList.length) {
    const a = blockAt(needsList[0].project) || { x: -DIE, y: TOP, z: -DIE };
    const rowsHtml = needsList.slice(0, 3).map((n) => `<a class="co-row" href="#/s/${encodeURIComponent(n.sid)}"><em>${esc(n.project)}</em>${n.age ? `<i>${esc(n.age)}</i>` : '<i></i>'}<span>${esc(cut(n.ask, 90))}</span></a>`).join('');
    const extra = needsList.length > 3 ? `<span class="co-more">+${needsList.length - 3} more in the list</span>` : '';
    b.callouts.push({ corner: 'tl', ...a, big: needWords(needsList.length), small: rowsHtml + extra, tint: TINT.AMBER, cls: 'is-amber is-needs', sceneLeft, sceneRight });
  } else {
    b.callouts.push({ corner: 'tl', x: -DIE, y: TOP, z: -DIE, big: 'Nothing needs you', small: 'Every agent can carry on without you.', sceneLeft, sceneRight });
  }
  // Point each callout at a block in its own state, so a line never lands on an amber block
  // for a different reason; failing that, at the session's own pin.
  const own = (list, st) => list.find((x) => stateOf.get(x.project) === st) || list[0];
  const working = story.working || [];
  if (working.length) {
    const w = own(working, 'working');
    const a = blockAt(w.project) || pinAt(w.sid) || { x: DIE, y: TOP, z: -DIE };
    b.callouts.push({ corner: 'tr', ...a, big: `${working.length} working`, small: `${esc(w.project)} · ${esc(cut(w.task, 48))}${more(working.length - 1)}`, cls: 'is-teal', sceneLeft, sceneRight });
  }
  const review = story.review || [];
  if (review.length) {
    const r0 = own(review, 'review');
    const a = pinAt(r0.sid) || blockAt(r0.project) || { x: PLATE, y: 0, z: PLATE };
    b.callouts.push({ corner: 'br', ...a, big: `${review.length} to review`, small: `${esc(r0.project)} · ${esc(cut(r0.task, 48))}${more(review.length - 1)}`, sceneLeft, sceneRight });
  }
  if (story.quiet) {
    const idle = geo.find((g) => g.blk.state === 'idle');
    const a = idle ? { x: idle.cx, y: idle.y, z: idle.cz } : { x: -PLATE, y: 0, z: PLATE };
    b.callouts.push({ corner: 'bl', ...a, big: `${story.quiet} quiet`, small: story.quiet === 1 ? 'A project with nothing running' : 'Projects with nothing running', cls: 'is-dim', sceneLeft, sceneRight });
  }

  return b.scene({
    name: 'fleet', axis: 'y', radius: 1.6, drift: 0.2,
    camera: { yaw: -0.62, tilt: 0.98, dist: 5.2, x: 0, y: 0.2, z: 0, shift: model.shift ?? 0.57, lift: 0.03 },
    dust: { r0: 2.3, r1: 5.6, y0: -1.3, y1: 2.6, alpha: 0.17 },
    geo, leadPaths: pairs,
  });
}

// ---------------------------------------------------------------------------------
// Project wheel: every project on a ring; the chosen one lifts out as a bracket on the right
// with its sessions in cells, wired to the list in the panel; teal bundles run to every
// project it shares files with.

export function wheel(model, { cap = 3600 } = {}) {
  const b = new Builder(cap);
  const ring = model.ring;
  const P = Math.max(3, ring.length);
  const R0 = 0.96, R1 = 1.06, span = TAU / P, gapA = Math.min(0.03, span * 0.12);
  const mid = (k) => k * span;
  ring.forEach((p, k) => {
    const a0 = mid(k) - span / 2 + gapA / 2, a1 = mid(k) + span / 2 - gapA / 2;
    const focus = k === 0;
    const tint = STATE_TINT[p.state] ?? TINT.SLATE;
    const live = p.state !== 'idle';
    const id = 'p:' + p.name;
    const outline = [...arc(R0, a0, a1, 14), ...arc(R1, a1, a0, 14), [Math.cos(a0) * R0, Math.sin(a0) * R0, 0]];
    b.line(outline, { tint: focus ? TINT.TEAL : live ? tint : TINT.SLATE, alpha: focus ? 0.8 : live ? 0.6 : 0.3, glow: focus, hit: id, key: 'seg-' + p.name });
    const start = b.n;
    for (const r of [R0 + 0.028, R0 + 0.07]) {
      const n = Math.max(2, Math.floor(((a1 - a0) * r) / 0.026));
      for (let i = 0; i < n; i++) {
        const a = lerp(a0 + 0.01, a1 - 0.01, i / (n - 1));
        const on = (i * 7 + k * 3) % 10 < 3 + p.activity * 7;
        b.dot(Math.cos(a) * r, Math.sin(a) * r, 0, on && live ? tint : on ? TINT.WHITE : TINT.SLATE, on ? 0.55 : 0.16);
      }
    }
    const ticks = [];
    for (let a = a0; a <= a1; a += 0.035) ticks.push([Math.cos(a) * (R1 + 0.014), Math.sin(a) * (R1 + 0.014), 0], [Math.cos(a) * (R1 + 0.032), Math.sin(a) * (R1 + 0.032), 0]);
    b.segs(ticks, { tint: TINT.SLATE, alpha: 0.22, key: 'tick-' + p.name });
    const poly = [...arc(R0 - 0.02, a0, a1, 5), ...arc(R1 + 0.05, a1, a0, 5)].flat();
    b.hits.push({ id, kind: 'project', name: p.name, poly: new Float32Array(poly), range: [start, b.n - start] });
    const am = mid(k), rl = R1 + 0.1;
    b.label(Math.cos(am) * rl, Math.sin(am) * rl, 0, esc(p.code), 'lbl-ring ' + (focus ? 'is-focus' : live ? 'is-' + p.state : ''),
      { along: [Math.cos(am + 0.1) * rl, Math.sin(am + 0.1) * rl, 0] });
  });

  // inner dotted orbits, spokes and the core
  [0.87, 0.76, 0.65, 0.54].forEach((r, i) => {
    const n = Math.floor((TAU * r) / 0.034);
    for (let k = 0; k < n; k++) {
      const a = (k / n) * TAU + i * 0.07;
      b.dot(Math.cos(a) * r, Math.sin(a) * r, 0, TINT.SLATE, (k * 13 + i * 5) % 17 === 0 ? 0.55 : 0.15);
    }
  });
  const spokes = [];
  for (let k = 0; k < P; k++) {
    const a = mid(k) - span / 2;
    spokes.push([Math.cos(a) * 0.24, Math.sin(a) * 0.24, 0], [Math.cos(a) * 0.93, Math.sin(a) * 0.93, 0]);
  }
  b.segs(spokes, { tint: TINT.SLATE, alpha: 0.08, key: 'spokes' });
  b.sphere(0, 0, 0, 0.12, 300, TINT.WHITE, 0.75);
  b.line(arc(0.165, 0, TAU, 72), { tint: TINT.WHITE, alpha: 0.45, key: 'core-ring' });
  const coreTicks = [];
  for (let a = 0; a < TAU; a += TAU / 36) coreTicks.push([Math.cos(a) * 0.165, Math.sin(a) * 0.165, 0], [Math.cos(a) * 0.19, Math.sin(a) * 0.19, 0]);
  b.segs(coreTicks, { tint: TINT.WHITE, alpha: 0.3, key: 'core-ticks' });

  // the bracket: the chosen project's sessions, wired to the panel list
  const cells = model.cells.slice(0, 8);
  const B0 = 1.16, B1 = 1.34, bA = 0.6;
  const frame = [...arc(B1, -bA, bA, 40)];
  b.line(frame, { tint: TINT.WHITE, alpha: 0.75, width: 1.1, key: 'br-out' });
  b.line(arc(B0, -bA, bA, 40), { tint: TINT.WHITE, alpha: 0.5, key: 'br-in' });
  for (const s of [-1, 1]) {
    // bracket ends: out along the radius, then a short hook back toward the middle
    const a = s * bA, c = Math.cos(a), si = Math.sin(a);
    const ox = c * (B1 + 0.05), oy = si * (B1 + 0.05);
    b.line([[c * (B0 - 0.03), si * (B0 - 0.03), 0], [ox, oy, 0], [ox + s * si * 0.06, oy - s * c * 0.06, 0]],
      { tint: TINT.WHITE, alpha: 0.8, key: 'br-cap' + s });
  }
  const rule = [];
  for (let a = -bA; a <= bA + 1e-6; a += 0.022) rule.push([Math.cos(a) * B1, Math.sin(a) * B1, 0], [Math.cos(a) * (B1 + 0.022), Math.sin(a) * (B1 + 0.022), 0]);
  b.segs(rule, { tint: TINT.WHITE, alpha: 0.35, key: 'br-rule' });
  const n = Math.max(1, cells.length);
  const cA = (2 * bA) / n;
  const dividers = [];
  cells.forEach((cell, i) => {
    const a0 = bA - i * cA, a1 = a0 - cA, am = (a0 + a1) / 2; // top to bottom, like the list
    dividers.push([Math.cos(a1) * B0, Math.sin(a1) * B0, 0], [Math.cos(a1) * B1, Math.sin(a1) * B1, 0]);
    const tint = STATE_TINT[cell.state] ?? TINT.WHITE;
    const start = b.n;
    for (const r of [B0 + 0.04, B0 + 0.085, B0 + 0.13]) {
      const m = Math.max(2, Math.floor(((a0 - a1) * r) / 0.03));
      for (let k = 0; k < m; k++) {
        const a = lerp(a0 - 0.015, a1 + 0.015, (k + 0.5) / m);
        b.dot(Math.cos(a) * r, Math.sin(a) * r, 0, cell.state === 'idle' ? TINT.WHITE : tint, (k + i) % 3 === 0 ? 0.8 : 0.35);
      }
    }
    const ax = Math.cos(am) * (B1 + 0.03), ay = Math.sin(am) * (B1 + 0.03);
    b.dot(ax, ay, 0, tint === TINT.SLATE ? TINT.WHITE : tint, 0.95, 1);
    b.leaders.push({ x: ax, y: ay, z: 0, el: `[data-row="${i}"]`, tint: cell.state === 'idle' ? TINT.WHITE : tint, alpha: 0.55 });
    b.hits.push({ id: 's:' + cell.sid, kind: 'session', sid: cell.sid, x: Math.cos(am) * (B0 + 0.09), y: Math.sin(am) * (B0 + 0.09), z: 0, r: 0.08, range: [start, b.n - start] });
  });
  dividers.pop();
  b.segs(dividers, { tint: TINT.WHITE, alpha: 0.4, key: 'br-div' });

  // bundles to the projects this one touches
  const links = model.links.slice(0, 8);
  links.forEach((lk, i) => {
    const k = lk.index;
    const as = links.length === 1 ? 0 : lerp(-0.22, 0.22, i / (links.length - 1));
    const ae = mid(k);
    const strands = 3 + Math.round(clamp(lk.w, 0, 1) * 4);
    for (let s = 0; s < strands; s++) {
      const o = (s - (strands - 1) / 2) * 0.012;
      const p0 = [Math.cos(as + o * 0.6) * (R0 - 0.01), Math.sin(as + o * 0.6) * (R0 - 0.01), 0];
      const p3 = [Math.cos(ae + o) * (R0 - 0.01), Math.sin(ae + o) * (R0 - 0.01), 0];
      // far projects: the bundle sweeps through the middle; near ones: a gentle arc inside the ring
      const gapAng = Math.abs(Math.atan2(Math.sin(ae - as), Math.cos(ae - as)));
      const pull = lerp(0.88, 0.36, clamp(gapAng / Math.PI, 0, 1));
      const p1 = [p0[0] * pull + o, p0[1] * pull - o, 0], p2 = [p3[0] * pull - o, p3[1] * pull + o, 0];
      const pts = bez(p0, p1, p2, p3, 40);
      const center = s === Math.floor(strands / 2);
      b.line(pts, { tint: TINT.TEAL, alpha: center ? 0.7 : 0.26, glow: center, width: center ? 1.1 : 0.8, key: `bundle-${lk.name}-${s}`, delay: 0.1 + i * 0.06 });
      if (center) {
        b.flow(pts, { tint: TINT.TEAL, period: 2.4 + (i % 3) * 0.6, dur: 1.5, len: 0.2, phase: i * 0.4 });
        b.dots(along(pts, 0.06), TINT.TEAL, 0.55);
      }
    }
    const wrapped = Math.atan2(Math.sin(ae), Math.cos(ae));
    if (Math.abs(wrapped) < bA + 0.22) {
      // behind the bracket: name it just inside the ring instead
      b.label(Math.cos(ae) * 0.8, Math.sin(ae) * 0.8, 0, `${esc(lk.name)}<small>${esc(lk.code)}</small>`, 'lbl-link');
    } else {
      const rl = 1.4;
      b.line([[Math.cos(ae) * (R1 + 0.05), Math.sin(ae) * (R1 + 0.05), 0], [Math.cos(ae) * (rl - 0.06), Math.sin(ae) * (rl - 0.06), 0]], { tint: TINT.TEAL, alpha: 0.5, key: 'lk-' + lk.name });
      b.label(Math.cos(ae) * rl, Math.sin(ae) * rl, 0, `${esc(lk.name)}<small>${esc(lk.code)}</small>`, 'lbl-link');
    }
  });

  return b.scene({
    name: 'wheel', axis: 'z', radius: 1.3,
    camera: { yaw: 0, tilt: 0.12, dist: 4.6, x: 0.1, y: 0, z: 0, shift: model.shift ?? 0.485, lift: 0 },
    dust: { r0: 2.1, r1: 4.6, y0: -1.6, y1: 1.6, alpha: 0.14 },
  });
}

// ---------------------------------------------------------------------------------
// Work tree: the core at the top, a trunk down to the agent, branches to what it is doing,
// waiting on and touching. The rest of the fleet stands in the background as faint trees.

export function tree(model, { cap = 3600 } = {}) {
  const b = new Builder(cap);
  const top = [0, 1.02, 0], node = [0, 0.12, 0];
  b.sphere(top[0], top[1], top[2], 0.13, 320, TINT.WHITE, 0.78);
  b.line(arc(0.18, 0, TAU, 72).map(([x, y]) => [x, y + top[1], 0]), { tint: TINT.WHITE, alpha: 0.5, key: 'root-ring' });
  const ticks = [];
  for (let a = 0; a < TAU; a += TAU / 40) ticks.push([Math.cos(a) * 0.18, top[1] + Math.sin(a) * 0.18, 0], [Math.cos(a) * 0.2, top[1] + Math.sin(a) * 0.2, 0]);
  b.segs(ticks, { tint: TINT.WHITE, alpha: 0.32, key: 'root-ticks' });
  b.label(0.24, top[1] + 0.02, 0, 'VESPER CORE', 'lbl-core', { ax: '0%' });
  b.hits.push({ id: 'fleet', kind: 'fleet', x: top[0], y: top[1], z: 0, r: 0.2 });

  // trunk
  for (let k = -4; k <= 4; k++) {
    const pts = bez([k * 0.011, top[1] - 0.17, 0], [k * 0.028, 0.66, 0], [k * 0.012, 0.32, 0], [0, node[1] + 0.035, 0], 26);
    b.line(pts, { tint: TINT.WHITE, alpha: k === 0 ? 0.85 : 0.3, width: k === 0 ? 1.1 : 0.7, key: 'trunk' + k });
    if (k === 0) b.flow(pts, { tint: TINT.TEAL, period: 2.1, dur: 1.2, len: 0.25 });
    if (k % 2 === 0) b.dots(along(pts, 0.05), TINT.WHITE, 0.4);
  }
  const s = 0.026;
  b.line([[node[0] - s, node[1] - s, 0], [node[0] + s, node[1] - s, 0], [node[0] + s, node[1] + s, 0], [node[0] - s, node[1] + s, 0], [node[0] - s, node[1] - s, 0]],
    { tint: STATE_TINT[model.agent.state] ?? TINT.WHITE, alpha: 0.95, width: 1.2, glow: model.agent.state !== 'idle', key: 'node' });
  b.label(node[0] + 0.05, node[1], 0, `<b>${esc(model.agent.code)}</b>`, 'lbl-node', { ax: '0%' });

  // leaves
  const leaves = model.leaves.slice(0, 8);
  const n = leaves.length;
  leaves.forEach((leaf, i) => {
    const x = n === 1 ? 0 : lerp(-0.86, 0.86, i / (n - 1));
    const y = i % 2 === 0 ? -0.4 : -0.66;
    const tint = STATE_TINT[leaf.state] ?? TINT.WHITE;
    const pts = bez([node[0], node[1] - 0.035, 0], [0, -0.12, 0], [x * 0.78, y + 0.32, 0], [x, y + 0.03, 0], 30);
    b.line(pts, { tint: TINT.WHITE, alpha: 0.55, width: 1, key: 'br-' + leaf.key, hit: 'leaf:' + i, delay: 0.05 + i * 0.05 });
    b.flow(pts, { tint: leaf.state === 'needs' ? TINT.AMBER : TINT.TEAL, period: 3.2 + (i % 3) * 0.8, dur: 1.4, len: 0.32, phase: i * 0.45 });
    b.dots(along(pts, 0.07), TINT.WHITE, 0.3);
    const g = 0.022;
    const start = b.n;
    if (leaf.glyph === 'diamond') {
      b.line([[x, y + g, 0], [x + g, y, 0], [x, y - g, 0], [x - g, y, 0], [x, y + g, 0]], { tint, alpha: 0.95, width: 1.2, glow: leaf.state === 'needs', key: 'g-' + leaf.key, hit: 'leaf:' + i });
    } else if (leaf.glyph === 'square') {
      const q = g * 0.8;
      b.line([[x - q, y - q, 0], [x + q, y - q, 0], [x + q, y + q, 0], [x - q, y + q, 0], [x - q, y - q, 0]], { tint, alpha: 0.9, key: 'g-' + leaf.key, hit: 'leaf:' + i });
    } else {
      b.dot(x, y, 0, tint === TINT.SLATE ? TINT.WHITE : tint, 1, 1);
      b.dot(x + 0.004, y, 0, TINT.WHITE, 0.9, 1);
    }
    b.label(x, y - 0.05, 0, esc(leaf.text), 'lbl-leaf ' + (leaf.state ? 'is-' + leaf.state : ''), { ay: '0%' });
    b.hits.push({ id: 'leaf:' + i, kind: 'leaf', leaf, x, y, z: 0, r: 0.07, range: [start, b.n - start] });
    if (leaf.ref) {
      const ex = x + (x >= 0 ? 0.05 : -0.05), ey = -1.06;
      const p2 = bez([x, y - 0.11, 0], [x, y - 0.3, 0], [ex, ey + 0.22, 0], [ex, ey + 0.02, 0], 22);
      b.line(p2, { tint: TINT.TEAL, alpha: 0.6, width: 1, key: 'ref-' + leaf.key });
      b.dot(ex, ey + 0.02, 0, TINT.TEAL, 0.95, 1);
      b.label(ex, ey - 0.025, 0, `${esc(leaf.ref.name)}<small>${esc(leaf.ref.code || '')}</small>`, 'lbl-ref', { ay: '0%' });
    }
  });

  // the rest of the fleet, faint, on both sides
  const others = model.others.slice(0, 14);
  const sides = [0, 0];
  others.forEach((o, i) => {
    const side = i % 2 === 0 ? -1 : 1;
    const j = sides[side < 0 ? 0 : 1]++;
    const nx = side * (0.98 + 0.085 * j), ny = 0.24 + (j % 2) * 0.05;
    const tint = STATE_TINT[o.state] ?? TINT.SLATE;
    const live = o.state !== 'idle';
    const a = live ? 0.26 : 0.1;
    const strand = bez([0, top[1] - 0.14, 0], [side * 0.22, 0.86, 0], [side * (0.55 + 0.06 * j), 0.5, 0], [nx, ny + 0.015, 0], 24);
    b.line(strand, { tint: live ? tint : TINT.SLATE, alpha: a, width: 0.7, key: 'os-' + o.sid, hit: 'a:' + o.sid });
    const q = 0.013;
    b.line([[nx - q, ny - q, 0], [nx + q, ny - q, 0], [nx + q, ny + q, 0], [nx - q, ny + q, 0], [nx - q, ny - q, 0]], { tint: live ? tint : TINT.SLATE, alpha: live ? 0.8 : 0.45, key: 'on-' + o.sid, hit: 'a:' + o.sid });
    const cxo = side * (1.1 + 0.075 * j), cyo = -0.8 - 0.07 * (j % 3);
    const r = rand(i * 131 + 7);
    const start = b.n;
    for (let k = 0; k < 5; k++) {
      const ex = cxo + (r() - 0.5) * 0.2, ey = cyo + (r() - 0.5) * 0.12;
      b.line(bez([nx, ny - q, 0], [nx, ny - 0.3, 0], [ex, ey + 0.28, 0], [ex, ey, 0], 18), { tint: live ? tint : TINT.SLATE, alpha: live ? 0.16 : 0.07, width: 0.6, key: `of-${o.sid}-${k}` });
    }
    for (let k = 0; k < 24; k++) {
      const u = r(), v = r();
      b.dot(cxo + (u - 0.5) * 0.22 * (1 + v), cyo + (v - 0.5) * 0.15, (r() - 0.5) * 0.1, live ? tint : TINT.SLATE, live ? 0.5 : 0.22);
    }
    if (live) b.flow(strand, { tint, period: 3 + j * 0.4, dur: 1.6, len: 0.25, phase: i * 0.3 });
    b.hits.push({ id: 'a:' + o.sid, kind: 'agent', sid: o.sid, x: nx, y: ny, z: 0, r: 0.045, range: [start, b.n - start] });
    if (live) b.label(nx, ny + 0.03 + (j % 2) * 0.05, 0, esc(o.code), 'lbl-other is-' + o.state, { ay: '-100%' });
  });

  return b.scene({
    name: 'tree', axis: 'z', radius: 1.4,
    camera: { yaw: 0, tilt: 0.06, dist: 3.85, x: 0, y: 0.04, z: 0, shift: model.shift ?? 0.42, lift: 0 },
    dust: { r0: 2.2, r1: 4.6, y0: -1.8, y1: 1.8, alpha: 0.14 },
  });
}

// ---------------------------------------------------------------------------------
// Any shape: words and outlines become particles.

/** Points that spell `text`, in the XY plane, `width` world units wide. */
export function textPoints(text, { width = 2.2, font = '600 140px Jost, system-ui', step = 3, maxPoints = 2400 } = {}) {
  const c = document.createElement('canvas');
  const g = c.getContext('2d', { willReadFrequently: true });
  g.font = font;
  const w = Math.ceil(g.measureText(text).width) + 20, h = 190;
  c.width = w; c.height = h;
  g.font = font;
  g.fillStyle = '#fff';
  g.textBaseline = 'middle';
  g.fillText(text, 10, h / 2);
  return sampleMask(g.getImageData(0, 0, w, h), w, h, width, step, maxPoints);
}

/** Points that fill an SVG path (d attribute), scaled to `width` world units. */
export function pathPoints(d, { width = 1.6, viewBox = [0, 0, 24, 24], step = 2.2, maxPoints = 2400, res = 280 } = {}) {
  const [vx, vy, vw, vh] = viewBox;
  const s = res / Math.max(vw, vh);
  const c = document.createElement('canvas');
  c.width = Math.ceil(vw * s); c.height = Math.ceil(vh * s);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.setTransform(s, 0, 0, s, -vx * s, -vy * s);
  g.lineWidth = 1.6;
  g.strokeStyle = '#fff';
  g.fillStyle = '#fff';
  const path = new Path2D(d);
  g.fill(path);
  g.stroke(path);
  return sampleMask(g.getImageData(0, 0, c.width, c.height), c.width, c.height, width, step, maxPoints);
}

function sampleMask(img, w, h, width, step, maxPoints) {
  const pts = [];
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      if (img.data[(y * w + x) * 4 + 3] > 120) pts.push([x, y]);
    }
  }
  const keep = pts.length > maxPoints ? maxPoints / pts.length : 1;
  const sc = width / w;
  const out = [];
  let acc = 0;
  for (const [x, y] of pts) {
    acc += keep;
    if (acc < 1) continue;
    acc -= 1;
    out.push([(x - w / 2) * sc, -(y - h / 2) * sc, 0]);
  }
  return out;
}

/** A scene made of any points: a word, an icon, a shape. */
export function form(points, { tint = TINT.WHITE, alpha = 0.8, label = '', cap = 3600, shift = 0.56 } = {}) {
  const b = new Builder(cap);
  for (const p of points) b.dot(p[0], p[1], p[2], tint, alpha * (0.7 + 0.3 * Math.random()));
  if (label) b.label(0, -0.5, 0, esc(label), 'lbl-core');
  return b.scene({ name: 'form', axis: 'z', radius: 1.2, camera: { yaw: 0, tilt: 0.05, dist: 3.6, x: 0, y: 0, z: 0, shift, lift: 0 } });
}
