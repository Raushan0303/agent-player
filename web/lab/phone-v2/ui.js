// Small DOM helpers, the icon set and the gel press used by every control.
import { gsap } from 'gsap';
import { dur, lively } from './harness.js';

// Line icons drawn on a 24 px grid in the spirit of SF Symbols: round caps, even weight.
const paths = {
  reply: '<path d="M9.5 6.5 4.5 11.5l5 5"/><path d="M4.5 11.5h9.2a6 6 0 0 1 6 6v1"/>',
  bubble: '<path d="M12 4.6c4.4 0 8 3 8 6.8s-3.6 6.8-8 6.8c-1.05 0-2.05-.16-2.97-.47L5 19.4l1.2-3.36C4.83 14.83 4 13.2 4 11.4 4 7.6 7.6 4.6 12 4.6Z"/>',
  mic: '<rect x="9" y="3" width="6" height="11.5" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>',
  up: '<path d="M12 19.5V5.5M6.5 11 12 5.5l5.5 5.5"/>',
  close: '<path d="M7 7l10 10M17 7 7 17"/>',
  check: '<path d="m5.5 12.5 4.2 4.2L18.5 7.5"/>',
  mac: '<rect x="4" y="5" width="16" height="11" rx="1.8"/><path d="M2.5 19h19"/>',
  edit: '<path d="M13.5 3.5H7.2a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9.6a2 2 0 0 0 2-2V8.8z"/><path d="M13.5 3.5v5.3h5.3"/><path d="m9.6 16.6.5-2.3 3.9-3.9 1.8 1.8-3.9 3.9z"/>',
  database: '<ellipse cx="12" cy="6" rx="7" ry="2.8"/><path d="M5 6v12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8V6"/><path d="M5 12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8"/>',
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

// Gel: a pressed control squishes like a drop of liquid (a little wider, a little shorter), blooms
// where the finger lands, then springs back past its rest size and settles.
const held = new Set();
function press(target, event) {
  if (target.disabled || target.getAttribute('aria-disabled') === 'true') return;
  const box = target.getBoundingClientRect();
  target.style.setProperty('--px', ((event.clientX - box.left) / box.width * 100).toFixed(1) + '%');
  target.style.setProperty('--py', ((event.clientY - box.top) / box.height * 100).toFixed(1) + '%');
  if (!target.querySelector(':scope > .shine')) target.append(el('i', 'shine'));
  target.classList.add('pressed');
  held.add(target);
  const round = target.classList.contains('round');
  const wide = box.width > 200;
  gsap.to(target, {
    scaleX: round ? .9 : wide ? 1.015 : 1.035,
    scaleY: round ? .9 : wide ? .965 : .92,
    duration: dur(.16), ease: 'power2.out', overwrite: 'auto',
  });
}
function release() {
  for (const target of held) {
    target.classList.remove('pressed');
    gsap.to(target, {
      scaleX: 1, scaleY: 1,
      duration: lively() ? .9 : dur(.2),
      ease: 'elastic.out(1.15, .36)', overwrite: 'auto',
    });
  }
  held.clear();
}
export function installGel(scope) {
  scope.addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target.closest('.gel');
    if (target && scope.contains(target)) press(target, event);
  });
  addEventListener('pointerup', release);
  addEventListener('pointercancel', release);
  scope.addEventListener('scroll', release, { capture: true, passive: true });
}

/** A brief gel wobble for a capsule whose content just changed. */
export function wobble(target, amount = 1) {
  if (!lively()) return;
  gsap.fromTo(target, { scaleX: 1 + .03 * amount, scaleY: 1 - .05 * amount }, {
    scaleX: 1, scaleY: 1, duration: .85, ease: 'elastic.out(1.1, .35)', overwrite: 'auto',
  });
}
