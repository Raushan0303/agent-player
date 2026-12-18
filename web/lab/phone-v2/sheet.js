// A Liquid Glass bottom sheet: inset from the screen edges with corners concentric to the device,
// a grabber you can drag down to dismiss, and a spring back when you let go short of that.
import { gsap } from 'gsap';
import { lens } from './glass.js';
import { dur, lively, previewScale } from './harness.js';

const page = document.getElementById('scroller');
const dock = document.getElementById('dock');
const scrim = document.getElementById('scrim');
const sheet = document.getElementById('sheet');
const body = document.getElementById('sheet-body');
const grab = document.getElementById('sheet-grab');
const closer = document.getElementById('sheet-close');

let trigger = null, open = false, drag = null;
const moveTo = gsap.quickSetter(sheet, 'y', 'px');
const dim = gsap.quickSetter(scrim, 'opacity');

lens(sheet, { bezel: .62, strength: .42, depth: 1.4, ior: 1.6 });

export const sheetOpen = () => open;

export function openSheet(render, source) {
  trigger = source ?? document.activeElement;
  body.replaceChildren();
  render(body);
  open = true;
  sheet.hidden = false;
  scrim.hidden = false;
  page.inert = true;
  dock.inert = true;
  body.scrollTop = 0;
  sheet.focus({ preventScroll: true });
  gsap.killTweensOf([sheet, scrim]);
  const height = sheet.offsetHeight;
  if (lively()) {
    gsap.fromTo(scrim, { opacity: 0 }, { opacity: 1, duration: .45, ease: 'power2.out' });
    gsap.fromTo(sheet, { y: height + 40 }, { y: 0, duration: .72, ease: 'expo.out' });
    gsap.from(body.children, { y: 26, opacity: 0, duration: .6, stagger: .035, ease: 'expo.out', delay: .06, clearProps: 'opacity,transform' });
  } else {
    gsap.set(scrim, { opacity: 1 });
    gsap.set(sheet, { y: 0 });
  }
}

export function closeSheet() {
  if (!open) return;
  open = false;
  drag = null;
  page.inert = false;
  dock.inert = false;
  gsap.killTweensOf([sheet, scrim]);
  const finish = () => {
    sheet.hidden = true;
    scrim.hidden = true;
    if (trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
  };
  if (lively() || dur(1)) {
    gsap.to(scrim, { opacity: 0, duration: dur(.32), ease: 'power2.out' });
    gsap.to(sheet, { y: sheet.offsetHeight + 40, duration: dur(.36), ease: 'power3.in', onComplete: finish });
  } else {
    finish();
  }
}

closer.addEventListener('click', closeSheet);
scrim.addEventListener('click', closeSheet);

// Drag the grabber (or the top of the sheet) down to dismiss.
function start(event) {
  if (!open || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
  if (event.target.closest('button, a, input, textarea')) return;
  gsap.killTweensOf([sheet, scrim]);
  grab.setPointerCapture(event.pointerId);
  drag = { id: event.pointerId, y: event.clientY, t: event.timeStamp, vy: 0, last: event.clientY, lt: event.timeStamp, height: sheet.offsetHeight, offset: gsap.getProperty(sheet, 'y') };
}
grab.addEventListener('pointerdown', start);
grab.addEventListener('pointermove', event => {
  if (drag?.id !== event.pointerId) return;
  let y = drag.offset + (event.clientY - drag.y) / previewScale;
  if (y < 0) y = -Math.sqrt(-y) * 2.2;  // rubber band when pulled up
  moveTo(y);
  dim(Math.max(0, 1 - Math.max(0, y) / drag.height));
  const dt = event.timeStamp - drag.lt;
  if (dt > 0) drag.vy = (event.clientY - drag.last) / previewScale / dt;
  drag.last = event.clientY;
  drag.lt = event.timeStamp;
});
function end(event) {
  if (drag?.id !== event.pointerId) return;
  const moved = (event.clientY - drag.y) / previewScale;
  const flick = drag.vy > .55 && moved > 24;
  const far = moved > Math.min(140, drag.height * .3);
  drag = null;
  if (event.type === 'pointerup' && (far || flick)) return closeSheet();
  gsap.to(scrim, { opacity: 1, duration: dur(.3), ease: 'power2.out' });
  gsap.to(sheet, { y: 0, duration: lively() ? .8 : dur(.2), ease: 'elastic.out(1, .62)' });
}
grab.addEventListener('pointerup', end);
grab.addEventListener('pointercancel', end);

// Keep keyboard focus inside the open sheet.
sheet.addEventListener('keydown', event => {
  if (event.key !== 'Tab') return;
  const items = [...sheet.querySelectorAll('button:not(:disabled), [href], input, textarea')];
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (event.shiftKey && (document.activeElement === first || document.activeElement === sheet)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});
