// Content: the ask cards (reply and permission), the working rows and the swipeable review rows.
// Everything is a solid surface. Motion is fades plus FLIP slides, so only transform and opacity move.
import { lively, previewScale } from './harness.js';
import { queue, isPending } from './dock.js';
import { EASE, button, doing, el, fadeIn, fadeOut, icon, play, reflow, setIcon, settled, state } from './ui.js';

/** One quiet line: the project in ink, then what it is about in slate. */
export function who(name, detail) {
  const line = el('span', 'who');
  line.append(el('b', '', name), ' · ' + detail);
  return line;
}

/** Fade a card or row out, close the gap behind it, then remove it. */
export async function dismiss(node, done) {
  await settled(fadeOut(node, { duration: 180, scale: .98 }));
  reflow(node, () => node.remove());
  done?.();
}

// ---------- Reply ----------
const sampleReply = 'What do you need from me to get started?';

export function replyCard({ project, session }, { sent }) {
  const card = el('article', 'card needs ask-card');
  card.dataset.session = session.id;

  const head = el('header', 'card-head');
  const close = button('', 'close', 'round card-close');
  close.setAttribute('aria-label', 'Close reply');
  close.hidden = true;
  head.append(state('needs'), who(project.name, session.title), close);

  const ask = el('p', 'ask', session.ask.text);
  const actions = el('div', 'actions');
  const reply = button('Reply', 'reply', 'btn btn-quiet');
  reply.setAttribute('aria-expanded', 'false');
  actions.append(reply);

  const wrap = el('div', 'composer-wrap');
  wrap.hidden = true;
  const form = el('form', 'composer');
  form.autocomplete = 'off';
  const field = el('textarea');
  field.rows = 2;
  field.placeholder = 'Reply to ' + project.name + '…';
  field.setAttribute('aria-label', 'Reply to ' + project.name);
  field.setAttribute('enterkeyhint', 'send');
  const bar = el('div', 'composer-bar');
  const mic = button('', 'mic', 'round mic');
  mic.setAttribute('aria-label', 'Dictate a reply');
  mic.setAttribute('aria-pressed', 'false');
  const hint = el('span', 'hint', 'You can undo for 4 s');
  const send = button('Send', 'up', 'btn btn-primary send-btn');
  send.type = 'submit';
  send.dataset.commit = '';
  bar.append(mic, hint, send);
  form.append(field, bar);
  wrap.append(form);
  card.append(head, ask, actions, wrap);

  const replyId = 'reply-' + session.id;
  wrap.id = replyId;
  reply.setAttribute('aria-controls', replyId);

  function sync() {
    send.disabled = !field.value.trim() || isPending();
  }

  let listenTimer = 0;
  function stopListening() {
    clearTimeout(listenTimer);
    mic.setAttribute('aria-pressed', 'false');
    setIcon(mic, 'mic');
    field.placeholder = 'Reply to ' + project.name + '…';
  }
  // A local preview of dictation: no microphone is touched; a sample sentence appears to edit.
  mic.addEventListener('click', () => {
    if (mic.getAttribute('aria-pressed') === 'true') return stopListening();
    mic.setAttribute('aria-pressed', 'true');
    setIcon(mic, 'stop');
    field.placeholder = 'Listening…';
    listenTimer = setTimeout(() => {
      stopListening();
      field.value = field.value.trim() ? field.value.trimEnd() + ' ' + sampleReply : sampleReply;
      sync();
    }, lively() ? 1400 : 0);
  });
  field.addEventListener('input', sync);
  field.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.stopPropagation(); expand(false); }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) form.requestSubmit();
  });

  // Reply opens the composer in place: the layout changes at once, the content below slides down
  // into place (FLIP) and the composer fades in. Closing runs the same in reverse.
  let open = false;
  function expand(next) {
    if (next === open) return;
    open = next;
    stopListening();
    reply.setAttribute('aria-expanded', String(next));
    for (const run of wrap.getAnimations()) run.cancel();
    if (next) {
      document.documentElement.classList.add('typing');
      if (wrap.hidden) {
        reflow(card, () => {
          actions.hidden = true;
          wrap.hidden = false;
          close.hidden = false;
        });
        fadeIn(wrap, { y: 6, duration: 260 });
        fadeIn(close, { y: 0, duration: 200 });
      }
      sync();
      field.focus({ preventScroll: true });
      if (lively()) setTimeout(() => { if (open) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, 320);
      return;
    }
    document.documentElement.classList.remove('typing');
    const fold = () => {
      if (open) return;
      reflow(card, () => {
        wrap.hidden = true;
        actions.hidden = false;
        close.hidden = true;
      });
      fadeIn(actions, { y: 4, duration: 220 });
      reply.focus({ preventScroll: true });
    };
    const fade = fadeOut(wrap, { duration: 120 });
    if (!fade) return fold();
    settled(fade).then(finished => {
      if (!finished) return;
      fade.cancel();
      fold();
    });
  }
  reply.addEventListener('click', () => expand(true));
  close.addEventListener('click', () => expand(false));

  form.addEventListener('submit', event => {
    event.preventDefault();
    const text = field.value.trim();
    if (!text) return;
    field.readOnly = true;
    mic.disabled = true;
    form.classList.add('is-sending');
    const started = queue({
      title: 'Sending reply…',
      sub: 'To ' + project.name + ' · ' + session.title,
      done: 'Reply sent to ' + project.name,
      complete() {
        document.documentElement.classList.remove('typing');
        sent();
      },
      undo() {
        field.readOnly = false;
        mic.disabled = false;
        form.classList.remove('is-sending');
        sync();
        field.focus({ preventScroll: true });
      },
    });
    if (!started) {
      field.readOnly = false;
      mic.disabled = false;
      form.classList.remove('is-sending');
    }
    field.blur();
  });

  card.openReply = () => expand(true);
  card.closeReply = () => expand(false);
  sync();
  return card;
}

// ---------- Permissions ----------
export function permissionCard({ project, risky, action, target }, { resolved }) {
  const card = el('article', 'card needs permission');
  const head = el('header', 'card-head');
  head.append(state('needs'), who(project.name, risky ? 'Risky permission' : 'Permission'));
  const ask = el('p', 'ask');
  if (target) ask.append(action + ' ', el('code', '', target));
  else ask.textContent = action;
  card.append(head, ask);
  const summary = project.name + ' · ' + (target ? action.toLowerCase() + ' ' + target : action.toLowerCase());

  const actions = el('div', 'actions');
  if (risky) {
    // Risky permissions never get an allow button on the phone.
    const note = el('p', 'note');
    note.append(icon('lock'), 'Risky permissions are only approved on the Mac.');
    card.append(note);
    const open = button('Open on your Mac', 'mac', 'btn btn-quiet wide', () => {
      queue({
        title: 'Opening on your Mac…',
        sub: summary,
        done: 'Waiting for you on the Mac',
        complete() {
          open.replaceChildren(icon('check'), el('span', '', 'Opened on your Mac'));
          open.disabled = true;
          delete open.dataset.commit;
        },
      });
    });
    open.dataset.commit = '';
    actions.append(open);
  } else {
    actions.classList.add('split');
    const decide = (label, style, title, done) => {
      const control = button(label, null, 'btn ' + style, () => {
        queue({ title, sub: summary, done, complete: () => dismiss(card, resolved) });
      });
      control.dataset.commit = '';
      return control;
    };
    actions.append(
      decide('Deny', 'btn-quiet', 'Denying…', 'Denied'),
      decide('Allow once', 'btn-primary', 'Allowing once…', 'Allowed once'),
    );
  }
  card.append(actions);
  return card;
}

// ---------- Working ----------
export function workingRow(entry, { details }) {
  const { project, session } = entry;
  const slot = el('div', 'slot');
  slot.setAttribute('role', 'listitem');
  const row = el('button', 'row');
  row.type = 'button';
  row.setAttribute('aria-haspopup', 'dialog');
  const main = el('span', 'row-main');
  const helpers = session.agents?.length ? ' · with ' + session.agents.map(agent => agent.name).join(', ') : '';
  main.append(
    el('span', 'row-title', session.title),
    doing(session.doing ?? 'Working', 'row-doing'),
    el('span', 'row-meta', project.name + helpers),
  );
  row.append(state('working'), main, icon('chevron', 'chev'));
  row.addEventListener('click', () => details(entry, row));
  slot.append(row);
  return slot;
}

// ---------- To review (swipe left to mark reviewed) ----------
let revealed = null;
document.addEventListener('pointerdown', event => {
  if (revealed && !revealed.slot.contains(event.target)) revealed.close();
}, true);

const offsetX = node => new DOMMatrixReadOnly(getComputedStyle(node).transform).m41;

export function reviewRow(entry, { details, review }) {
  const { project, session } = entry;
  const slot = el('div', 'slot');
  slot.setAttribute('role', 'listitem');
  const row = el('button', 'row');
  row.type = 'button';
  row.setAttribute('aria-haspopup', 'dialog');
  const main = el('span', 'row-main');
  main.append(el('span', 'row-ask', session.ask.text), el('span', 'row-meta', project.name + ' · ' + session.title));
  row.append(state('review'), main, icon('chevron', 'chev'));

  // The action waits under the opaque row; sliding the row reveals it. Nothing is resized.
  const action = el('button', 'swipe-action');
  action.type = 'button';
  action.tabIndex = -1;
  action.setAttribute('aria-label', 'Mark reviewed: ' + session.ask.text);
  action.dataset.commit = '';
  const label = el('span');
  label.append(icon('check'), 'Mark reviewed');
  action.append(label);
  slot.append(action, row);

  const WIDTH = 96;
  let x = 0, drag = null, suppress = false;
  const control = { slot, close: () => snap(0) };

  function paint(value) {
    x = value;
    row.style.transform = value ? `translate3d(${value}px, 0, 0)` : '';
  }
  function snap(target) {
    revealed = target ? control : (revealed === control ? null : revealed);
    action.tabIndex = target ? 0 : -1;
    const from = row.getAnimations().length ? offsetX(row) : x;
    for (const run of row.getAnimations()) run.cancel();
    paint(target);
    if (Math.abs(from - target) < .5) {
      row.style.willChange = '';
      return;
    }
    const run = play(row, [
      { transform: `translate3d(${from}px, 0, 0)` },
      { transform: `translate3d(${target}px, 0, 0)` },
    ], { duration: 300, easing: EASE });
    settled(run).then(finished => { if (finished && !drag) row.style.willChange = ''; });
  }

  row.addEventListener('pointerdown', event => {
    suppress = false;
    if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0) || isPending()) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, base: x, active: false };
  });
  row.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    const dx = (event.clientX - drag.x) / previewScale;
    const dy = (event.clientY - drag.y) / previewScale;
    if (!drag.active) {
      if (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
      drag.active = true;
      suppress = true;
      row.setPointerCapture(event.pointerId);
      if (row.getAnimations().length) {
        drag.base = offsetX(row) - dx;
        for (const run of row.getAnimations()) run.cancel();
      }
      row.style.willChange = 'transform';
    }
    let next = drag.base + dx;
    if (next > 0) next = 0;
    const limit = slot.offsetWidth * .72;
    if (next < -WIDTH) next = -WIDTH - (Math.min(limit, -next) - WIDTH) * .55;
    paint(next);
  });
  function end(event) {
    if (drag?.id !== event.pointerId) return;
    const active = drag.active;
    drag = null;
    if (!active) return;
    if (event.type === 'pointerup' && -x > slot.offsetWidth * .5) return commit();
    snap(event.type === 'pointerup' && -x > WIDTH * .45 ? -WIDTH : 0);
  }
  row.addEventListener('pointerup', end);
  row.addEventListener('pointercancel', end);
  row.addEventListener('click', event => {
    if (suppress) { suppress = false; event.preventDefault(); return; }
    if (revealed === control) { snap(0); return; }
    details(entry, row);
  });

  function commit() {
    revealed = null;
    review(entry, slot);
  }
  action.addEventListener('click', commit);
  slot.reveal = amount => {
    revealed = amount ? control : (revealed === control ? null : revealed);
    paint(-amount);
    action.tabIndex = amount ? 0 : -1;
  };
  slot.reset = () => {
    for (const run of row.getAnimations()) run.cancel();
    paint(0);
    row.style.willChange = '';
    action.tabIndex = -1;
  };
  return slot;
}

/** The project list on the Projects tab: real states, no invented numbers. */
export function projectRow(project) {
  const slot = el('div', 'slot');
  slot.setAttribute('role', 'listitem');
  const row = el('div', 'project-row');
  const counts = {};
  for (const session of project.sessions) counts[session.state] = (counts[session.state] ?? 0) + 1;
  const parts = [project.sessions.length + (project.sessions.length === 1 ? ' session' : ' sessions')];
  if (counts.working) parts.push(counts.working + ' working');
  const main = el('div', 'row-main');
  main.append(el('span', 'project-name', project.name), el('span', 'row-meta', parts.join(' · ')));
  const names = { needs: 'Needs you', working: 'Working', review: 'To review', idle: 'Idle' };
  row.append(state(project.state), main, el('span', 'project-state ' + project.state, names[project.state] ?? 'Idle'));
  slot.append(row);
  return slot;
}
