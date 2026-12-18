// Small DOM helpers, the icon set, and the motion helpers.
// All motion goes through the Web Animations API and touches only transform and opacity, so
// WebKit can hand it to the compositor and it stays smooth even while the main thread is busy.
import { lively, previewScale } from './harness.js';

// Line icons on a 24 px grid in the spirit of SF Symbols: round caps, even weight.
const paths = {
  reply: '<path d="M9.5 6.5 4.5 11.5l5 5"/><path d="M4.5 11.5h9.2a6 6 0 0 1 6 6v1"/>',
  mic: '<rect x="9" y="3" width="6" height="11.5" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>',
  up: '<path d="M12 19.5V5.5M6.5 11 12 5.5l5.5 5.5"/>',
  close: '<path d="M7 7l10 10M17 7 7 17"/>',
  check: '<path d="m5.5 12.5 4.2 4.2L18.5 7.5"/>',
  mac: '<rect x="4" y="5" width="16" height="11" rx="1.8"/><path d="M2.5 19h19"/>',
  lock: '<rect x="5.5" y="10.5" width="13" height="9.5" rx="2.3"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>',
  chevron: '<path d="m9.5 5.5 6.5 6.5-6.5 6.5"/>',
  now: '<circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="5.6"/><path d="M5.6 5.6a9.05 9.05 0 0 0 0 12.8M18.4 5.6a9.05 9.05 0 0 1 0 12.8"/>',
  folder: '<path d="M3.5 7.4a2 2 0 0 1 2-2h4.1l2.1 2.3h6.8a2 2 0 0 1 2 2v7.9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M3.5 10h17"/>',
  gear: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2.4" fill="currentColor" stroke="none"/>',
};

export function icon(name, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', ('i ' + className).trim());
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = paths[name] ?? '';
  return svg;
}

/** Replace every [data-icon] placeholder's contents with its icon. */
export function hydrateIcons(scope = document) {
  for (const holder of scope.querySelectorAll('[data-icon]')) {
    holder.replaceChildren(icon(holder.dataset.icon));
  }
}

export function setIcon(holder, name) {
  holder.dataset.icon = name;
  holder.replaceChildren(icon(name));
}

export function el(tag, className = '', text = '') {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text) item.textContent = text;
  return item;
}

export function button(label, iconName, className, onClick) {
  const control = el('button', className);
  control.type = 'button';
  if (iconName) control.append(icon(iconName));
  if (label) control.append(el('span', '', label));
  if (onClick) control.addEventListener('click', onClick);
  return control;
}

export function state(name) {
  const mark = el('i', 'state ' + name);
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}

/** What an agent is doing right now: teal text with a soft light passing over it (see .glint). */
export function doing(text, className = '') {
  const line = el('span', ('doing ' + className).trim(), text);
  const glint = el('span', 'glint');
  glint.setAttribute('aria-hidden', 'true');
  glint.append(el('span', '', text));
  line.append(glint);
  return line;
}

/** iOS applies :active styles only when the page listens for touches. */
export function installPress() {
  document.addEventListener('touchstart', () => {}, { passive: true });
}

// ---------- Motion ----------
export const EASE = 'cubic-bezier(.2, .8, .2, 1)';
export const EASE_IN = 'cubic-bezier(.4, 0, 1, 1)';
export const GLIDE = 'cubic-bezier(.32, .72, 0, 1)';

/** Run a Web Animation when motion is allowed; returns the animation or null. */
export function play(node, keyframes, options = {}) {
  if (!lively() || !node?.animate) return null;
  return node.animate(keyframes, { duration: 240, easing: EASE, ...options });
}

/** Resolves true when the animation ran to the end (or there was none), false if it was cancelled. */
export const settled = animation => (animation ? animation.finished.then(() => true, () => false) : Promise.resolve(true));

export function fadeIn(node, { y = 8, duration = 280, delay = 0 } = {}) {
  return play(node, [
    { opacity: 0, transform: `translate3d(0, ${y}px, 0)` },
    { opacity: 1, transform: 'translate3d(0, 0, 0)' },
  ], { duration, delay, fill: 'backwards' });
}

export function fadeOut(node, { duration = 160, scale = 1, y = 0 } = {}) {
  return play(node, [
    { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    { opacity: 0, transform: `translate3d(0, ${y}px, 0) scale(${scale})` },
  ], { duration, easing: EASE_IN, fill: 'forwards' });
}

// FLIP: make a layout change at once, then slide everything that moved from where it was to where
// it is now. Only transforms animate; nothing animates height.
const shifting = new WeakMap();
function after(node) {
  const out = [];
  for (let at = node; at?.parentElement && !at.classList.contains('page'); at = at.parentElement) {
    for (let next = at.nextElementSibling; next; next = next.nextElementSibling) out.push(next);
  }
  return out;
}

export function reflow(anchor, change, { duration = 320 } = {}) {
  if (!lively()) {
    change();
    return Promise.resolve();
  }
  const nodes = after(anchor);
  const before = nodes.map(node => node.getBoundingClientRect());
  for (const node of nodes) shifting.get(node)?.cancel();
  change();
  const runs = [];
  nodes.forEach((node, index) => {
    const was = before[index];
    if (!node.isConnected || node.hidden || !(was.width || was.height)) return;
    const dy = (was.top - node.getBoundingClientRect().top) / previewScale;
    if (Math.abs(dy) < .5) return;
    const run = node.animate([
      { transform: `translate3d(0, ${dy}px, 0)` },
      { transform: 'translate3d(0, 0, 0)' },
    ], { duration, easing: EASE });
    shifting.set(node, run);
    runs.push(settled(run));
  });
  return Promise.all(runs);
}
