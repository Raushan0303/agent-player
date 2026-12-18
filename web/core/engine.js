// Vesper Core engine: a few thousand particles of light that pour from one shape into the next.
// Plain Canvas 2D and our own 3D math, no libraries. Every view is a "scene" (see shapes.js):
// target points for the particles, wire lines that draw themselves in, flows of light along
// paths, labels and callouts pinned to points in space, and hit regions for the pointer.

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
const CAM_KEYS = ['yaw', 'tilt', 'dist', 'x', 'y', 'z', 'shift', 'lift'];

export function prepPath(pts) {
  const n = pts.length / 3;
  const cum = new Float32Array(Math.max(1, n));
  for (let i = 1; i < n; i++) {
    cum[i] = cum[i - 1] + Math.hypot(pts[3 * i] - pts[3 * i - 3], pts[3 * i + 1] - pts[3 * i - 2], pts[3 * i + 2] - pts[3 * i - 1]);
  }
  return { cum, total: Math.max(1e-6, cum[n - 1] || 0) };
}

export class Engine {
  constructor(canvas, layer, { count = 3600 } = {}) {
    this.canvas = canvas;
    this.layer = layer;
    this.ctx = canvas.getContext('2d');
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
    this.cam = { yaw: -0.6, tilt: 0.95, dist: 4.6, x: 0, y: 0, z: 0, shift: 0.56, lift: 0 };
    this.camT = { ...this.cam };
    this.camV = Object.fromEntries(CAM_KEYS.map((key) => [key, 0]));
    this.camW = 3.2;
    this.user = { yaw: 0, tilt: 0, zoom: 1, vyaw: 0, vtilt: 0 };
    this.par = { x: 0, y: 0, tx: 0, ty: 0 };
    this.spin = 0;
    this.spinV = 0;
    this.drift = 0;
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
    this._bind();
    this.resize();
    this._last = performance.now();
    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
  }

  // ---- layout -------------------------------------------------------------------
  resize() {
    const dpr = (this.dpr = Math.min(2, window.devicePixelRatio || 1));
    const W = (this.W = window.innerWidth), H = (this.H = window.innerHeight);
    this.canvas.width = Math.round(W * dpr);
    this.canvas.height = Math.round(H * dpr);
    this.canvas.style.width = W + 'px';
    this.canvas.style.height = H + 'px';
    for (const c of this.callouts) c.rect = null;
  }

  // ---- scenes -------------------------------------------------------------------
  /** mode: 'launch' (light rains in), 'morph' (pour from the last shape), 'quiet' (live update). */
  show(scene, { mode = 'morph' } = {}) {
    const t = this.t;
    const quiet = mode === 'quiet';
    const launch = mode === 'launch';
    const reduced = this.reduced;
    this.scene = scene;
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
    Object.assign(this.camT, { shift: 0.56, lift: 0, x: 0, y: 0, z: 0 }, scene.camera);
    this.camW = quiet ? 2.4 : 3.1;
    this.drift = scene.drift || 0;
    this.user.vyaw = this.user.vtilt = 0;
    this._userReset = !quiet;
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
    this.selected = new Set(ids || []);
  }

  // ---- labels -------------------------------------------------------------------
  /** Labels pinned in space. A live update reuses the ones that didn't change, so nothing flickers. */
  _setLabels(list, delay, quiet = false) {
    const spare = new Map();
    for (const old of this.labels) {
      const key = old.cls + '|' + old.html;
      if (quiet && !spare.has(key)) spare.set(key, old);
      else this._drop(old.el);
    }
    this.labels = list.map((L, i) => {
      const key = (L.cls || '') + '|' + L.html;
      const kept = spare.get(key);
      if (kept) {
        spare.delete(key);
        return { ...L, cls: L.cls || '', el: kept.el, start: kept.start, shown: kept.shown, x0: kept.x0, y0: kept.y0, r0: kept.r0,
                 lift: kept.lift, w: kept.w, h: kept.h };
      }
      const el = document.createElement('div');
      el.className = 'lbl ' + (L.cls || '');
      el.innerHTML = L.html;
      if (L.id) el.dataset.id = L.id;
      this.layer.appendChild(el);
      return { ...L, cls: L.cls || '', el, start: this.t + delay + (quiet ? 0 : L.delay ?? i * 0.025), shown: false, x0: NaN, y0: NaN };
    });
    for (const old of spare.values()) this._drop(old.el);
  }

  _drop(el) {
    el.classList.remove('on');
    el.classList.add('off');
    setTimeout(() => el.remove(), 450);
  }

  _setCallouts(list, delay, quiet = false) {
    const spare = new Map();
    for (const old of this.callouts) {
      const key = old.corner + '|' + old.big + '|' + old.small;
      if (quiet && !spare.has(key)) spare.set(key, old);
      else { old.el.classList.remove('on'); setTimeout(() => old.el.remove(), 450); }
    }
    this.callouts = list.map((C, i) => {
      const kept = spare.get(C.corner + '|' + C.big + '|' + C.small);
      if (kept) {
        spare.delete(C.corner + '|' + C.big + '|' + C.small);
        return { ...C, el: kept.el, start: kept.start, shown: kept.shown, rect: kept.rect, _w: kept._w, _h: kept._h };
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
      if (!this.paused) {
        this._last = performance.now();
        requestAnimationFrame(this._loop);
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
          this.user.tilt = clamp(this.user.tilt + (e.clientY - d.ly) * 0.0042, -0.7, 0.55);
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
    c.addEventListener('dblclick', () => {
      this._userReset = true;
    });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.user.zoom = clamp(this.user.zoom * Math.exp(e.deltaY * 0.0011), 0.55, 1.7);
    }, { passive: false });
  }

  // ---- frame --------------------------------------------------------------------
  _loop(now) {
    if (this.paused) return;
    const dt = clamp((now - this._last) / 1000, 0.001, 0.05);
    this._last = now;
    this.fps += (1 / dt - this.fps) * 0.05;
    this.t += dt;
    this._camera(dt);
    if (this.scene?.animate) this.scene.animate(this.t, this);
    const steps = Math.ceil(dt / (1 / 120));
    for (let s = 0; s < steps; s++) this._step(dt / steps);
    this._render();
    if (this.onFrame) this.onFrame(this.t);
    if (now - this._lastTel > 250) {
      this._lastTel = now;
      this.onTelemetry({ yaw: (this.B.yaw * 180) / Math.PI, tilt: (this.B.tilt * 180) / Math.PI, particles: this.N, fps: this.fps });
    }
    requestAnimationFrame(this._loop);
  }

  _camera(dt) {
    const w = this.camW;
    for (const key of CAM_KEYS) {
      const v = this.camV[key] + ((this.camT[key] - this.cam[key]) * w * w - 2 * w * this.camV[key]) * dt;
      this.camV[key] = v;
      this.cam[key] += v * dt;
    }
    // The shape turns into place as it forms.
    const sw = 2.1;
    this.spinV += (-this.spin * sw * sw - 2 * sw * this.spinV) * dt;
    this.spin += this.spinV * dt;
    const u = this.user;
    if (!this.mouse.down) {
      u.yaw += u.vyaw * dt;
      u.tilt = clamp(u.tilt + u.vtilt * dt, -0.7, 0.55);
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
    const yaw = c.yaw + u.yaw + this.spin + drift + p.x * 0.045;
    const tilt = clamp(c.tilt + u.tilt + p.y * 0.03, -0.35, 1.5);
    const scale = Math.min(this.W * 0.62, this.H) * 0.31;
    this.B = {
      yaw, tilt, cy: Math.cos(yaw), sy: Math.sin(yaw), ct: Math.cos(tilt), st: Math.sin(tilt),
      dist: c.dist * u.zoom, lx: c.x, ly: c.y, lz: c.z, cx: this.W * c.shift, cyS: this.H * (0.5 + c.lift), scale,
    };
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
    const ctx = this.ctx, dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.W, this.H);
    this._basis();
    if (this.mouse.moved) this._hitTest();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalCompositeOperation = 'source-over';
    this._drawLines();
    ctx.globalCompositeOperation = 'lighter';
    this._drawParticles();
    this._drawFlows();
    ctx.globalCompositeOperation = 'source-over';
    this._drawLeaders();
    this._placeLabels();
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
    this.fading = this.fading.filter((L) => t - L.fadeFrom < 0.35);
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

  _pointAt(L, r) {
    const pts = L.pts, cum = L.cum, s = r * L.total, n = pts.length / 3;
    for (let i = 0; i < n - 1; i++) {
      if (cum[i + 1] >= s) {
        const u = clamp((s - cum[i]) / (cum[i + 1] - cum[i] || 1e-6), 0, 1);
        const p = this.project(pts[3 * i] + (pts[3 * i + 3] - pts[3 * i]) * u, pts[3 * i + 1] + (pts[3 * i + 4] - pts[3 * i + 1]) * u,
          pts[3 * i + 2] + (pts[3 * i + 5] - pts[3 * i + 2]) * u);
        return p[2] > 0.05 ? [p[0], p[1]] : null;
      }
    }
    return null;
  }

  _drawParticles() {
    const ctx = this.ctx, N = this.N, B = this.B;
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
    // counting sort into buckets, then one stroke per bucket
    let acc = 0;
    const starts = this._starts || (this._starts = new Uint32Array(counts.length));
    for (let b = 0; b < counts.length; b++) { starts[b] = acc; acc += counts[b]; }
    const fill = this._fill || (this._fill = new Uint32Array(counts.length));
    fill.set(starts);
    for (let i = 0; i < N; i++) {
      const b = bucket[i];
      if (b !== NONE) order[fill[b]++] = i;
    }
    for (let b = 0; b < NONE; b++) {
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

  _drawFlows() {
    const ctx = this.ctx, t = this.t;
    const draw = (F, u) => {
      const a = clamp(u - F.len, 0, 1), b = clamp(u, 0, 1);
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
    };
    if (!this.reduced) {
      for (const F of this.flows) {
        if (t < F.start) continue;
        const period = F.period ?? 2.4, dur = F.dur ?? 1.4, phase = F.phase ?? 0;
        const local = t - F.start - phase;
        if (local < 0) continue;
        const m = Math.floor(local / period);
        for (let j = Math.max(0, m - 1); j <= m; j++) {
          const u = (local - j * period) / dur;
          if (u >= 0 && u <= 1 + (F.len ?? 0.2)) draw({ len: 0.2, ...F }, u);
        }
      }
    }
    this.pulses = this.pulses.filter((P) => t - P.start < P.dur * (1 + P.len) + 0.1);
    for (const P of this.pulses) {
      if (t < P.start) continue;
      draw(P, (t - P.start) / P.dur);
    }
  }

  _drawLeaders() {
    const ctx = this.ctx, t = this.t;
    ctx.lineWidth = 0.9;
    for (const C of this.callouts) {
      if (t < C.start) continue;
      if (!C.shown) { C.el.classList.add('on'); C.shown = true; }
      this._placeCallout(C);
      const p = this.project(C.x, C.y, C.z);
      if (p[2] <= 0.05 || !C.rect) continue;
      const r = clamp((t - C.start) / 0.6, 0, 1);
      const left = C.corner.endsWith('l');
      const ax = left ? C.rect.right + 10 : C.rect.left - 10, ay = C.rect.top + 14;
      const ex = ax + (left ? 34 : -34);
      ctx.strokeStyle = C.tint === TINT.AMBER ? 'rgba(245,158,11,0.75)' : 'rgba(244,241,234,0.62)';
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      const mx = ex + (p[0] - ex) * r, my = ay + (p[1] - ay) * r;
      ctx.lineTo(ex, ay);
      ctx.lineTo(mx, my);
      ctx.stroke();
      if (r >= 1) {
        ctx.beginPath();
        ctx.arc(p[0], p[1], 3.6, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    for (const L of this.leaders) {
      if (t < L.start) continue;
      const el = typeof L.el === 'string' ? document.querySelector(L.el) : L.el;
      if (!el || !el.isConnected) continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width) continue;
      const p = this.project(L.x, L.y, L.z);
      if (p[2] <= 0.05) continue;
      const r = clamp((t - L.start) / 0.7, 0, 1);
      const ex = rect.left - 10, ey = rect.top + rect.height / 2;
      const ox = p[0] + 18;
      ctx.strokeStyle = STYLES[L.tint ?? TINT.WHITE][Math.round(AQ * (L.alpha ?? 0.5))];
      ctx.beginPath();
      ctx.moveTo(p[0], p[1]);
      ctx.lineTo(ox, p[1]);
      const kx = ex - 22;
      const tx = ox + (kx - ox) * r, ty = p[1] + (ey - p[1]) * r;
      ctx.lineTo(tx, ty);
      if (r >= 1) ctx.lineTo(ex, ey);
      ctx.stroke();
    }
  }

  _placeCallout(C) {
    if (C.rect && C._w === this.W && C._h === this.H) return;
    const W = this.W, H = this.H, el = C.el;
    const left = C.sceneLeft ?? 290, right = W - (C.sceneRight ?? 40);
    const pos = {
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
      L.py = p[1] + (L.dy || 0);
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
    for (const L of this.labels) {
      if (!L.vis) continue;
      const lift = L.lift || 0;
      const x = L.px, y = L.py - lift, rot = L.prot;
      if (Math.abs(x - L.x0) < 0.2 && Math.abs(y - L.y0) < 0.2 && Math.abs(rot - (L.r0 || 0)) < 0.002) continue;
      L.x0 = x; L.y0 = y; L.r0 = rot;
      if (L.lift !== undefined) L.el.style.setProperty('--stem', lift.toFixed(1) + 'px');
      L.el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(${L.ax ?? '-50%'}, ${L.ay ?? '-50%'})${rot ? ` rotate(${rot.toFixed(4)}rad)` : ''}`;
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
      if (best?.range) this.hl.fill(1, best.range[0], best.range[0] + best.range[1]);
      this.canvas.style.cursor = best ? 'pointer' : 'grab';
      this.onHover(best);
    }
  }
}
