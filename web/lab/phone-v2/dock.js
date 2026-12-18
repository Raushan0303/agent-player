// The floating control layer: a Liquid Glass tab bar with the "Tell Vesper" accessory above it.
// Scrolling down minimises the tab bar to a circle and slides the accessory down beside it, the
// iOS 26 tab bar pattern. Scrolling back up restores both. The accessory is also where every send waits
// four seconds with Undo before anything leaves the phone.
import { gsap } from 'gsap';
import { lens } from './glass.js';
import { dur, lively } from './harness.js';
import { setIcon, wobble } from './ui.js';

const screen = document.getElementById('screen');
const scroller = document.getElementById('scroller');
const dock = document.getElementById('dock');
const accessory = document.getElementById('accessory');
const tabbar = document.getElementById('tabbar');
const edge = screen.querySelector('.edge-bottom');
const lozenge = tabbar.querySelector('.lozenge');
const tabs = [...tabbar.querySelectorAll('.tab')];
const labels = tabs.map(tab => tab.querySelector('.tab-label'));
const icons = tabs.map(tab => tab.querySelector('.tab-icon'));
let drop = 7.5;  // half of the label line plus the gap, measured in measure()
const faces = {
  input: document.getElementById('tell'),
  pending: document.getElementById('pending'),
  done: document.getElementById('done'),
};
const field = document.getElementById('tell-field');
const mic = document.getElementById('tell-mic');
const send = document.getElementById('tell-send');
const ringFill = faces.pending.querySelector('.ring-fill');
const ringSeconds = faces.pending.querySelector('.ring-seconds');
const RING = 2 * Math.PI * 13;

const TAB_H = 62, ACC_H = 52, MINI = 52, GAP = 10;
const morph = { p: 0 };
let width = 0, item = 0, collapsed = false, selected = 0;
let tabLens, accessoryLens, onTabChange = () => {};
let current = faces.input;

const lerp = (a, b, t) => a + (b - a) * t;
const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

// ---------- Geometry ----------
function apply() {
  const p = morph.p;
  const tw = clamp(lerp(width, MINI, p), MINI, width + 8);
  const th = clamp(lerp(TAB_H, MINI, p), MINI - 2, TAB_H + 3);
  tabbar.style.width = tw + 'px';
  tabbar.style.height = th + 'px';
  tabbar.style.borderRadius = th / 2 + 'px';

  const ax = lerp(0, MINI + GAP, p);
  const ay = lerp(TAB_H + GAP, 0, p);
  const aw = Math.max(140, lerp(width, width - MINI - GAP, p));
  accessory.style.left = ax + 'px';
  accessory.style.bottom = ay + 'px';
  accessory.style.width = aw + 'px';

  const fade = clamp(1 - p * 2.4);
  const center = 4 + (selected + .5) * item;
  const shift = lerp(0, MINI / 2 - center, clamp(p, 0, 1.1));
  tabs.forEach((tab, index) => {
    if (index === selected) {
      gsap.set(tab, { x: shift, opacity: 1 });
      labels[index].style.opacity = fade;
      gsap.set(icons[index], { y: lerp(0, drop, clamp(p, 0, 1.1)) });
    } else {
      gsap.set(tab, { x: 0, opacity: clamp(1 - p * 1.9) });
      labels[index].style.opacity = '';
      gsap.set(icons[index], { y: 0 });
    }
  });
  gsap.set(lozenge, { x: 4 + selected * item + shift, opacity: fade });

  edge.style.setProperty('--dock-h', lerp(TAB_H + GAP + ACC_H, MINI, clamp(p)).toFixed(1) + 'px');
  tabLens?.update(tw, th, th / 2);
  accessoryLens?.update(aw, ACC_H, ACC_H / 2);
}

function measure() {
  width = dock.clientWidth;
  drop = (labels[0].offsetHeight + 3) / 2;
  item = (width - 8) / 3;
  tabs.forEach((tab, index) => {
    tab.style.left = 4 + index * item + 'px';
    tab.style.width = item + 'px';
  });
  lozenge.style.width = item + 'px';
  apply();
}

export function setCollapsed(next, instant = false) {
  if (next === collapsed && !instant) return;
  collapsed = next;
  dock.classList.toggle('mini', next);
  tabbar.setAttribute('aria-label', next ? 'Sections, minimised: tap to expand' : 'Sections');
  gsap.to(morph, {
    p: next ? 1 : 0,
    duration: instant ? 0 : dur(next ? .6 : .72),
    ease: next ? 'back.out(1.05)' : 'back.out(1.35)',
    overwrite: true,
    onUpdate: apply,
  });
}
export const isCollapsed = () => collapsed;

// Collapse after a deliberate scroll down; come back on any deliberate scroll up, or near the top.
let anchor = 0;
function follow() {
  const y = scroller.scrollTop;
  if (y < 36) {
    anchor = y;
    setCollapsed(false);
    return;
  }
  if (collapsed) {
    if (y > anchor) anchor = y;
    else if (anchor - y > 28) { anchor = y; setCollapsed(false); }
  } else {
    if (y < anchor) anchor = y;
    else if (y - anchor > 28) { anchor = y; setCollapsed(true); }
  }
}

// Adaptive tint: the glass warms over the amber asks and cools over working agents.
let tintFrame = 0, tone = '';
const zones = [['needs', 'warm'], ['permissions', 'warm'], ['working', 'teal'], ['review', '']];
function adapt() {
  tintFrame = 0;
  const line = accessory.getBoundingClientRect().top;
  let next = '';
  if (!document.getElementById('page-now').hidden) {
    for (const [id, value] of zones) {
      const block = document.getElementById(id);
      if (block.hidden) continue;
      const box = block.getBoundingClientRect();
      if (box.top < line + 30 && box.bottom > line) next = value;
    }
  }
  if (next === tone) return;
  tone = next;
  for (const glass of [accessory, tabbar]) {
    if (tone) glass.dataset.tint = tone;
    else delete glass.dataset.tint;
  }
}
export const retint = () => { if (!tintFrame) tintFrame = requestAnimationFrame(adapt); };

// ---------- Tabs ----------
function select(index, user = true) {
  if (index === selected) {
    if (user) scroller.scrollTo({ top: 0, behavior: lively() ? 'smooth' : 'auto' });
    return;
  }
  const from = selected;
  selected = index;
  tabs.forEach((tab, i) => tab.setAttribute('aria-selected', String(i === index)));
  const target = 4 + index * item;
  if (lively()) {
    // The selection travels like a drop of liquid: it stretches toward the new tab and settles.
    gsap.timeline({ onComplete: apply })
      .to(lozenge, { x: target, duration: .62, ease: 'back.out(1.5)' }, 0)
      .to(lozenge, { scaleX: 1 + Math.min(.32, Math.abs(index - from) * .16), scaleY: .9, duration: .16, ease: 'power2.out' }, 0)
      .to(lozenge, { scaleX: 1, scaleY: 1, duration: .7, ease: 'elastic.out(1.1, .4)' }, .16);
  } else {
    apply();
  }
  onTabChange(tabs[index].dataset.tab);
}

// ---------- The four-second safety window ----------
let pending = null;
let blocked = [];
export const isPending = () => !!pending;

function show(name, text) {
  const next = faces[name];
  if (name === 'done') next.querySelector('.done-copy').textContent = text;
  if (next === current) return;
  const previous = current;
  current = next;
  next.hidden = false;
  gsap.killTweensOf([previous, next]);
  if (lively()) {
    gsap.fromTo(next, { opacity: 0, y: 12 }, { opacity: 1, y: 0, duration: .5, ease: 'expo.out', clearProps: 'opacity,transform' });
    gsap.to(previous, {
      opacity: 0, y: -10, duration: .2, ease: 'power2.in',
      onComplete() { previous.hidden = true; gsap.set(previous, { clearProps: 'opacity,transform' }); },
    });
    wobble(accessory, .9);
  } else {
    previous.hidden = true;
  }
}

/**
 * Hold an outgoing action for four seconds with Undo. Nothing is sent until the window closes.
 * Returns false (and does nothing) while another action is already waiting.
 */
export function queue({ title = 'Sending…', sub = '', complete, undo, done = 'Sent' }) {
  if (pending) return false;
  stopListening();
  blocked = [...screen.querySelectorAll('[data-commit]:not(:disabled)')];
  for (const control of blocked) control.disabled = true;
  accessory.classList.add('is-pending');
  faces.pending.querySelector('.pending-title').textContent = title;
  faces.pending.querySelector('.pending-sub').textContent = sub;
  const deadline = performance.now() + 4000;
  pending = { complete, undo, done, deadline, timer: 0, shown: 0 };
  gsap.killTweensOf(ringFill);
  ringFill.style.strokeDashoffset = '0';
  if (lively()) gsap.to(ringFill, { strokeDashoffset: RING, duration: 4, ease: 'none' });
  show('pending');
  if (collapsed) setCollapsed(false);
  tick();
  return true;
}

function tick() {
  if (!pending) return;
  const left = pending.deadline - performance.now();
  if (left <= 0) return finish(false);
  const seconds = Math.ceil(left / 1000);
  if (seconds !== pending.shown) {
    pending.shown = seconds;
    ringSeconds.textContent = seconds;
    if (!lively()) ringFill.style.strokeDashoffset = String(RING * (1 - seconds / 4));
  }
  pending.timer = setTimeout(tick, Math.max(16, left - (seconds - 1) * 1000));
}

function finish(cancelled) {
  const action = pending;
  if (!action) return;
  clearTimeout(action.timer);
  pending = null;
  gsap.killTweensOf(ringFill);
  accessory.classList.remove('is-pending');
  for (const control of blocked) if (control.isConnected) control.disabled = false;
  blocked = [];
  if (cancelled) {
    show('input');
    action.undo?.();
    return;
  }
  action.complete?.();
  show('done', action.done);
  setTimeout(() => { if (!pending && current === faces.done) show('input'); }, 1900);
}
document.getElementById('undo').addEventListener('click', () => finish(true));

/** A short confirmation in the accessory, for things that need no Undo. */
export function notify(text) {
  if (pending) return;
  show('done', text);
  setTimeout(() => { if (!pending && current === faces.done) show('input'); }, 1700);
}

// ---------- Tell Vesper ----------
let listenTimer = 0, listening = false;
function sync() {
  const empty = !field.value.trim();
  send.hidden = empty;
  mic.hidden = !empty && !listening;
}
function stopListening() {
  if (!listening) return;
  clearTimeout(listenTimer);
  listening = false;
  accessory.classList.remove('listening-on');
  mic.setAttribute('aria-pressed', 'false');
  mic.setAttribute('aria-label', 'Speak to Vesper');
  setIcon(mic, 'mic');
  field.placeholder = 'Tell Vesper…';
  sync();
}
// A local preview of dictation: no microphone is touched, a sample sentence appears to edit.
function listen() {
  if (listening) return stopListening();
  listening = true;
  accessory.classList.add('listening-on');
  mic.setAttribute('aria-pressed', 'true');
  mic.setAttribute('aria-label', 'Stop listening');
  setIcon(mic, 'stop');
  field.placeholder = 'Listening…';
  listenTimer = setTimeout(() => {
    stopListening();
    field.value = 'Which agents are still working?';
    sync();
  }, lively() ? 1500 : 0);
}

export function initDock({ onTab }) {
  onTabChange = onTab;
  const glass = { manual: true, bezel: .9, strength: 1.4, depth: 1.5, ior: 1.75, dispersion: .1, frost: 5 };
  tabLens = lens(tabbar, glass);
  accessoryLens = lens(accessory, glass);
  measure();
  new ResizeObserver(measure).observe(dock);

  tabs.forEach((tab, index) => tab.addEventListener('click', event => {
    if (collapsed) {
      event.preventDefault();
      setCollapsed(false);
      return;
    }
    select(index);
  }));

  scroller.addEventListener('scroll', () => { follow(); retint(); }, { passive: true });
  retint();

  mic.addEventListener('click', listen);
  field.addEventListener('input', () => { stopListening(); sync(); });
  field.addEventListener('focus', () => setCollapsed(false));
  faces.input.addEventListener('submit', event => {
    event.preventDefault();
    const text = field.value.trim();
    if (!text) return;
    field.blur();
    const started = queue({
      title: 'Sending to Vesper…',
      sub: '“' + text + '”',
      done: 'Vesper has it',
      complete() { field.value = ''; sync(); },
      undo() { field.value = text; sync(); },
    });
    if (started) { field.value = ''; sync(); }
  });
  sync();
}

export function selectTab(name) {
  const index = tabs.findIndex(tab => tab.dataset.tab === name);
  if (index >= 0) select(index, false);
}

export const dockParts = { accessory, tabbar, dock };
