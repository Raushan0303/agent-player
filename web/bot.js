// The agent, as a little robot that hops from step to step.
// Classic hop: crouch (anticipation) → parabolic flight with stretch →
// squash on touchdown → back-eased settle. Hops queue up; when the agent is
// faster than the animation, the bot speeds up to catch up instead of lagging.

import { A, INK, NS, clamp01, ease, esc, lerp, textW } from './iso.js';

export const HOP = {
  fps: 0, // 0 = display refresh. Set 12/24/30 to step the motion like a frame-by-frame reel.
  crouch: 90, // ms — anticipation squash before takeoff
  air: 380, // ms — airborne
  land: 150, // ms — squash + settle
  arc: 30, // px — apex above the higher end of the jump
  squash: 0.74,
  stretch: 1.16,
  catchUp: 4, // queued hops before time starts compressing
};

const MOODS = {
  idle: { eye: '#9fe3a0', bulb: '#7fc278' },
  work: { eye: '#9fe3a0', bulb: '#7fc278' },
  wait: { eye: '#ffd98a', bulb: '#efb041' },
  error: { eye: '#ff9a8f', bulb: '#e5534b' },
  done: { eye: '#9fe3a0', bulb: '#7fc278' },
  sleep: { eye: '#9fe3a0', bulb: '#cfc5b8' },
};

export class Bot {
  constructor(stage, { scale = 1, body = '#fcd4ad', layer } = {}) {
    this.stage = stage;
    this.scale = scale;
    this.g = document.createElementNS(NS, 'g');
    this.g.setAttribute('class', 'bot');
    this.g.innerHTML = `
      <ellipse class="bot-shadow" cx="0" cy="0" rx="9" ry="3.6" fill="#6b5236" opacity=".22"/>
      <g class="bot-flip"><g class="bot-body">
        <rect x="-8" y="-4" width="6" height="4" rx="2" fill="${INK}"/>
        <rect x="2" y="-4" width="6" height="4" rx="2" fill="${INK}"/>
        <path d="M0,-27 L0,-33" stroke="${INK}" stroke-width="1.6" stroke-linecap="round"/>
        <circle class="bot-bulb" cx="0" cy="-34.5" r="2.6" stroke="${INK}" stroke-width="1.3"/>
        <rect x="-10.5" y="-27.5" width="21" height="25" rx="9.5" fill="${body}" stroke="${INK}" stroke-width="1.7"/>
        <path d="M-7.5,-8 Q0,-4.5 7.5,-8" fill="none" stroke="#fff" stroke-opacity=".55" stroke-width="1.6" stroke-linecap="round"/>
        <rect x="-7.5" y="-22.5" width="15" height="9.5" rx="4.2" fill="#2a2622"/>
        <g class="bot-eyes"><circle cx="-3.2" cy="-17.8" r="1.8"/><circle cx="3.2" cy="-17.8" r="1.8"/></g>
        <g class="bot-x" opacity="0" stroke="#ff9a8f" stroke-width="1.5" stroke-linecap="round"><path d="M-5,-20 l3,3 m0,-3 l-3,3 M2,-20 l3,3 m0,-3 l-3,3"/></g>
      </g></g>
      <g class="bot-bubble" opacity="0"></g>
      <g class="bot-say" opacity="0"></g>`;
    (layer || stage.L.bots).appendChild(this.g);
    this.flip = this.g.querySelector('.bot-flip');
    this.bodyEl = this.g.querySelector('.bot-body');
    this.shadow = this.g.querySelector('.bot-shadow');
    this.eyes = this.g.querySelector('.bot-eyes');
    this.xEyes = this.g.querySelector('.bot-x');
    this.bulb = this.g.querySelector('.bot-bulb');
    this.bubble = this.g.querySelector('.bot-bubble');
    this.sayEl = this.g.querySelector('.bot-say');
    this.pos = null;
    this.queue = [];
    this.hop = null;
    this.facing = 1;
    this.mood = 'idle';
    this.nextBlink = performance.now() + 1500 + Math.random() * 2500;
    this.setMood('idle');
    this.ticker = (t) => this.tick(t);
    stage.tickers.add(this.ticker);
  }

  destroy() { this.stage.tickers.delete(this.ticker); this.g.remove(); }

  place(p) { this.pos = [...p]; this.queue = []; this.hop = null; this.draw(this.pos, 0, 1, 1); }

  // target: [x,y] or () => [x,y] (resolved every frame, so moving tiles are tracked)
  hopTo(target, { onLand, landMood, arc, speed } = {}) {
    if (!this.pos) { const p = typeof target === 'function' ? target() : target; if (p) this.place(p); onLand?.(); return; }
    this.queue.push({ target, onLand, landMood, arc, speed });
  }

  // hop in place — "something happened here"
  bounce(onLand) { this.hopTo(() => this.pos, { onLand }); }

  // tiny hop in place: one tool call inside the current move
  nudge() { if (this.queue.length < 2) this.hopTo(() => this.pos, { arc: 7, speed: 1.8 }); }

  // speech bubble with the agent's own words about what it is doing
  say(text) {
    if (!text) { this.sayEl.setAttribute('opacity', 0); this.said = null; return; }
    const t = String(text).replace(/\s+/g, ' ').trim();
    const line = t.length > 44 ? t.slice(0, 43) + '…' : t;
    if (line === this.said) return;
    this.said = line;
    // to the right of the head, so it never sits where status pills stack above a platform
    const w = textW(line, 10.5) + 20, x = 15, y = -44;
    this.sayEl.innerHTML = `<g class="say-in" transform="translate(${x} ${y}) scale(${A(1 / this.scale)})"><rect x="0" y="2" width="${A(w)}" height="23" rx="11.5" fill="#1c1a17"/><rect x="0" y="0" width="${A(w)}" height="23" rx="11.5" fill="#fffdf8" stroke="${INK}" stroke-width="1.3"/><path d="M7,16 L-4,25 L14,20" fill="#fffdf8" stroke="${INK}" stroke-width="1.3" stroke-linejoin="round"/><rect x="5" y="14" width="10" height="6" fill="#fffdf8"/><text x="${A(w / 2)}" y="15.5" text-anchor="middle" font-size="10.5" font-weight="700" fill="${INK}">${esc(line)}</text></g>`;
    this.sayEl.setAttribute('opacity', 1);
  }

  setMood(m) {
    this.mood = m;
    const c = MOODS[m] || MOODS.idle;
    this.eyes.setAttribute('fill', c.eye);
    this.bulb.setAttribute('fill', c.bulb);
    this.xEyes.setAttribute('opacity', m === 'error' ? 1 : 0);
    this.eyes.setAttribute('opacity', m === 'error' ? 0 : 1);
    this.bubble.setAttribute('opacity', ['wait', 'sleep', 'done'].includes(m) ? 1 : 0);
    if (m === 'sleep') this.bubble.innerHTML = `<g transform="translate(13 -42)"><text font-size="11" font-weight="800" fill="#8b847a">z</text><text x="7" y="-8" font-size="9" font-weight="800" fill="#b0a698">z</text></g>`;
    if (m === 'done') this.bubble.innerHTML = `<g transform="translate(13 -44)"><rect x="-9" y="-10" width="18" height="17" rx="7" fill="#dcefd2" stroke="${INK}" stroke-width="1.3"/><path d="M-4 -1.5l3 3 5-5.5" fill="none" stroke="#24521c" stroke-width="2" stroke-linecap="round"/></g>`;
    if (m === 'wait') {
      this.bubble.innerHTML = `<g transform="translate(13 -44)"><rect x="-9" y="-10" width="18" height="17" rx="7" fill="#fbf6ef" stroke="${INK}" stroke-width="1.3"/><text x="0" y="3.5" text-anchor="middle" font-size="11" font-weight="800" fill="${INK}">?</text></g>`;
    }
  }

  tick(now) {
    const t = HOP.fps > 0 ? Math.floor((now * HOP.fps) / 1000) * (1000 / HOP.fps) : now;
    if (!this.pos) return;
    if (!this.hop && this.queue.length) {
      const q = this.queue.shift();
      const speed = Math.max(q.speed || 1, (this.queue.length + 1) / HOP.catchUp);
      this.hop = { ...q, from: [...this.pos], start: t, speed };
    }
    if (this.hop) {
      const h = this.hop, to = (typeof h.target === 'function' ? h.target() : h.target) || h.from;
      const total = (HOP.crouch + HOP.air + HOP.land) / h.speed, el = t - h.start;
      const c = HOP.crouch / h.speed, a = HOP.air / h.speed;
      if (to[0] !== h.from[0]) this.facing = to[0] > h.from[0] ? 1 : -1;
      let p = h.from, lift = 0, sx = 1, sy = 1;
      if (el < c) {
        const k = ease.out(el / c);
        sy = lerp(1, HOP.squash, k); sx = 1 / Math.sqrt(sy);
      } else if (el < c + a) {
        const u = (el - c) / a;
        const base = [lerp(h.from[0], to[0], u), lerp(h.from[1], to[1], u)];
        const rise = Math.max(0, h.from[1] - to[1]); // climbing → jump higher
        lift = 4 * ((h.arc ?? HOP.arc) + rise * 0.6) * u * (1 - u);
        p = base;
        sy = u < 0.5 ? lerp(HOP.stretch, 1, u * 2) : lerp(1, 1.05, (u - 0.5) * 2); sx = 1 / Math.sqrt(sy);
      } else if (el < total) {
        const k = clamp01((el - c - a) / (HOP.land / h.speed));
        p = to;
        sy = lerp(HOP.squash + 0.06, 1, ease.back(k)); sx = 1 / Math.sqrt(Math.max(0.5, sy));
      } else {
        p = to;
        this.pos = [...to];
        this.hop = null;
        if (h.landMood) this.setMood(h.landMood);
        h.onLand?.(to);
      }
      this.draw(p, lift, sx, sy);
      return;
    }
    // idle: breathe, follow a moving anchor, blink
    const breathe = this.mood === 'work' ? Math.sin(now / 140) * 0.8 : Math.sin(now / 520) * 1.1;
    if (now > this.nextBlink) { this.blinkUntil = now + 120; this.nextBlink = now + 2500 + Math.random() * 3000; }
    this.eyes.setAttribute('transform', this.mood === 'sleep' || now < (this.blinkUntil || 0) ? 'translate(0 -17.8) scale(1 .15) translate(0 17.8)' : '');
    if (this.mood === 'error') {
      const shake = Math.sin(now / 40) * Math.max(0, 1 - (now - (this.errAt || now)) / 500) * 2.5;
      this.draw(this.pos, 0, 1, 1, shake);
    } else this.draw(this.pos, 0, 1 + breathe * 0.01, 1 - breathe * 0.012);
  }

  error() { this.errAt = performance.now(); this.setMood('error'); }

  draw([x, y], lift, sx, sy, dx = 0) {
    const k = this.scale;
    this.g.setAttribute('transform', `translate(${A(x + dx)} ${A(y)}) scale(${k})`);
    this.bodyEl.setAttribute('transform', `translate(0 ${A(-lift / k)}) scale(${A(sx)} ${A(sy)})`);
    this.flip.setAttribute('transform', `scale(${this.facing} 1)`);
    const s = Math.max(0.45, 1 - lift / 90);
    this.shadow.setAttribute('rx', A(9 * s));
    this.shadow.setAttribute('ry', A(3.6 * s));
    this.shadow.setAttribute('opacity', A(0.22 * s));
    this.bubble.setAttribute('transform', `translate(0 ${A(-lift / k)})`);
    this.sayEl.setAttribute('transform', `translate(0 ${A(-lift / k)})`);
  }
}
