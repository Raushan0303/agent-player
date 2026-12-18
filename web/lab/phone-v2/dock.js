// The floating controls: the "Tell Vesper" capsule above an icon tab bar. The capsule is also where
// every send waits four seconds, with a countdown and Undo, before anything leaves the phone.
import { lively } from './harness.js';
import { EASE, EASE_IN, play, setIcon } from './ui.js';

const screen = document.getElementById('screen');
const scroller = document.getElementById('scroller');
const dock = document.getElementById('dock');
const accessory = document.getElementById('accessory');
const tabbar = document.getElementById('tabbar');
const pill = tabbar.querySelector('.tab-pill');
const tabs = [...tabbar.querySelectorAll('.tab')];
const faces = {
  input: document.getElementById('tell'),
  pending: document.getElementById('pending'),
  done: document.getElementById('done'),
};
const field = document.getElementById('tell-field');
const mic = document.getElementById('tell-mic');
const send = document.getElementById('tell-send');
const ringHalves = [...faces.pending.querySelectorAll('.ring-half i')];  // right, then left
const ringSeconds = faces.pending.querySelector('.ring-seconds');

let selected = 0;
let current = faces.input;
let onTabChange = () => {};

// ---------- Tabs ----------
function placePill() {
  pill.style.transform = `translate3d(${tabs[selected].offsetLeft}px, 0, 0)`;
}

function select(index, user = true) {
  if (index === selected) {
    if (user) scroller.scrollTo({ top: 0, behavior: lively() ? 'smooth' : 'auto' });
    return;
  }
  selected = index;
  tabs.forEach((tab, i) => tab.setAttribute('aria-selected', String(i === index)));
  placePill();
  onTabChange(tabs[index].dataset.tab);
}

// ---------- The capsule's three faces: input, countdown, done ----------
function show(name, text) {
  const next = faces[name];
  if (name === 'done') next.querySelector('.done-copy').textContent = text;
  if (next === current) return;
  const previous = current;
  current = next;
  for (const run of [...previous.getAnimations(), ...next.getAnimations()]) run.cancel();
  next.hidden = false;
  const leave = play(previous, [
    { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    { opacity: 0, transform: 'translate3d(0, -4px, 0)' },
  ], { duration: 140, easing: EASE_IN, fill: 'forwards' });
  play(next, [
    { opacity: 0, transform: 'translate3d(0, 6px, 0)' },
    { opacity: 1, transform: 'translate3d(0, 0, 0)' },
  ], { duration: 260, delay: 60, easing: EASE, fill: 'backwards' });
  if (!leave) {
    previous.hidden = true;
    return;
  }
  leave.finished.then(() => {
    if (current !== previous) previous.hidden = true;
    leave.cancel();
  }, () => {});
}

// ---------- The four-second safety window ----------
let pending = null;
let blocked = [];
let ringRuns = [];
export const isPending = () => !!pending;

// The ring drains clockwise from twelve o'clock: the right half-ring turns away during the first two
// seconds, the left one during the last two. `drained` runs from 0 (full) to 1 (empty).
function paintRing(drained) {
  const [right, left] = ringHalves;
  right.style.transform = `rotate(${45 + 180 * Math.min(1, drained * 2)}deg)`;
  left.style.transform = `rotate(${45 + 180 * Math.max(0, drained * 2 - 1)}deg)`;
}
function stopRing() {
  for (const run of ringRuns) run.cancel();
  ringRuns = [];
  paintRing(0);
}
function startRing() {
  stopRing();
  if (!lively()) return;
  const [right, left] = ringHalves;
  const turn = [{ transform: 'rotate(45deg)' }, { transform: 'rotate(225deg)' }];
  ringRuns = [
    right.animate(turn, { duration: 2000, easing: 'linear', fill: 'forwards' }),
    left.animate(turn, { duration: 2000, delay: 2000, easing: 'linear', fill: 'both' }),
  ];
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
  dock.classList.add('busy');
  faces.pending.querySelector('.pending-title').textContent = title;
  faces.pending.querySelector('.pending-sub').textContent = sub;
  pending = { complete, undo, done, deadline: performance.now() + 4000, timer: 0, shown: 0 };
  startRing();
  show('pending');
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
    if (!lively()) paintRing(1 - seconds / 4);
  }
  pending.timer = setTimeout(tick, Math.max(16, left - (seconds - 1) * 1000));
}

function finish(cancelled) {
  const action = pending;
  if (!action) return;
  clearTimeout(action.timer);
  pending = null;
  stopRing();
  accessory.classList.remove('is-pending');
  dock.classList.remove('busy');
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

/** A short confirmation in the capsule, for things that need no Undo. */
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
// A local preview of dictation: no microphone is touched; a sample sentence appears to edit.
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
  placePill();
  new ResizeObserver(placePill).observe(tabbar);
  requestAnimationFrame(() => requestAnimationFrame(() => tabbar.classList.add('ready')));
  tabs.forEach((tab, index) => tab.addEventListener('click', () => select(index)));

  mic.addEventListener('click', listen);
  field.addEventListener('input', () => { stopListening(); sync(); });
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
