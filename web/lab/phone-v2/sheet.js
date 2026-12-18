// The detail sheet: a solid surface inset from the screen edges, with corners concentric to the device.
// It glides up without a bounce. Drag the grabber down past about 30%, or flick it, to close; let go
// short of that and it settles back. Every move is a transform on the sheet and opacity on the scrim.
import { lively, previewScale } from './harness.js';
import { GLIDE } from './ui.js';

const page = document.getElementById('scroller');
const dock = document.getElementById('dock');
const scrim = document.getElementById('scrim');
const sheet = document.getElementById('sheet');
const body = document.getElementById('sheet-body');
const grab = document.getElementById('sheet-grab');
const closer = document.getElementById('sheet-close');

let trigger = null, open = false, drag = null;

export const sheetOpen = () => open;

const sheetY = () => new DOMMatrixReadOnly(getComputedStyle(sheet).transform).m42;
const scrimOpacity = () => parseFloat(getComputedStyle(scrim).opacity);
function setY(y) { sheet.style.transform = y ? `translate3d(0, ${y}px, 0)` : ''; }
function setDim(value) { scrim.style.opacity = value >= 1 ? '' : String(value); }
function stop() {
  for (const run of [...sheet.getAnimations(), ...scrim.getAnimations()]) run.cancel();
}

export function openSheet(render, source) {
  trigger = source ?? document.activeElement;
  body.replaceChildren();
  render(body);
  open = true;
  drag = null;
  stop();
  setY(0);
  setDim(1);
  sheet.hidden = false;
  scrim.hidden = false;
  page.inert = true;
  dock.inert = true;
  body.scrollTop = 0;
  sheet.focus({ preventScroll: true });
  if (!lively()) return;
  const height = sheet.offsetHeight;
  sheet.animate([{ transform: `translate3d(0, ${height + 24}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }], { duration: 420, easing: GLIDE });
  scrim.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 280, easing: 'ease-out' });
}

/** Close the sheet; `velocity` (px/ms) carries a flick through. */
export function closeSheet(velocity = 0) {
  if (!open) return;
  open = false;
  drag = null;
  page.inert = false;
  dock.inert = false;
  const finish = () => {
    if (open) return;
    stop();
    sheet.hidden = true;
    scrim.hidden = true;
    setY(0);
    setDim(1);
    if (trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
  };
  if (!lively()) return finish();
  const from = sheetY();
  const dim = scrimOpacity();
  stop();
  const to = sheet.offsetHeight + 24;
  const duration = Math.round(Math.min(320, Math.max(180, (to - from) / Math.max(velocity, 1.6))));
  setY(to);
  setDim(0);
  const run = sheet.animate([{ transform: `translate3d(0, ${from}px, 0)` }, { transform: `translate3d(0, ${to}px, 0)` }], { duration, easing: 'cubic-bezier(.3, .7, .4, 1)' });
  scrim.animate([{ opacity: dim }, { opacity: 0 }], { duration, easing: 'linear' });
  run.finished.then(finish, () => {});
}

closer.addEventListener('click', () => closeSheet());
scrim.addEventListener('click', () => closeSheet());

// Drag the grabber strip at the top of the sheet down to dismiss.
function start(event) {
  if (!open || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
  if (event.target.closest('button, a, input, textarea')) return;
  const offset = sheetY();
  const dim = scrimOpacity();
  stop();
  setY(offset);
  setDim(dim);
  grab.setPointerCapture(event.pointerId);
  sheet.style.willChange = 'transform';
  drag = { id: event.pointerId, y: event.clientY, offset, height: sheet.offsetHeight, vy: 0, last: event.clientY, lt: event.timeStamp };
}
grab.addEventListener('pointerdown', start);
grab.addEventListener('pointermove', event => {
  if (drag?.id !== event.pointerId) return;
  let y = drag.offset + (event.clientY - drag.y) / previewScale;
  if (y < 0) y = -Math.sqrt(-y) * 2.2;  // rubber band when pulled up
  setY(y);
  setDim(Math.max(0, 1 - Math.max(0, y) / drag.height));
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
  const velocity = drag.vy;
  drag = null;
  sheet.style.willChange = '';
  if (event.type === 'pointerup' && (far || flick)) return closeSheet(velocity);
  // Settle back.
  const from = sheetY();
  const dim = scrimOpacity();
  setY(0);
  setDim(1);
  if (!lively()) return;
  sheet.animate([{ transform: `translate3d(0, ${from}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }], { duration: 340, easing: GLIDE });
  scrim.animate([{ opacity: dim }, { opacity: 1 }], { duration: 240, easing: 'ease-out' });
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
