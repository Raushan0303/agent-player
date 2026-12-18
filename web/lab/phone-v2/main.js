// Vesper remote, v2: boot, state and the Now screen.
import { gsap } from 'gsap';
import { canRefract, lens, lensCount } from './glass.js';
import { dur, installLab, lively, params, still } from './harness.js';
import { el, hydrateIcons, icon, installGel, state, button } from './ui.js';
import { drawEmblem } from './emblem.js';
import { initDock, isCollapsed, isPending, notify, queue, retint, selectTab, setCollapsed } from './dock.js';
import { closeSheet, openSheet, sheetOpen } from './sheet.js';
import { dismiss, permissionCard, projectRow, replyCard, reviewRow, workingRow } from './cards.js';

const screen = document.getElementById('screen');
const scroller = document.getElementById('scroller');
const headline = document.getElementById('headline');
const tally = document.getElementById('tally');
const emblem = document.getElementById('emblem');
const pill = document.getElementById('title-pill');
const pillText = document.getElementById('title-pill-text');
const pages = {
  now: document.getElementById('page-now'),
  projects: document.getElementById('page-projects'),
  settings: document.getElementById('page-settings'),
};
const sections = {
  asks: document.getElementById('asks'),
  permissions: document.getElementById('permissions'),
  working: document.getElementById('working'),
  review: document.getElementById('review'),
};

const STATES = ['needs', 'working', 'review', 'idle'];
const LABEL = { needs: 'Needs you', working: 'Working', review: 'To review', idle: 'Idle' };
let fleet;
const entries = [];

// Two demo permission requests. They are looked up in the fleet. A waiting permission blocks its
// agent just like a question does, so the headline counts both.
const permissionRequests = [
  { project: 'agent-player', risky: false, action: 'Wants to edit', target: 'app.py' },
  { project: 'doubt-platform', risky: true, action: 'Wants to run a database migration' },
];

// ---------- State ----------
function setState(entry, next) {
  const { session, project } = entry;
  fleet.summary[session.state] = Math.max(0, (fleet.summary[session.state] ?? 0) - 1);
  session.state = next;
  fleet.summary[next] = (fleet.summary[next] ?? 0) + 1;
  project.state = STATES.find(name => project.sessions.some(item => item.state === name)) ?? 'idle';
  refresh(true);
}

function refresh(animate = false) {
  renderHeadline(animate);
  renderTally();
  drawEmblem(emblem, fleet.projects);
  const { working, review } = fleet.summary;
  sections.working.querySelector('.count').textContent = working || '';
  sections.review.querySelector('.count').textContent = review || '';
  const permissionCount = sections.permissions.querySelectorAll('.card').length;
  sections.permissions.querySelector('.count').textContent = permissionCount || '';
  sections.permissions.hidden = permissionCount === 0;
  const reviewGroup = sections.review.querySelector('.group');
  const empty = reviewGroup.querySelector('.row-empty');
  if (!review && !empty) {
    const note = el('div', 'row-empty');
    note.append(state('idle'), 'Everything is reviewed.');
    reviewGroup.append(note);
  } else if (review && empty) {
    empty.remove();
  }
  sections.review.querySelector('.group-foot').hidden = !review;
  renderProjects();
}

function needsWords(count) {
  return count === 1 ? 'needs you' : 'need you';
}

function renderHeadline(animate) {
  const waitingPermissions = sections.permissions.querySelectorAll('.card').length;
  const count = (fleet.summary.needs ?? 0) + waitingPermissions;
  const clear = count === 0;
  screen.classList.toggle('clear', clear);
  headline.classList.toggle('clear', clear);
  const number = el('span', 'n', clear ? '✓' : String(count));
  const words = el('span', 'w', clear ? 'Nothing needs you' : needsWords(count));
  headline.replaceChildren(...(clear ? [words] : [number, words]));
  if (animate && lively()) {
    gsap.from(clear ? words : number, { yPercent: 55, opacity: 0, duration: .7, ease: 'back.out(1.7)', clearProps: 'all' });
  }
  pillText.replaceChildren();
  if (clear) {
    pillText.append(state('idle'), 'Nothing needs you');
  } else {
    pillText.append(state('needs'), el('span', 'n', String(count)), ' ' + needsWords(count));
  }
}

function renderTally() {
  const { working = 0, review = 0 } = fleet.summary;
  const chips = [];
  if (working) chips.push(['working', working, 'working']);
  if (review) chips.push(['review', review, 'to review']);
  tally.replaceChildren(...chips.map(([name, count, words]) => {
    const chip = el('button', 'chip gel');
    chip.type = 'button';
    const copy = el('span');
    copy.append(el('b', '', String(count)), ' ' + words);
    chip.append(state(name), copy);
    chip.addEventListener('click', () => jump(sections[name]));
    return chip;
  }));
}

function renderProjects() {
  const list = document.getElementById('project-list');
  list.replaceChildren(...fleet.projects.map(projectRow));
  const n = fleet.projects.length;
  document.getElementById('projects-sub').textContent = n + (n === 1 ? ' project' : ' projects') + ' on your ' + fleet.machine.name;
}

function jump(target) {
  const top = target.offsetTop - parseFloat(getComputedStyle(scroller).paddingTop) - 8;
  gsap.to(scroller, { scrollTop: Math.max(0, top), duration: dur(.7), ease: 'expo.inOut', overwrite: 'auto' });
}

// ---------- Actions ----------
function markReviewed(entry, slot = entry.slot) {
  if (isPending() || !slot?.isConnected) return;
  const height = slot.offsetHeight;
  setState(entry, 'idle');
  const fold = () => { slot.hidden = true; slot.reset(); gsap.set(slot, { clearProps: 'height,opacity' }); };
  if (lively()) {
    gsap.timeline({ onComplete: fold })
      .to(slot, { opacity: 0, duration: .22, ease: 'power2.in' })
      .to(slot, { height: 0, duration: .4, ease: 'expo.inOut' }, .1);
  } else {
    fold();
  }
  queue({
    title: 'Marking reviewed…',
    sub: entry.session.ask.text,
    done: 'Marked reviewed',
    complete() { slot.remove(); entry.slot = null; },
    undo() {
      slot.hidden = false;
      setState(entry, 'review');
      if (lively()) gsap.fromTo(slot, { height: 0, opacity: 0 }, { height, opacity: 1, duration: .5, ease: 'expo.out', clearProps: 'height,opacity' });
    },
  });
}

function details(entry, source) {
  const { project, session } = entry;
  openSheet(body => {
    const kicker = el('div', 'sheet-kicker');
    const box = el('span', 'tile tile-neutral');
    box.append(icon('folder'));
    const who = el('div', 'who');
    const others = project.sessions.filter(item => item !== session);
    who.append(el('b', '', project.name), el('span', '', project.sessions.length + (project.sessions.length === 1 ? ' session' : ' sessions') + ' on your ' + fleet.machine.name));
    kicker.append(box, who);
    const title = el('h2', 'sheet-title', session.title);
    title.id = 'sheet-title';
    body.append(kicker, title);

    const status = el('div', 'sheet-status');
    if (session.state === 'working') {
      status.append(state('working'), 'Working now');
      body.append(status, el('p', 'sheet-doing shimmer', session.doing ?? 'Working'));
      if (session.agents?.length) {
        body.append(el('h3', 'sheet-section', 'Helpers'));
        const list = el('div', 'sheet-list');
        for (const agent of session.agents) {
          const item = el('div', 'sheet-item');
          const copy = el('div');
          copy.append(el('b', '', agent.name), el('span', '', agent.doing ?? LABEL[agent.state]));
          item.append(state(agent.state), copy);
          list.append(item);
        }
        body.append(list);
      }
    } else {
      status.append(state('review'), 'Done · ready for you to review');
      body.append(status, el('p', 'sheet-copy', session.ask?.text ?? ''));
    }

    if (others.length) {
      body.append(el('h3', 'sheet-section', 'Also in ' + project.name));
      const list = el('div', 'sheet-list');
      for (const other of others) {
        const item = el('div', 'sheet-item');
        const copy = el('div');
        copy.append(el('b', '', other.title), el('span', '', LABEL[other.state]));
        item.append(state(other.state), copy);
        list.append(item);
      }
      body.append(list);
    }

    const actions = el('div', 'actions stacked');
    const open = button('Open on Mac', 'mac', 'btn btn-quiet gel', () => {
      closeSheet();
      queue({ title: 'Opening on your Mac…', sub: project.name + ' · ' + session.title, done: 'Opened on your Mac' });
    });
    open.dataset.commit = '';
    if (session.state === 'review') {
      const mark = button('Mark reviewed', 'check', 'btn btn-fill gel', () => {
        closeSheet();
        markReviewed(entry);
      });
      mark.dataset.commit = '';
      actions.append(mark);
    }
    actions.append(open);
    body.append(actions);
  }, source);
}

// ---------- Build the screen ----------
function populate() {
  const { machine, projects } = fleet;
  const status = document.getElementById('machine');
  const dot = el('i', machine.online ? 'live' : 'live off');
  status.append(dot, machine.name + ' · ' + (machine.online ? 'online' : 'offline'));

  for (const project of projects) {
    for (const session of project.sessions) {
      const entry = { project, session };
      entries.push(entry);
      if (session.state === 'needs' && session.ask?.kind === 'reply') {
        entry.card = replyCard(entry, {
          sent() {
            setState(entry, 'idle');
            dismiss(entry.card, () => refresh());
          },
        });
        sections.asks.append(entry.card);
      } else if (session.state === 'working') {
        entry.slot = workingRow(entry, { details });
        sections.working.querySelector('.group').append(entry.slot);
      } else if (session.state === 'review' && session.ask) {
        entry.slot = reviewRow(entry, { details, review: markReviewed });
        sections.review.querySelector('.group').append(entry.slot);
      }
    }
  }

  for (const request of permissionRequests) {
    const project = projects.find(item => item.id === request.project);
    if (!project) continue;
    const card = permissionCard({ ...request, project }, { resolved: () => refresh() });
    sections.permissions.querySelector('.stack').append(card);
  }
  hydrateIcons(screen);
  refresh();
}

// ---------- Compact title when the big one scrolls away ----------
let pillOn = false, pillLine = 0;
function measurePill() {
  pillLine = headline.offsetTop + headline.offsetHeight * .6 - parseFloat(getComputedStyle(scroller).paddingTop);
}
function followPill() {
  const on = !pages.now.hidden && scroller.scrollTop > pillLine;
  if (on === pillOn) return;
  pillOn = on;
  pill.classList.toggle('on', on);
  pill.tabIndex = on ? 0 : -1;
  gsap.killTweensOf(pill);
  if (on) {
    gsap.fromTo(pill, { opacity: 0, y: -10, scale: .82 }, { opacity: 1, y: 0, scale: 1, duration: dur(.55), ease: 'back.out(1.9)' });
  } else {
    gsap.to(pill, { opacity: 0, y: -8, scale: .9, duration: dur(.22), ease: 'power2.in' });
  }
}
pill.addEventListener('click', () => gsap.to(scroller, { scrollTop: 0, duration: dur(.7), ease: 'expo.inOut' }));

// ---------- Tabs ----------
function showTab(name) {
  for (const [key, page] of Object.entries(pages)) page.hidden = key !== name;
  scroller.scrollTop = 0;
  setCollapsed(false);
  followPill();
  retint();
  if (lively()) {
    gsap.from(pages[name].querySelectorAll('.masthead, .card, .block-title, .group, .group-foot'), {
      opacity: 0, y: 18, duration: .6, stagger: .05, ease: 'expo.out', clearProps: 'opacity,transform',
    });
  }
}

// ---------- Intro ----------
let intro;
function replayIntro() {
  intro?.progress(1).kill();
  if (!lively()) return;
  scroller.scrollTop = 0;
  intro = gsap.timeline({ defaults: { ease: 'expo.out' } })
    .from('.backdrop', { opacity: 0, duration: 1.6, ease: 'power2.out' }, 0)
    .from('.emblem', { scale: .4, rotate: -120, opacity: 0, duration: 1.3 }, .05)
    .from('.identity-text', { opacity: 0, x: -10, duration: .9 }, .15)
    .from('.headline > *', { opacity: 0, yPercent: 40, duration: 1, stagger: .07 }, .2)
    .from('.tally > *', { opacity: 0, y: 10, duration: .8, stagger: .06 }, .32)
    .from('#page-now .card, #page-now .block-title, #page-now .group, #page-now .group-foot', {
      opacity: 0, y: 28, duration: 1, stagger: .065, clearProps: 'opacity,transform',
    }, .38)
    .from('#dock', { y: 150, duration: 1.15, ease: 'back.out(1.15)', clearProps: 'transform' }, .45);
}

// ---------- Harness ----------
function findEntry(id) {
  return entries.find(item => item.session.id === id)
    ?? entries.find(item => item.project.id === id && item.session.state === item.project.state && item.session.state !== 'idle');
}
function open(id) {
  const entry = id ? findEntry(id) : null;
  if (!entry) return false;
  if (entry.card?.isConnected) {
    entry.card.scrollIntoView({ block: 'center' });
    entry.card.openReply();
    return true;
  }
  if (entry.slot?.isConnected) {
    details(entry, entry.slot.querySelector('.row'));
    return true;
  }
  return false;
}
function close() {
  if (sheetOpen()) return closeSheet();
  for (const card of document.querySelectorAll('.ask-card')) card.closeReply?.();
}

installLab({
  open,
  close,
  replayIntro,
  reply(id, text) {
    const entry = id ? findEntry(id) : entries.find(item => item.card?.isConnected);
    if (!entry?.card) return false;
    entry.card.openReply();
    if (text != null) {
      const field = entry.card.querySelector('textarea');
      field.value = text;
      field.dispatchEvent(new Event('input'));
    }
    return true;
  },
  send(id) {
    const entry = id ? findEntry(id) : entries.find(item => item.card?.isConnected && !item.card.querySelector('.composer-wrap').hidden);
    entry?.card?.querySelector('form').requestSubmit();
    return !!entry;
  },
  sheet(id) {
    const entry = id ? findEntry(id) : entries.find(item => item.slot?.isConnected && item.session.state === 'review');
    if (!entry?.slot) return false;
    details(entry, entry.slot.querySelector('.row'));
    return true;
  },
  scroll(y) { scroller.scrollTop = y; return scroller.scrollTop; },
  collapse(on = true) { setCollapsed(!!on, true); return isCollapsed(); },
  tab(name) { selectTab(name); return name; },
  swipe(id, amount = 104) {
    const entry = id ? findEntry(id) : entries.find(item => item.slot?.isConnected && item.session.state === 'review');
    const row = entry?.slot?.querySelector('.row');
    const action = entry?.slot?.querySelector('.swipe-action');
    if (!row) return false;
    gsap.set(row, { x: -amount });
    action.style.width = amount + 'px';
    return true;
  },
  stats: () => ({
    refraction: canRefract,
    lenses: lensCount(),
    glassVisible: [...screen.querySelectorAll('.glass')].filter(node => node.offsetParent && getComputedStyle(node).visibility !== 'hidden').length,
    collapsed: isCollapsed(),
    pending: isPending(),
  }),
});

async function start() {
  try {
    const response = await fetch('/static/lab/data/fleet.json');
    if (!response.ok) throw new Error('fleet ' + response.status);
    fleet = await response.json();
  } catch {
    const error = document.getElementById('boot-error');
    error.hidden = false;
    error.querySelector('button').addEventListener('click', () => location.reload());
    return;
  }
  await Promise.allSettled([document.fonts.load('500 21px Jost'), document.fonts.ready]);
  populate();
  installGel(screen);
  initDock({ onTab: showTab });
  gsap.set(pill, { xPercent: -50, x: 0 });
  lens(pill, { bezel: .9, strength: 1.3, depth: 1.5, ior: 1.75, dispersion: .1, frost: 5 });
  measurePill();
  addEventListener('resize', measurePill);
  scroller.addEventListener('scroll', () => {
    followPill();
    screen.classList.toggle('scrolled', scroller.scrollTop > 4);
  }, { passive: true });

  const startTab = params.get('tab');
  if (startTab && pages[startTab]) selectTab(startTab);
  replayIntro();
  if (params.get('open')) open(params.get('open'));

  requestAnimationFrame(() => requestAnimationFrame(() => { window.__lab.ready = true; }));
}

start();
export { notify, still };
