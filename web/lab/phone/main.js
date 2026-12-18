import { gsap } from 'gsap';
import { drawCore, drawVoice } from './emblem.js';
import { ambient, duration, installLab, pixelRatio, previewScale, startProject } from './harness.js';
import { composer, el, glyph, icon, notify, permissionCard, queue, replyCard } from './ui.js';
import { closeSheet, sessionRow } from './details.js';

const feed = document.querySelector('#feed');
const requests = document.querySelector('#requests');
const permissions = document.querySelector('#permissions');
const core = document.querySelector('#core');
const answer = document.querySelector('#answer');
const reviewList = document.querySelector('#review .rows');
const entries = [];
let fleet, intro;

function identity({ machine, projects, legend }) {
  // Count the primary agent on each project plus its named subagents.
  let count = projects.length;
  for (const { sessions } of projects) {
    for (const session of sessions) count += session.agents?.length ?? 0;
  }
  document.querySelector('#status').append(
    machine.name + ' ', el('i', machine.online ? '' : 'offline', '·'),
    el('span', machine.online ? 'online' : '', machine.online ? ' online ' : ' offline '),
    el('span', '', '·'), ' ' + count + ' agents',
  );
  drawVoice(document.querySelector('#voice'));
  for (const state of ['needs', 'working', 'review', 'idle']) {
    const label = el('span', '', legend[state]);
    label.prepend(glyph(state));
    document.querySelector('#legend').append(label);
  }
}

function summary() {
  const { needs, working, review } = fleet.summary;
  answer.replaceChildren(el('b', '', String(needs)), needs === 1 ? ' needs you' : ' need you');
  answer.previousElementSibling.className = 'glyph glyph-' + (needs ? 'needs' : 'idle');
  answer.classList.toggle('clear', needs === 0);
  document.querySelector('#working-count').textContent = working + ' working';
  document.querySelector('#review-count').textContent = review + ' to review';
  drawCore(core, fleet.projects, pixelRatio);
}

function changeState(entry, next) {
  const { session, project } = entry;
  fleet.summary[session.state]--;
  session.state = next;
  fleet.summary[next]++;
  project.state = ['needs', 'working', 'review', 'idle'].find(state =>
    project.sessions.some(item => item.state === state));
  summary();
}

function removeCard(card) {
  const parent = card.parentElement;
  gsap.to(card, {
    opacity: 0, y: -6, duration: duration(.2), ease: 'power2.in',
    onComplete() {
      card.remove();
      if (!parent.childElementCount && parent !== requests) permissions.hidden = true;
    },
  });
}

function markReviewed(entry) {
  // Optimistically take it out of the queue. Undo restores its original order.
  const row = entry.element;
  row.hidden = true;
  changeState(entry, 'idle');
  const empty = el('p', 'empty', 'All caught up');
  if (!fleet.summary.review) reviewList.append(empty);
  queue({
    label: 'Marked reviewed',
    undo() {
      empty.remove();
      row.hidden = false;
      changeState(entry, 'review');
      row.scrollIntoView({ block: 'nearest' });
    },
    complete: () => row.remove(),
  });
}

function populate() {
  identity(fleet);
  summary();
  permissions.querySelector('h2').prepend(icon('shield'));
  for (const project of fleet.projects) {
    for (const session of project.sessions) {
      if (session.state === 'idle') continue;
      const entry = { project, session };
      if (session.state === 'needs' && session.ask?.kind === 'reply') {
        entry.element = replyCard(entry, () => {
          changeState(entry, 'idle');
          removeCard(entry.element);
          notify('Reply sent');
        });
        requests.append(entry.element);
      } else if (session.state === 'working' || session.state === 'review') {
        entry.element = sessionRow(entry, () => markReviewed(entry));
        document.querySelector('#' + session.state + ' .rows').append(entry.element);
      }
      entries.push(entry);
    }
  }

  // These two extra demo permissions are separate from the fleet's reply count.
  for (const [id, risky] of [['agent-player', false], ['doubt-platform', true]]) {
    const project = fleet.projects.find(project => project.id === id);
    if (!project) continue;
    const card = permissionCard(project, risky, () => removeCard(card));
    permissions.querySelector('.stack').append(card);
  }
  composer(document.querySelector('#command'), () => notify('Sent to Vesper'));
  for (const link of feed.querySelectorAll('[data-jump]')) {
    link.addEventListener('click', () => jump(document.getElementById(link.dataset.jump)));
  }
  document.querySelector('#home').hidden = false;
}

function jump(item) {
  const distance = (item.getBoundingClientRect().top - feed.getBoundingClientRect().top) / previewScale;
  gsap.to(feed, {
    scrollTop: Math.max(0, Math.min(feed.scrollHeight - feed.clientHeight, feed.scrollTop + distance - 16)),
    duration: duration(.44), ease: 'power3.out', overwrite: 'auto',
  });
}
function open(id) {
  const entry = entries.find(item => item.project.id === id && item.session.state === item.project.state);
  if (!entry?.element?.isConnected) return;
  jump(entry.element);
  if (entry.session.state === 'needs') {
    entry.element.querySelector('[aria-expanded="false"]')?.click();
  } else {
    entry.element.querySelector('.task').click();
  }
}

function close() {
  if (document.querySelector('#overlay').hidden) {
    feed.querySelector('[aria-expanded="true"]')?.click();
  }
  closeSheet();
}

function replayIntro(done) {
  intro?.progress(1).kill();
  feed.scrollTop = 0;
  if (!ambient()) return done?.();
  intro = gsap.timeline({ onComplete: done });
  intro.from('.identity', { opacity: 0, duration: .46, ease: 'power2.out' })
    .from('#voice', { opacity: 0, duration: 1.85, ease: 'power2.out' }, .15)
    .from('.summary', { opacity: 0, y: 8, duration: .4, ease: 'power2.out' }, .12)
    .from('#feed .card, #feed h2, #feed .rows', {
      y: 12, opacity: 0, stagger: .075, duration: .48, ease: 'power3.out', clearProps: 'transform,opacity',
    }, .2)
    .from('#dock', { opacity: 0, y: 12, duration: .45, ease: 'power3.out', clearProps: 'transform,opacity' }, .4);
}

function composed() {
  if (startProject) open(startProject);
  requestAnimationFrame(() => requestAnimationFrame(() => { window.__lab.ready = true; }));
}

installLab({ open, close, replayIntro: () => replayIntro() });

async function start() {
  try {
    const response = await fetch('/static/lab/data/fleet.json');
    if (!response.ok) throw new Error('Fleet unavailable');
    fleet = await response.json();
  } catch {
    const error = document.querySelector('#error');
    error.hidden = false;
    error.querySelector('button').addEventListener('click', () => location.reload());
    return;
  }
  await Promise.allSettled([
    document.fonts.load('430 17px Jost'),
    document.fonts.load('500 11px "JetBrains Mono"'),
  ]);
  populate();
  replayIntro(composed);
}

start();
