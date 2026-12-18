import { gsap } from 'gsap';
import { ambient, duration } from './harness.js';

const paths = {
  project: '<path d="M3 6a2 2 0 0 1 2-2h5l2.5 3H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  reply: '<path d="m10 5-7 6 7 6M3 11h10c6 0 8 4 8 8"/>',
  shield: '<path d="M12 2.5c3 2.4 6 3.1 8 3.6v5.4c0 4.7-4.5 8.2-8 10-3.5-1.8-8-5.3-8-10V6.1c2-.5 5-1.2 8-3.6Z"/><path d="m9 12 2 2 4-4"/>',
  file: '<path d="M11 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v2M13 3v5h5M13 17l6-6 2.5 2.5-6 6-3.5 1z"/>',
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  check: '<path d="m4.5 12.5 5 5 10-11"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  mac: '<rect x="2.5" y="4" width="19" height="13" rx="2"/><path d="M12 17v3M8 20h8"/>',
  next: '<path d="m9.5 6.5 5.5 5.5-5.5 5.5"/>',
  mic: '<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4M9 22h6"/>',
  up: '<path d="M12 20V4M5 11l7-7 7 7"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>',
};

export function el(tag, className = '', text = '') {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text) item.textContent = text;
  return item;
}

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = paths[name];
  return svg;
}

export function glyph(state) {
  const symbol = el('i', 'glyph glyph-' + state);
  symbol.setAttribute('aria-hidden', 'true');
  return symbol;
}

export function projectLabel(project, symbol = 'project') {
  const label = el('span', 'project');
  label.append(icon(symbol), project.name);
  return label;
}

export function button(label, symbol, className, onClick) {
  const control = el('button', className, label);
  control.type = 'button';
  if (symbol) control.prepend(icon(symbol));
  if (onClick) control.addEventListener('click', onClick);
  return control;
}

const feedback = document.querySelector('#feedback');
let timer;
let pending = false;
export function notify(message) {
  if (pending) return;
  clearTimeout(timer);
  feedback.replaceChildren(el('div', 'pending', message));
  timer = setTimeout(() => feedback.replaceChildren(), 2200);
}

// Keep one unambiguous Undo target in view for the entire safety window.
export function queue({ label = 'Sending…', complete, undo }) {
  if (pending) return;
  stopPreview();
  clearTimeout(timer);
  pending = true;
  const blocked = document.querySelectorAll('.composer :enabled, .reply:enabled, [data-commit]:enabled, .task:enabled, .mark:enabled');
  for (const control of blocked) control.disabled = true;
  const bar = el('div', 'pending', label);
  const seconds = el('span', 'seconds');
  const remaining = el('i', 'remaining');
  const cancel = button('Undo', null, '', () => finish(true));
  bar.append(seconds, cancel, remaining);
  feedback.replaceChildren(bar);
  const deadline = performance.now() + 4000;
  let previous = 0;

  function finish(cancelled) {
    clearTimeout(timer);
    pending = false;
    gsap.killTweensOf(remaining);
    feedback.replaceChildren();
    for (const control of blocked) control.disabled = false;
    if (cancelled) undo?.();
    else complete();
  }

  function tick() {
    const left = deadline - performance.now();
    if (left <= 0) return finish(false);
    const value = Math.ceil(left / 1000);
    if (value !== previous) {
      seconds.textContent = value + 's';
      if (ambient()) {
        gsap.to(remaining, { scaleX: (value - 1) / 4, duration: left / 1000 - value + 1, ease: 'power1.inOut' });
      } else {
        remaining.style.transform = 'scaleX(' + (value / 4) + ')';
      }
      previous = value;
    }
    timer = setTimeout(tick, Math.max(1, left - (value - 1) * 1000));
  }
  tick();
  cancel.focus({ preventScroll: true });
}

// Voice is deliberately a local, editable preview. It never records audio.
let stopPreview = () => {};
export function composer(host, onSubmit, inline = false) {
  const form = el('form', 'composer');
  const field = el(inline ? 'textarea' : 'input');
  field.placeholder = inline ? 'Write a reply…' : 'Tell Vesper…';
  field.setAttribute('aria-label', inline ? 'Your reply' : 'Tell Vesper');
  field.setAttribute('enterkeyhint', inline ? 'enter' : 'send');
  field.autocomplete = 'off';
  if (inline) field.rows = 2;
  const mic = button('', 'mic', 'plain-icon mic', preview);
  mic.setAttribute('aria-label', 'Preview voice input');
  mic.setAttribute('aria-pressed', 'false');
  const send = inline ? button('Send', null, 'action send') : button('', 'up', 'plain-icon send');
  send.setAttribute('aria-label', 'Send');
  send.type = 'submit';
  send.dataset.commit = '';
  form.append(field, mic, send);
  host.append(form);

  function sync() {
    const empty = !field.value.trim();
    if (!inline) send.hidden = empty;
    send.disabled = empty || pending;
  }

  function preview() {
    const active = mic.getAttribute('aria-pressed') === 'true';
    stopPreview();
    if (active) return;
    const original = field.value;
    const sample = inline ? 'What do you need from me to get started?' : 'Which agents are still working?';
    document.body.classList.add('listening');
    mic.setAttribute('aria-pressed', 'true');
    mic.setAttribute('aria-label', 'Cancel voice preview');
    mic.replaceChildren(icon('stop'));
    const placeholder = field.placeholder;
    field.placeholder = 'Voice preview…';
    const timeout = setTimeout(() => {
      stopPreview();
      field.value = original.trim() ? original.trimEnd() + ' ' + sample : sample;
      sync();
    }, ambient() ? 1300 : 0);
    stopPreview = () => {
      clearTimeout(timeout);
      mic.setAttribute('aria-pressed', 'false');
      mic.setAttribute('aria-label', 'Preview voice input');
      mic.replaceChildren(icon('mic'));
      field.placeholder = placeholder;
      document.body.classList.remove('listening');
      stopPreview = () => {};
    };
  }

  field.addEventListener('input', () => { stopPreview(); sync(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (pending || !field.value.trim()) return;
    field.readOnly = true;
    mic.disabled = true;
    queue({
      complete() {
        field.value = '';
        reset();
        onSubmit();
      },
      undo() {
        reset();
        field.focus({ preventScroll: true });
        field.scrollIntoView({ block: 'nearest' });
      },
    });
  });
  function reset() {
    field.readOnly = false;
    mic.disabled = false;
    sync();
  }
  sync();
  return field;
}

export function replyCard({ project, session }, onSent) {
  const card = el('article', 'card request');
  const label = el('div', 'label-line');
  const toggle = button('Reply', 'reply', 'action reply', () => expand(editor.hidden));
  const editor = el('div', 'editor');
  editor.id = 'reply-' + session.id;
  editor.hidden = true;
  toggle.setAttribute('aria-controls', editor.id);
  toggle.setAttribute('aria-expanded', 'false');
  label.append(projectLabel(project), toggle);
  card.append(label, el('p', 'question', session.ask.text), editor);
  const field = composer(editor, onSent, true);
  field.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      expand(false);
    }
  });
  function expand(open) {
    stopPreview();
    gsap.killTweensOf(editor);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.replaceChildren(...(open ? ['Cancel'] : [icon('reply'), 'Reply']));
    if (open) {
      editor.hidden = false;
      gsap.fromTo(editor, { height: 0, opacity: 0 }, {
        height: 'auto', opacity: 1, duration: duration(.34), ease: 'power3.out',
        onComplete: () => field.scrollIntoView({ block: 'nearest' }),
      });
      field.focus({ preventScroll: true });
    } else {
      toggle.focus({ preventScroll: true });
      gsap.to(editor, { height: 0, opacity: 0, duration: duration(.22), ease: 'power2.inOut',
        onComplete: () => { editor.hidden = true; },
      });
    }
  }
  return card;
}

export function permissionCard(project, risky, resolve) {
  const card = el('article', 'card permission');
  const question = el('p', 'question');
  card.append(projectLabel(project, risky ? 'database' : 'file'), ' ', question);
  const actions = el('div', 'actions');
  function decide(label, symbol, style, message) {
    const control = button(label, symbol, 'action ' + style, () => {
      queue({ complete() {
        if (!risky) resolve();
        notify(message);
      } });
    });
    control.dataset.commit = '';
    actions.append(control);
  }
  if (risky) {
    question.textContent = 'wants to run a database migration';
    const note = el('p', 'lock-note', 'Risky permissions are only approved on the Mac.');
    note.prepend(icon('lock'));
    card.append(note);
    decide('Open on your Mac', 'mac', 'open', 'Opened on Mac for approval');
  } else {
    question.append('wants to edit ', el('strong', '', 'app.py'));
    decide('Allow once', 'check', 'primary', 'Allowed once');
    decide('Deny', 'close', 'deny', 'Permission denied');
  }
  card.append(actions);
  return card;
}
