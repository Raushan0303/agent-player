// Agent Player UI — three levels, one iso stage:
//   Floor    every project and session; the inbox of what needs you; mission cards.
//   Mission  goal → milestones on a path to a flag. The bot walks the path; failed
//            attempts pile up as red pebbles beside a milestone; blocked = it waits for you.
//   Session  the session's *moves* (one narrated intent + its tool calls) as a staircase.
//            The bot hops move to move and says, in the agent's own words, what it's doing.

import { Stage, P, esc } from './iso.js';
import { Bot } from './bot.js';

const $ = (s) => document.querySelector(s);
const KIND = {
  prompt: { color: 'yellow', label: 'you', css: '#f6cd82' },
  read: { color: 'blue', label: 'read', css: '#a9c5e8' },
  edit: { color: 'orange', label: 'edit', css: '#f3b47f' },
  run: { color: 'green', label: 'run', css: '#b3d79f' },
  agent: { color: 'purple', label: 'subagent', css: '#cbbae6' },
  say: { color: 'slab', label: 'reply', css: '#e3d7c8' },
  other: { color: 'store', label: 'other', css: '#d6c9e6' },
  compact: { color: 'purple', label: 'compact', css: '#cbbae6' },
  interrupt: { color: 'red', label: 'stopped', css: '#e9a99e' },
};
const STATUS = {
  running: { color: 'green', tone: 'green', dot: '#7fc278', text: 'working' },
  waiting: { color: 'yellow', tone: 'amber', dot: '#efb041', text: 'needs you' },
  stalled: { color: 'orange', tone: 'red', dot: '#e8834d', text: 'stalled' },
  idle: { color: 'blue', tone: 'gray', dot: '#cfc5b8', text: 'idle' },
};
const MS = {
  done: { color: 'green', glyph: 'check', tone: 'green' },
  running: { color: 'blue', glyph: 'run', tone: 'blue' },
  verifying: { color: 'purple', glyph: 'read', tone: 'violet' },
  blocked: { color: 'red', glyph: 'blocked', tone: 'red' },
  pending: { color: 'slab', glyph: 'pending', tone: 'gray' },
  skipped: { color: 'slab', glyph: 'pending', tone: 'gray' },
};
const MISSION_TONE = { planning: 'violet', review: 'amber', running: 'green', paused: 'gray', blocked: 'red', done: 'green' };

const state = {
  sessions: new Map(), missions: new Map(), goals: {}, runs: new Map(),
  view: 'floor', sid: null, mid: null, detail: null,
  focus: null, selected: null, selMs: null, stepOpen: null, stepFull: null,
  project: null, open: new Set(), query: '', mode: 'discuss', hover: null,
};

// ---------------------------------------------------------------- utils
const api = async (path, opts = {}) => {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'X-Agent-Player': '1', ...(opts.headers || {}) } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
  return r.json();
};
const fmtK = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n || 0)));
const fmt$ = (n) => (n >= 100 ? '$' + Math.round(n) : n >= 10 ? '$' + n.toFixed(1) : '$' + (n || 0).toFixed(2));
const ago = (t) => {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  return s < 60 ? 'now' : s < 3600 ? Math.round(s / 60) + 'm' : s < 86400 ? Math.round(s / 3600) + 'h' : Math.round(s / 86400) + 'd';
};
const dur = (ms) => (ms == null ? '' : ms < 1000 ? Math.round(ms) + 'ms' : ms < 60000 ? (ms / 1000).toFixed(0) + 's' : ms < 3600000 ? Math.round(ms / 60000) + 'm' : (ms / 3600000).toFixed(1) + 'h');
const clip = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
const throttle = (fn, ms) => {
  let t = 0, timer = null;
  return (...a) => {
    const now = Date.now(), run = () => { t = Date.now(); timer = null; fn(...a); };
    if (now - t >= ms) run(); else if (!timer) timer = setTimeout(run, ms - (now - t));
  };
};
const wrapWords = (s, n, lines = 2) => {
  const words = String(s).split(/\s+/).filter(Boolean), out = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length <= n) cur = (cur + ' ' + w).trim();
    else { if (cur) out.push(cur); cur = w.length > n ? w.slice(0, n - 1) + '…' : w; }
  }
  if (cur) out.push(cur);
  if (out.length > lines) { out.length = lines; out[lines - 1] = clip(out[lines - 1] + ' …', n); }
  return out;
};
const toast = (text) => {
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = text;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2600);
};

// ---------------------------------------------------------------- stage + bots
const stage = new Stage($('#stage'), { onPick: (id) => pick(id), onHover: (id) => hover(id) });
stage.onWheel = () => { if (state.view !== 'floor') $('#followBtn').hidden = false; };
const bots = new Map();
const clearBots = () => { for (const b of bots.values()) b.destroy(); bots.clear(); };

// ---------------------------------------------------------------- router
function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  const next = parts[0] === 's' && parts[1] ? 'session' : parts[0] === 'm' && parts[1] ? 'mission' : 'floor';
  const id = next === 'floor' ? null : parts[1];
  const sub = next === 'session' && parts[2] === 'a' ? parts[3] || null : null;
  const hasTeam = (state.sessions.get(id)?.team?.n || 0) > 0;
  const tab = next !== 'session' ? null : sub ? 'steps' : parts[2] === 'steps' ? 'steps' : parts[2] === 'team' || hasTeam ? 'team' : 'steps';
  const key = [next, id, sub, tab].join('|');
  if (key !== state.key) {
    state.key = key;
    clearBots();
    stage.setScene({}, { animate: false });
    stage.userCam = false;
    $('#followBtn').hidden = true;
    Object.assign(state, { view: next, sid: next === 'session' ? id : null, mid: next === 'mission' ? id : null, sub, tab, detail: null, team: null, focus: null,
      selected: null, selMs: null, stepOpen: null, stepFull: null, selAgent: null, agentDetail: null, seenEvents: null, openEvent: null });
    if (next === 'session') (tab === 'team' ? loadTeam(true) : loadSession(true));
    else if (next === 'mission') { drawMission(true); renderPanel(); }
    else { drawFloor(true); renderPanel(); }
  }
  renderCrumbs(); renderRail(); renderDock(); renderTabs();
  $('#timeline').hidden = !(state.view === 'session' && state.tab === 'steps');
  $('#dock').hidden = state.view === 'mission';
}

const sessionApi = () => (state.sub ? `/api/sessions/${state.sid}/agents/${state.sub}` : `/api/sessions/${state.sid}`);

function renderTabs() {
  const el = $('#tabs');
  const s = state.sessions.get(state.sid);
  if (state.view !== 'session' || !s?.team?.n) { el.hidden = true; return; }
  el.hidden = false;
  const on = (t) => (state.tab === t && !state.sub ? 'is-on' : '');
  el.innerHTML = `<div class="seg"><button data-go="#/s/${s.id}/team" class="${on('team')}">Team · ${s.team.n} agents${s.team.running ? ` · <b>${s.team.running} working</b>` : ''}</button><button data-go="#/s/${s.id}/steps" class="${on('steps')}">Lead's steps</button>${state.sub ? `<button class="is-on">${esc(clip(state.detail?.title || 'agent', 26))}</button>` : ''}</div>`;
  el.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => { location.hash = b.dataset.go; }));
}
window.addEventListener('hashchange', route);

function missionOfSession(sid) {
  for (const m of state.missions.values())
    for (const x of m.milestones) if (x.attempts.some((a) => a.sessionId === sid)) return { m, x };
  return null;
}

function renderCrumbs() {
  const el = $('#crumbs');
  if (state.view === 'floor') { el.innerHTML = '<b>Floor</b>'; return; }
  if (state.view === 'mission') {
    const m = state.missions.get(state.mid);
    el.innerHTML = `<a href="#/">Floor</a><span>/</span><span>${esc(m ? m.cwd.split('/').pop() : '')}</span><span>/</span><b>🏁 ${esc(m?.title || '')}</b>`;
    return;
  }
  const s = state.sessions.get(state.sid), mo = missionOfSession(state.sid);
  el.innerHTML = `<a href="#/">Floor</a><span>/</span><span>${esc(s?.projectName || '')}</span>${mo ? `<span>/</span><a href="#/m/${mo.m.id}">🏁 ${esc(clip(mo.m.title, 30))}</a>` : ''}<span>/</span>${state.sub
    ? `<a href="#/s/${state.sid}/team">${esc(clip(s?.title || state.sid, 30))}</a><span>/</span><b>🤖 ${esc(state.detail?.title || state.sub)}</b>`
    : `<b>${esc(s?.title || state.sid)}</b>`}`;
}

// ---------------------------------------------------------------- data in
async function boot() {
  const d = await api('/api/sessions');
  for (const s of d.items) state.sessions.set(s.id, s);
  for (const m of d.missions || []) state.missions.set(m.id, m);
  state.goals = d.goals || {};
  for (const r of d.runs || []) state.runs.set(r.id, r);
  const live = [...state.sessions.values()].find((s) => s.status === 'running');
  if (live) state.open.add(live.project);
  route();
  connect();
}

function connect() {
  const es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'sessions') onSessions(msg.items);
    else if (msg.type === 'mission') onMission(msg);
    else if (msg.type === 'run') onRun(msg);
    else if (msg.type === 'progress') $('#scan').textContent = msg.done < msg.total ? `reading history ${Math.round((msg.done / msg.total) * 100)}%` : '';
    else if (msg.type === 'goal') { state.goals[msg.sessionId] = msg.goal; if (msg.sessionId === state.sid) renderPanel(); }
  };
  es.onerror = () => { $('#scan').textContent = 'reconnecting…'; };
  es.onopen = () => { $('#scan').textContent = ''; };
}

const redrawFloor = throttle(() => drawFloor(false), 400);
const redrawMission = throttle(() => { drawMission(false); renderPanel(); }, 300);
const rerender = throttle(() => { renderRail(); renderKpis(); if (state.view === 'floor') renderPanel(); renderCrumbs(); }, 500);

function onSessions(items) {
  for (const s of items) {
    const prev = state.sessions.get(s.id);
    state.sessions.set(s.id, s);
    if (state.view === 'floor' && prev && s.steps > prev.steps) {
      const b = bots.get(s.id);
      if (b) { b.nudge(); if (s.lastStep?.ok === false) b.error(); else b.setMood(moodOf(s)); }
    }
    if (state.view === 'session' && s.id === state.sid) {
      if (state.tab === 'team') reloadTeam();
      else if (state.sub || !prev || s.steps !== prev.steps || s.status !== prev.status) loadSession(false);
      renderTabs();
    }
  }
  if (state.view === 'floor') redrawFloor();
  rerender();
}

function onMission(msg) {
  if (msg.deleted) { state.missions.delete(msg.deleted); if (state.mid === msg.deleted) location.hash = '#/'; rerender(); return; }
  const m = msg.mission;
  state.missions.set(m.id, m);
  if (state.view === 'mission' && m.id === state.mid) redrawMission();
  if (state.view === 'floor') rerender();
}

// ---------------------------------------------------------------- floor view
const moodOf = (s) => (s.status === 'running' ? 'work' : s.status === 'waiting' ? 'wait' : s.status === 'stalled' ? 'error' : Date.now() - (s.updatedAt || 0) > 36e5 ? 'sleep' : 'idle');

function projectsSorted() {
  const by = new Map();
  for (const s of state.sessions.values()) {
    if (!by.has(s.project)) by.set(s.project, { path: s.project, name: s.projectName, sessions: [], latest: 0, live: 0 });
    const p = by.get(s.project);
    p.sessions.push(s);
    p.latest = Math.max(p.latest, s.updatedAt || 0);
    if (s.status === 'running' || s.status === 'waiting') p.live++;
  }
  for (const p of by.values()) p.sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return [...by.values()].sort((a, b) => b.live - a.live || b.latest - a.latest);
}

const ROWS_IN = 2, PER_ROW = 3, SHELF_W = 46;
function drawFloor(first) {
  if (state.view !== 'floor') return;
  const projects = projectsSorted().slice(0, 10);
  const scene = {}, week = Date.now() - 7 * 864e5;
  let shelfX = 0, cursorY = 0, shelfDepth = 0;
  for (const p of projects) {
    const own = p.sessions.filter((s) => !s.owner?.mission);
    if (!own.length) continue;
    const shown = own.filter((s) => s.status !== 'idle' || (s.updatedAt || 0) > week).slice(0, ROWS_IN * PER_ROW);
    if (!shown.length) shown.push(own[0]);
    const cols = Math.min(PER_ROW, shown.length), rows = Math.ceil(shown.length / PER_ROW);
    const wy = cols * 7 + 1, dx = rows * 6.4 + 1.6;
    if (cursorY > 0 && cursorY + wy > SHELF_W) { shelfX += shelfDepth + 7; cursorY = 0; shelfDepth = 0; }
    const x0 = shelfX, x1 = shelfX + dx, y0 = cursorY, y1 = cursorY + wy;
    cursorY += wy + 4; shelfDepth = Math.max(shelfDepth, dx);
    const more = own.length - shown.length;
    scene['p:' + p.path] = { type: 'slab', x0, x1, y0, y1, label: p.name, active: p.live > 0 || state.project === p.path, dot: p.live ? '#7fc278' : null, more: more > 0 ? `+${more} older` : null, pick: true };
    shown.forEach((s, j) => {
      const r = Math.floor(j / PER_ROW), c = j % PER_ROW, st = STATUS[s.status] || STATUS.idle;
      const old = s.status === 'idle' && Date.now() - (s.updatedAt || 0) > 2 * 864e5;
      const tags = [];
      if (s.status !== 'idle' || state.hover === 's:' + s.id) {
        tags.push({ meter: s.ctx / s.ctxWindow, text: 'ctx' });
        if (s.team?.running) tags.push({ text: `${s.team.running}/${s.team.n} agents working`, tone: 'violet' });
        tags.push({ text: clip(s.status === 'running' && s.lastStep ? `${s.lastStep.tool} · ${s.lastStep.label}` : st.text, 26), tone: st.tone, dot: st.dot });
      }
      scene['s:' + s.id] = {
        type: 'box', x: x0 + 3.9 + r * 6.4, y: y0 + 4 + c * 7, s: 4.4, h: Math.round(24 + Math.min(62, 9 * Math.log2(1 + s.total / 1e6))),
        color: old ? 'slab' : st.color, glyph: 'session', label: wrapWords(s.title, 9, 2), fs: 11, pick: true,
        heat: s.status === 'running' ? 0.9 : 0, dim: old ? 0.4 : 0, tags,
      };
    });
  }
  stage.setScene(scene);
  syncFloorBots();
  if (first || !stage.userCam) setTimeout(() => stage.fit(stage.boundsOf(), { pad: 30, dur: first ? 0 : 820 }), first ? 60 : 0);
  $('#empty').hidden = projects.length > 0;
  $('#empty').textContent = 'Reading ~/.claude/projects …';
  renderLegend('floor');
}

function syncFloorBots() {
  const want = new Set();
  for (const s of state.sessions.values()) {
    if (s.status === 'idle' || !stage.ents.has('s:' + s.id)) continue;
    want.add(s.id);
    if (!bots.has(s.id)) {
      const b = new Bot(stage, { scale: 0.85 });
      b.anchor = () => stage.topOf('s:' + s.id);
      setTimeout(() => { const p = b.anchor(); if (p) { b.place(p); b.setMood(moodOf(s)); } }, 1000);
      bots.set(s.id, b);
    } else bots.get(s.id).setMood(moodOf(s));
  }
  for (const [id, b] of bots) if (!want.has(id)) { b.destroy(); bots.delete(id); }
}
stage.tickers.add(() => {
  if (state.view !== 'floor') return;
  for (const b of bots.values()) if (!b.hop && !b.queue.length && b.anchor && b.pos) { const p = b.anchor(); if (p) b.pos = p; }
});

// ---------------------------------------------------------------- staircase geometry
function zigzag(i, seg, dx, rise) {
  const s = Math.floor(i / seg), k = i % seg;
  const y = dx * (Math.ceil(s / 2) * seg + (s % 2 === 0 ? k : 0));
  const x = -dx * (Math.floor(s / 2) * seg + (s % 2 === 1 ? k : 0));
  return { x, y, top: i * rise };
}

// ---------------------------------------------------------------- session view (moves)
async function loadSession(first) {
  const sid = state.sid;
  let d;
  const sub = state.sub;
  try { d = await api(sessionApi()); } catch { $('#empty').hidden = false; $('#empty').textContent = 'Session not found'; return; }
  if (sid !== state.sid || sub !== state.sub || state.tab !== 'steps') return;
  const prev = state.detail;
  state.detail = d;
  state.goals[sid] = d.goal || state.goals[sid];
  drawSession(first, prev);
  renderPanel(); renderTimeline(); renderCrumbs(); renderDock();
}

const failsIn = (d, m) => d.failures.filter((f) => f.i >= m.start && f.i <= m.end);

function moveSpec(d, m, j, n) {
  const isPrompt = m.kind === 'prompt', k = KIND[m.main] || KIND.other;
  const stories = failsIn(d, m), stuck = stories.some((f) => !f.recovered);
  const g = zigzag(j, 8, 2.8, 9);
  const h = isPrompt ? 12 : m.tools ? 8 + Math.min(18, m.tools * 1.8) : 6;
  const tags = [];
  if (m.fails) tags.push(stuck ? { text: `✕ ${m.fails} failed`, tone: 'red', size: 9.5 } : { text: `↺ ${m.fails} fixed · ${fmt$(stories.reduce((a, f) => a + f.cost, 0))}`, tone: 'amber', size: 9.5 });
  const showLabel = state.selected === j || state.hover === 'm:' + j || (isPrompt && !m.command && j !== n - 1);
  if (showLabel) tags.push({ text: clip(isPrompt ? '“' + m.intent + '”' : m.intent, 42), tone: isPrompt ? 'amber' : state.selected === j ? 'green' : 'paper' });
  return {
    type: 'box', x: g.x, y: g.y, z: g.top + 14 - h, s: isPrompt ? 3.2 : m.tools ? 2.6 : 1.9, h, radius: 6,
    color: stuck ? 'red' : isPrompt ? 'yellow' : m.tools ? k.color : 'slab', glyph: isPrompt ? 'prompt' : m.tools ? (KIND[m.main] ? m.main : 'other') : 'say',
    dead: stuck ? 1 : 0, heat: m.running ? 0.7 : 0, ring: state.selected === j, pick: true, shadow: 0.16, tags,
  };
}

function windowRange(n) { const f = state.focus ?? n - 1; return [Math.max(0, f - 30), Math.min(n, f + 12)]; }

function drawSession(first, prev) {
  const d = state.detail;
  if (!d) return;
  const mv = d.moves, n = mv.length, [a, b] = windowRange(n), scene = {};
  for (let j = a; j < b; j++) scene['m:' + j] = moveSpec(d, mv[j], j, n);
  stage.setScene(scene);
  $('#empty').hidden = n > 0; $('#empty').textContent = 'No steps yet';
  renderLegend('session');

  const last = mv[n - 1];
  const speak = (m) => (m && m.kind === 'move' ? m.intent : m && m.kind === 'prompt' ? null : null);
  let bot = bots.get('main');
  if (!bot) {
    bot = new Bot(stage); bots.set('main', bot);
    setTimeout(() => {
      const p = stage.topOf('m:' + (n - 1));
      if (p) bot.place(p);
      bot.at = bot.dest = n - 1; bot.tools = last?.tools || 0;
      bot.setMood(moodOf(d)); bot.say(d.status === 'idle' ? null : speak(last));
    }, 950);
    setTimeout(() => focusCam(n - 1, 0), 40);
    return;
  }
  const from = bot.dest ?? bot.at ?? n - 1;
  if (n - 1 > from) {
    bot.dest = n - 1;
    for (let j = from + 1; j < n; j++) {
      const m = mv[j];
      bot.hopTo(() => stage.topOf('m:' + j), {
        onLand: () => {
          bot.at = j; bot.tools = m.tools;
          bot.say(speak(m));
          const stuck = failsIn(d, m).some((f) => !f.recovered);
          if (stuck) { bot.error(); const p = stage.topOf('m:' + j); if (p) stage.burst(p[0], p[1], 'fail'); }
          else bot.setMood(j === n - 1 ? moodOf(d) : 'work');
          if (!stage.userCam) focusCam(j);
        },
      });
    }
  } else if (last && last.tools > (bot.tools || 0)) {
    bot.tools = last.tools; bot.nudge();
    if (prev && d.failures.length > prev.failures.length) { bot.error(); const p = stage.topOf('m:' + (n - 1)); if (p) stage.burst(p[0], p[1], 'fail'); }
    else bot.setMood(moodOf(d));
  } else { bot.setMood(moodOf(d)); bot.say(d.status === 'idle' ? null : speak(last)); }
}

function focusCam(j, dur = 820) {
  const p = stage.topOf('m:' + j) || (() => { const g = zigzag(j, 8, 2.8, 9); return P(g.x, g.y, g.top + 14); })();
  const w = 860, h = 580;
  stage.flyTo({ x: p[0] - w * 0.5, y: p[1] - h * 0.34, w, h }, dur);
}

function focusMove(j, select = true) {
  const n = state.detail.moves.length;
  state.focus = j >= n - 1 ? null : j;
  stage.userCam = state.focus != null;
  $('#followBtn').hidden = state.focus == null;
  if (select) { state.selected = j; state.stepOpen = null; }
  drawSession(false, state.detail);
  setTimeout(() => focusCam(j), 30);
  renderTimeline(); renderPanel();
}

// ---------------------------------------------------------------- team view
// The lead is the big orange block; each subagent is a block wired to it like servers behind a
// load balancer. Real messages fly along the wires: spawn and instructions out (orange/yellow),
// hand-backs home (green), stops (red), and your own words into the lead (yellow, from "you").
const AG = { running: { color: 'blue', glyph: 'run' }, done: { color: 'green', glyph: 'check' }, stopped: { color: 'slab', glyph: 'pending' } };
const PER_COL = 4;
const teamPos = (k) => ({ x: -9 + (k % PER_COL) * 9.5, y: 14 + Math.floor(k / PER_COL) * 11 });
const leadLink = (k) => { const p = teamPos(k), bus = p.y - 5.5; return [[0, 3.2, 0], [0, bus, 0], [p.x, bus, 0], [p.x, p.y - 2.3, 0]]; };
const YOU_LINK = [[0, -8.2, 0], [0, -3.1, 0]];
const evKey = (e) => `${e.t}|${e.kind}|${e.frm}|${e.to}|${e.summary}`;
const agentName = (id) => (id === 'lead' ? 'Lead' : id === 'you' ? 'You' : clip(state.team?.agents.find((a) => a.id === id)?.name || (id || '?').slice(0, 7), 24));
const EVC = { spawn: '#f3b47f', message: '#f6cd82', handback: '#7fc278', notify: '#b3d79f', stop: '#e5534b', user: '#f6cd82', status: '#cbbae6' };

const reloadTeam = throttle(() => loadTeam(false), 1200);
async function loadTeam(first) {
  const sid = state.sid;
  let t;
  try { t = await api(`/api/sessions/${sid}/team`); } catch { $('#empty').hidden = false; $('#empty').textContent = 'Session not found'; return; }
  if (sid !== state.sid || state.tab !== 'team') return;
  const prev = state.team;
  const rank = (a) => (a.status === 'running' ? 0 : a.status === 'done' ? 1 : 2);
  t.agents.sort((a, b) => rank(a) - rank(b) || (a.startedAt || 0) - (b.startedAt || 0));
  state.team = t;
  drawTeam(first, prev);
  renderPanel(); renderCrumbs(); renderTabs();
  if (state.selAgent && state.selAgent !== 'lead') loadAgentDetail(state.selAgent);
}

function drawTeam(first, prev) {
  const t = state.team, L = t.lead, scene = {};
  scene.you = { type: 'box', x: 0, y: -10.5, s: 3, h: 14, color: 'yellow', glyph: 'prompt', label: ['you'], fs: 10, tags: [] };
  scene['link:you'] = { type: 'path', pts: YOU_LINK, color: '#a59c90', width: 2, arrow: true };
  scene.lead = {
    type: 'box', x: 0, y: 0, s: 5.6, h: 44, color: 'orange', glyph: 'agent', label: ['LEAD'], fs: 12, pick: true,
    heat: L.status === 'running' ? 0.8 : 0, ring: (state.selAgent || 'lead') === 'lead',
    tags: [L.current ? { text: clip(`${L.current.tool} · ${L.current.label}`, 34), tone: 'blue', dot: '#7fc278' } : { text: (STATUS[L.status] || STATUS.idle).text, tone: (STATUS[L.status] || STATUS.idle).tone }],
  };
  t.agents.forEach((a, k) => {
    const p = teamPos(k), st = AG[a.status] || AG.stopped, sel = state.selAgent === a.id || state.hover === 'a:' + a.id;
    const tags = [];
    if (a.status === 'running') {
      if (sel) tags.push({ meter: a.ctx / a.ctxWindow, text: 'ctx' });
      tags.push(a.current ? { text: clip(`${a.current.tool} · ${a.current.label}`, 30), tone: 'blue', dot: '#7fc278' } : { text: 'thinking…', tone: 'gray' });
    } else if (sel) tags.push(a.status === 'done' ? { text: `✓ handed back · ${fmt$(a.cost)}`, tone: 'green', size: 9.5 } : { text: 'stopped', tone: 'gray', size: 9.5 });
    if (a.stuck) tags.push({ text: `✕ ${a.stuck} failing`, tone: 'red', size: 9.5 });
    scene['a:' + a.id] = {
      type: 'box', x: p.x, y: p.y, s: 4.2, h: Math.round(16 + Math.min(26, Math.log2(1 + a.tools) * 4)), color: st.color, glyph: st.glyph,
      label: wrapWords(a.name, 10, 2), fs: 9.5, heat: a.status === 'running' ? 0.6 : 0, dim: a.status === 'stopped' ? 0.35 : 0,
      pick: true, ring: state.selAgent === a.id, tags,
    };
    const live = a.status === 'running';
    scene['link:' + a.id] = { type: 'path', pts: leadLink(k), color: live ? '#5fae57' : '#b9b0a3', width: live ? 2.4 : 1.6, style: live ? undefined : 'dashed', arrow: true };
  });
  stage.setScene(scene, { animate: true });
  $('#empty').hidden = true;
  renderLegend('team');
  if (first || !stage.userCam) setTimeout(() => stage.fit(stage.boundsOf(), { pad: 40, dur: first ? 0 : 820 }), first ? 60 : 0);
  syncTeamBots(first, prev);
  flyEvents(first);
}

function syncTeamBots(first, prev) {
  const t = state.team, prevBy = new Map((prev?.agents || []).map((a) => [a.id, a]));
  const place = (b, id) => { const p = stage.topOf(id); if (p) b.place(p); };
  // lead
  let lb = bots.get('lead');
  const L = t.lead;
  if (!lb) { lb = new Bot(stage); bots.set('lead', lb); setTimeout(() => place(lb, 'lead'), 950); }
  lb.setMood(moodOf(L));
  lb.say(L.status === 'idle' ? null : L.narration);
  if (prev && L.tools > prev.lead.tools) lb.nudge();
  // one bot per working agent; it hops on every tool call
  const want = new Set();
  for (const a of t.agents) {
    const id = 'a:' + a.id, was = prevBy.get(a.id);
    if (a.status === 'running') {
      want.add(a.id);
      let b = bots.get(a.id);
      if (!b) { b = new Bot(stage, { scale: 0.72 }); bots.set(a.id, b); setTimeout(() => place(b, id), first ? 950 : 750); }
      b.setMood('work');
      b.say(state.selAgent === a.id || state.hover === id ? a.narration : null);
      if (was && a.tools > was.tools) b.nudge();
      if (was && a.errors > was.errors) { b.error(); const p = stage.topOf(id); if (p) stage.burst(p[0], p[1], 'fail'); }
    } else if (bots.has(a.id) && was?.status === 'running') {
      const b = bots.get(a.id);
      b.setMood(a.status === 'done' ? 'done' : 'sleep'); b.bounce();
      setTimeout(() => { b.destroy(); bots.delete(a.id); }, 2600);
      want.add(a.id);
    }
  }
  for (const [id, b] of bots) if (id !== 'lead' && !want.has(id) && !b.leaving) { b.destroy(); bots.delete(id); }
}

// every real message is a packet on the wire it travelled
function flyEvents(first) {
  const t = state.team, idx = new Map(t.agents.map((a, k) => [a.id, k]));
  if (!state.seenEvents) state.seenEvents = new Set();
  const recent = Date.now() - 90_000;
  let n = 0;
  for (const e of t.events) {
    const key = evKey(e);
    if (state.seenEvents.has(key)) continue;
    state.seenEvents.add(key);
    if (first && (e.t || 0) < recent) continue; // history isn't replayed, only the last 90s
    const delay = n++ * 350;
    if (e.kind === 'user') { stage.packet(YOU_LINK, { color: EVC.user, delay }); continue; }
    const out = e.frm === 'lead' || e.frm === 'you', other = out ? e.to : e.frm;
    if (!idx.has(other)) continue;
    const pts = leadLink(idx.get(other));
    if (e.kind === 'status' && e.summary !== 'completed') continue;
    stage.packet(pts, { color: EVC[e.kind] || '#f3b47f', reverse: !out, delay, kind: e.kind === 'stop' ? 'fail' : 'ok' });
  }
}

async function loadAgentDetail(aid) {
  try {
    const d = await api(`/api/sessions/${state.sid}/agents/${aid}`);
    if (state.selAgent === aid) { state.agentDetail = d; renderPanel(); }
  } catch { /* panel keeps the card data */ }
}

function teamPanel() {
  const t = state.team;
  if (!t) return '';
  const running = t.agents.filter((a) => a.status === 'running').length, done = t.agents.filter((a) => a.status === 'done').length;
  const total = t.lead.cost + t.agents.reduce((x, a) => x + a.cost, 0) || 1;
  const segCol = (a) => (a.status === 'running' ? '#a9c5e8' : a.status === 'done' ? '#b3d79f' : '#e3d7c8');
  const teamCard = card('Team', `<span class="tag">${fmt$(total)}</span>`, `
    <div class="big">${running}<small> working</small> &nbsp;${done}<small> done</small> &nbsp;${t.agents.length - running - done}<small> stopped</small></div>
    <div class="meter meter--seg" style="margin-top:8px"><i title="lead ${fmt$(t.lead.cost)}" style="width:${(t.lead.cost / total) * 100}%;background:#f3b47f"></i>${t.agents.map((a) => `<i title="${esc(a.name)} ${fmt$(a.cost)}" style="width:${(a.cost / total) * 100}%;background:${segCol(a)}"></i>`).join('')}</div>
    <div class="legend-row"><span><i style="background:#f3b47f"></i>lead <b>${fmt$(t.lead.cost)}</b></span><span><i style="background:#a9c5e8"></i>agents <b>${fmt$(total - t.lead.cost)}</b></span></div>`);
  const roster = card('Agents', '', `<div class="queue">${[t.lead, ...t.agents].map((a) => {
    const id = a.id, st = a.status, now = a.current ? `${a.current.tool} · ${a.current.label}` : st === 'done' ? 'handed back' : st === 'running' ? 'thinking…' : st;
    return `<button class="qrow ${(state.selAgent || 'lead') === id ? 'is-sel' : ''}" data-agent="${id}"><i class="dot dot--${st === 'done' ? 'idle' : st === 'running' ? 'running' : st === 'stopped' ? 'idle' : st}" style="${st === 'done' ? 'background:#7fc278' : ''}"></i><span style="min-width:0"><div class="qrow__t">${id === 'lead' ? '★ ' : ''}${esc(a.name)}</div><div class="qrow__s">${esc(clip(now, 54))}</div></span><span class="tag">${fmt$(a.cost)}</span></button>`;
  }).join('')}</div>`);
  return selectedAgentCard() + teamCard + convoCard() + roster;
}

function selectedAgentCard() {
  const t = state.team, id = state.selAgent || 'lead';
  const a = id === 'lead' ? t.lead : t.agents.find((x) => x.id === id);
  if (!a) return '';
  const st = a.status, tone = st === 'running' ? 'green' : st === 'done' ? 'green' : st === 'waiting' ? 'amber' : 'gray';
  const d = id !== 'lead' && state.agentDetail?.card?.id === id ? state.agentDetail : null;
  const moves = d ? d.moves.slice(-6).reverse().map((m) => {
    const stuck = d.failures.some((f) => f.i >= m.start && f.i <= m.end && !f.recovered);
    return `<div class="mv"><i style="background:${m.kind === 'prompt' ? KIND.prompt.css : (KIND[m.main] || KIND.other).css}"></i><span>${esc(clip(m.intent, 70))}</span><b class="${stuck ? 'bad' : m.fails ? 'warn' : 'ok'}">${stuck ? '✕' : m.fails ? '↺' : m.running ? '…' : '✓'}</b></div>`;
  }).join('') : '';
  const open = id === 'lead' ? `#/s/${state.sid}/steps` : `#/s/${state.sid}/a/${id}`;
  return `<div class="card pcard" style="--slide:-8px">
    <div class="pcard__head"><span class="tag tag--${tone}">${st === 'running' ? '<i class="dot dot--running"></i>' : ''}${id === 'lead' ? 'lead · ' : ''}${st}</span><span class="muted-copy">${esc(a.type)} · ${esc((a.model || '').replace('claude-', ''))}</span></div>
    <div class="ptitle">${esc(a.name)}</div>
    ${a.current ? `<div class="now"><span class="muted-copy">going to</span><div>${esc(a.current.tool)} → ${esc(a.current.label)}</div></div>` : ''}
    ${a.narration && st !== 'done' ? `<div class="now"><span class="muted-copy">says</span><div>${esc(clip(a.narration, 160))}</div></div>` : ''}
    ${a.handback ? `<div class="muted-copy" style="margin-top:8px">handed back</div><pre class="code">${esc(a.handback)}</pre>` : ''}
    <div class="legend-row"><span>tools <b>${a.tools}</b></span><span>failed <b>${a.errors}</b></span><span>ctx <b>${fmtK(a.ctx)}</b></span><span>cost <b>${fmt$(a.cost)}</b></span><span>${ago(a.updatedAt)} ago</span></div>
    ${moves ? `<div class="muted-copy" style="margin-top:8px">last moves</div><div class="mvs">${moves}</div>` : ''}
    <div class="goal__row"><a class="tool" style="display:inline-flex;align-items:center;text-decoration:none" href="${open}">Open all steps →</a></div>
  </div>`;
}

function convoCard() {
  const t = state.team, id = state.selAgent;
  const isAgent = (x) => t.agents.some((a) => a.id === x);
  const evs = t.events.filter((e) => e.kind !== 'status' && (e.kind !== 'notify' || isAgent(e.frm)) && (e.kind !== 'stop' || isAgent(e.to)))
    .filter((e) => !id || id === 'lead' || e.frm === id || e.to === id).slice(-60).reverse();
  const verb = { spawn: 'started', message: 'told', handback: 'reported to', notify: 'finished →', stop: 'stopped', user: 'told' };
  const rows = evs.map((e) => {
    const key = evKey(e), open = state.openEvent === key;
    const frm = agentName(e.frm), to = e.kind === 'notify' ? 'Lead' : agentName(e.to);
    return `<button class="ev ${open ? 'is-open' : ''}" data-ev="${esc(key)}"><i style="background:${EVC[e.kind] || '#ddd'}"></i>
      <span class="ev__t"><b>${esc(frm)}</b> ${verb[e.kind] || e.kind} <b>${esc(to)}</b><span class="ev__s">${esc(clip(e.summary, 90))}</span>${open && e.text ? `<pre class="code">${esc(e.text)}</pre>` : ''}</span><span class="ev__a">${ago(e.t)}</span></button>`;
  }).join('');
  return card('Conversation', `<span class="tag">${evs.length}</span>`, `<div class="evs">${rows || '<p class="muted-copy">No messages yet.</p>'}</div>`);
}

// ---------------------------------------------------------------- mission view
const MSEG = 3, MDX = 7.5, MRISE = 34;
function drawMission(first) {
  const m = state.missions.get(state.mid);
  if (!m) { $('#empty').hidden = false; $('#empty').textContent = 'Mission not found'; return; }
  const scene = {}, mss = m.milestones, n = mss.length;
  const at = (i) => zigzag(i + 1, MSEG, MDX, MRISE); // index -1 = start pad
  const top = (i) => at(i).top + 18;
  scene.start = { type: 'box', x: at(-1).x, y: at(-1).y, z: 0, s: 3.4, h: 18, color: 'slab', glyph: 'prompt', label: ['start'], fs: 10, tags: [] };
  const pts = [[at(-1).x, at(-1).y, top(-1)]];
  mss.forEach((x, i) => {
    const g = at(i), st = MS[x.status] || MS.pending, last = x.attempts[x.attempts.length - 1];
    const tags = [];
    if (x.status === 'done') tags.push({ text: `✓ ${dur((x.endedAt || 0) - (x.startedAt || 0))} · ${fmt$(x.attempts.reduce((a, t) => a + (t.cost || 0), 0))}`, tone: 'green' });
    else if (x.status === 'running') {
      if (m.live) tags.push({ meter: m.live.ctx / m.live.ctxWindow, text: 'ctx' });
      tags.push({ text: `attempt ${x.attempts.length}/3 · ${fmt$(last?.cost || 0)}`, tone: 'blue', dot: '#7fc278' });
    } else if (x.status === 'verifying') tags.push({ text: x.check ? 'running done check…' : 'checking handoff…', tone: 'violet' });
    else if (x.status === 'blocked') tags.push({ text: 'needs you', tone: 'red', dot: '#e5534b' });
    else if (state.hover === 'ms:' + x.id || state.selMs === x.id) tags.push({ text: `~${x.minutes}m · ≤${fmt$(x.budget)}`, tone: 'gray' });
    scene['ms:' + x.id] = {
      type: 'box', x: g.x, y: g.y, z: g.top, s: 5, h: 18, color: st.color, glyph: st.glyph, label: wrapWords(x.title, 11, 2), fs: 10.5,
      heat: x.status === 'running' || x.status === 'verifying' ? 0.8 : 0, dim: x.status === 'pending' ? 0.25 : 0, ring: state.selMs === x.id, pick: true, tags,
    };
    x.attempts.filter((t) => t.ok === false).forEach((t, k) => {
      scene[`att:${x.id}:${t.n}`] = { type: 'box', x: g.x + 3.6, y: g.y - 2.6 + k * 1.7, z: g.top, s: 1.3, h: 6, radius: 3, color: 'red', noShadow: true, pick: true, msId: x.id };
    });
    pts.push([g.x, g.y, top(i)]);
  });
  const goal = at(n);
  scene.goal = { type: 'box', x: goal.x, y: goal.y, z: goal.top, s: 5.4, h: 30, color: m.status === 'done' ? 'green' : 'yellow', glyph: 'flag', label: ['GOAL'], fs: 12, heat: m.status === 'done' ? 0.8 : 0, tags: [{ text: clip(m.goal.split('\n')[0], 46), tone: 'amber' }] };
  pts.push([goal.x, goal.y, goal.top + 30]);
  // path: solid through finished work, dashed ahead
  const doneIdx = mss.findIndex((x) => x.status !== 'done');
  const cut = doneIdx < 0 ? pts.length : doneIdx + 2;
  scene['path:done'] = { type: 'path', pts: pts.slice(0, cut), color: '#5fae57', width: 3 };
  scene['path:ahead'] = { type: 'path', pts: pts.slice(Math.max(0, cut - 1)), style: 'dashed', color: '#a59c90', width: 2 };
  stage.setScene(scene);
  $('#empty').hidden = true;
  renderLegend('mission');

  // where the bot belongs: running/verifying/blocked milestone, else the goal (done), else start
  const curIdx = mss.findIndex((x) => ['running', 'verifying', 'blocked'].includes(x.status));
  const target = m.status === 'done' ? n : curIdx >= 0 ? curIdx : Math.max(-1, doneIdx - 1);
  const idOf = (i) => (i < 0 ? 'start' : i >= n ? 'goal' : 'ms:' + mss[i].id);
  const line = m.status === 'planning' ? 'planning the milestones…' : m.status === 'review' ? 'plan ready — approve it?' : m.status === 'done' ? 'goal reached!' :
    m.status === 'blocked' ? clip(m.blocker?.reason || 'stuck — need your help', 44) : m.status === 'paused' ? 'paused' :
      mss[curIdx]?.status === 'verifying' ? 'checking my work…' : m.live?.narration || 'starting a fresh session…';
  const mood = m.status === 'done' ? 'done' : m.status === 'blocked' ? 'wait' : m.status === 'running' ? 'work' : m.status === 'review' ? 'wait' : 'idle';
  let bot = bots.get('main');
  if (!bot) {
    bot = new Bot(stage); bots.set('main', bot); bot.at = bot.dest = target;
    setTimeout(() => { const p = stage.topOf(idOf(target)); if (p) bot.place(p); bot.setMood(mood); bot.say(line); }, 950);
    setTimeout(() => stage.fit(stage.boundsOf(), { pad: 50, dur: first ? 0 : 820 }), first ? 60 : 0);
    return;
  }
  // hops already queued keep their route; only extend it, and always speak the newest line on landing
  bot.latest = { mood, line };
  const dest = bot.dest ?? bot.at;
  if (target !== dest) {
    const step = target > dest ? 1 : -1;
    for (let i = dest + step; step > 0 ? i <= target : i >= target; i += step) {
      const id = idOf(i);
      bot.hopTo(() => stage.topOf(id), { onLand: () => { bot.at = i; if (i === bot.dest) { bot.setMood(bot.latest.mood); bot.say(bot.latest.line); } } });
    }
    bot.dest = target;
  } else if (!bot.hop && !bot.queue.length) { bot.setMood(mood); bot.say(line); }
  if (!stage.userCam) stage.fit(stage.boundsOf(), { pad: 50 });
}

// ---------------------------------------------------------------- picking
function pick(id) {
  if (id.startsWith('s:')) location.hash = '#/s/' + id.slice(2);
  else if (id.startsWith('p:')) { state.project = id.slice(2); state.open.add(state.project); renderDock(); renderRail(); drawFloor(false); setTimeout(() => $('#cmd')?.focus(), 50); }
  else if (id.startsWith('m:')) focusMove(+id.slice(2));
  else if (id === 'lead' || id.startsWith('a:')) selectAgent(id === 'lead' ? 'lead' : id.slice(2));
  else if (id.startsWith('ms:')) { state.selMs = id.slice(3); drawMission(false); renderPanel(); }
  else if (id.startsWith('att:')) { state.selMs = id.split(':')[1]; drawMission(false); renderPanel(); }
}

function hover(id) {
  const prev = state.hover;
  state.hover = id;
  const touches = (p) => [id, prev].some((x) => x?.startsWith(p));
  if (state.view === 'floor' && touches('s:')) redrawFloor();
  if (state.view === 'session' && touches('m:')) drawSession(false, state.detail);
  if (state.view === 'mission' && touches('ms:')) drawMission(false);
  if (state.view === 'session' && state.tab === 'team' && touches('a:') && state.team) { drawTeam(false, state.team); }
}

function selectAgent(aid) {
  state.selAgent = aid; state.agentDetail = null;
  drawTeam(false, state.team); renderPanel();
  if (aid !== 'lead') loadAgentDetail(aid);
}

// ---------------------------------------------------------------- timeline (moves)
function renderTimeline() {
  const d = state.detail, el = $('#timeline');
  if (!d || state.view !== 'session') return;
  const mv = d.moves, n = mv.length, W = 1000, bw = W / Math.max(n, 1);
  let rects = '';
  for (const m of mv) {
    const stuck = failsIn(d, m).some((f) => !f.recovered);
    const col = stuck ? '#e5534b' : m.kind === 'prompt' ? '#f6cd82' : (KIND[m.main] || KIND.other).css;
    const h = m.kind === 'prompt' ? 26 : Math.min(24, 6 + Math.log2(1 + m.tools) * 5);
    rects += `<rect x="${(m.i * bw).toFixed(2)}" y="${26 - h}" width="${Math.max(bw - (bw > 4 ? 1.2 : 0), 0.8).toFixed(2)}" height="${h.toFixed(1)}" fill="${col}"/>`;
    if (m.fails && !stuck) rects += `<rect x="${(m.i * bw).toFixed(2)}" y="0" width="${Math.max(bw - 1, 1).toFixed(2)}" height="3" fill="#efb041"/>`;
  }
  const [a, b] = windowRange(n), recovered = d.failures.filter((f) => f.recovered).length;
  el.innerHTML = `
    <div class="timeline__head"><span class="eyebrow">Moves</span>
      <span class="timeline__count">${n} moves · ${d.steps} tool steps · ${d.prompts} prompts · ${d.failures.length ? `<span style="color:${recovered === d.failures.length ? '#a5650c' : '#c0392b'}">${d.failures.length} failed, ${recovered} fixed</span>` : 'no failures'}</span></div>
    <div class="timeline__track" id="track">
      <svg viewBox="0 0 ${W} 26" preserveAspectRatio="none">${rects}</svg>
      <div class="timeline__win" style="left:${(a / Math.max(n, 1)) * 100}%;width:${Math.max(1.5, ((b - a) / Math.max(n, 1)) * 100)}%"></div>
    </div>`;
  $('#track').onclick = (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    focusMove(Math.min(n - 1, Math.max(0, Math.floor(((ev.clientX - r.left) / r.width) * n))));
  };
}

// ---------------------------------------------------------------- rail
function renderKpis() {
  const all = [...state.sessions.values()], ms = [...state.missions.values()];
  const live = all.filter((s) => s.status === 'running').length;
  const need = all.filter((s) => s.status === 'waiting' && !s.headless).length + ms.filter((m) => m.status === 'blocked' || m.status === 'review').length;
  const day = Date.now() - 864e5, active = all.filter((s) => (s.updatedAt || 0) > day);
  const chips = [['working', live, 'dot--running'], ['needs you', need, 'dot--waiting'], ['spend · 24h', fmt$(active.reduce((a, s) => a + s.cost, 0)), ''], ['missions', ms.filter((m) => m.status !== 'done').length, '']];
  const el = $('#kpis'), prev = el.dataset.v, v = JSON.stringify(chips);
  if (prev === v) return;
  el.dataset.v = v;
  el.innerHTML = chips.map(([l, val, dot], i) => `<div class="chip ${prev && JSON.parse(prev)[i]?.[1] !== val ? 'is-changed' : ''}"><span class="chip__label">${dot ? `<i class="dot ${dot}"></i>` : ''}${l}</span><span class="chip__value">${val}</span></div>`).join('');
}

function renderRail() {
  renderKpis();
  const q = state.query.toLowerCase();
  const html = projectsSorted().map((p) => {
    const list = q ? p.sessions.filter((s) => (s.title + ' ' + p.name).toLowerCase().includes(q)) : p.sessions;
    if (!list.length) return '';
    const open = q || state.open.has(p.path) || p.sessions.some((s) => s.id === state.sid);
    const rows = list.slice(0, 40).map((s) => {
      const f = s.ctx / s.ctxWindow;
      return `<button class="srow ${s.id === state.sid ? 'is-active' : ''}" data-sid="${s.id}"><i class="dot dot--${s.status}"></i>
        <span class="srow__title" title="${esc(s.title)}">${s.owner?.mission || missionOfSession(s.id) ? '🏁 ' : s.headless ? '↗ ' : ''}${esc(s.title)}</span>
        <span class="srow__meta"><span class="mini" title="context ${Math.round(f * 100)}%"><i style="width:${Math.min(100, f * 100)}%;background:${f > 0.75 ? '#e5534b' : f > 0.4 ? '#efb041' : '#7fc278'}"></i></span>${ago(s.updatedAt)}</span></button>`;
    }).join('');
    return `<div class="mod ${open ? 'is-open' : ''}"><button class="mod__head" data-toggle="${esc(p.path)}">
        <svg class="mod__chev" width="10" height="10" viewBox="0 0 10 10"><path d="M3 1.5L7 5 3 8.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        ${p.live ? '<i class="dot dot--running"></i>' : ''}<span>${esc(p.name)}</span><span class="count">${p.sessions.length}</span></button>
      <div class="mod__body"><div class="mod__inner">${rows}</div></div></div>`;
  }).join('');
  $('#rail').innerHTML = html || '<p class="muted-copy">No sessions found.</p>';
}
$('#rail').addEventListener('click', (ev) => {
  const row = ev.target.closest('[data-sid]');
  if (row) { location.hash = '#/s/' + row.dataset.sid; return; }
  const t = ev.target.closest('[data-toggle]');
  if (t) {
    const p = t.dataset.toggle;
    state.open.has(p) ? state.open.delete(p) : state.open.add(p);
    if (state.view === 'floor') { state.project = p; renderDock(); }
    renderRail();
  }
});
$('#search').addEventListener('input', (ev) => { state.query = ev.target.value; renderRail(); });

function renderLegend(view) {
  const tag = (css, t) => `<span class="tag"><i style="background:${css}"></i>${t}</span>`;
  $('#legend').innerHTML = view === 'floor'
    ? Object.values(STATUS).map((v) => tag(v.dot, v.text)).join('') + '<span class="tag tag--gray">height = tokens spent</span>'
    : view === 'team'
      ? tag('#f3b47f', 'lead') + tag('#a9c5e8', 'working') + tag('#b3d79f', 'done') + tag('#e3d7c8', 'stopped') + '<span class="tag tag--gray">● packet = a real message</span><span class="tag tag--gray">taller = more tool calls</span>'
      : view === 'session'
      ? ['prompt', 'read', 'edit', 'run', 'agent'].map((k) => tag(KIND[k].css, KIND[k].label)).join('') + '<span class="tag tag--amber">↺ failed, then fixed</span><span class="tag tag--red">✕ still failing</span><span class="tag tag--gray">taller = more tool calls</span>'
      : tag('#b3d79f', 'verified') + tag('#a9c5e8', 'working') + tag('#cbbae6', 'checking') + tag('#e9a99e', 'blocked') + tag('#e3d7c8', 'ahead') + '<span class="tag tag--red">● = failed attempt</span>';
}

// ---------------------------------------------------------------- panel
function renderPanel() {
  const el = $('#panel');
  if (state.view === 'floor') el.innerHTML = floorPanel();
  else if (state.view === 'mission') el.innerHTML = missionPanel();
  else if (state.tab === 'team') el.innerHTML = teamPanel();
  else {
    const d = state.detail;
    if (!d) { el.innerHTML = ''; return; }
    el.innerHTML = [moveCard(d), nowCard(d), failuresCard(d), goalCard(d), contextCard(d), tokenCard(d), coachCard(d), filesCard(d)].join('');
  }
  bindPanel();
}

const card = (title, right, body, extra = '') => `<div class="card pcard" ${extra}><div class="pcard__head"><span class="eyebrow">${title}</span>${right || ''}</div>${body}</div>`;
const progressBar = (a, b, col = '#7fc278') => `<div class="meter"><i style="width:${b ? (a / b) * 100 : 0}%;background:${col}"></i></div>`;

function floorPanel() {
  const all = [...state.sessions.values()], ms = [...state.missions.values()];
  const inbox = [
    ...ms.filter((m) => m.status === 'blocked').map((m) => ({ go: '#/m/' + m.id, dot: 'stalled', t: '🏁 ' + m.title, s: 'blocked · ' + clip(m.blocker?.reason || '', 60), tag: 'blocked', tone: 'red', rank: 0 })),
    ...ms.filter((m) => m.status === 'review').map((m) => ({ go: '#/m/' + m.id, dot: 'waiting', t: '🏁 ' + m.title, s: `plan ready · ${m.milestones.length} milestones`, tag: 'approve', tone: 'amber', rank: 1 })),
    ...all.filter((s) => s.status === 'waiting' && !s.headless).map((s) => {
      const left = Math.max(0, 60 - Math.round((Date.now() - s.updatedAt) / 60000));
      return { go: '#/s/' + s.id, dot: 'waiting', t: s.title, s: `${s.projectName} · cache ${left}m left`, tag: fmtK(s.ctx), tone: left < 15 ? 'red' : 'amber', rank: 2 + left / 100 };
    }),
  ].sort((a, b) => a.rank - b.rank);
  const row = (x) => `<button class="qrow" data-go="${x.go}"><i class="dot dot--${x.dot}"></i><span style="min-width:0"><div class="qrow__t">${esc(x.t)}</div><div class="qrow__s">${esc(x.s)}</div></span><span class="tag tag--${x.tone}">${esc(x.tag)}</span></button>`;
  const missions = ms.filter((m) => m.status !== 'done').concat(ms.filter((m) => m.status === 'done').slice(0, 2));
  const mrow = (m) => `<button class="qrow mrow" data-go="#/m/${m.id}"><span style="min-width:0">
      <div class="qrow__t">🏁 ${esc(m.title)}</div>
      <div class="mrow__bar">${progressBar(m.progress[0], m.progress[1], m.status === 'blocked' ? '#e5534b' : '#7fc278')}</div>
      <div class="qrow__s">${m.progress[0]}/${m.progress[1]} · ${fmt$(m.cost)}${m.eta && m.status === 'running' ? ' · ETA ' + dur(m.eta) : ''}${m.live?.narration ? ' · “' + esc(clip(m.live.narration, 40)) + '”' : ''}</div></span>
      <span class="tag tag--${MISSION_TONE[m.status] || 'gray'}">${m.status}</span></button>`;
  const working = all.filter((s) => s.status === 'running' || s.status === 'stalled');
  return card('Needs you', `<span class="tag tag--amber">${inbox.length}</span>`, `<div class="queue">${inbox.map(row).join('') || '<p class="muted-copy">Nothing is waiting on you.</p>'}</div>`)
    + card('Missions', `<span class="tag">${ms.length}</span>`, `<div class="queue">${missions.map(mrow).join('') || '<p class="muted-copy">No missions yet. Pick a project, choose <b>Mission</b> below, and describe the goal.</p>'}</div>`)
    + card('Working', `<span class="tag tag--green">${working.length}</span>`, `<div class="queue">${working.map((s) => row({ go: '#/s/' + s.id, dot: s.status, t: s.title, s: s.lastStep ? `${s.projectName} · ${s.lastStep.tool} · ${s.lastStep.label}` : s.projectName, tag: fmtK(s.ctx), tone: s.ctx / s.ctxWindow > 0.4 ? 'amber' : 'gray' })).join('') || '<p class="muted-copy">No agent is running.</p>'}</div>`);
}

// ---- session panel cards
function nowCard(d) {
  const st = STATUS[d.status] || STATUS.idle, last = d.moves[d.moves.length - 1], mo = missionOfSession(d.id);
  return `<div class="card pcard">
    <div class="pcard__head"><span class="tag tag--${st.tone}"><i class="dot dot--${d.status}"></i>${st.text}</span><span class="muted-copy">${ago(d.updatedAt)} ago</span></div>
    <div class="ptitle">${esc(d.title)}</div>
    ${mo ? `<a class="tag tag--amber" style="margin-top:8px;text-decoration:none" href="#/m/${mo.m.id}">🏁 ${esc(clip(mo.x.title, 34))}</a>` : ''}
    ${last && d.status !== 'idle' ? `<div class="now"><span class="muted-copy">${last.kind === 'prompt' ? 'you asked' : 'doing now'}</span><div>${esc(clip(last.intent, 140))}</div></div>` : ''}
    <dl class="kv" style="margin-top:9px"><dt>project</dt><dd>${esc(d.projectName)}</dd><dt>branch</dt><dd>${esc(d.branch || '—')}</dd><dt>model</dt><dd>${esc((d.model || '').replace('claude-', ''))}</dd>${d.subagents ? `<dt>subagents</dt><dd>${d.subagents}</dd>` : ''}</dl>
  </div>`;
}

function storyHtml(f, compact = false) {
  return `<div class="story ${f.recovered ? 'story--ok' : 'story--bad'}">
    <div class="story__head"><span>${f.recovered ? '↺' : '✕'} ${esc(f.tool || '')} · ${esc(clip(f.tried, 36))}</span><span class="tag tag--${f.recovered ? 'green' : 'red'}">${f.recovered ? 'fixed' : f.rejected ? 'you stopped it' : 'still failing'}</span></div>
    <div class="story__row"><b>got</b><span>${esc(f.got)}</span></div>
    ${f.recovered ? `<div class="story__row"><b>fix</b><span>${esc(clip(f.fix, 90))}</span></div>` : f.then ? `<div class="story__row"><b>then</b><span>${esc(clip(f.then, 90))}</span></div>` : ''}
    <div class="story__foot"><span>${f.tries} ${f.tries === 1 ? 'try' : 'tries'}${f.ms ? ' · ' + dur(f.ms) : ''} · detour ${fmt$(f.cost)}</span>
      <span>${compact ? `<button class="linkbtn" data-step="${f.i}">show</button>` : ''}<button class="linkbtn" data-teach="${f.i}">teach it</button>${!f.recovered ? `<button class="linkbtn" data-why="${f.i}">why?</button>` : ''}</span></div>
  </div>`;
}

function failuresCard(d) {
  if (!d.failures.length) return '';
  const fixed = d.failures.filter((f) => f.recovered).length, cost = d.failures.reduce((a, f) => a + f.cost, 0);
  const list = [...d.failures].sort((a, b) => (a.recovered - b.recovered) || b.i - a.i).slice(0, 4);
  return card('Failures', `<span class="tag ${fixed === d.failures.length ? 'tag--amber' : 'tag--red'}">${fixed}/${d.failures.length} fixed · ${fmt$(cost)}</span>`, `<div class="tips">${list.map((f) => storyHtml(f, true)).join('')}</div>`);
}

function moveCard(d) {
  const j = state.selected;
  const m = j != null ? d.moves[j] : null;
  if (!m) return '';
  const steps = d.stepList.slice(m.start, m.end + 1).filter((s) => s.tool);
  const rows = steps.map((s) => `<button class="steprow ${state.stepOpen === s.i ? 'is-open' : ''}" data-step="${s.i}"><i style="background:${(KIND[s.kind] || KIND.other).css}"></i><span class="steprow__t">${esc(s.tool)} · ${esc(s.label)}</span><span class="${s.ok === false ? 'bad' : 'ok'}">${s.ok === false ? '✕' : s.ok === null ? '…' : '✓'}</span></button>`).join('');
  let raw = '';
  if (state.stepOpen != null) {
    const st = state.stepFull?.i === state.stepOpen ? state.stepFull : d.stepList[state.stepOpen];
    if (st) {
      if (st.diff) {
        const lines = (s, cls, sign) => esc(s || '').split('\n').map((l) => `<span class="${cls}">${sign} ${l}</span>`).join('');
        raw += `<pre class="code">${lines(st.diff.old, 'diff-del', '-')}${lines(st.diff.new, 'diff-add', '+')}</pre>`;
      } else if (st.detail) raw += `<pre class="code">${esc(st.detail)}</pre>`;
      if (st.result) raw += `<pre class="code ${st.ok === false ? 'err' : ''}">${esc(st.result)}</pre>`;
    }
  }
  const stories = failsIn(d, m);
  return `<div class="card pcard" style="--slide:-8px">
    <div class="pcard__head"><span class="tag" style="background:${m.kind === 'prompt' ? KIND.prompt.css : (KIND[m.main] || KIND.other).css}">${m.kind === 'prompt' ? 'your prompt' : `move ${j + 1}`}</span><span class="muted-copy">${m.tools} steps · ${dur((m.t1 || 0) - (m.t0 || 0))} · ${fmt$(m.cost)}</span></div>
    <div class="intent">${esc(m.intent)}</div>
    ${rows ? `<div class="steps">${rows}</div>` : ''}${raw}
    ${stories.length ? `<div class="tips" style="margin-top:8px">${stories.map((f) => storyHtml(f)).join('')}</div>` : ''}
    <div class="goal__row"><button class="tool" id="closeMove">Close</button></div>
  </div>`;
}

function goalCard(d) {
  const g = state.goals[d.id] || { text: '', budget: 0 }, pct = g.budget ? Math.min(1, d.cost / g.budget) : 0;
  return card('Goal', g.budget ? `<span class="tag ${pct > 0.9 ? 'tag--red' : pct > 0.6 ? 'tag--amber' : 'tag--green'}">${fmt$(d.cost)} / ${fmt$(g.budget)}</span>` : '',
    `<div class="goal"><textarea id="goalText" placeholder="What does done look like?">${esc(g.text)}</textarea>
     ${g.budget ? `<div style="margin-top:8px">${progressBar(d.cost, g.budget, pct > 0.9 ? '#e5534b' : pct > 0.6 ? '#efb041' : '#7fc278')}</div>` : ''}
     <div class="goal__row"><span class="muted-copy">budget $</span><input id="goalBudget" type="number" min="0" step="1" value="${g.budget || ''}" placeholder="none"/><button class="tool" id="goalSave">Save</button></div></div>`);
}

function contextCard(d) {
  const f = d.ctx / d.ctxWindow, col = f > 0.75 ? '#e5534b' : f > 0.4 ? '#efb041' : '#7fc278';
  return card('Context', `<span class="tag">${fmt$(d.turnCost)} / turn</span>`, `<div class="big">${fmtK(d.ctx)} <small>of ${fmtK(d.ctxWindow)}</small></div>
    <div style="margin-top:8px">${progressBar(d.ctx, d.ctxWindow, col)}</div>
    <div class="legend-row"><span>peak <b>${fmtK(d.ctxPeak)}</b></span><span>compactions <b>${d.compactions}</b></span></div>`);
}

function tokenCard(d) {
  const t = d.tokens, tot = d.total || 1;
  const seg = [['cache read', t.cacheRead, '#a9c5e8'], ['cache write', t.cacheWrite, '#cbbae6'], ['input', t.input, '#f6cd82'], ['output', t.output, '#f3b47f']];
  return card('Spend', d.lines.added ? `<span class="tag tag--green">+${d.lines.added} −${d.lines.removed}</span>` : '', `<div class="big">${fmt$(d.cost)} <small>${fmtK(d.total)} tokens</small></div>
    <div class="meter" style="margin-top:8px">${seg.map(([, v, c]) => `<i style="width:${(v / tot) * 100}%;background:${c}"></i>`).join('')}</div>
    <div class="legend-row">${seg.map(([l, v, c]) => `<span><i style="background:${c}"></i>${l} <b>${fmtK(v)}</b></span>`).join('')}</div>`);
}

function coachCard(d) {
  if (!d.coach.length) return '';
  return card('Coach', `<span class="tag tag--gray">${d.coach.length}</span>`, `<div class="tips">${d.coach.map((t) => `
    <div class="tip tip--${t.level}"><div class="tip__head"><span>${esc(t.title)}</span><span class="tag tag--${t.level === 'bad' ? 'red' : t.level === 'warn' ? 'amber' : 'green'}">${esc(t.metric)}</span></div><div class="tip__act">${esc(t.action)}</div></div>`).join('')}</div>`);
}

function filesCard(d) {
  if (!d.files.length) return '';
  return card('Files touched', '', `<div class="files">${d.files.map((f) => `<div title="${esc(f.path)}"><span>${esc(f.name)}</span><span>${f.r ? `R×${f.r}` : ''} ${f.e ? `E×${f.e}` : ''}</span></div>`).join('')}</div>`);
}

// ---- mission panel
function missionPanel() {
  const m = state.missions.get(state.mid);
  if (!m) return '';
  const [done, total] = m.progress, elapsed = m.startedAt ? (m.endedAt || Date.now()) - m.startedAt : 0;
  const ctrl = {
    review: `<button class="btn-pop" id="mStart">Approve & start</button>`,
    running: `<button class="tool" id="mPause">Pause after this</button><button class="tool" id="mStop">Stop now</button>`,
    paused: `<button class="btn-pop" id="mStart">Resume</button>`,
    blocked: '',
    done: '',
    planning: '',
  }[m.status] || '';
  const head = `<div class="card pcard">
    <div class="pcard__head"><span class="tag tag--${MISSION_TONE[m.status] || 'gray'}">${m.status === 'running' ? '<i class="dot dot--running"></i>' : ''}${m.status}</span><span class="muted-copy">${esc(m.cwd.split('/').pop())} · ${m.mode}</span></div>
    <div class="ptitle">🏁 ${esc(m.title)}</div>
    <div class="intent" style="margin-top:6px">${esc(m.goal)}</div>
    ${m.done.length ? `<ul class="done">${m.done.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    <div class="goal__row">${ctrl}<button class="linkbtn" id="mDelete" style="margin-left:auto">delete</button></div></div>`;
  const prog = card('Progress', m.budget ? `<span class="tag ${m.cost / m.budget > 0.9 ? 'tag--red' : ''}">${fmt$(m.cost)} / ${fmt$(m.budget)}</span>` : `<span class="tag">${fmt$(m.cost)}</span>`,
    `<div class="big">${done}<small>/${total} milestones</small></div><div style="margin-top:8px">${progressBar(done, total)}</div>
     <div class="legend-row"><span>elapsed <b>${dur(elapsed) || '—'}</b></span>${m.status === 'running' || m.status === 'paused' ? `<span>ETA <b>${dur(m.eta)}</b></span>` : ''}<span>attempts <b>${m.milestones.reduce((a, x) => a + x.attempts.length, 0)}</b></span></div>`);
  let blocker = '';
  if (m.status === 'blocked') {
    blocker = `<div class="card pcard story--bad" style="border-color:#ebbcb3">
      <div class="pcard__head"><span class="eyebrow">Needs you</span><span class="tag tag--red">blocked</span></div>
      <pre class="code err">${esc(m.blocker?.reason || '')}</pre>
      <p class="muted-copy" style="margin-top:6px">${esc(m.blocker?.needs || '')}</p>
      <div class="goal"><textarea id="mHint" placeholder="Give a hint for the next attempt (optional)"></textarea></div>
      <div class="goal__row"><button class="btn-pop" id="mResume">Resume</button><button class="tool" id="mEdit">Edit plan</button></div></div>`;
  }
  const live = m.live && m.status === 'running' ? card('Live', `<a class="linkbtn" href="#/s/${m.live.sessionId}">open session →</a>`,
    `<div class="now" style="margin-top:0"><span class="muted-copy">doing now</span><div>${esc(m.live.narration || '…')}</div></div>
     <div class="legend-row"><span>ctx <b>${fmtK(m.live.ctx)}</b></span><span>steps <b>${m.live.steps}</b></span><span>failed <b>${m.live.errors}</b></span><span>cost <b>${fmt$(m.live.cost)}</b></span></div>`) : '';
  const plan = m.status === 'review' || state.editPlan === m.id ? planEditor(m) : '';
  const sel = m.milestones.find((x) => x.id === state.selMs);
  const msCard = sel ? `<div class="card pcard" style="--slide:-8px">
      <div class="pcard__head"><span class="tag tag--${(MS[sel.status] || MS.pending).tone}">${sel.status}</span><span class="muted-copy">~${sel.minutes}m · ≤${fmt$(sel.budget)}</span></div>
      <div class="intent">${esc(sel.title)}</div>${sel.why ? `<p class="muted-copy">${esc(sel.why)}</p>` : ''}
      ${sel.check ? `<pre class="code">$ ${esc(sel.check)}</pre>` : '<p class="muted-copy">No done check: passes when the agent writes a HANDOFF.</p>'}
      ${sel.attempts.map((a) => `<div class="attempt ${a.ok === false ? 'bad' : a.ok ? 'ok' : ''}"><b>#${a.n}</b><span>${a.ok ? '✓ verified' : a.ok === false ? '✕ ' + esc(clip(a.reason || '', 120)) : '… running'}</span><span>${fmt$(a.cost || 0)}${a.endedAt ? ' · ' + dur(a.endedAt - a.startedAt) : ''}</span>${a.sessionId ? `<a class="linkbtn" href="#/s/${a.sessionId}">session →</a>` : ''}</div>`).join('')}
      ${sel.handoff ? `<div class="muted-copy" style="margin-top:8px">handoff</div><pre class="code">${esc(sel.handoff)}</pre>` : ''}</div>` : '';
  const log = card('Log', '', `<div class="log">${m.log.slice(-12).reverse().map((l) => `<div class="log__l log--${l.level}"><span>${ago(l.t)}</span>${esc(l.text)}</div>`).join('')}</div>`);
  return blocker + msCard + head + plan + live + prog + log;
}

function planEditor(m) {
  const rows = m.milestones.map((x, i) => `<div class="plan__row" data-i="${i}">
      <div class="plan__n">${i + 1}</div>
      <div class="plan__f"><input class="pTitle" value="${esc(x.title)}" placeholder="milestone"/><input class="pCheck mono" value="${esc(x.check)}" placeholder="done check, e.g. npm test (optional)"/>
      <div class="plan__meta"><label>min <input class="pMin" type="number" min="1" value="${x.minutes}"/></label><label>$ <input class="pBud" type="number" min="0" step="0.5" value="${x.budget}"/></label><button class="linkbtn pDel">remove</button></div></div></div>`).join('');
  return `<div class="card pcard">
    <div class="pcard__head"><span class="eyebrow">Plan</span><span class="tag tag--amber">review</span></div>
    ${m.planError ? `<p class="muted-copy" style="color:#8f2a22">${esc(m.planError)}</p>` : ''}
    <div class="plan" id="plan">${rows}</div>
    <div class="goal__row"><button class="tool" id="pAdd">+ milestone</button><span class="muted-copy">budget $</span><input id="pBudget" type="number" min="0" step="1" value="${m.budget || ''}" placeholder="none" style="width:80px"/></div>
    <div class="goal__row"><button class="btn-pop" id="pSave">${m.status === 'review' ? 'Save & start' : 'Save plan'}</button><button class="tool" id="pSaveOnly">Save</button></div>
  </div>`;
}

function readPlan() {
  return [...document.querySelectorAll('#plan .plan__row')].map((row) => {
    const i = +row.dataset.i, old = state.missions.get(state.mid).milestones[i] || {};
    return { id: old.id, title: row.querySelector('.pTitle').value, check: row.querySelector('.pCheck').value, minutes: +row.querySelector('.pMin').value || 20, budget: +row.querySelector('.pBud').value || 2, why: old.why || '' };
  });
}

function bindPanel() {
  const on = (id, fn) => $(id)?.addEventListener('click', fn);
  on('#goalSave', async () => { state.goals[state.sid] = await api(`/api/goals/${state.sid}`, { method: 'PUT', body: JSON.stringify({ text: $('#goalText').value, budget: parseFloat($('#goalBudget').value) || 0 }) }); renderPanel(); });
  on('#closeMove', () => { state.selected = null; state.stepOpen = null; drawSession(false, state.detail); renderPanel(); });
  const mid = state.mid, act = (path, body = {}) => api(`/api/missions/${mid}/${path}`, { method: 'POST', body: JSON.stringify(body) }).catch((e) => toast(e.message));
  on('#mStart', () => act('start'));
  on('#mPause', () => act('pause', { hard: false }));
  on('#mStop', () => act('pause', { hard: true }));
  on('#mResume', () => act('start', { hint: $('#mHint').value.trim() || null }));
  on('#mEdit', () => { state.editPlan = mid; renderPanel(); });
  on('#mDelete', async () => { if (confirm('Delete this mission? Sessions it ran stay.')) await api(`/api/missions/${mid}`, { method: 'DELETE' }); });
  on('#pAdd', async () => { const m = state.missions.get(mid); await savePlan([...readPlan(), { title: 'New milestone', check: '', minutes: 20, budget: 2 }], m.budget); });
  on('#pSaveOnly', () => savePlan(readPlan(), +$('#pBudget').value || 0));
  on('#pSave', async () => { if (await savePlan(readPlan(), +$('#pBudget').value || 0)) { state.editPlan = null; act('start'); } });
  document.querySelectorAll('.pDel').forEach((b) => b.addEventListener('click', () => { const i = +b.closest('.plan__row').dataset.i; savePlan(readPlan().filter((_, k) => k !== i), +$('#pBudget').value || 0); }));
}

async function savePlan(milestones, budget) {
  try {
    const m = await api(`/api/missions/${state.mid}`, { method: 'PUT', body: JSON.stringify({ milestones, budget }) });
    state.missions.set(m.id, m); drawMission(false); renderPanel();
    return true;
  } catch (e) { toast(e.message); return false; }
}

$('#panel').addEventListener('click', async (ev) => {
  const go = ev.target.closest('[data-go]');
  if (go) { location.hash = go.dataset.go; return; }
  const ag = ev.target.closest('[data-agent]');
  if (ag) { selectAgent(ag.dataset.agent); return; }
  const evb = ev.target.closest('[data-ev]');
  if (evb) { state.openEvent = state.openEvent === evb.dataset.ev ? null : evb.dataset.ev; renderPanel(); return; }
  const step = ev.target.closest('[data-step]');
  if (step && state.detail) {
    const i = +step.dataset.step, d = state.detail;
    const j = d.moves.findIndex((m) => i >= m.start && i <= m.end);
    if (state.selected !== j) { state.selected = j; focusMove(j); }
    state.stepOpen = state.stepOpen === i ? null : i;
    renderPanel();
    if (state.stepOpen != null) { try { state.stepFull = await api(`${sessionApi()}/steps/${i}`); renderPanel(); } catch { /* trimmed copy stays */ } }
    return;
  }
  const teach = ev.target.closest('[data-teach]');
  if (teach) {
    const f = state.detail.failures.find((x) => x.i === +teach.dataset.teach);
    const first = (f.got || '').split('\n').find((l) => !/^exit code/i.test(l)) || f.got;
    const draft = f.recovered ? `${f.tool} “${clip(f.tried, 50)}” failed with “${clip(first, 80)}”; what worked: ${clip(f.fix, 90)}.` : `${f.tool} “${clip(f.tried, 50)}” fails with “${clip(first, 80)}”.`;
    const text = prompt(`Teach every future session in ${state.detail.projectName} (saved to its CLAUDE.md):`, draft);
    if (text) { try { const r = await api('/api/lessons', { method: 'POST', body: JSON.stringify({ cwd: state.detail.cwd, text }) }); toast('Saved to ' + r.file.split('/').slice(-2).join('/')); } catch (e) { toast(e.message); } }
    return;
  }
  const why = ev.target.closest('[data-why]');
  if (why) {
    const f = state.detail.failures.find((x) => x.i === +why.dataset.why);
    send({ prompt: `Step #${f.i + 1} (${f.tool} “${f.tried}”) failed with:\n${f.got}\n\nIn at most 6 short lines: why it failed, what you should have done instead, and whether anything needs fixing now. Do not change any files.`, mode: 'discuss', fork: true });
  }
});

// ---------------------------------------------------------------- dock: talk to agents
function renderDock() {
  const el = $('#dock');
  if (state.view === 'mission') return;
  const s = state.view === 'session' ? state.sessions.get(state.sid) : null;
  const project = state.view === 'floor' && state.project ? projectsSorted().find((p) => p.path === state.project) : null;
  const cwd = s?.cwd || project?.path || null;
  const canFork = s && s.status !== 'idle';
  if (state.mode === 'mission' && !cwd) state.mode = 'discuss';
  const isMission = state.mode === 'mission';
  if (state.sub) {
    el.innerHTML = `<div class="dock__hint"><span>Subagents take instructions from their lead. <a href="#/s/${state.sid}/team">Talk to the lead →</a></span></div>`;
    return;
  }
  const target = isMission ? `New mission in <b>${esc((cwd || '').split('/').pop())}</b>: describe the goal; Agent Player plans milestones, then runs each in a fresh session until every check passes.`
    : s ? (state.tab === 'team' ? `Message the lead of “${esc(s.title)}” — it can relay to its agents` : `Message “${esc(s.title)}”`) : project ? `New session in <b>${esc(project.name)}</b>` : 'Pick a project on the floor (or in the list) to start a session or a mission';
  const runs = [...state.runs.values()].filter((r) => !r.tag && (s ? r.sessionId === s.id || r.parentId === s.id : project ? r.cwd === project.path : false)).slice(-1);
  el.innerHTML = `
    <div class="dock__hint"><span>${target}</span>${s && !isMission ? `<label title="Your editor keeps the original session; the reply lands in a fork."><input type="checkbox" id="fork" ${canFork ? 'checked' : ''}/> fork</label>` : ''}</div>
    <div class="dock__row">
      <div class="seg" id="seg">
        <button data-mode="discuss" class="${state.mode === 'discuss' ? 'is-on' : ''}" title="Plan mode: read-only">Discuss</button>
        <button data-mode="build" class="${state.mode === 'build' ? 'is-on' : ''}" title="Accepts file edits">Build</button>
        <button data-mode="mission" class="${isMission ? 'is-on' : ''}" ${cwd ? '' : 'disabled'} title="Goal → milestones → verified, one fresh session each">Mission</button>
      </div>
      <textarea id="cmd" rows="1" placeholder="${isMission ? 'Goal, e.g. “Add CSV export to the reports page, with tests”' : s ? 'Ask, steer, or give the next task…' : 'Describe what to discuss or build…'}" ${cwd ? '' : 'disabled'}></textarea>
      ${isMission ? `<input id="mBudget" class="dock__num" type="number" min="0" step="1" placeholder="$ cap"/>` : ''}
      <button class="btn-pop" id="sendBtn" ${cwd ? '' : 'disabled'}>${isMission ? 'Plan it' : 'Send'}</button>
    </div>
    ${isMission ? `<textarea id="mDone" class="dock__done" rows="1" placeholder="Done means… (one check per line, optional: “npm test passes”, “export button downloads a CSV”)"></textarea>` : ''}
    ${runs.map(runHtml).join('')}`;
  el.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => { state.mode = b.dataset.mode; renderDock(); }));
  const ta = $('#cmd');
  ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(140, ta.scrollHeight) + 'px'; });
  ta.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) $('#sendBtn').click(); });
  $('#sendBtn').addEventListener('click', async () => {
    const text = ta.value.trim();
    if (!text) return;
    if (isMission) {
      try {
        const m = await api('/api/missions', { method: 'POST', body: JSON.stringify({ goal: text, cwd, mode: 'auto', budget: +($('#mBudget').value || 0), done: ($('#mDone').value || '').split('\n').map((x) => x.trim()).filter(Boolean) }) });
        state.missions.set(m.id, m);
        location.hash = '#/m/' + m.id;
      } catch (e) { toast(e.message); }
      return;
    }
    send({ prompt: text, mode: state.mode, fork: $('#fork')?.checked ?? false });
    ta.value = '';
  });
  el.querySelectorAll('[data-stop]').forEach((b) => b.addEventListener('click', () => api(`/api/runs/${b.dataset.stop}/stop`, { method: 'POST' })));
  el.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => { location.hash = '#/s/' + b.dataset.open; }));
  const log = el.querySelector('.runlog');
  if (log) log.scrollTop = log.scrollHeight;
}

function runHtml(r) {
  const color = { text: '#e3d7c8', tool: '#a9c5e8', result: '#b3d79f', stderr: '#e9a99e', init: '#f6cd82' };
  const lines = r.events.filter((e) => ['text', 'tool', 'result', 'stderr', 'init'].includes(e.kind)).slice(-40).map((e) => {
    const txt = e.kind === 'tool' ? `${e.tool} · ${e.label}` : e.kind === 'init' ? `started ${e.model || ''}` : e.kind === 'result' ? `${e.ok ? 'done' : 'failed'}${e.cost ? ' · ' + fmt$(e.cost) : ''}${e.text ? '\n' + e.text : ''}` : e.text;
    return `<div class="runlog__line"><i class="k" style="background:${e.kind === 'tool' ? (KIND[e.toolKind]?.css || color.tool) : color[e.kind]}"></i><span class="txt">${esc(txt)}</span></div>`;
  }).join('');
  const openId = r.forked && r.newSessionId && r.newSessionId !== r.parentId ? r.newSessionId : !r.parentId ? r.newSessionId : null;
  return `<div class="dock__hint"><span class="tag ${r.status === 'running' ? 'tag--green' : r.status === 'failed' ? 'tag--red' : 'tag--gray'}">${r.status === 'running' ? '<i class="dot dot--running"></i>' : ''}${r.mode} · ${r.status}</span>
    ${r.status === 'running' ? `<button class="tool" data-stop="${r.id}">Stop</button>` : ''}${openId ? `<button class="tool" data-open="${openId}">Open session →</button>` : ''}</div>
    <div class="runlog">${lines || '<span class="muted-copy">starting…</span>'}</div>`;
}

async function send({ prompt, mode, fork }) {
  try {
    const r = state.view === 'session'
      ? await api(`/api/sessions/${state.sid}/command`, { method: 'POST', body: JSON.stringify({ prompt, mode, fork }) })
      : await api('/api/projects/command', { method: 'POST', body: JSON.stringify({ prompt, mode, cwd: state.project }) });
    r.parentId = state.view === 'session' ? state.sid : null; r.newSessionId = null; r.tag = null;
    state.runs.set(r.id, r);
    renderDock();
  } catch (e) { toast('Could not send: ' + e.message); }
}

function onRun(msg) {
  let r = state.runs.get(msg.runId);
  if (!r) { r = { id: msg.runId, events: [], status: msg.status, mode: '', sessionId: msg.sessionId, tag: msg.tag || null }; state.runs.set(r.id, r); }
  r.events.push(msg.event); r.status = msg.status;
  if (msg.event.kind === 'init') r.newSessionId = msg.event.sessionId;
  if (!r.forked && r.parentId) r.sessionId = r.parentId;
  if (!r.tag && state.view !== 'mission') renderDock();
}

// ---------------------------------------------------------------- top bar
$('#fitBtn').addEventListener('click', () => {
  stage.fit(stage.boundsOf(), { pad: 30 });
  stage.userCam = state.view === 'session';
  $('#followBtn').hidden = state.view !== 'session';
});
$('#followBtn').addEventListener('click', () => {
  stage.userCam = false; $('#followBtn').hidden = true;
  if (state.view === 'session' && state.detail) { state.focus = null; const n = state.detail.moves.length; drawSession(false, state.detail); focusCam(n - 1); renderTimeline(); }
  else stage.fit(stage.boundsOf(), { pad: 40 });
});
$('#playbookBtn').addEventListener('click', async () => { $('#playbookText').value = (await api('/api/settings')).playbook; $('#playbook').showModal(); });
$('#playbookSave').addEventListener('click', async (ev) => { ev.preventDefault(); await api('/api/settings', { method: 'PUT', body: JSON.stringify({ playbook: $('#playbookText').value }) }); $('#playbook').close(); });
setInterval(() => { renderRail(); if (state.view === 'floor') renderPanel(); }, 30_000);

window.__ap = { stage, state, bots, focusMove, selectAgent };
boot();
