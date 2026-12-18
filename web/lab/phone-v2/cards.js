// Content: the ask cards (reply and permission), the working rows and the swipeable review rows.
// Cards are calm, solid surfaces; only the reply composer that grows out of a card is glass.
import { gsap } from 'gsap';
import { dur, lively, previewScale } from './harness.js';
import { queue, isPending } from './dock.js';
import { button, el, icon, setIcon, state } from './ui.js';

function tile(iconName, tone = 'amber') {
  const box = el('span', 'tile tile-' + tone);
  box.append(icon(iconName));
  return box;
}

function who(name, detail) {
  const box = el('div', 'who');
  box.append(el('b', '', name), el('span', '', detail));
  return box;
}

/** Collapse a card or row out of its list, then remove it. */
export function dismiss(node, done) {
  if (!lively()) {
    node.remove();
    done?.();
    return;
  }
  const gap = parseFloat(getComputedStyle(node.parentElement).rowGap) || 0;
  gsap.timeline({ onComplete() { node.remove(); done?.(); } })
    .to(node, { opacity: 0, scale: .96, duration: .28, ease: 'power2.in' })
    .to(node, { height: 0, marginTop: -gap, paddingTop: 0, paddingBottom: 0, duration: .42, ease: 'expo.inOut' }, .12);
}

// ---------- Reply ----------
const sampleReply = 'What do you need from me to get started?';

export function replyCard({ project, session }, { sent }) {
  const card = el('article', 'card needs ask-card');
  card.dataset.session = session.id;

  const head = el('header', 'card-head');
  const close = button('', 'close', 'round card-close gel');
  close.setAttribute('aria-label', 'Close reply');
  close.hidden = true;
  head.append(tile('bubble'), who(project.name, session.title), close);

  const ask = el('p', 'ask', session.ask.text);
  const actions = el('div', 'actions');
  const reply = button('Reply', 'reply', 'btn btn-amber gel');
  reply.setAttribute('aria-expanded', 'false');
  actions.append(reply);

  const wrap = el('div', 'composer-wrap');
  wrap.hidden = true;
  const form = el('form', 'composer glass');
  form.autocomplete = 'off';
  const field = el('textarea');
  field.rows = 2;
  field.placeholder = 'Reply to ' + project.name + '…';
  field.setAttribute('aria-label', 'Reply to ' + project.name);
  field.setAttribute('enterkeyhint', 'send');
  const bar = el('div', 'composer-bar');
  const mic = button('', 'mic', 'round glass-lite mic gel');
  mic.setAttribute('aria-label', 'Dictate a reply');
  mic.setAttribute('aria-pressed', 'false');
  const hint = el('span', 'hint');
  const send = button('Send', 'up', 'btn btn-fill send-btn gel');
  send.type = 'submit';
  send.dataset.commit = '';
  bar.append(mic, hint, send);
  form.append(field, bar);
  wrap.append(form);
  card.append(head, ask, actions, wrap);

  const reply_id = 'reply-' + session.id;
  wrap.id = reply_id;
  reply.setAttribute('aria-controls', reply_id);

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

  // The amber Reply capsule grows into the glass composer, and shrinks back into it on close.
  function expand(open) {
    if (open === !wrap.hidden) return;
    stopListening();
    const start = card.offsetHeight;
    const from = reply.getBoundingClientRect();
    reply.setAttribute('aria-expanded', String(open));
    close.hidden = !open;
    if (open) {
      actions.hidden = true;
      wrap.hidden = false;
      document.documentElement.classList.add('typing');
      const end = card.offsetHeight;
      if (lively()) {
        const box = form.getBoundingClientRect();
        const s = 1 / previewScale;
        const top = (from.top - box.top) * s, left = (from.left - box.left) * s;
        const right = (box.right - from.right) * s, bottom = (box.bottom - from.bottom) * s;
        gsap.fromTo(card, { height: start }, { height: end, duration: .62, ease: 'expo.out', clearProps: 'height' });
        gsap.fromTo(form,
          { clipPath: `inset(${top}px ${right}px ${bottom}px ${left}px round 22px)` },
          { clipPath: 'inset(0px 0px 0px 0px round 24px)', duration: .66, ease: 'expo.out', clearProps: 'clipPath' });
        gsap.from([field, bar], { opacity: 0, y: 8, duration: .5, delay: .12, stagger: .05, ease: 'power3.out', clearProps: 'opacity,transform' });
        gsap.from(close, { opacity: 0, scale: .6, duration: .5, ease: 'back.out(2)', clearProps: 'opacity,transform' });
      }
      sync();
      field.focus({ preventScroll: true });
      if (lively()) setTimeout(() => card.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 260);
    } else {
      document.documentElement.classList.remove('typing');
      const finish = () => {
        wrap.hidden = true;
        actions.hidden = false;
        gsap.set([card, form], { clearProps: 'height,clipPath' });
        reply.focus({ preventScroll: true });
      };
      if (!lively()) return finish();
      // Measure the closed card, then shrink the composer back into the shape of the Reply capsule.
      wrap.hidden = true;
      actions.hidden = false;
      const end = card.offsetHeight;
      const target = reply.getBoundingClientRect();
      wrap.hidden = false;
      actions.hidden = true;
      const box = form.getBoundingClientRect();
      const s = 1 / previewScale;
      const inset = `inset(${(target.top - box.top) * s}px ${(box.right - target.right) * s}px ${(box.bottom - target.bottom) * s}px ${(target.left - box.left) * s}px round 22px)`;
      gsap.timeline({ onComplete: finish })
        .to(form, { clipPath: inset, duration: .4, ease: 'expo.inOut' }, 0)
        .to(card, { height: end, duration: .44, ease: 'expo.inOut' }, 0);
    }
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
  head.append(tile(risky ? 'database' : 'edit'), who(project.name, risky ? 'Risky permission' : 'Permission'));
  const ask = el('p', 'ask');
  if (target) ask.append(action + ' ', el('code', '', target));
  else ask.textContent = action;
  card.append(head, ask);
  const summary = project.name + ' · ' + (target ? action.toLowerCase() + ' ' + target : action.toLowerCase());

  const actions = el('div', 'actions');
  if (risky) {
    const note = el('p', 'note');
    note.append(icon('lock'), 'Risky permissions are only approved on the Mac.');
    card.append(note);
    const open = button('Open on your Mac', 'mac', 'btn btn-quiet wide gel', () => {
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
      const control = button(label, null, 'btn ' + style + ' gel', () => {
        queue({ title, sub: summary, done, complete: () => dismiss(card, resolved) });
      });
      control.dataset.commit = '';
      return control;
    };
    actions.append(
      decide('Deny', 'btn-quiet', 'Denying…', 'Denied'),
      decide('Allow once', 'btn-teal', 'Allowing once…', 'Allowed once'),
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
    el('span', 'row-doing shimmer', session.doing ?? 'Working'),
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

  const action = el('button', 'swipe-action');
  action.type = 'button';
  action.tabIndex = -1;
  action.setAttribute('aria-label', 'Mark reviewed: ' + session.ask.text);
  action.dataset.commit = '';
  const label = el('span');
  label.append(icon('check'), 'Mark reviewed');
  action.append(label);
  slot.append(action, row);

  const WIDTH = 104;
  const setX = gsap.quickSetter(row, 'x', 'px');
  let x = 0, drag = null, suppress = false;
  const control = { slot, close: () => snap(0) };

  function paint(value) {
    x = value;
    setX(value);
    action.style.width = Math.max(0, -value) + 'px';
  }
  function snap(target) {
    revealed = target ? control : (revealed === control ? null : revealed);
    action.tabIndex = target ? 0 : -1;
    const motion = { x };
    gsap.to(motion, {
      x: target, duration: dur(.5), ease: target ? 'back.out(1.4)' : 'expo.out', overwrite: true,
      onUpdate: () => paint(motion.x),
    });
  }

  row.addEventListener('pointerdown', event => {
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
      gsap.killTweensOf(row);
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
  slot.reset = () => paint(0);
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
