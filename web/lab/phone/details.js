import { gsap } from 'gsap';
import { duration, previewScale } from './harness.js';
import { button, el, glyph, icon, notify, projectLabel, queue } from './ui.js';

const home = document.querySelector('#home');
const overlay = document.querySelector('#overlay');
const sheet = document.querySelector('#sheet');
const details = document.querySelector('#details');
const scrim = overlay.querySelector('.scrim');
const closeButton = sheet.querySelector('.close');
const handle = sheet.querySelector('.handle');

let trigger, drag, revealed;
closeButton.append(icon('close'));
closeButton.addEventListener('click', closeSheet);
scrim.addEventListener('click', closeSheet);

function settle(open) {
  overlay.inert = !open;
  const timing = { duration: duration(open ? .43 : .28), ease: open ? 'power3.out' : 'power2.inOut', overwrite: true };
  gsap.to(scrim, { ...timing, opacity: open ? 1 : 0 });
  gsap.to(sheet, { ...timing, y: open ? 0 : sheet.offsetHeight, onComplete() {
    if (!open) {
      overlay.hidden = true;
      home.inert = false;
      if (trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
      else document.querySelector('#feedback button')?.focus({ preventScroll: true });
    }
  } });
}

export function closeSheet() {
  if (overlay.hidden) {
    revealed?.snap(false);
    return;
  }
  drag = null;
  settle(false);
}

function showSheet(entry, source, review) {
  const { session, project } = entry;
  const working = session.state === 'working';
  const title = el('h2', '', session.title);
  title.id = 'sheet-title';
  const state = el('div', 'sheet-state', working ? 'Working' : 'To review');
  state.prepend(glyph(session.state));
  details.replaceChildren(projectLabel(project), state, title);
  if (working) {
    details.append(el('p', 'doing', session.doing));
    for (const agent of session.agents ?? []) {
      const line = el('div', 'agent');
      const copy = el('div', '', agent.name);
      copy.append(el('span', 'doing', agent.doing));
      line.append(glyph(agent.state), copy);
      details.append(line);
    }
  } else {
    details.append(el('p', '', session.ask.text));
  }
  const actions = el('div', 'actions');
  actions.append(button('Open on Mac', 'mac', 'action', () => {
    closeSheet();
    queue({ complete: () => notify('Opened on Mac') });
  }));
  if (!working) {
    actions.append(button('Mark reviewed', 'check', 'action primary', () => {
      closeSheet();
      review();
    }));
  }
  details.append(actions);
  trigger = source;
  home.inert = true;
  overlay.inert = false;
  overlay.hidden = false;
  sheet.scrollTop = 0;
  sheet.focus({ preventScroll: true });
  gsap.set(sheet, { y: sheet.offsetHeight });
  gsap.set(scrim, { opacity: 0 });
  settle(true);
}

sheet.addEventListener('keydown', event => {
  if (event.key !== 'Tab') return;
  const last = details.querySelector('.actions').lastElementChild;
  const active = document.activeElement;
  if (event.shiftKey && (active === closeButton || active === sheet)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    closeButton.focus();
  }
});

const moveSheet = gsap.quickSetter(sheet, 'y', 'px');
const dim = gsap.quickSetter(scrim, 'opacity');
handle.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0) return;
  gsap.killTweensOf([sheet, scrim]);
  handle.setPointerCapture(event.pointerId);
  drag = { id: event.pointerId, start: event.clientY, time: event.timeStamp, height: sheet.offsetHeight, offset: gsap.getProperty(sheet, 'y') };
});
handle.addEventListener('pointermove', event => {
  if (drag?.id !== event.pointerId) return;
  const y = Math.max(0, drag.offset + (event.clientY - drag.start) / previewScale);
  moveSheet(y);
  dim(Math.max(0, 1 - y / drag.height));
});
function drop(event) {
  if (drag?.id !== event.pointerId) return;
  const distance = (event.clientY - drag.start) / previewScale;
  const flick = distance > 24 && distance / (event.timeStamp - drag.time) > .55;
  const dismiss = distance > Math.min(100, drag.height * .27) || flick;
  drag = null;
  settle(event.type !== 'pointerup' || !dismiss);
}
handle.addEventListener('pointerup', drop);
handle.addEventListener('pointercancel', drop);

document.addEventListener('pointerdown', event => {
  if (revealed && !revealed.row.contains(event.target)) revealed.snap(false);
}, true);

function swipe(row, track, task, mark) {
  let start, blockClick = false;
  const move = gsap.quickSetter(track, 'x', 'px');
  const control = { row, snap };
  function snap(open) {
    revealed = open ? control : null;
    mark.tabIndex = open ? 0 : -1;
    mark.setAttribute('aria-hidden', String(!open));
    gsap.to(track, { x: open ? -mark.offsetWidth : 0, ease: 'power3.out', duration: duration(.26), overwrite: true });
  }
  task.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || task.disabled) return;
    task.setPointerCapture(event.pointerId);
    blockClick = false;
    const width = mark.offsetWidth;
    start = { id: event.pointerId, x: event.clientX, y: event.clientY, width, open: revealed === control };
  });
  task.addEventListener('pointermove', event => {
    if (start?.id !== event.pointerId) return;
    const dx = (event.clientX - start.x) / previewScale;
    if (!blockClick) {
      if (Math.abs(dx) < 7 || Math.abs(dx) < Math.abs(event.clientY - start.y) / previewScale) return;
      blockClick = true;
      gsap.killTweensOf(track);
    }
    move(Math.max(-start.width, Math.min(0, dx - (start.open ? start.width : 0))));
  });
  function end(event) {
    if (start?.id !== event.pointerId) return;
    if (blockClick) {
      const offset = (start.x - event.clientX) / previewScale;
      snap(event.type === 'pointerup' && (start.open ? offset > -36 : offset > 36));
    }
    start = null;
  }
  task.addEventListener('pointerup', end);
  task.addEventListener('pointercancel', end);
  task.addEventListener('click', event => {
    if ((blockClick && event.detail !== 0) || revealed === control) {
      event.stopImmediatePropagation();
      if (!blockClick) snap(false);
    }
    blockClick = false;
  }, true);
  mark.tabIndex = -1;
  mark.setAttribute('aria-hidden', 'true');
  mark.addEventListener('click', () => snap(false), true);
}

export function sessionRow(entry, review) {
  const { session, project } = entry;
  const row = el('div', 'row');
  const track = el('div', 'track');
  const task = button('', null, 'task', () => showSheet(entry, task, review));
  task.setAttribute('aria-haspopup', 'dialog');
  const copy = el('span', 'task-copy');
  if (session.state === 'working') {
    copy.append(session.title, el('span', 'doing', session.doing));
  } else {
    copy.append(projectLabel(project), session.ask.text);
    const mark = button('Mark reviewed', 'check', 'mark', review);
    track.append(mark);
    swipe(row, track, task, mark);
  }
  task.append(glyph(session.state), copy, icon('next'));
  track.prepend(task);
  row.append(track);
  return row;
}
