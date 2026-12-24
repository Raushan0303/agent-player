// Vesper Core engine: a few thousand particles of light that pour from one shape into the next.
// Our own 3D math and physics; drawing goes through WebGL2 (gl.js, three.js) on the GPU, or plain
// Canvas 2D where WebGL2 is missing. Every view is a "scene" (see shapes.js): target points for
// the particles, wire lines that draw themselves in, flows of light along paths, labels and
// callouts pinned to points in space, and hit regions for the pointer.

import { GLView, webgl2 } from './gl.js';

export const TINT = Object.freeze({ SLATE: 0, WHITE: 1, TEAL: 2, AMBER: 3, DIM: 4, ROSE: 5 });
export const RGB = [
  [148, 163, 184], // slate: structure at rest
  [244, 241, 234], // warm white: what matters now
  [45, 212, 191], // teal: live signal
  [245, 158, 11], // amber: waiting on you
  [71, 85, 105], // dim: dust and distance
  [251, 113, 133], // rose: failing
];
const AQ = 12; // alpha steps; particles are drawn in batches per colour and step
const STYLES = RGB.map(([r, g, b]) => Array.from({ length: AQ + 1 }, (_, i) => `rgba(${r},${g},${b},${(i / AQ).toFixed(3)})`));
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const fract = (v) => v - Math.floor(v);
const CAM_KEYS = ['yaw', 'tilt', 'dist', 'x', 'y', 'z', 'shift', 'lift', 'fit'];
// The camera's height over the scene, in radians above the horizon: never below the floor.
const TILT_MIN = 0.12, TILT_MAX = 1.5;
// Callout leader styles: [tint, alpha, Canvas 2D style].
const LEAD_AMBER = [TINT.AMBER, 0.75, 'rgba(245,158,11,0.75)'];
const LEAD_WHITE = [TINT.WHITE, 0.62, 'rgba(244,241,234,0.62)'];
// Drawing resolution per quality step, as a share of the display's (see Engine._quality).
const QUALITY = [1, 0.75, 0.5];

export function prepPath(pts) {
  const n = pts.length / 3;
  const cum = new Float32Array(Math.max(1, n));
  for (let i = 1; i < n; i++) {
    cum[i] = cum[i - 1] + Math.hypot(pts[3 * i] - pts[3 * i - 3], pts[3 * i + 1] - pts[3 * i - 2], pts[3 * i + 2] - pts[3 * i - 1]);
  }
  return { cum, total: Math.max(1e-6, cum[n - 1] || 0) };
}

/** The convex hull of screen points, counter-clockwise (Andrew's monotone chain). */
function hull2d(pts) {
  if (pts.length < 3) return pts.slice();
  const P = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of P) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = P.length - 1; i >= 0; i--) { const q = P[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
/** Whether (x, y) lies inside a convex hull from hull2d. */
function inHull(h, x, y) {
  if (h.length < 3) return false;
  for (let i = 0; i < h.length; i++) {
    const a = h[i], b = h[(i + 1) % h.length];
    if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < 0) return false;
  }
  return true;
}

export class Engine {
  constructor(canvas, layer, { count = 3600 } = {}) {
    this.canvas = canvas;
    this.layer = layer;
    const N = (this.N = count);
    const f = () => new Float32Array(N);
    Object.assign(this, { px: f(), py: f(), pz: f(), vx: f(), vy: f(), vz: f(), tx: f(), ty: f(), tz: f() });
    Object.assign(this, { k: f(), at: f(), al: f(), ta: f(), seed: f(), seed2: f() });
    this.tint = new Uint8Array(N);
    this.big = new Uint8Array(N);
    this.hl = new Uint8Array(N);
    // per-frame scratch
    Object.assign(this, { sx0: f(), sy0: f(), sx1: f(), sy1: f() });
    this.bucket = new Uint16Array(N);
    this.order = new Uint32Array(N);
    this.counts = new Uint32Array(RGB.length * (AQ + 1) * 2 + 1);
    for (let i = 0; i < N; i++) {
      this.seed[i] = Math.random();
      this.seed2[i] = Math.random();
      const r = 6 + 4 * Math.random(), th = Math.random() * Math.PI * 2, ph = Math.acos(2 * Math.random() - 1);
      this.px[i] = this.tx[i] = r * Math.sin(ph) * Math.cos(th);
      this.py[i] = this.ty[i] = r * Math.cos(ph);
      this.pz[i] = this.tz[i] = r * Math.sin(ph) * Math.sin(th);
      this.tint[i] = TINT.DIM;
    }
    // fit: the scene's size on screen, below 1 while a panel takes part of the screen
    this.cam = { yaw: -0.6, tilt: 0.95, dist: 4.6, x: 0, y: 0, z: 0, shift: 0.56, lift: 0, fit: 1 };
    this.camT = { ...this.cam };
    this.camV = Object.fromEntries(CAM_KEYS.map((key) => [key, 0]));
    this.camW = 3.2;
    this.user = { yaw: 0, tilt: 0, zoom: 1, vyaw: 0, vtilt: 0 };
    this.par = { x: 0, y: 0, tx: 0, ty: 0 };
    this.spin = 0;
    this.spinV = 0;
    this.drift = 0;
    this.parallax = 1;
    this.lines = [];
    this.fading = [];
    this.flows = [];
    this.pulses = [];
    this.waves = [];
    this.labels = [];
    this.callouts = [];
    this.leaders = [];
    this.hits = [];
    this.selected = new Set();
    this.scene = null;
    this.t = 0;
    this.t0 = 0;
    this.swirl = 0;
    this.swirlT = 0;
    this.axis = 'y';
    this.hover = null;
    this.mouse = { x: -1, y: -1, moved: false, down: null };
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.fps = 60;
    this.paused = false;
    this.onHover = () => {};
    this.onPick = () => {};
    this.onTelemetry = () => {};
    this.onFrame = null;
    this._lastTel = 0;
    this._hlDirty = false;
    // quality: 0 draws at the display's resolution; 1 and 2 at three quarters and half of it, while
    // the Mac is too busy to take full frames in time (see _quality)
    this.quality = 0;
    this._qWait = 8;
    this._qUpAt = -Infinity;
    this._qHold = 0;
    this._qFrom = 0;
    this._qSum = 0;
    this._qN = 12;
    this._calmUntil = 0;
    this._initRenderer();
    this._bind();
    this.resize();
    this._last = this._rafLast = this._drawnAt = performance.now();
    // frame pacing: see _pace()
    this._period = 1000 / 60;
    this._gaps = new Float32Array(60);
    this._gapsSorted = new Float32Array(60);
    this._gapN = 0;
    this._win = 0;
    this._miss = 0;
    // the share of display frames missed in each of the last eight windows (two seconds at 120 Hz)
    this._recent = new Float32Array(8);
    this._recentN = 0;
    this._lock60 = false;
    this._lockedAt = 0;
    this._probeMs = 4000;
    this._unlockedAt = -Infinity;
    // the frame-rate readout: times of the frames drawn in the last second (see _count())
    this._ft = new Float64Array(512);
    this._ftHead = 0;
    this._ftTail = 0;
    this._loop = this._loop.bind(this);
    this._flow2d = this._flow2d.bind(this);
    this._poly2d = this._poly2d.bind(this);
    this._ring2d = this._ring2d.bind(this);
    this._raf = requestAnimationFrame(this._loop);
  }

  /** WebGL2 when the browser has it, else Canvas 2D. */
  _initRenderer() {
    this.gl = null;
    this.ctx = null;
    this.drawCanvas = this.canvas;
    const context = webgl2(this.canvas);
    if (context) {
      try {
        this.gl = new GLView(this.canvas, context, { count: this.N, rgb: RGB });
        this.canvas.addEventListener('webglcontextlost', () => this._contextLost());
        // the first frames after the context returns rebuild shaders and buffers: not judged
        this.canvas.addEventListener('webglcontextrestored', () => this._calm(1500));
        return;
      } catch (err) {
        console.warn('Vesper Core: WebGL is not usable here, drawing with Canvas 2D.', err);
        this._canvas2d();
        return;
      }
    }
    this.ctx = this.drawCanvas.getContext('2d');
  }

  /** Canvas 2D once the stage canvas holds a WebGL context: draw on a plain canvas just under it,
   *  and keep the stage on top for the pointer. */
  _canvas2d() {
    const c = document.createElement('canvas');
    c.setAttribute('aria-hidden', 'true');
    c.style.cssText = 'position:fixed;inset:0;display:block;pointer-events:none';
    this.canvas.before(c);
    this.drawCanvas = c;
    this.ctx = c.getContext('2d');
  }

  /** The GPU dropped the WebGL context. three.js asks for it back and rebuilds its buffers when it
   *  returns; if it has not returned in a few seconds, draw with Canvas 2D from then on. */
  _contextLost() {
    this._calm(4000);
    clearTimeout(this._lostTimer);
    this._lostTimer = setTimeout(() => {
      if (!this.gl || !this.gl.gl.isContextLost()) return;
      console.warn('Vesper Core: the WebGL context did not come back, drawing with Canvas 2D.');
      this.gl.dispose();
      this.gl = null;
      this._canvas2d();
      this.resize();
    }, 3000);
  }

  // ---- layout -------------------------------------------------------------------
  resize() {
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.W = window.innerWidth;
    this.H = window.innerHeight;
    this._size();
    this.canvas.style.width = this.W + 'px';
    this.canvas.style.height = this.H + 'px';
    for (const c of this.callouts) c.rect = null;
    this._calm(600);
  }

  /** The drawing buffer: the display's pixels, or fewer while the Mac is too busy (see _quality). */
  _size() {
    const W = this.W, H = this.H;
    const d = (this.ddpr = this._density(this.quality));
    if (this.gl) this.gl.resize(W, H, d);
    else {
      this.drawCanvas.width = Math.round(W * d);
      this.drawCanvas.height = Math.round(H * d);
      this.drawCanvas.style.width = W + 'px';
      this.drawCanvas.style.height = H + 'px';
    }
  }

  /** Drawing-buffer pixels per CSS pixel at quality q: never under one. */
  _density(q) {
    return Math.max(Math.min(1, this.dpr), this.dpr * QUALITY[q]);
  }

  /** Whether a lower quality would still draw fewer pixels (on a 1x display none does). */
  _canLower() {
    return this.quality < QUALITY.length - 1 && this._density(this.quality + 1) < this.ddpr;
  }

  // ---- scenes -------------------------------------------------------------------
  /** mode: 'launch' (light rains in), 'morph' (pour from the last shape), 'quiet' (live update). */
  show(scene, { mode = 'morph' } = {}) {
    const t = this.t;
    const quiet = mode === 'quiet';
    const launch = mode === 'launch';
    const reduced = this.reduced;
    this.scene = scene;
    this._calm(quiet ? 300 : 800);
    this.t0 = t;
    const lineDelay = quiet ? 0 : launch ? 1.25 : 0.7;
    const previous = this.lines;
    if (quiet) {
      // A live update redraws the same shape: a line that already stood stays drawn.
      const drawn = new Set(previous.filter((L) => L.key && t >= L.start + L.dur).map((L) => L.key));
      const kept = new Set(scene.lines.map((L) => L.key).filter((key) => key && drawn.has(key)));
      this.lines = scene.lines.map((L, i) => this._prepLine(L, i, kept.has(L.key) ? -10 : 0.1, t));
      this.fading = this.fading.concat(previous.filter((L) => !kept.has(L.key)).map((L) => ({ ...L, fadeFrom: t })));
    } else {
      this.lines = scene.lines.map((L, i) => this._prepLine(L, i, lineDelay, t));
      this.fading = this.fading.concat(previous.map((L) => ({ ...L, fadeFrom: t })));
    }
    // Solid faces: one that already stood stays; a new one fades in with its object's lines.
    const had = new Map((this.fills || []).filter((F) => F.key).map((F) => [F.key, F.start]));
    this.fills = (scene.fills || []).map((F) => ({ ...F,
      start: quiet && F.key && had.has(F.key) ? had.get(F.key) : t + (quiet ? 0.05 : lineDelay) + (F.delay ?? 0) }));
    this.objects = scene.objects && Object.keys(scene.objects).length ? scene.objects : null;
    this.mouse.moved = true;
    // A live update keeps the flows' rhythm and the leaders already drawn.
    this.flows = (scene.flows || []).map((F) => ({ ...F, ...prepPath(F.pts), start: quiet ? 0 : t + lineDelay + 0.4 }));
    this.hits = scene.hits || [];
    const hovered = this.hover?.id;
    this.hover = null;
    this.hl.fill(0);
    if (quiet && hovered) this.mouse.moved = true;
    this._setLabels(scene.labels || [], quiet ? 0 : lineDelay + 0.2, quiet);
    this._setCallouts(scene.callouts || [], quiet ? 0 : lineDelay + 0.5, quiet);
    this.leaders = (scene.leaders || []).map((L, i) => ({ ...L, start: quiet ? t - 10 : t + lineDelay + 0.35 + i * 0.05 }));

    const N = this.N;
    const n = Math.min(scene.count, N);
    const cx = scene.camera.x || 0, cy = scene.camera.y || 0, cz = scene.camera.z || 0;
    const R = scene.radius || 1.6;
    const dust = scene.dust || {};
    const d0 = dust.r0 ?? 2.6, d1 = dust.r1 ?? 5, dy0 = dust.y0 ?? -1.6, dy1 = dust.y1 ?? 2.2, da = dust.alpha ?? 0.16;
    for (let i = 0; i < N; i++) {
      const s = this.seed[i], s2 = this.seed2[i];
      if (i < n) {
        this.tx[i] = scene.points[3 * i];
        this.ty[i] = scene.points[3 * i + 1];
        this.tz[i] = scene.points[3 * i + 2];
        this.tint[i] = scene.tints[i];
        this.ta[i] = scene.alphas[i];
        this.big[i] = scene.sizes ? scene.sizes[i] : 0;
      } else {
        // Dust: a slow shell of faint points that gives the space depth.
        const th = s * Math.PI * 2 * 7.13, r = d0 + (d1 - d0) * fract(s2 * 3.7);
        this.tx[i] = cx + Math.cos(th) * r;
        this.tz[i] = cz + Math.sin(th) * r;
        this.ty[i] = cy + dy0 + (dy1 - dy0) * fract(s2 * 13.1 + s);
        this.tint[i] = TINT.DIM;
        this.ta[i] = da * (0.35 + 0.65 * fract(s * 31.7));
        this.big[i] = 0;
      }
      if (reduced) {
        if (!quiet) {
          this.px[i] = this.tx[i]; this.py[i] = this.ty[i]; this.pz[i] = this.tz[i];
          this.vx[i] = this.vy[i] = this.vz[i] = 0;
          this.al[i] = 0;
        }
        this.at[i] = t;
        this.k[i] = 40;
        continue;
      }
      const dist = Math.hypot(this.tx[i] - cx, this.ty[i] - cy, this.tz[i] - cz) / R;
      this.at[i] = t + (quiet ? 0 : (launch ? 0.2 : 0.03) + (launch ? 1.05 : 0.5) * (0.55 * clamp(dist, 0, 1.4) + 0.45 * s));
      this.k[i] = quiet ? 16 + 10 * s2 : 6.5 + 9 * s2;
      if (launch) {
        // Light bursts out across the whole view as streaks, then gathers into the shape.
        const th = Math.PI * 2 * fract(s * 5.3 + s2), ph = Math.acos(2 * fract(s2 * 7.7 + s * 0.3) - 1);
        const r = 0.6 + 2.6 * Math.sqrt(fract(s * 11.3));
        this.px[i] = cx + r * Math.sin(ph) * Math.cos(th);
        this.py[i] = cy + r * Math.cos(ph) * 0.8;
        this.pz[i] = cz + r * Math.sin(ph) * Math.sin(th);
        const dth = Math.PI * 2 * fract(s2 * 19.7), dph = Math.acos(2 * fract(s * 23.1) - 1);
        const sp = 2.6 + 3.4 * fract(s2 * 5.9);
        this.vx[i] = Math.sin(dph) * Math.cos(dth) * sp;
        this.vy[i] = Math.cos(dph) * sp;
        this.vz[i] = Math.sin(dph) * Math.sin(dth) * sp;
        this.al[i] = 0.35 + 0.4 * s2;
      }
    }
    if (!quiet && !reduced) {
      this.axis = scene.axis || 'y';
      this.swirl = launch ? 3.4 : 2.6;
      this.swirlT = t;
      const dir = Math.random() < 0.5 ? -1 : 1;
      this.spin = (launch ? 1.5 : 0.9) * dir;
      this.spinV = 0;
      this.wave(cx, cy, cz, { kick: launch ? 1.4 : 1.1, speed: 3.2, width: 0.35, delay: launch ? 0.9 : 0.05 });
      if (launch) this.wave(cx, cy, cz, { kick: 0.8, speed: 2.4, width: 0.5, delay: 1.6 });
    }
    Object.assign(this.camT, { shift: 0.56, lift: 0, x: 0, y: 0, z: 0, fit: 1 }, scene.camera);
    this.camW = quiet ? 2.4 : 3.1;
    this.drift = scene.drift || 0;
    this.parallax = scene.parallax ?? 1;
    this.user.vyaw = this.user.vtilt = 0;
    this._userReset = !quiet;
    // WebGL builds the scene's line buffers on the next frame, once, together with any change of
    // selection made in the same task (a view switch selects right after it shows).
    if (this.gl) this.gl.setScene(this);
  }

  _prepLine(L, i, base, t) {
    const { cum, total } = L.segs ? { cum: null, total: L.pts.length / 6 } : prepPath(L.pts);
    const dur = L.dur ?? (L.segs ? 0.7 : clamp(0.35 + total * 0.32, 0.35, 1.3));
    return { width: 1, alpha: 0.5, tint: TINT.SLATE, ...L, cum, total, dur, start: t + base + (L.delay ?? i * 0.004) };
  }

  /** A one-off pulse of light along a path. */
  pulse(pts, { tint = TINT.TEAL, dur = 1.1, len = 0.18, delay = 0, width = 1.6 } = {}) {
    if (!pts || pts.length < 6) return;
    this.pulses.push({ pts, ...prepPath(pts), start: this.t + delay, dur, len, tint, width });
  }

  /** A shockwave: particles near the moving front get pushed outward. */
  wave(x, y, z, { kick = 1, speed = 3, width = 0.35, delay = 0, max = 5 } = {}) {
    if (this.reduced) return;
    this.waves.push({ x, y, z, kick, speed, width, start: this.t + delay, max });
  }

  select(ids) {
    const next = new Set(ids || []);
    if (next.size === this.selected.size && [...next].every((id) => this.selected.has(id))) return;
    this.selected = next;
    this._hlDirty = true;
  }

  // ---- labels -------------------------------------------------------------------
  /** Labels pinned in space. A live update reuses the ones that didn't change, so nothing flickers;
   *  a label with a slot (a block's name) keeps its element and its place while its words change. */
  _setLabels(list, delay, quiet = false) {
    const spare = new Map(), slots = new Map();
    for (const old of this.labels) {
      if (quiet && old.slot && !slots.has(old.slot)) { slots.set(old.slot, old); continue; }
      const key = old.cls + '|' + old.html;
      if (quiet && !spare.has(key)) spare.set(key, old);
      else this._drop(old.el);
    }
    this.labels = list.map((L, i) => {
      const cls = L.cls || '', key = cls + '|' + L.html;
      let kept = L.slot ? slots.get(L.slot) : null;
      if (kept) slots.delete(L.slot);
      else if ((kept = spare.get(key))) spare.delete(key);
      if (kept) {
        const same = kept.html === L.html && kept.cls === cls;
        if (!same) {
          // New words in the same place: no fade, no hop. The size is measured again next frame.
          if (kept.cls !== cls) {
            kept.el.className = 'lbl ' + cls + (kept.shown ? ' on' : '') + (kept.mode === 1 ? ' is-cmp' : kept.mode === 2 ? ' is-dc' : '');
          }
          kept.el.innerHTML = L.html;
        }
        return { ...L, cls, el: kept.el, start: kept.start, shown: kept.shown, x0: kept.x0, y0: kept.y0, r0: kept.r0,
                 lift: kept.lift, s0: kept.s0, w: same ? kept.w : 0, h: same ? kept.h : 0, cw: same ? kept.cw : 0, ch: same ? kept.ch : 0,
                 mode: kept.mode, off: kept.off, ddy: kept.ddy };
      }
      const el = document.createElement('div');
      el.className = 'lbl ' + cls;
      el.innerHTML = L.html;
      if (L.id) el.dataset.id = L.id;
      this.layer.appendChild(el);
      return { ...L, cls, el, start: this.t + delay + (quiet ? 0 : L.delay ?? i * 0.025), shown: false, x0: NaN, y0: NaN };
    });
    for (const old of spare.values()) this._drop(old.el);
    for (const old of slots.values()) this._drop(old.el);
  }

  /** Ease the camera to new settings (shift, fit, ...) without a new scene. */
  aim(cam) {
    Object.assign(this.camT, cam);
  }

  _drop(el) {
    el.classList.remove('on');
    el.classList.add('off');
    setTimeout(() => el.remove(), 450);
  }

  _setCallouts(list, delay, quiet = false) {
    // A callout with a slot (one agent's question) keeps its card while its words change.
    const keyOf = (C) => C.slot || C.corner + '|' + C.big + '|' + C.small;
    const spare = new Map();
    for (const old of this.callouts) {
      const key = keyOf(old);
      if (quiet && !spare.has(key)) spare.set(key, old);
      else { old.el.classList.remove('on'); setTimeout(() => old.el.remove(), 450); }
    }
    this.callouts = list.map((C, i) => {
      const kept = spare.get(keyOf(C));
      if (kept) {
        spare.delete(keyOf(C));
        const [big, small] = kept.el.children;
        const moved = kept.corner !== C.corner || (kept.at || []).join() !== (C.at || []).join();
        if (kept.big !== C.big && big) big.innerHTML = C.big;
        if (kept.small !== C.small && small) small.innerHTML = C.small;
        if (kept.cls !== C.cls) kept.el.className = `callout callout--${C.corner} ${C.cls || ''}${kept.shown ? ' on' : ''}`;
        const fresh = moved || kept.big !== C.big || kept.small !== C.small;
        return { ...C, el: kept.el, start: kept.start, shown: kept.shown, rect: fresh ? null : kept.rect, _w: kept._w, _h: kept._h };
      }
      const el = document.createElement('div');
      el.className = `callout callout--${C.corner} ${C.cls || ''}`;
      el.innerHTML = `<b>${C.big}</b><span>${C.small}</span>`;
      this.layer.appendChild(el);
      return { ...C, el, start: this.t + delay + i * 0.18, shown: false, rect: null };
    });
    for (const old of spare.values()) { old.el.classList.remove('on'); setTimeout(() => old.el.remove(), 450); }
  }

  // ---- input --------------------------------------------------------------------
  _bind() {
    const c = this.canvas;
    window.addEventListener('resize', () => this.resize());
    document.addEventListener('visibilitychange', () => {
      this.paused = document.hidden;
      if (!this.paused && !this.resting) {
        this._last = this._rafLast = this._drawnAt = performance.now();
        this._ftTail = this._ftHead;
        this._calm(600);
        cancelAnimationFrame(this._raf);
        this._raf = requestAnimationFrame(this._loop);
      }
    });
    c.addEventListener('pointermove', (e) => {
      this.mouse.x = e.clientX;
      this.mouse.y = e.clientY;
      this.mouse.moved = true;
      this.par.tx = clamp((e.clientX / this.W) * 2 - 1, -1, 1);
      this.par.ty = clamp((e.clientY / this.H) * 2 - 1, -1, 1);
      const d = this.mouse.down;
      if (d) {
        const dx = e.clientX - d.x, dy = e.clientY - d.y;
        if (Math.abs(dx) + Math.abs(dy) > 4) d.dragged = true;
        if (d.dragged) {
          this.user.yaw += (e.clientX - d.lx) * 0.0055;
          this.user.tilt = this._tiltOff(this.user.tilt + (e.clientY - d.ly) * 0.0042);
          this.user.vyaw = (e.clientX - d.lx) * 0.33;
          this.user.vtilt = (e.clientY - d.ly) * 0.25;
          this._userReset = false;
        }
        d.lx = e.clientX;
        d.ly = e.clientY;
      }
    });
    c.addEventListener('pointerleave', () => {
      this.mouse.x = this.mouse.y = -1;
      this.mouse.moved = true;
      this.par.tx = this.par.ty = 0;
    });
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      this.mouse.down = { x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, dragged: false };
      this.user.vyaw = this.user.vtilt = 0;
    });
    c.addEventListener('pointerup', (e) => {
      const d = this.mouse.down;
      this.mouse.down = null;
      if (d && !d.dragged) this.onPick(this.hover, e);
    });
    // Label sizes measured before the fonts arrived are measured again.
    document.fonts?.ready?.then(() => { for (const L of this.labels) L.w = 0; });
    c.addEventListener('dblclick', () => {
      this._userReset = true;
    });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.user.zoom = clamp(this.user.zoom * Math.exp(e.deltaY * 0.0011), 0.55, 1.7);
    }, { passive: false });
  }

  /** The user's tilt on top of the scene's: from a low look across the board to straight down. */
  _tiltOff(v) {
    const base = this.camT.tilt ?? this.cam.tilt;
    return clamp(v, TILT_MIN + 0.04 - base, TILT_MAX - base);
  }

  // ---- frame --------------------------------------------------------------------
  /** A page with no stage in sight (the Projects page): stop drawing until a view needs it again. */
  rest(on) {
    on = !!on;
    if (this.resting === on) return;
    this.resting = on;
    if (!on && !this.paused) {
      this._last = this._rafLast = this._drawnAt = performance.now();
      this._ftTail = this._ftHead;
      this._calm(600);
      cancelAnimationFrame(this._raf);
      this._raf = requestAnimationFrame(this._loop);
    }
  }

  _loop(now) {
    if (this.paused || this.resting) return;
    this._raf = requestAnimationFrame(this._loop);
    if (!this._pace(now)) return;
    const dt = clamp((now - this._last) / 1000, 0.001, 0.05);
    this._last = now;
    this.fps = this._count(now);
    this.t += dt;
    this._camera(dt);
    if (this.scene?.animate) this.scene.animate(this.t, this);
    // Physics in steps of at most ~1/120 s; a frame a hair late at 120 Hz still takes one step.
    // With WebGL, draw first and step while the GPU process takes the frame (WebKit waits for it
    // before it shows the frame); the particles drawn are then one step old, which does not show.
    const steps = Math.max(1, Math.ceil(dt * 120 - 0.2));
    if (!this.gl) for (let s = 0; s < steps; s++) this._step(dt / steps);
    this._render();
    if (this.gl) for (let s = 0; s < steps; s++) this._step(dt / steps);
    if (this.onFrame) this.onFrame(this.t);
    if (now - this._lastTel > 250) {
      this._lastTel = now;
      // quality: 0 full resolution, 1 three quarters, 2 half; halfRate: drawing every other frame
      this.onTelemetry({ yaw: (this.B.yaw * 180) / Math.PI, tilt: (this.B.tilt * 180) / Math.PI, particles: this.N, fps: this.fps,
                         quality: this.quality, halfRate: this._lock60 });
    }
  }

  /** Frames drawn per second, over the last second: what the F readout shows. */
  _count(now) {
    const ft = this._ft, n = ft.length;
    ft[this._ftHead++ % n] = now;
    if (this._ftHead - this._ftTail > n) this._ftTail = this._ftHead - n;
    while (this._ftHead - this._ftTail > 2 && ft[this._ftTail % n] <= now - 1000) this._ftTail++;
    const frames = this._ftHead - this._ftTail - 1, span = now - ft[this._ftTail % n];
    return frames > 0 && span > 0 ? (frames * 1000) / span : this.fps;
  }

  /** Frame pacing: draw on every display frame. A frame that comes late (the Mac is busy) is just
   *  one frame shown a little longer, and the next one catches up in time. Frames that keep missing
   *  lower the drawing resolution first (see _quality). Only on a fast display, and only when even
   *  the lowest resolution misses more than two frames in five over two seconds, does it draw on
   *  every other display frame (a steady half rate then looks smoother than a ragged one); it tries
   *  the full rate again a few seconds later. */
  _pace(now) {
    const gap = now - this._rafLast;
    this._rafLast = now;
    const gaps = this._gaps;
    gaps[this._gapN++ % gaps.length] = gap;
    if (this._gapN % gaps.length === 0) {
      // The display's frame period. Callback times jitter by a millisecond or two and WebKit rounds
      // them to whole milliseconds, so a low percentile alone reads short (7 ms on a 120 Hz display,
      // which then counts ordinary 11-12 ms gaps as missed frames). Missed frames only make gaps
      // longer: the mean of the gaps under 1.5 times that low percentile is the period.
      const s = this._gapsSorted;
      s.set(gaps);
      s.sort();
      const low = s[Math.floor(s.length * 0.2)];
      let sum = 0, k = 0;
      for (let i = 0; i < s.length && s[i] < 1.5 * low; i++) { sum += s[i]; k++; }
      const p = k ? sum / k : low;
      if (p > 3 && p < 40) this._period = p;
    }
    const P = this._period;
    if (this._lock60) {
      if (P >= 12 || now - this._lockedAt > this._probeMs) {
        this._lock60 = false;
        this._unlockedAt = now;
        this._win = this._miss = this._recentN = 0;
      } else if (now - this._drawnAt < 1.5 * P) return false;
    }
    this._judge(now, P);
    this._drawnAt = now;
    return true;
  }

  /** Counts the display frames missed since the last drawn frame, and every 30 display frames
   *  judges the share missed (see _pace). A single long stall counts as a few frames, not dozens. */
  _judge(now, P) {
    const frames = Math.min(6, Math.max(1, Math.round((now - this._drawnAt) / P)));
    this._win += frames;
    this._miss += Math.max(0, frames - (this._lock60 ? 2 : 1));
    if (this._win < 30) return;
    const missed = this._miss / this._win;
    this._win = this._miss = 0;
    // the frames right after a scene change or a resize carry one-off work: not judged
    if (this._lock60 || now < this._calmUntil) return;
    const R = this._recent;
    R[this._recentN++ % R.length] = missed;
    if (this._quality(now)) return; // a new resolution starts the record afresh
    // half rate: a fast display, the lowest resolution (or one that did not help), two bad seconds
    if (P >= 12 || this._recentN < R.length || (this._canLower() && now >= this._qHold)) return;
    if (this._missed(R.length) <= 0.4) return;
    // a quick relapse after a try at the full rate waits longer before the next try
    this._probeMs = now - this._unlockedAt < 3000 ? Math.min(30000, this._probeMs * 2) : 4000;
    this._lock60 = true;
    this._lockedAt = now;
    this._recentN = 0;
  }

  /** The mean share of display frames missed over the last k windows (see _judge). */
  _missed(k) {
    const R = this._recent, n = Math.min(k, this._recentN, R.length);
    let sum = 0;
    for (let i = 1; i <= n; i++) sum += R[(this._recentN - i) % R.length];
    return n ? sum / n : 0;
  }

  /** Drawing resolution. When another app keeps the GPU busy (a video render, say), what a WebGL
   *  frame costs grows with the canvas size, and a smaller drawing buffer is what keeps the frames
   *  coming. A second of steady misses (more than one display frame in twelve, spread over at least
   *  three of its four windows: one stall is not enough) steps the resolution down; two clean
   *  seconds (fewer than one frame in thirty missed) step it back up, and a relapse within ten
   *  seconds of a step up doubles that wait (up to 30 s). A step down that did not cut the misses
   *  (the GPU was not what was short) is undone, and none is tried again for 30 s. Returns whether
   *  the resolution changed. */
  _quality(now) {
    const R = this._recent, n = this._recentN;
    if (this._qN < 12) {
      // the last step down, judged over its first twelve windows
      this._qSum += R[(n - 1) % R.length];
      if (++this._qN === 12 && this._qSum / 12 > 0.7 * this._qFrom) {
        this._qHold = now + 30000;
        return this._setQuality(this.quality - 1);
      }
    }
    if (n >= 4 && this._canLower() && now >= this._qHold) {
      let spread = 0;
      for (let i = 1; i <= 4; i++) if (R[(n - i) % R.length] > 0.04) spread++;
      const m = this._missed(4);
      if (m > 0.08 && spread >= 3) {
        if (now - this._qUpAt < 10000) this._qWait = Math.min(120, this._qWait * 2);
        this._qFrom = m;
        this._qSum = this._qN = 0;
        return this._setQuality(this.quality + 1);
      }
    }
    if (this.quality > 0 && n >= Math.max(8, this._qWait) && this._missed(8) < 0.03) {
      this._qUpAt = now;
      this._qN = 12;
      return this._setQuality(this.quality - 1);
    }
    if (this.quality === 0 && n >= 240) this._qWait = 8; // a calm minute forgets
    return false;
  }

  _setQuality(q) {
    this.quality = q;
    this._recentN = 0;
    this._calm(500);
    this._size();
    return true;
  }

  /** Frames in the next `ms` carry one-off work (a new scene, a resize, a new drawing buffer, a
   *  context coming back): pacing does not judge them. */
  _calm(ms) {
    this._calmUntil = Math.max(this._calmUntil, performance.now() + ms);
  }

  _camera(dt) {
    const w = this.camW;
    let moving = false;
    for (const key of CAM_KEYS) {
      const v = this.camV[key] + ((this.camT[key] - this.cam[key]) * w * w - 2 * w * this.camV[key]) * dt;
      this.camV[key] = v;
      this.cam[key] += v * dt;
      if (Math.abs(v) > 1e-4) moving = true;
    }
    // while the camera eases, what is under a still pointer changes: hover is checked every frame
    this._camMoving = moving;
    // The shape turns into place as it forms.
    const sw = 2.1;
    this.spinV += (-this.spin * sw * sw - 2 * sw * this.spinV) * dt;
    this.spin += this.spinV * dt;
    const u = this.user;
    if (!this.mouse.down) {
      u.yaw += u.vyaw * dt;
      u.tilt = this._tiltOff(u.tilt + u.vtilt * dt);
      u.vyaw *= Math.exp(-dt * 3.5);
      u.vtilt *= Math.exp(-dt * 3.5);
      if (this._userReset) {
        u.yaw *= Math.exp(-dt * 2.2);
        u.tilt *= Math.exp(-dt * 2.2);
        u.zoom += (1 - u.zoom) * (1 - Math.exp(-dt * 2.2));
      }
    }
    const p = this.par;
    p.x += (p.tx - p.x) * (1 - Math.exp(-dt * 2.5));
    p.y += (p.ty - p.y) * (1 - Math.exp(-dt * 2.5));
  }

  _step(dt) {
    const N = this.N, t = this.t;
    const { px, py, pz, vx, vy, vz, tx, ty, tz, k, at } = this;
    let sw = 0;
    if (this.swirl) {
      sw = this.swirl * Math.exp(-(t - this.swirlT) / 0.8);
      if (sw < 0.02) this.swirl = sw = 0;
    }
    const cx = this.camT.x, cy = this.camT.y, cz = this.camT.z;
    const yAxis = this.axis === 'y';
    const waves = this.waves;
    for (let w = waves.length - 1; w >= 0; w--) {
      const W = waves[w];
      W.r = (t - W.start) * W.speed;
      if (W.r > W.max) waves.splice(w, 1);
    }
    const nw = waves.length;
    for (let i = 0; i < N; i++) {
      let x = px[i], y = py[i], z = pz[i], ux = vx[i], uy = vy[i], uz = vz[i];
      const since = t - at[i];
      if (since > 0) {
        const ramp = since < 0.55 ? (since / 0.55) ** 2 : 1;
        const kk = k[i] * ramp;
        const c = 2 * Math.sqrt(kk) * 0.8 + 0.2;
        ux += ((tx[i] - x) * kk - ux * c) * dt;
        uy += ((ty[i] - y) * kk - uy * c) * dt;
        uz += ((tz[i] - z) * kk - uz * c) * dt;
      } else {
        const d = 1 - 0.35 * dt;
        ux *= d; uy *= d; uz *= d;
      }
      if (sw) {
        const f = since > 0 ? 0.55 : 1;
        if (yAxis) {
          const dx = x - cx, dz = z - cz, r = Math.sqrt(dx * dx + dz * dz) + 0.35;
          ux += (-dz / r) * sw * f * dt;
          uz += (dx / r) * sw * f * dt;
        } else {
          const dx = x - cx, dy = y - cy, r = Math.sqrt(dx * dx + dy * dy) + 0.35;
          ux += (-dy / r) * sw * f * dt;
          uy += (dx / r) * sw * f * dt;
        }
      }
      for (let w = 0; w < nw; w++) {
        const W = waves[w];
        if (W.r <= 0) continue;
        const dx = x - W.x, dy = y - W.y, dz = z - W.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-4;
        const g = (d - W.r) / W.width;
        if (g > -2.5 && g < 2.5) {
          const push = W.kick * Math.exp(-g * g) * dt * 9 / d;
          ux += dx * push; uy += dy * push; uz += dz * push;
        }
      }
      px[i] = x + ux * dt;
      py[i] = y + uy * dt;
      pz[i] = z + uz * dt;
      vx[i] = ux; vy[i] = uy; vz[i] = uz;
    }
    const a = 1 - Math.exp(-dt * 4.5);
    const { al, ta, hl } = this;
    for (let i = 0; i < N; i++) {
      const target = t < at[i] - 0.25 ? ta[i] * 0.55 : hl[i] ? Math.min(1, ta[i] * 1.8 + 0.15) : ta[i];
      al[i] += (target - al[i]) * a;
    }
  }

  // ---- projection ---------------------------------------------------------------
  _basis() {
    const c = this.cam, u = this.user, p = this.par;
    const drift = this.drift ? Math.sin(this.t * 0.11) * this.drift : 0;
    // The mouse tilts the scene a little; a scene of words (the machine) asks for less, so they stay put.
    const par = this.parallax;
    const yaw = c.yaw + u.yaw + this.spin + drift + p.x * 0.045 * par;
    const tilt = clamp(c.tilt + u.tilt + p.y * 0.03 * par, TILT_MIN, TILT_MAX);
    // The wheel zooms by scale, so perspective stays the scene's own.
    const scale = ((Math.min(this.W * 0.62, this.H) * 0.31) / u.zoom) * c.fit;
    // one object, rewritten in place every frame (no garbage per frame)
    const B = this.B || (this.B = { yaw: 0, tilt: 0, cy: 1, sy: 0, ct: 1, st: 0, dist: 1, lx: 0, ly: 0, lz: 0, cx: 0, cyS: 0, scale: 1 });
    B.yaw = yaw; B.tilt = tilt;
    B.cy = Math.cos(yaw); B.sy = Math.sin(yaw); B.ct = Math.cos(tilt); B.st = Math.sin(tilt);
    B.dist = c.dist; B.lx = c.x; B.ly = c.y; B.lz = c.z;
    B.cx = this.W * c.shift; B.cyS = this.H * (0.5 + c.lift); B.scale = scale;
  }

  /** World point to screen: [x, y, depth, scale]. depth > 0 means in front of the camera. */
  project(x, y, z, out = this._out || (this._out = new Float32Array(4))) {
    const B = this.B;
    const X = x - B.lx, Y = y - B.ly, Z = z - B.lz;
    const x1 = X * B.cy - Z * B.sy, z1 = X * B.sy + Z * B.cy;
    const y2 = Y * B.ct + z1 * B.st, z2 = -Y * B.st + z1 * B.ct;
    const d = B.dist + z2;
    const s = d > 0.05 ? (B.dist / d) * B.scale : 0;
    out[0] = B.cx + x1 * s;
    out[1] = B.cyS - y2 * s;
    out[2] = d;
    out[3] = s;
    return out;
  }

  // ---- drawing ------------------------------------------------------------------
  _render() {
    this._basis();
    if (this.mouse.moved || this._camMoving) this._hitTest();
    if (this.gl) this.gl.frame(this);
    else this._render2d();
    this._placeLabels();
  }

  /** Canvas 2D: the fallback where WebGL2 is missing. gl.js draws the same picture on the GPU. */
  _render2d() {
    const ctx = this.ctx, dpr = this.ddpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.W, this.H);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalCompositeOperation = 'source-over';
    this._drawLines();
    ctx.globalCompositeOperation = 'lighter';
    this._drawParticles();
    this._flows(this._flow2d);
    ctx.globalCompositeOperation = 'source-over';
    ctx.lineWidth = 0.9;
    this._leaders(this._poly2d, this._ring2d);
  }

  _depthFade(d) {
    return clamp(1.25 - (d - this.B.dist) * 0.28, 0.3, 1);
  }

  _drawLines() {
    const ctx = this.ctx, t = this.t;
    const groups = new Map();
    const heads = [];
    const add = (L, fade) => {
      const r = this.reduced ? (t >= L.start ? 1 : 0) : clamp((t - L.start) / L.dur, 0, 1);
      if (r <= 0) return;
      const on = (L.hit && (L.hit === this.hover?.id || this.selected.has(L.hit))) ? 1 : 0;
      const a = clamp(L.alpha * fade * (on ? 1.9 : 1) + (on ? 0.12 : 0), 0, 1);
      if (a < 0.01) return;
      const key = `${L.tint}|${Math.round(a * AQ)}|${L.width}|${L.glow ? 1 : 0}|${L.dash ? 1 : 0}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { tint: L.tint, aq: Math.round(a * AQ), width: L.width, glow: L.glow, dash: L.dash, list: [] }));
      g.list.push([L, r]);
      if (r < 1 && !this.reduced && !L.segs) heads.push([L, r]);
    };
    for (const L of this.fading) {
      const fade = 1 - (t - L.fadeFrom) / 0.35;
      if (fade > 0) add(L, fade);
    }
    if (this.fading.length && this.fading.every((L) => t - L.fadeFrom >= 0.35)) this.fading.length = 0;
    for (const L of this.lines) add(L, 1);
    for (const g of groups.values()) {
      ctx.beginPath();
      for (const [L, r] of g.list) this._trace(L, 0, r);
      ctx.setLineDash(g.dash ? [2, 5] : []);
      if (g.glow) {
        ctx.strokeStyle = STYLES[g.tint][Math.max(1, Math.round(g.aq * 0.3))];
        ctx.lineWidth = g.width * 4.5;
        ctx.stroke();
      }
      ctx.strokeStyle = STYLES[g.tint][g.aq];
      ctx.lineWidth = g.width;
      ctx.stroke();
    }
    ctx.setLineDash([]);
    // The tip of a line still drawing itself is a bright point.
    ctx.fillStyle = 'rgba(244,241,234,0.9)';
    for (const [L, r] of heads) {
      const p = this._pointAt(L, r);
      if (p) ctx.fillRect(p[0] - 1.2, p[1] - 1.2, 2.4, 2.4);
    }
  }

  /** Adds the stretch of a path between fractions a and b to the current canvas path. */
  _trace(L, a, b) {
    const ctx = this.ctx, pts = L.pts, cum = L.cum, total = L.total, n = pts.length / 3;
    const p = this._tp || (this._tp = new Float32Array(4));
    if (L.segs) {
      // pairs of points: tick marks, dividers, hatching
      const upto = Math.ceil(b * total - 1e-6);
      for (let j = Math.floor(a * total); j < upto; j++) {
        this.project(pts[6 * j], pts[6 * j + 1], pts[6 * j + 2], p);
        if (p[2] <= 0.05) continue;
        const x0 = p[0], y0 = p[1];
        this.project(pts[6 * j + 3], pts[6 * j + 4], pts[6 * j + 5], p);
        if (p[2] <= 0.05) continue;
        ctx.moveTo(x0, y0);
        ctx.lineTo(p[0], p[1]);
      }
      return;
    }
    const s0 = a * total, s1 = b * total;
    let started = false;
    for (let i = 0; i < n - 1; i++) {
      const c0 = cum[i], c1 = cum[i + 1];
      if (c1 < s0) continue;
      if (c0 > s1) break;
      const seg = c1 - c0 || 1e-6;
      if (!started) {
        const u = clamp((s0 - c0) / seg, 0, 1);
        this.project(pts[3 * i] + (pts[3 * i + 3] - pts[3 * i]) * u, pts[3 * i + 1] + (pts[3 * i + 4] - pts[3 * i + 1]) * u,
          pts[3 * i + 2] + (pts[3 * i + 5] - pts[3 * i + 2]) * u, p);
        if (p[2] <= 0.05) return;
        ctx.moveTo(p[0], p[1]);
        started = true;
      }
      const u = clamp((s1 - c0) / seg, 0, 1);
      this.project(pts[3 * i] + (pts[3 * i + 3] - pts[3 * i]) * u, pts[3 * i + 1] + (pts[3 * i + 4] - pts[3 * i + 1]) * u,
        pts[3 * i + 2] + (pts[3 * i + 5] - pts[3 * i + 2]) * u, p);
      if (p[2] <= 0.05) return;
      ctx.lineTo(p[0], p[1]);
      if (u < 1) break;
    }
  }

  /** Screen point at fraction r along a path, in a shared scratch array, or null if behind the camera. */
  _pointAt(L, r) {
    const pts = L.pts, cum = L.cum, s = r * L.total, n = pts.length / 3;
    for (let i = 0; i < n - 1; i++) {
      if (cum[i + 1] >= s) {
        const u = clamp((s - cum[i]) / (cum[i + 1] - cum[i] || 1e-6), 0, 1);
        const p = this.project(pts[3 * i] + (pts[3 * i + 3] - pts[3 * i]) * u, pts[3 * i + 1] + (pts[3 * i + 4] - pts[3 * i + 1]) * u,
          pts[3 * i + 2] + (pts[3 * i + 5] - pts[3 * i + 2]) * u);
        return p[2] > 0.05 ? p : null;
      }
    }
    return null;
  }

  /** Each particle's streak on screen (sx0, sy0 to sx1, sy1, CSS px), sorted into style buckets of
   *  colour, alpha step and size: `order` lists the visible particles bucket by bucket, bucket b
   *  from starts[b], counts[b] of them. Returns starts. Both renderers draw from this. */
  _projectParticles() {
    const N = this.N, B = this.B;
    const { px, py, pz, vx, vy, vz, al, tint, big, bucket, order, counts, sx0, sy0, sx1, sy1 } = this;
    const streak = 0.034, maxLen = 46;
    const W = this.W, H = this.H;
    counts.fill(0);
    const NONE = counts.length - 1;
    for (let i = 0; i < N; i++) {
      // inline projection: the hot loop
      let X = px[i] - B.lx, Y = py[i] - B.ly, Z = pz[i] - B.lz;
      let x1 = X * B.cy - Z * B.sy, z1 = X * B.sy + Z * B.cy;
      let y2 = Y * B.ct + z1 * B.st, z2 = -Y * B.st + z1 * B.ct;
      const d = B.dist + z2;
      if (d < 0.08) { bucket[i] = NONE; continue; }
      const s = (B.dist / d) * B.scale;
      const ax = B.cx + x1 * s, ay = B.cyS - y2 * s;
      if (ax < -60 || ax > W + 60 || ay < -60 || ay > H + 60) { bucket[i] = NONE; continue; }
      X -= vx[i] * streak; Y -= vy[i] * streak; Z -= vz[i] * streak;
      x1 = X * B.cy - Z * B.sy; z1 = X * B.sy + Z * B.cy;
      y2 = Y * B.ct + z1 * B.st; z2 = -Y * B.st + z1 * B.ct;
      const d0 = Math.max(0.08, B.dist + z2), s0 = (B.dist / d0) * B.scale;
      let bx = B.cx + x1 * s0, by = B.cyS - y2 * s0;
      let dx = bx - ax, dy = by - ay;
      const len = Math.sqrt(dx * dx + dy * dy);
      if (len > maxLen) { bx = ax + (dx * maxLen) / len; by = ay + (dy * maxLen) / len; }
      else if (len < 0.35) { bx = ax - 0.35; by = ay; }
      // fast light glows a little brighter; distance dims
      const fade = clamp(1.25 - (d - B.dist) * 0.28, 0.3, 1);
      const a = al[i] * fade * (len > 6 ? 1.15 : 1);
      const q = Math.min(AQ, Math.round(a * AQ));
      if (q <= 0) { bucket[i] = NONE; continue; }
      sx0[i] = bx; sy0[i] = by; sx1[i] = ax; sy1[i] = ay;
      const b = ((tint[i] * (AQ + 1) + q) << 1) | big[i];
      bucket[i] = b;
      counts[b]++;
    }
    // counting sort into buckets (Canvas 2D strokes each bucket as one path)
    let acc = 0;
    const starts = this._starts || (this._starts = new Uint32Array(counts.length));
    for (let b = 0; b < counts.length; b++) { starts[b] = acc; acc += counts[b]; }
    const fill = this._fill || (this._fill = new Uint32Array(counts.length));
    fill.set(starts);
    for (let i = 0; i < N; i++) {
      const b = bucket[i];
      if (b !== NONE) order[fill[b]++] = i;
    }
    return starts;
  }

  _drawParticles() {
    const ctx = this.ctx, { order, counts, sx0, sy0, sx1, sy1 } = this;
    const starts = this._projectParticles();
    for (let b = 0; b < counts.length - 1; b++) {
      const c = counts[b];
      if (!c) continue;
      const bigOne = b & 1, q = (b >> 1) % (AQ + 1), ti = Math.floor((b >> 1) / (AQ + 1));
      ctx.strokeStyle = STYLES[ti][q];
      ctx.lineWidth = bigOne ? 2.1 : 1.25;
      ctx.beginPath();
      const end = starts[b] + c;
      for (let j = starts[b]; j < end; j++) {
        const i = order[j];
        ctx.moveTo(sx0[i], sy0[i]);
        ctx.lineTo(sx1[i], sy1[i]);
      }
      ctx.stroke();
    }
  }

  /** Calls draw(F, u, len) for each flow (and each pulse) of light along a path that shows now:
   *  the stretch [u - len, u] of the path, with its front at u. */
  _flows(draw) {
    const t = this.t;
    if (!this.reduced) {
      const vis = this.gl?._vis;
      for (const F of this.flows) {
        if (t < F.start) continue;
        // light on a face turned away from the camera is behind its solid (see GLView._orders)
        if (F.faces && vis && !(F.faces & (vis.get(F.obj ?? null) ?? vis.get(null)))) continue;
        const period = F.period ?? 2.4, dur = F.dur ?? 1.4, phase = F.phase ?? 0, len = F.len ?? 0.2;
        const local = t - F.start - phase;
        if (local < 0) continue;
        const m = Math.floor(local / period);
        for (let j = Math.max(0, m - 1); j <= m; j++) {
          const u = (local - j * period) / dur;
          if (u >= 0 && u <= 1 + len) draw(F, u, len);
        }
      }
    }
    const pulses = this.pulses;
    let k = 0;
    for (const P of pulses) if (t - P.start < P.dur * (1 + P.len) + 0.1) pulses[k++] = P;
    pulses.length = k;
    for (const P of pulses) {
      if (t < P.start) continue;
      draw(P, (t - P.start) / P.dur, P.len);
    }
  }

  _flow2d(F, u, len) {
    const ctx = this.ctx;
    const a = clamp(u - len, 0, 1), b = clamp(u, 0, 1);
    if (b <= a) return;
    ctx.beginPath();
    this._trace(F, a, b);
    ctx.strokeStyle = STYLES[F.tint][Math.round(AQ * (F.alpha ?? 0.85))];
    ctx.lineWidth = F.width ?? 1.6;
    ctx.stroke();
    if (u <= 1) {
      const p = this._pointAt(F, b);
      if (p) {
        ctx.fillStyle = STYLES[TINT.WHITE][AQ];
        ctx.fillRect(p[0] - 1.3, p[1] - 1.3, 2.6, 2.6);
      }
    }
  }

  /** Callout leaders (and the ring at each callout's anchor) and rail leaders, in CSS px: calls
   *  poly(pts, n, tint, alpha, css) with n points in pts, and ring(x, y, tint, alpha, css).
   *  Also shows each callout as its time comes. */
  _leaders(poly, ring) {
    const t = this.t, pts = this._lpts || (this._lpts = new Float64Array(8));
    for (const C of this.callouts) {
      if (t < C.start) continue;
      if (!C.shown) { C.el.classList.add('on'); C.shown = true; }
      this._placeCallout(C);
      const p = this.project(C.x, C.y, C.z);
      if (p[2] <= 0.05 || !C.rect) continue;
      const r = clamp((t - C.start) / 0.6, 0, 1);
      const left = C.corner.endsWith('l');
      // Turned so far that its pin crossed to the other half of the screen: no leader, rather than a
      // line across everything (the card still says whose question it is).
      if (left ? p[0] > this.W * 0.55 : p[0] < this.W * 0.45) continue;
      const ax = left ? C.rect.right + 10 : C.rect.left - 10, ay = C.rect.top + 14;
      const ex = ax + (left ? 34 : -34);
      const st = C.tint === TINT.AMBER ? LEAD_AMBER : LEAD_WHITE;
      pts[0] = ax; pts[1] = ay;
      pts[2] = ex; pts[3] = ay;
      pts[4] = ex + (p[0] - ex) * r; pts[5] = ay + (p[1] - ay) * r;
      const px = p[0], py = p[1];
      poly(pts, 3, st[0], st[1], st[2]);
      if (r >= 1) ring(px, py, st[0], st[1], st[2]);
    }
    for (const L of this.leaders) {
      if (t < L.start) continue;
      // The panel row this leader points at; looked up again only when the panel is redrawn.
      let el = L._el;
      if (!el || !el.isConnected) el = L._el = typeof L.el === 'string' ? document.querySelector(L.el) : L.el;
      if (!el || !el.isConnected) continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width) continue;
      const p = this.project(L.x, L.y, L.z);
      if (p[2] <= 0.05) continue;
      const r = clamp((t - L.start) / 0.7, 0, 1);
      const ex = rect.left - 10, ey = rect.top + rect.height / 2;
      const ox = p[0] + 18, kx = ex - 22;
      const tint = L.tint ?? TINT.WHITE, q = Math.round(AQ * (L.alpha ?? 0.5));
      pts[0] = p[0]; pts[1] = p[1];
      pts[2] = ox; pts[3] = p[1];
      pts[4] = ox + (kx - ox) * r; pts[5] = p[1] + (ey - p[1]) * r;
      pts[6] = ex; pts[7] = ey;
      poly(pts, r >= 1 ? 4 : 3, tint, q / AQ, STYLES[tint][q]);
    }
  }

  _poly2d(pts, n, tint, alpha, css) {
    const ctx = this.ctx;
    ctx.strokeStyle = css;
    ctx.beginPath();
    ctx.moveTo(pts[0], pts[1]);
    for (let k = 1; k < n; k++) ctx.lineTo(pts[2 * k], pts[2 * k + 1]);
    ctx.stroke();
  }

  _ring2d(x, y, tint, alpha, css) {
    const ctx = this.ctx;
    ctx.strokeStyle = css;
    ctx.beginPath();
    ctx.arc(x, y, 3.6, 0, Math.PI * 2);
    ctx.stroke();
  }

  _placeCallout(C) {
    if (C.rect && C._w === this.W && C._h === this.H) return;
    const W = this.W, H = this.H, el = C.el;
    const left = C.sceneLeft ?? 290, right = W - (C.sceneRight ?? 40);
    // C.at: [x, y] in CSS px, x below 0 counted from the right edge (the scene keeps it clear of the HUD).
    const pos = C.at ? [C.at[0] < 0 ? W + C.at[0] : C.at[0], C.at[1]] : {
      tl: [left + (right - left) * 0.02, H * 0.1],
      tr: [right - (right - left) * 0.2, H * 0.12],
      bl: [left + (right - left) * 0.02, H * 0.78],
      br: [right - (right - left) * 0.2, H * 0.82],
    }[C.corner];
    el.style.transform = `translate(${Math.round(pos[0])}px, ${Math.round(pos[1])}px)`;
    C.rect = el.getBoundingClientRect();
    if (!C.rect.width) { C.rect = null; return; }
    C._w = W;
    C._h = H;
  }

  _placeLabels() {
    const t = this.t;
    const p = this._lp || (this._lp = new Float32Array(4));
    const q = this._lq || (this._lq = new Float32Array(4));
    const hands = this._hands || (this._hands = []);
    hands.length = 0;
    for (const L of this.labels) {
      this.project(L.x, L.y, L.z, p);
      const visible = p[2] > 0.05 && t >= L.start;
      if (visible && !L.shown) { L.el.classList.add('on'); L.shown = true; }
      if (!visible) { if (L.shown) { L.el.classList.remove('on'); L.shown = false; } L.vis = false; continue; }
      L.vis = true;
      L.px = p[0] + (L.dx || 0);
      // wy: a further offset in scene units, [across the floor, up], so a name keeps its gap to
      // its box at any size and angle
      L.py = p[1] + (L.dy || 0) + (L.wy ? (L.wy[0] * this.B.st + L.wy[1] * this.B.ct) * p[3] : 0);
      L.depth = p[2];
      let rot = 0;
      if (L.along) {
        this.project(L.along[0], L.along[1], L.along[2], q);
        rot = Math.atan2(q[1] - p[1], q[0] - p[0]);
        if (rot > Math.PI / 2) rot -= Math.PI;
        if (rot < -Math.PI / 2) rot += Math.PI;
      }
      L.prot = rot;
      if (L.cls.includes('lbl-hand')) hands.push(L);
    }
    if (hands.length) this._unstack(hands);
    this._occlude();
    this._declutter();
    // Whole device pixels: a label is rewritten only when it moves by one, so a slow drift touches
    // few labels per frame (each write costs WebKit style and compositing work) and text stays sharp.
    const k = this.dpr || 1;
    for (const L of this.labels) {
      if (!L.vis) continue;
      const lift = L.lift || 0, rot = L.prot;
      const x = Math.round(L.px * k) / k, y = Math.round((L.py - lift + (L.ddy || 0)) * k) / k;
      if (x === L.x0 && y === L.y0 && Math.abs(rot - (L.r0 || 0)) < 0.002) continue;
      L.x0 = x; L.y0 = y; L.r0 = rot;
      if (L.lift !== undefined && lift !== L.s0) { L.s0 = lift; L.el.style.setProperty('--stem', lift.toFixed(1) + 'px'); }
      L.el.style.transform = `translate3d(${+x.toFixed(2)}px, ${+y.toFixed(2)}px, 0) translate(${L.ax ?? '-50%'}, ${L.ay ?? '-50%'})${rot ? ` rotate(${rot.toFixed(4)}rad)` : ''}`;
    }
  }

  /** A label's size, full and shortened to its first line (measured once per text). */
  _measure(L) {
    const cmp = L.el.classList.contains('is-cmp');
    if (cmp) L.el.classList.remove('is-cmp');
    L.w = L.el.offsetWidth; L.h = L.el.offsetHeight;
    const first = L.el.firstElementChild;
    L.cw = first ? first.offsetWidth : L.w; L.ch = first ? first.offsetHeight : L.h;
    if (cmp) L.el.classList.add('is-cmp');
  }

  /** A label marked `occlude` hides while a solid nearer the camera covers its words (from some
   *  angles a box stands in front of a name on the floor). A label of the box itself never does. */
  _occlude() {
    const fills = this.fills, objs = this.objects;
    if (!fills?.length || !objs) {
      for (const L of this.labels) if (L.occ) { L.occ = false; L.el.classList.remove('is-occ'); }
      return;
    }
    const B = this.B;
    const key = `${B.cy},${B.sy},${B.ct},${B.st},${B.dist},${B.cx},${B.cyS},${B.scale},${fills.length}`;
    if (this._occKey !== key) {
      this._occKey = key;
      const p = this._op || (this._op = new Float32Array(4));
      const by = new Map();
      for (const F of fills) {
        if (F.obj == null || !objs[F.obj]) continue;
        let o = by.get(F.obj);
        if (!o) by.set(F.obj, (o = { pts: [], near: Infinity }));
        for (let i = 0; i < F.pts.length; i += 3) {
          this.project(F.pts[i], F.pts[i + 1], F.pts[i + 2], p);
          o.pts.push([p[0], p[1]]);
          if (p[2] < o.near) o.near = p[2];
        }
      }
      this._occ = [...by].map(([id, o]) => ({ id, near: o.near, hull: hull2d(o.pts) }));
    }
    const frac = (v) => (v == null ? -0.5 : parseFloat(v) / 100);
    for (const L of this.labels) {
      let occ = false;
      if (L.occlude && L.vis) {
        // the middle of its words, where they are drawn (a name hung beside its point can lie over a solid)
        if (!L.w) this._measure(L);
        const cx = L.px + (frac(L.ax) + 0.5) * L.w, cy = L.py + (frac(L.ay) + 0.5) * L.h;
        for (const o of this._occ) {
          if (o.id === L.obj || L.depth <= o.near || !inHull(o.hull, cx, cy)) continue;
          occ = true;
          break;
        }
      }
      if (occ !== !!L.occ) { L.occ = occ; L.el.classList.toggle('is-occ', occ); }
    }
  }

  /** Labels with a priority (L.prio) never cover each other: the most important places first; a
   *  label that would cover one already placed shrinks to its first line, and if that still
   *  covers, fades out until the camera gives it room. Classes change only when a mode does. */
  _declutter() {
    const list = this._dcl || (this._dcl = []), placed = this._dcp || (this._dcp = []);
    list.length = placed.length = 0;
    for (const L of this.labels) if (L.vis && !L.occ && L.prio != null) list.push(L);
    if (list.length < 2 && !list.some((L) => L.mode)) return;
    list.sort((a, b) => b.prio - a.prio || b.py - a.py);
    const PX = 6, PY = 2;
    // where a label's box sits around its point: centred, or hung to one side (its ax, ay)
    const frac = (v) => (v == null ? -0.5 : parseFloat(v) / 100);
    const free = (x, y, w, h, keep, L) => {
      const s = keep ? -4 : 4; // a label keeps its place until it is clear by 8 px more, so it never flickers
      const x0 = x + frac(L.ax) * w, y0 = y + frac(L.ay) * h;
      const l = x0 - PX - s, r = x0 + w + PX + s, t = y0 - PY - s, b = y0 + h + PY + s;
      for (const o of placed) if (l < o[2] && o[0] < r && t < o[3] && o[1] < b) return false;
      placed.push([l, t, r, b]);
      return true;
    };
    for (const L of list) {
      if (!L.w) this._measure(L);
      // The current placement first (so a label does not hop between equal choices), then in place,
      // then an important label nudged up or down a little, full before shortened; else it fades.
      const tries = L.mode === 0 || L.mode === 1 ? [[L.mode, L.off || 0]] : [];
      // A block's name (keep) stays on its block, and a `still` label in its place: either may
      // shorten, never hop up or down.
      const offs = !L.keep && !L.still && L.prio >= 2 ? [0, -0.6, 0.6, -1, 1] : [0];
      for (const m of [0, 1]) for (const o of offs) tries.push([m, o]);
      let mode = 2, off = 0;
      for (const [m, o] of tries) {
        if (free(L.px, L.py + o * L.h, m ? L.cw : L.w, m ? L.ch : L.h, m === L.mode && o === (L.off || 0), L)) { mode = m; off = o; break; }
      }
      // A label marked keep (a block's name) is never hidden: from any angle its name stays.
      if (mode === 2 && L.keep) {
        mode = 1; off = 0;
        const x0 = L.px + frac(L.ax) * L.cw, y0 = L.py + frac(L.ay) * L.ch;
        placed.push([x0, y0, x0 + L.cw, y0 + L.ch]);
      }
      if (mode !== (L.mode || 0)) {
        L.el.classList.toggle('is-cmp', mode === 1);
        L.el.classList.toggle('is-dc', mode === 2);
      }
      L.mode = mode;
      L.off = off;
      L.ddy = off * L.h;
    }
  }

  /** Raised hands whose pills would cover each other stack upward, each on a thin stem down to
   *  its beam. The nearest hand keeps its place; the lift eases in, so nothing jumps. */
  _unstack(hands) {
    hands.sort((a, b) => b.py - a.py);
    const placed = [];
    for (const L of hands) {
      if (!L.w) { L.w = L.el.offsetWidth; L.h = L.el.offsetHeight; }
      const left = L.px - L.w / 2, right = L.px + L.w / 2;
      let lift = 0;
      for (let level = 0; level < 4; level++) {
        const bottom = L.py - lift, top = bottom - L.h;
        if (!placed.some((o) => left < o.right + 8 && o.left < right + 8 && top < o.bottom + 6 && o.top < bottom + 6)) break;
        lift += L.h + 8;
      }
      placed.push({ left, right, top: L.py - lift - L.h, bottom: L.py - lift });
      const now = L.lift || 0;
      L.lift = Math.abs(lift - now) < 0.4 ? lift : now + (lift - now) * 0.16;
    }
  }

  // ---- hit testing ---------------------------------------------------------------
  _hitTest() {
    this.mouse.moved = false;
    const mx = this.mouse.x, my = this.mouse.y;
    let best = null, bestScore = Infinity;
    if (mx >= 0 && !this.mouse.down?.dragged) {
      const p = this._hp || (this._hp = new Float32Array(4));
      for (const h of this.hits) {
        if (h.poly) {
          const n = h.poly.length / 3;
          const xs = this._hx || (this._hx = new Float32Array(64));
          const ys = this._hy || (this._hy = new Float32Array(64));
          let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity, ok = true;
          for (let i = 0; i < n && i < 64; i++) {
            this.project(h.poly[3 * i], h.poly[3 * i + 1], h.poly[3 * i + 2], p);
            if (p[2] <= 0.05) { ok = false; break; }
            xs[i] = p[0]; ys[i] = p[1];
            minx = Math.min(minx, p[0]); maxx = Math.max(maxx, p[0]); miny = Math.min(miny, p[1]); maxy = Math.max(maxy, p[1]);
          }
          if (!ok || mx < minx || mx > maxx || my < miny || my > maxy) continue;
          let inside = false;
          for (let i = 0, j = n - 1; i < n; j = i++) {
            if ((ys[i] > my) !== (ys[j] > my) && mx < ((xs[j] - xs[i]) * (my - ys[i])) / (ys[j] - ys[i]) + xs[i]) inside = !inside;
          }
          const area = (maxx - minx) * (maxy - miny);
          if (inside && area < bestScore) { best = h; bestScore = area; }
        } else {
          this.project(h.x, h.y, h.z, p);
          if (p[2] <= 0.05) continue;
          const r = Math.max(12, (h.r || 0.05) * p[3]);
          const d = Math.hypot(mx - p[0], my - p[1]);
          if (d < r && d * d < bestScore) { best = h; bestScore = d * d; }
        }
      }
    }
    if ((best?.id || null) !== (this.hover?.id || null)) {
      if (this.hover?.range) this.hl.fill(0, this.hover.range[0], this.hover.range[0] + this.hover.range[1]);
      this.hover = best;
      this._hlDirty = true;
      if (best?.range) this.hl.fill(1, best.range[0], best.range[0] + best.range[1]);
      this.canvas.style.cursor = best ? 'pointer' : 'grab';
      this.onHover(best);
    }
  }
}
