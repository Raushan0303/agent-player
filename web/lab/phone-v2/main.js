// Vesper remote: boot, state and the Now screen.
import { installLab, lively, params } from './harness.js';
import { button, doing, el, fadeIn, fadeOut, hydrateIcons, icon, installPress, reflow, settled, state } from './ui.js';
import { drawEmblem } from './emblem.js';
import { initDock, isPending, queue, selectTab } from './dock.js';
import { closeSheet, openSheet, sheetOpen } from './sheet.js';
import { dismiss, permissionCard, projectRow, replyCard, reviewRow, who, workingRow } from './cards.js';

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

// The headline counts waiting sessions plus waiting permissions.
function renderHeadline(animate) {
  const waitingPermissions = sections.permissions.querySelectorAll('.card').length;
  const count = (fleet.summary.needs ?? 0) + waitingPermissions;
  const clear = count === 0;
  const changed = headline.dataset.count !== String(count);
  headline.dataset.count = String(count);
  screen.classList.toggle('clear', clear);
  headline.classList.toggle('clear', clear);
  const number = el('span', 'n', String(count));
  const words = el('span', 'w', clear ? 'Nothing needs you' : needsWords(count));
  headline.replaceChildren(...(clear ? [words] : [number, words]));
  if (animate && changed) fadeIn(clear ? words : number, { y: 10, duration: 320 });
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
    const chip = el('button', 'chip');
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

// Scroll so the section starts just under the compact title.
function jump(target) {
  const top = target.offsetTop - parseFloat(getComputedStyle(scroller).paddingTop) - 48;
  scroller.scrollTo({ top: Math.max(0, top), behavior: lively() ? 'smooth' : 'auto' });
}

// ---------- Actions ----------
function markReviewed(entry, slot = entry.slot) {
  if (isPending() || !slot?.isConnected) return;
  setState(entry, 'idle');
  const fade = fadeOut(slot, { duration: 160 });
  settled(fade).then(finished => {
    if (!finished) return;
    reflow(slot, () => {
      slot.hidden = true;
      slot.reset();
    });
    fade?.cancel();
  });
  queue({
    title: 'Marking reviewed…',
    sub: entry.session.ask.text,
    done: 'Marked reviewed',
    complete() { slot.remove(); entry.slot = null; },
    undo() {
      for (const run of slot.getAnimations()) run.cancel();
      reflow(slot, () => {
        slot.hidden = false;
        setState(entry, 'review');
      });
      fadeIn(slot, { y: 0, duration: 220 });
    },
  });
}

function details(entry, source) {
  const { project, session } = entry;
  openSheet(body => {
    const kicker = el('div', 'sheet-kicker');
    const box = el('span', 'tile');
    box.append(icon('folder'));
    const count = project.sessions.length;
    kicker.append(box, who(project.name, count + (count === 1 ? ' session' : ' sessions')));
    const title = el('h2', 'sheet-title', session.title);
    title.id = 'sheet-title';
    body.append(kicker, title);

    const status = el('div', 'sheet-status');
    if (session.state === 'working') {
      status.append(state('working'), 'Working now');
      body.append(status, doing(session.doing ?? 'Working', 'sheet-doing'));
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

    const others = project.sessions.filter(item => item !== session);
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
    const open = button('Open on Mac', 'mac', 'btn btn-quiet', () => {
      closeSheet();
      queue({ title: 'Opening on your Mac…', sub: project.name + ' · ' + session.title, done: 'Opened on your Mac' });
    });
    open.dataset.commit = '';
    if (session.state === 'review') {
      const mark = button('Mark reviewed', 'check', 'btn btn-primary', () => {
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
  status.append(el('i', machine.online ? 'live' : 'live off'), machine.name + ' · ' + (machine.online ? 'online' : 'offline'));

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

// ---------- Compact title once the big one scrolls away ----------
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
}
pill.addEventListener('click', () => scroller.scrollTo({ top: 0, behavior: lively() ? 'smooth' : 'auto' }));

// ---------- Tabs ----------
function showTab(name) {
  for (const [key, page] of Object.entries(pages)) page.hidden = key !== name;
  scroller.scrollTop = 0;
  screen.classList.remove('scrolled');
  followPill();
  fadeIn(pages[name], { y: 6, duration: 260 });
}

// ---------- Intro: a short, soft fade up ----------
function replayIntro() {
  if (!lively()) return;
  scroller.scrollTop = 0;
  const parts = [...document.querySelectorAll('#page-now .identity, #page-now .headline, #page-now .tally, #page-now .card, #page-now .block-title, #page-now .group, #page-now .group-foot')]
    .filter(node => !node.closest('[hidden]'));
  parts.forEach((node, index) => {
    for (const run of node.getAnimations()) run.cancel();
    fadeIn(node, { y: 10, duration: 420, delay: Math.min(index, 10) * 35 });
  });
  const dock = document.getElementById('dock');
  for (const run of dock.getAnimations()) run.cancel();
  fadeIn(dock, { y: 12, duration: 460, delay: 120 });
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
function frosted() {
  return [...screen.querySelectorAll('*')].filter(node => {
    if (!node.getClientRects().length) return false;
    const style = getComputedStyle(node);
    return (style.backdropFilter || style.webkitBackdropFilter || 'none') !== 'none';
  }).length;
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
  tab(name) { selectTab(name); return name; },
  swipe(id, amount = 96) {
    const entry = id ? findEntry(id) : entries.find(item => item.slot?.isConnected && item.session.state === 'review');
    if (!entry?.slot?.reveal) return false;
    entry.slot.reveal(amount);
    return true;
  },
  stats: () => ({
    frosted: frosted(),
    running: document.getAnimations().filter(run => run.playState === 'running').length,
    pending: isPending(),
    sheet: sheetOpen(),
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
  await Promise.allSettled([document.fonts.load('300 40px Jost'), document.fonts.load('500 18px Jost'), document.fonts.ready]);
  populate();
  installPress();
  initDock({ onTab: showTab });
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
