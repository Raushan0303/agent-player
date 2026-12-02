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
  const next = parts[0] === 's' && parts[1] ? 'session' : parts[0] === 'm' && parts[1] ? 'mission' : parts[0] === 'r' && parts[1] ? 'repo' : parts[0] === 'floor' ? 'floor' : 'board';
  const id = next === 'floor' || next === 'board' ? null : next === 'repo' ? decodeURIComponent(parts[1]) : parts[1];
  const sub = next === 'session' && parts[2] === 'a' ? parts[3] || null : null;
  const tab = next !== 'session' ? null : sub ? 'steps' : parts[2] === 'x' ? 'xrepo' : parts[2] === 'steps' ? 'steps' : parts[2] === 'team' ? 'team' : 'goal';
  const key = [next, id, sub, tab].join('|');
  if (key !== state.key) {
    state.key = key;
    clearBots();
    stage.setScene({}, { animate: false });
    stage.userCam = false;
    $('#followBtn').hidden = true;
    Object.assign(state, { view: next, sid: next === 'session' ? id : null, mid: next === 'mission' ? id : null, sub, tab, detail: null, team: null, focus: null,
      selected: null, selMs: null, stepOpen: null, stepFull: null, selAgent: null, agentDetail: null, seenEvents: null, openEvent: null,
      xr: null, xsel: null, xnet: null, xpatch: {}, brief: null,
      repo: next === 'repo' ? id : null, rmap: null, selEp: null, epStore: null, epSvc: null, epStrat: null, epFilter: '', peek: null, treeOpen: null, treeIdx: null });
    if (next === 'repo') state.project = id;
    showSheet(next === 'board' || (next === 'session' && tab === 'goal'));
    if (next === 'board') { renderBoard(); renderPanel(); }
    else if (next === 'session') (tab === 'goal' ? (renderGoal(), loadGoal(true)) : tab === 'team' ? loadTeam(true) : tab === 'xrepo' ? loadXrepo(true) : loadSession(true));
    else if (next === 'mission') { drawMission(true); renderPanel(); }
    else if (next === 'repo') { renderPanel(); loadRepo(true); }
    else { drawFloor(true); renderPanel(); }
  }
  renderCrumbs(); renderRail(); renderDock(); renderTabs();
  $('#timeline').hidden = !(state.view === 'session' && state.tab === 'steps');
  $('#dock').hidden = state.view === 'mission' || state.view === 'board';
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('is-on', a.dataset.nav === state.view));
}

const sessionApi = () => (state.sub ? `/api/sessions/${state.sid}/agents/${state.sub}` : `/api/sessions/${state.sid}`);

function renderTabs() {
  const el = $('#tabs');
  const s = state.sessions.get(state.sid);
  if (state.view !== 'session' || !s) { el.hidden = true; return; }
  el.hidden = false;
  const on = (t) => (state.tab === t && !state.sub ? 'is-on' : '');
  const team = s.team?.n ? `<button data-go="#/s/${s.id}/team" class="${on('team')}">Team · ${s.team.n} agents${s.team.running ? ` · <b>${s.team.running} working</b>` : ''}</button>` : '';
  el.innerHTML = `<div class="seg"><button data-go="#/s/${s.id}" class="${on('goal')}">Goal</button>${team}<button data-go="#/s/${s.id}/steps" class="${on('steps')}">${team ? "Lead's steps" : 'Steps'}</button>${state.sub ? `<button class="is-on">${esc(clip(state.detail?.title || 'agent', 26))}</button>` : ''}${(s.xrepo || []).length ? `<button data-go="#/s/${s.id}/x" class="${on('xrepo')}">Other repos · ${s.xrepo.length}${xEdits(s).length ? ` · <b>✎ ${xEdits(s).reduce((a, r) => a + r.edited, 0)}</b>` : ''}</button>` : ''}${s.cwd ? `<button data-go="${repoHash(s.cwd)}">Repo map</button>` : ''}</div>`;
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
  if (state.view === 'board' || state.view === 'floor') { el.innerHTML = ''; return; }
  if (state.view === 'repo') { el.innerHTML = `<a href="#/">Goals</a><span>/</span><span>${esc(state.repo.split('/').pop())}</span><span>/</span><b>Repo map</b>`; return; }
  if (state.view === 'mission') {
    const m = state.missions.get(state.mid);
    el.innerHTML = `<a href="#/">Goals</a><span>/</span><span>${esc(m ? m.cwd.split('/').pop() : '')}</span><span>/</span><b>🏁 ${esc(m?.title || '')}</b>`;
    return;
  }
  const s = state.sessions.get(state.sid), mo = missionOfSession(state.sid);
  el.innerHTML = `<a href="#/">Goals</a><span>/</span><span>${esc(s?.projectName || '')}</span>${mo ? `<span>/</span><a href="#/m/${mo.m.id}">🏁 ${esc(clip(mo.m.title, 30))}</a>` : ''}<span>/</span>${state.sub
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
  api('/api/attention/settings').then((c) => { state.alertCfg = c; if (state.view === 'board') renderPanel(); }).catch(() => {});
  updateBell();
}
function updateBell() {
  const need = boardItems().filter((x) => x.col === 'needs').length;
  $('#bellCount').textContent = need || '';
  $('#bellBtn').classList.toggle('is-hot', need > 0);
}

function connect() {
  const es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'sessions') onSessions(msg.items);
    else if (msg.type === 'mission') onMission(msg);
    else if (msg.type === 'run') onRun(msg);
    else if (msg.type === 'repomap') onRepomap(msg);
    else if (msg.type === 'attention') onAttention(msg);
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
    xrepoPackets(prev, s);
    if (state.view === 'session' && s.id === state.sid) {
      if (state.tab === 'goal') { if (!prev || s.brief?.t !== prev.brief?.t || s.steps !== prev.steps || s.status !== prev.status || !!s.attention !== !!prev.attention) reloadGoal(); }
      else if (state.tab === 'goal') {
    const d = state.detail;
    el.innerHTML = d ? [nowCard(d), contextCard(d), tokenCard(d), coachCard(d)].join('') : '';
  }
  else if (state.tab === 'xrepo') { if (!prev || s.steps !== prev.steps) reloadXrepo(); }
      else if (state.tab === 'team') reloadTeam();
      else if (state.sub || !prev || s.steps !== prev.steps || s.status !== prev.status) loadSession(false);
      renderTabs();
    }
  }
  if (state.view === 'floor') redrawFloor();
  if (state.view === 'board') redrawBoard(); else updateBell();
  if (state.view === 'repo' && items.some((s) => s.cwd === state.repo && s.status === 'running')) reloadRepo();
  rerender();
}

function onRepomap(msg) {
  if (state.view !== 'repo' || msg.cwd !== state.repo || !state.rmap) return;
  const was = state.rmap.trace?.status;
  state.rmap.trace = msg.trace;
  if (msg.trace?.status === 'done' && was !== 'done') { toast('Trace finished — the map now shows the real paths'); loadRepo(false); }
  else renderPanel();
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
    const own = p.sessions.filter((s) => !s.owner?.mission && !s.owner?.repomap);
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
  floorArcs(scene);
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
  else if (id.startsWith('ep:')) selectEndpoint(id.slice(3));
  else if (id.startsWith('xf:')) selectXFile(id.slice(3));
  else if (id.startsWith('xrs:') || id.startsWith('xr:')) { const root = id.slice(id.indexOf(':') + 1); if (projectsSorted().some((p) => p.path === root)) location.hash = repoHash(root); else toast(`${short(root)} has no sessions of its own, so it has no repo map yet`); }
  else if (id.startsWith('st:')) { state.epStore = state.epStore === id.slice(3) ? null : id.slice(3); state.selEp = null; drawRepo(false); renderPanel(); }
  else if (id.startsWith('svc:')) { const f = id.slice(4).split('|')[1] || ''; state.epFilter = state.epFilter === f ? '' : f; state.selEp = null; drawRepo(false); renderPanel(); }
  else if (id.startsWith('att:')) { state.selMs = id.split(':')[1]; drawMission(false); renderPanel(); }
}

function hover(id) {
  const prev = state.hover;
  state.hover = id;
  const touches = (p) => [id, prev].some((x) => x?.startsWith(p));
  if (state.view === 'floor' && touches('s:')) redrawFloor();
  if (state.view === 'session' && touches('m:')) drawSession(false, state.detail);
  if (state.view === 'mission' && touches('ms:')) drawMission(false);
  if (state.view === 'repo' && state.rmap && (touches('ep:') || touches('st:'))) drawRepo(false);
  if (state.view === 'session' && state.tab === 'xrepo' && state.xr && (touches('xf:') || touches('xrr:'))) drawXrepo(false, state.xr);
  if (state.view === 'session' && state.tab === 'team' && touches('a:') && state.team) { drawTeam(false, state.team); }
}

function selectAgent(aid) {
  state.selAgent = aid; state.agentDetail = null;
  drawTeam(false, state.team); renderPanel();
  if (aid !== 'lead') loadAgentDetail(aid);
}

// ---------------------------------------------------------------- repo view: what it serves, how each request is served
//   clients → service platforms (one block per endpoint, coloured by how it's served) → stores.
//   Pick an endpoint and the bot carries a request through its real path, packet by packet.
const STRAT = {
  'cache-first': { color: 'green', css: '#b3d79f', label: 'cache first', tone: 'green', say: 'Cache first; the database only on a miss' },
  'cache-only': { color: 'green', css: '#b3d79f', label: 'cache', tone: 'green', say: 'Served from cache' },
  'db-every-time': { color: 'blue', css: '#a9c5e8', label: 'DB every request', tone: 'blue', say: 'Goes to the database on every request (no cache)' },
  'db-write': { color: 'orange', css: '#f3b47f', label: 'writes DB', tone: 'amber', say: 'Writes to the database' },
  external: { color: 'purple', css: '#cbbae6', label: 'external API', tone: 'violet', say: 'Calls an outside service on every request' },
  queue: { color: 'purple', css: '#cbbae6', label: 'queued', tone: 'violet', say: 'Hands the work to a queue / background job' },
  'disk-every-time': { color: 'yellow', css: '#f6cd82', label: 'disk every request', tone: 'amber', say: 'Reads files from disk on every request' },
  'disk-write': { color: 'yellow', css: '#f6cd82', label: 'writes disk', tone: 'amber', say: 'Writes files to disk' },
  static: { color: 'slab', css: '#e3d7c8', label: 'static', tone: 'gray', say: 'Static response' },
  compute: { color: 'slab', css: '#e3d7c8', label: 'no I/O found', tone: 'gray', say: 'No cache, database or outside call found (pure compute — or the quick scan could not follow it; trace it)' },
};
const strat = (k) => STRAT[k] || STRAT.compute;
const STORE = {
  cache: { color: 'red', glyph: 'cache' }, memory: { color: 'red', glyph: 'cache' }, db: { color: 'blue', glyph: 'db' }, search: { color: 'blue', glyph: 'db' },
  external: { color: 'purple', glyph: 'cloud' }, queue: { color: 'purple', glyph: 'queue' }, file: { color: 'yellow', glyph: 'disk' }, storage: { color: 'yellow', glyph: 'disk' },
};
const STEP = {
  'cache-read': { css: '#e9a99e', label: 'cache read' }, 'cache-write': { css: '#e9a99e', label: 'cache write' },
  'db-read': { css: '#a9c5e8', label: 'DB read' }, 'db-write': { css: '#f3b47f', label: 'DB write' },
  external: { css: '#cbbae6', label: 'outside call' }, queue: { css: '#cbbae6', label: 'queue' },
  'file-read': { css: '#f6cd82', label: 'disk read' }, 'file-write': { css: '#f6cd82', label: 'disk write' },
  middleware: { css: '#e3d7c8', label: 'middleware' }, compute: { css: '#e3d7c8', label: 'compute' }, response: { css: '#b3d79f', label: 'response' },
};
const METHOD_TONE = { GET: 'blue', POST: 'green', PUT: 'amber', PATCH: 'amber', DELETE: 'red', WS: 'violet' };
const stepKind = (k) => (k || '').startsWith('cache') ? 'cache' : (k || '').startsWith('db') ? 'db' : (k || '').startsWith('file') ? 'file' : k;
const repoHash = (cwd) => '#/r/' + encodeURIComponent(cwd);
const EP_COLS = 8, EP_GAP = 3.4, EP_MAX = 64;

const reloadRepo = throttle(() => loadRepo(false), 8000);
async function loadRepo(first, fresh = false) {
  const cwd = state.repo;
  let d;
  try { d = await api(`/api/repo?cwd=${encodeURIComponent(cwd)}${fresh ? '&fresh=1' : ''}`); } catch (e) { $('#empty').hidden = false; $('#empty').textContent = 'Could not read this repo: ' + e.message; return; }
  if (cwd !== state.repo || state.view !== 'repo') return;
  state.rmap = d;
  if (state.selEp && !d.map.endpoints.some((e) => e.id === state.selEp)) state.selEp = null;
  drawRepo(first);
  renderPanel(); renderCrumbs(); renderDock();
}

const epGroup = (e) => { const f = (e.handler || '').split(':')[0]; return e.service + '|' + f; };
const groupName = (f) => clip((f.split('/').pop() || f).replace(/\.(route|routes|router|controller|api|views|handlers?)?\.?(t|j)sx?$|\.(py|go|rb|java|kt)$/i, '').replace(/_?(router|routes|api|views)$/i, '') || f, 18);
function repoLayout(m) {
  // one platform per route module (handler file), shelf-packed; one block per endpoint
  const groups = new Map();
  for (const e of m.endpoints) { const k = epGroup(e); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e); }
  const ordered = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  const svc = new Map(), ep = new Map(), COLS = 6;
  const dims = ordered.map(([, l]) => { const n = Math.min(48, l.length); return [Math.min(COLS, n) * EP_GAP + 2.4, Math.ceil(n / COLS) * EP_GAP + 2.4]; });
  const area = dims.reduce((a, [wy, dx]) => a + (wy + 3.5) * (dx + 4.5), 0);
  const SHELF = Math.max(dims[0]?.[0] || 20, Math.sqrt(area) * 1.15); // roughly square floor plan
  let shelfX = 0, cursorY = 0, depth = 0;
  for (const [k, list] of ordered) {
    const shown = list.slice(0, 48), cols = Math.min(COLS, shown.length), rows = Math.ceil(shown.length / COLS);
    const wy = cols * EP_GAP + 2.4, dx = rows * EP_GAP + 2.4;
    if (cursorY > 0 && cursorY + wy > SHELF) { shelfX += depth + 4.5; cursorY = 0; depth = 0; }
    const x0 = shelfX, y0 = cursorY;
    svc.set(k, { x0, x1: x0 + dx, y0, y1: y0 + wy, n: list.length, more: list.length - shown.length, name: groupName(k.split('|')[1]), service: list[0].service });
    shown.forEach((e, j) => ep.set(e.id, { x: x0 + 2.9 + Math.floor(j / COLS) * EP_GAP, y: y0 + 2.9 + (j % COLS) * EP_GAP }));
    cursorY += wy + 3.5; depth = Math.max(depth, dx);
  }
  const X1 = shelfX + depth, Y1 = Math.max(...[...svc.values()].map((v) => v.y1), 8), mid = X1 / 2;
  const used = new Map();
  for (const e of m.endpoints) for (const f of e.flow) if (f.store) used.set(f.store, (used.get(f.store) || 0) + 1);
  const stores = [...m.stores].sort((a, b) => (used.get(b.id) || 0) - (used.get(a.id) || 0));
  const st = new Map(), SG = 8, sy = Y1 + 15, sx0 = mid - ((stores.length - 1) * SG) / 2;
  stores.forEach((s, j) => st.set(s.id, { x: sx0 + j * SG, y: sy, j, n: used.get(s.id) || 0, s }));
  return { svc, ep, st, Y1, X1, mid, client: { x: mid, y: -15 } };
}
const busY = (L, j) => L.Y1 + 4 + j * 1.1;
const storeWire = (L, from, sid) => { const s = L.st.get(sid), b = busY(L, s.j); return [[from.x, from.y + 1.4, 0], [from.x, b, 0], [s.x, b, 0], [s.x, s.y - 2.5, 0]]; };
const clientWire = (L, to) => [[L.client.x, L.client.y + 1.8, 0], [L.client.x, -4, 0], [to.x, -4, 0], [to.x, to.y - 1.4, 0]];
const storeOfStep = (m, f) => f.store && m.stores.some((s) => s.id === f.store) ? f.store : null;

function drawRepo(first) {
  const d = state.rmap, m = d.map, L = repoLayout(m), scene = {};
  state.rlayout = L;
  const sel = m.endpoints.find((e) => e.id === state.selEp);
  const q = (state.epFilter || '').toLowerCase();
  const focus = (e) => (!state.epStore || e.flow.some((f) => f.store === state.epStore)) && (!state.epSvc || e.service === state.epSvc) && (!state.epStrat || e.strategy === state.epStrat)
    && (!q || (e.method + ' ' + e.path + ' ' + (e.handler || '')).toLowerCase().includes(q));
  scene.client = { type: 'box', x: L.client.x, y: L.client.y, s: 3.6, h: 16, color: 'yellow', glyph: 'globe', label: ['clients'], fs: 10, tags: [] };
  const multi = m.services.length > 1;
  for (const [id, v] of L.svc) {
    const on = sel ? epGroup(sel) === id : state.epSvc === v.service;
    const svcName = multi ? clip(v.service, 10) + '/' : '';
    scene['svc:' + id] = { type: 'slab', x0: v.x0, x1: v.x1, y0: v.y0, y1: v.y1, label: `${svcName}${v.name} · ${v.n}`, active: on, dot: on ? '#7fc278' : null, more: v.more > 0 ? `+${v.more} in the list` : null, pick: true };
  }
  if (!sel) scene['cw:all'] = { type: 'path', pts: [[L.client.x, L.client.y + 1.8, 0], [L.client.x, -2.5, 0]], color: '#b9b0a3', width: 2, style: 'dashed', arrow: true };
  for (const e of m.endpoints) {
    const p = L.ep.get(e.id);
    if (!p) continue;
    const isSel = e.id === state.selEp, hov = state.hover === 'ep:' + e.id, sv = strat(e.strategy);
    const dim = sel ? (isSel ? 0 : 0.55) : focus(e) ? 0 : 0.6;
    const tags = isSel || hov ? [{ text: `${e.method} ${clip(e.path, 34)}`, tone: METHOD_TONE[e.method] || 'paper' }] : [];
    if (isSel) tags.unshift({ text: sv.label, tone: sv.tone, size: 9.5 });
    scene['ep:' + e.id] = { type: 'box', x: p.x, y: p.y, s: 2.5, h: e.method === 'GET' ? 9 : 13, color: sv.color, radius: 5, pick: true, dim, ring: isSel, dead: e.risks?.length && !sel ? 0.35 : 0, tags, sw: 1.5 };
  }
  // service → store wires (aggregate), or the selected endpoint's own wires
  if (!sel) for (const [id, v] of L.st) {
    if (!v.n) continue;
    const hot = state.epStore === id;
    scene['sw:' + id] = { type: 'path', pts: [[v.x, L.Y1 + 1, 0], [v.x, v.y - 2.5, 0]], color: hot ? '#5fae57' : '#b9b0a3', width: Math.min(3.4, 1.3 + Math.log2(1 + v.n) * 0.4), style: hot ? undefined : 'dashed', arrow: true };
  }
  if (sel && L.ep.get(sel.id)) {
    const p = L.ep.get(sel.id);
    scene['cw:sel'] = { type: 'path', pts: clientWire(L, p), color: '#5fae57', width: 2.4, arrow: true };
    const seen = new Set();
    for (const f of sel.flow) {
      const sid = storeOfStep(m, f);
      if (!sid || seen.has(sid) || !L.st.has(sid)) continue;
      seen.add(sid);
      scene['ew:' + sid] = { type: 'path', pts: storeWire(L, p, sid), color: STEP[f.kind]?.css ? '#3b3631' : '#5fae57', width: 2.2, arrow: true };
    }
  }
  for (const [id, v] of L.st) {
    const k = STORE[v.s.kind] || STORE.db, on = sel ? sel.flow.some((f) => f.store === id) : state.epStore === id;
    const tags = state.hover === 'st:' + id ? [{ text: clip(v.s.usedFor || v.s.kind, 48), tone: 'paper', size: 9.5 }] : [];
    scene['st:' + id] = { type: 'box', x: v.x, y: v.y, s: 5.4, h: 30, color: k.color, glyph: k.glyph, label: [clip(v.s.name, 12)], sub: v.n ? `${v.n} endpoint${v.n > 1 ? 's' : ''}` : 'unused', fs: 11,
      pick: true, ring: on, dim: sel && !on ? 0.5 : v.s.idle ? 0.4 : 0, tags };
  }
  stage.setScene(scene, { animate: true });
  $('#empty').hidden = m.endpoints.length > 0;
  $('#empty').textContent = 'No HTTP endpoints found by the quick scan. Trace it with Claude (right) to map workers, CLIs and anything else.';
  renderLegend('repo');
  if (first || !stage.userCam) setTimeout(() => stage.fit(stage.boundsOf(), { pad: 40, dur: first ? 0 : 820 }), first ? 60 : 0);
  if (!bots.has('req')) { const b = new Bot(stage, { scale: 0.7 }); bots.set('req', b); setTimeout(() => { const t = stage.topOf('client'); if (t) { b.place(t); b.setMood('idle'); } }, first ? 950 : 300); }
}

// The bot carries one request through the endpoint's real path; packets ride the wires.
function playRequest(e) {
  const L = state.rlayout, m = state.rmap.map, p = L?.ep.get(e.id), bot = bots.get('req');
  if (!p || !bot) return;
  const token = (state.playToken = (state.playToken || 0) + 1);
  const legs = [{ pts: clientWire(L, p), to: 'ep:' + e.id, say: `${e.method} ${clip(e.path, 28)}`, color: '#f6cd82' }];
  for (const f of e.flow) {
    const sid = storeOfStep(m, f);
    if (!sid || !L.st.has(sid)) continue;
    const label = (STEP[f.kind]?.label || f.kind) + (f.when && f.when !== 'always' ? ` (on ${f.when})` : '');
    legs.push({ pts: storeWire(L, p, sid), to: 'st:' + sid, say: clip(`${label}: ${f.what}`, 60), color: STEP[f.kind]?.css || '#f3b47f' });
    legs.push({ pts: storeWire(L, p, sid), to: 'ep:' + e.id, reverse: true, color: STEP[f.kind]?.css || '#f3b47f' });
  }
  legs.push({ pts: clientWire(L, p), to: 'client', reverse: true, say: 'response ✓', color: '#7fc278', mood: 'done' });
  bot.setMood('work');
  let i = 0;
  const next = () => {
    if (token !== state.playToken || state.view !== 'repo') return;
    const leg = legs[i++];
    if (!leg) { setTimeout(() => token === state.playToken && bot.say(null), 1600); return; }
    stage.packet(leg.pts, { color: leg.color, reverse: leg.reverse, dur: 760, onDone: next });
    bot.hopTo(() => stage.topOf(leg.to), { arc: 40, onLand: () => { if (token !== state.playToken) return; if (leg.say) bot.say(leg.say); if (leg.mood) bot.setMood(leg.mood); } });
  };
  next();
}

function selectEndpoint(id, play = true, fromList = false) {
  state.selEp = state.selEp === id && !play ? null : id;
  state.peek = null;
  drawRepo(false); renderPanel(); renderDock();
  const e = state.rmap.map.endpoints.find((x) => x.id === state.selEp);
  if (e && play) setTimeout(() => playRequest(e), 120);
  if (e) {
    $('#panel').scrollTop = 0;
    const list = document.querySelector('.eplist'), row = list?.querySelector(`[data-ep="${e.id}"]`);
    if (row) list.scrollTop = row.offsetTop - list.offsetTop - list.clientHeight / 2;
  }
}

async function peek(where) {
  const [path, line] = [where.slice(0, where.lastIndexOf(':')), +(where.split(':').pop()) || 1];
  try {
    const f = await api(`/api/repo/file?cwd=${encodeURIComponent(state.repo)}&path=${encodeURIComponent(path)}&line=${line}`);
    state.peek = { ...f, line };
    renderPanel();
    $('#panel').scrollTop = 0;
  } catch (e) { toast(e.message); }
}

function repoPanel() {
  const d = state.rmap;
  if (!d) return card('Repo', '', '<p class="muted-copy">Reading the repo…</p>');
  return peekCard() + epCard() + repoCard(d) + visitorsCard() + endpointsCard(d) + treeCard(d);
}

function verdict(e) {
  const sv = strat(e.strategy), c = e.cache;
  if (c && (c.key || c.ttl)) return `${sv.say}${c.key ? ` · key <code>${esc(c.key)}</code>` : ''}${c.ttl ? ` · TTL ${esc(c.ttl)}` : ''}${c.invalidatedBy ? ` · cleared by ${esc(c.invalidatedBy)}` : ''}`;
  return esc(sv.say);
}

function epCard() {
  const m = state.rmap.map, e = m.endpoints.find((x) => x.id === state.selEp);
  if (!e) return '';
  const sv = strat(e.strategy), svc = m.services.find((s) => s.id === e.service);
  const steps = e.flow.map((f) => {
    const st = STEP[f.kind] || STEP.compute, store = m.stores.find((s) => s.id === f.store);
    return `<div class="fstep"><i style="background:${st.css}"></i><div style="min-width:0">
      <div class="fstep__t"><b>${esc(st.label)}</b>${store ? ` · ${esc(store.name)}` : ''}${f.when && f.when !== 'always' ? ` <span class="tag tag--${f.when === 'hit' ? 'green' : f.when === 'miss' ? 'amber' : 'red'}">on ${esc(f.when)}</span>` : ''}</div>
      <div class="fstep__w">${esc(clip(f.what, 140))}</div>
      ${f.where ? `<button class="loc ${f.ok === false ? 'loc--bad' : ''}" data-peek="${esc(f.where)}" title="${f.ok === false ? 'this file:line was not found on disk' : 'show the code'}">${esc(f.where)}${f.ok === false ? ' ✕' : ''}</button>` : ''}</div></div>`;
  }).join('');
  return `<div class="card pcard" style="--slide:-8px">
    <div class="pcard__head"><span class="tag tag--${METHOD_TONE[e.method] || 'gray'}">${esc(e.method)}</span><span class="muted-copy">${esc(svc?.name || e.service)} · ${e.source === 'traced' ? 'traced by Claude' : 'quick scan'}${e.changed ? ' · <b style="color:#a5650c">changed since trace</b>' : ''}</span></div>
    <div class="ptitle" style="word-break:break-all">${esc(e.path)}</div>
    ${e.summary ? `<p class="muted-copy" style="margin:6px 0 0">${esc(e.summary)}</p>` : ''}
    <div class="verdict" style="border-color:${sv.css}"><span class="tag tag--${sv.tone}">${esc(sv.label)}</span> ${verdict(e)}</div>
    <div class="legend-row" style="margin-top:6px">${e.auth ? `<span>auth <b>${esc(e.auth === 'yes' ? 'required' : e.auth)}</b></span>` : '<span>auth <b>none found</b></span>'}<span>handler <button class="loc" data-peek="${esc(e.handler || '')}">${esc(clip(e.handler || '?', 40))}</button></span></div>
    <div class="muted-copy" style="margin-top:9px">how a request is served</div>
    <div class="fsteps"><div class="fstep"><i style="background:#f6cd82"></i><div><div class="fstep__t"><b>request</b> · ${esc(e.method)} ${esc(clip(e.path, 40))}</div></div></div>${steps || '<p class="muted-copy" style="margin:4px 0">No cache, database or outside call found on this path.</p>'}<div class="fstep"><i style="background:#7fc278"></i><div><div class="fstep__t"><b>response</b></div></div></div></div>
    ${e.risks?.length ? `<div class="muted-copy" style="margin-top:9px">risks</div>${e.risks.map((r) => `<div class="risk">✕ ${esc(r)}</div>`).join('')}` : ''}
    <div class="goal__row"><button class="tool" id="epPlay">▶ Replay</button><button class="tool" id="epDiscuss">Change it…</button><button class="tool" id="epClose">×</button></div>
  </div>`;
}

function peekCard() {
  const f = state.peek;
  if (!f) return '';
  const rows = f.lines.map((l, k) => { const n = f.start + k; return `<div class="cl ${n === f.line ? 'is-hit' : ''}"><span>${n}</span><code>${esc(l) || ' '}</code></div>`; }).join('');
  return `<div class="card pcard" style="--slide:-8px"><div class="pcard__head"><span class="eyebrow">${esc(clip(f.path, 46))}</span><span><a class="tool" style="text-decoration:none;display:inline-flex" href="vscode://file${encodeURI(f.abs)}:${f.line}">Open in editor</a> <button class="tool" id="peekClose">×</button></span></div><div class="codeview">${rows}</div></div>`;
}

function repoCard(d) {
  const t = d.trace, m = d.map, live = t?.status === 'tracing';
  const langs = Object.entries(d.langs || {}).slice(0, 6), tot = langs.reduce((a, [, n]) => a + n, 0) || 1;
  const LC = ['#f3b47f', '#a9c5e8', '#b3d79f', '#cbbae6', '#f6cd82', '#e9a99e'];
  const run = live && t.runId ? state.runs.get(t.runId) : null;
  const lastTools = run ? run.events.filter((e) => e.kind === 'tool' || e.kind === 'text').slice(-4) : [];
  const traced = m.endpoints.filter((e) => e.source === 'traced').length, changedEps = m.endpoints.filter((e) => e.changed).length;
  const traceBlock = live
    ? `<div class="now"><span class="muted-copy"><i class="dot dot--running"></i> Claude is tracing (read-only)…</span>${lastTools.map((e) => `<div class="fstep__w">${esc(clip(e.kind === 'tool' ? `${e.tool} · ${e.label}` : e.text, 90))}</div>`).join('') || '<div class="fstep__w">starting…</div>'}</div><div class="goal__row"><button class="tool" id="traceStop">Stop</button>${t.runId && run?.newSessionId ? `<a class="tool" style="text-decoration:none;display:inline-flex" href="#/s/${run.newSessionId}">Watch it →</a>` : ''}</div>`
    : t?.status === 'done'
      ? `<div class="legend-row"><span>traced <b>${ago(t.endedAt)} ago</b></span><span>at <b>${esc(t.head || '—')}</b></span><span>cost <b>${fmt$(t.cost || 0)}</b></span><span>${traced} endpoints</span></div>${d.changed.length ? `<div class="risk" style="color:#6d4a0c;background:#fbe5bd">${d.changed.length} files changed since · ${changedEps} endpoints touched</div>` : ''}<div class="goal__row"><button class="tool" id="traceGo">Re-trace</button>${t.sessionId ? `<a class="tool" style="text-decoration:none;display:inline-flex" href="#/s/${t.sessionId}">How it traced →</a>` : ''}</div>`
      : `<p class="muted-copy" style="margin:6px 0">${t?.status === 'failed' ? `<b style="color:#c0392b">Last trace failed:</b> ${esc(clip(t.error || '', 160))}<br/>` : ''}Showing the <b>quick scan</b>: endpoints from route code, and a guess at each path by reading the handler and its calls 2 levels deep. A trace has Claude follow every handler into the service and repo layers (cache keys, TTLs, tables, risks), citing file:line. Read-only, usually $0.50–3.</p><div class="goal__row"><button class="btn-pop" id="traceGo">Trace with Claude</button></div>`;
  return card('Repo', `<span class="tag">${esc(d.git ? `${d.branch} @ ${d.head}` : 'no git')}${d.dirty ? ` · ${d.dirty} dirty` : ''}</span>`, `
    <div class="ptitle">${esc(d.name)}</div>
    ${m.summary ? `<p class="muted-copy" style="margin:6px 0 0">${esc(m.summary)}</p>` : ''}
    <div class="meter meter--seg" style="margin-top:9px">${langs.map(([l, n], i) => `<i title="${esc(l)} ${fmtK(n)} lines" style="width:${(n / tot) * 100}%;background:${LC[i]}"></i>`).join('')}</div>
    <div class="legend-row">${langs.map(([l, n], i) => `<span><i style="background:${LC[i]}"></i>${esc(l)} <b>${fmtK(n)}</b></span>`).join('')}</div>
    <div class="legend-row"><span>files <b>${d.tree.length}</b></span><span>lines <b>${fmtK(d.lines)}</b></span><span>services <b>${m.services.length}</b></span><span>endpoints <b>${m.endpoints.length}</b></span></div>
    ${d.stack.length ? `<div class="chips-row">${d.stack.map((x) => `<span class="tag tag--${{ cache: 'red', db: 'blue', orm: 'blue', framework: 'gray', external: 'violet', queue: 'violet', storage: 'amber', search: 'blue' }[x.kind] || 'gray'}" title="${esc(x.evidence)}">${esc(x.label)}</span>`).join('')}</div>` : ''}
    <div class="muted-copy" style="margin-top:10px">map source</div>${traceBlock}`);
}

function endpointsCard(d) {
  const m = d.map, q = (state.epFilter || '').toLowerCase();
  const counts = {};
  for (const e of m.endpoints) counts[e.strategy] = (counts[e.strategy] || 0) + 1;
  const list = m.endpoints.filter((e) => (!q || (e.method + ' ' + e.path + ' ' + (e.handler || '')).toLowerCase().includes(q))
    && (!state.epStore || e.flow.some((f) => f.store === state.epStore)) && (!state.epSvc || e.service === state.epSvc) && (!state.epStrat || e.strategy === state.epStrat));
  const svcName = (id) => m.services.find((s) => s.id === id)?.name || id;
  let cur = null, rows = '';
  for (const e of list.slice(0, 400)) {
    if (e.service !== cur && m.services.length > 1) { cur = e.service; rows += `<div class="eyebrow" style="margin:8px 0 2px">${esc(svcName(cur))}</div>`; }
    const sv = strat(e.strategy);
    rows += `<button class="eprow ${e.id === state.selEp ? 'is-sel' : ''}" data-ep="${e.id}"><span class="mth mth--${(METHOD_TONE[e.method] || 'gray')}">${esc(e.method)}</span><span class="eprow__p" title="${esc(e.path)}">${esc(e.path)}</span>${e.risks?.length ? '<b class="bad" title="risks">!</b>' : ''}${e.changed ? '<b class="warn" title="changed since trace">●</b>' : ''}<i class="sdot" title="${esc(sv.label)}" style="background:${sv.css}"></i></button>`;
  }
  const chip = (k, n) => `<button class="tag fchip ${state.epStrat === k ? 'is-on' : ''}" data-strat="${k}"><i style="background:${strat(k).css}"></i>${esc(strat(k).label)} <b>${n}</b></button>`;
  const active = [state.epStore && `store: ${m.stores.find((s) => s.id === state.epStore)?.name || state.epStore}`, state.epSvc && `service: ${svcName(state.epSvc)}`].filter(Boolean);
  return card('Endpoints', `<span class="tag">${list.length}/${m.endpoints.length}</span>`, `
    <div class="chips-row">${Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => chip(k, n)).join('')}</div>
    ${active.length ? `<div class="chips-row">${active.map((a) => `<span class="tag tag--green">${esc(a)}</span>`).join('')}<button class="tool" id="epClear">clear</button></div>` : ''}
    <input id="epFilter" class="field" placeholder="Filter: path, method, file" value="${esc(state.epFilter || '')}" autocomplete="off"/>
    <div class="eplist">${rows || '<p class="muted-copy">No endpoints match.</p>'}</div>`);
}

function treeCard(d) {
  if (!state.treeIdx || state.treeIdx.src !== d) {
    const root = { name: '', dirs: new Map(), files: [], n: 0, lines: 0 };
    const epBy = new Map();
    for (const e of d.map.endpoints) { const f = (e.handler || '').split(':')[0]; epBy.set(f, (epBy.get(f) || 0) + 1); }
    for (const [path, lines] of d.tree) {
      const parts = path.split('/');
      let node = root;
      node.n++; node.lines += lines;
      for (const p of parts.slice(0, -1)) {
        if (!node.dirs.has(p)) node.dirs.set(p, { name: p, dirs: new Map(), files: [], n: 0, lines: 0, eps: 0 });
        node = node.dirs.get(p); node.n++; node.lines += lines; node.eps += epBy.get(path) || 0;
      }
      node.files.push({ name: parts[parts.length - 1], path, lines, eps: epBy.get(path) || 0 });
    }
    state.treeIdx = { src: d, root };
  }
  const open = state.treeOpen || (state.treeOpen = new Set());
  const render = (node, prefix, depth) => {
    let h = '';
    const dirs = [...node.dirs.values()].sort((a, b) => b.eps - a.eps || b.lines - a.lines);
    for (const dn of dirs) {
      const p = prefix + dn.name + '/', isOpen = open.has(p);
      h += `<button class="trow" data-dir="${esc(p)}" style="padding-left:${6 + depth * 12}px"><span class="trow__c">${isOpen ? '▾' : '▸'}</span><span class="trow__n"><b>${esc(dn.name)}/</b></span>${dn.eps ? `<span class="tag tag--blue">${dn.eps} ep</span>` : ''}<span class="trow__m">${dn.n} · ${fmtK(dn.lines)}</span></button>`;
      if (isOpen) h += render(dn, p, depth + 1);
    }
    for (const f of [...node.files].sort((a, b) => b.eps - a.eps || a.name.localeCompare(b.name)).slice(0, 300))
      h += `<button class="trow" data-file="${esc(f.path)}" style="padding-left:${18 + depth * 12}px"><span class="trow__n">${esc(f.name)}</span>${f.eps ? `<span class="tag tag--blue">${f.eps} ep</span>` : ''}<span class="trow__m">${f.lines ? fmtK(f.lines) : ''}</span></button>`;
    return h;
  };
  return card('Tree', `<span class="tag">${d.tree.length} files</span>`, `<div class="tree">${render(state.treeIdx.root, '', 0)}</div>`);
}

function bindRepoPanel() {
  const on = (id, fn) => $(id)?.addEventListener('click', fn);
  on('#traceGo', async () => { try { const t = await api('/api/repo/trace', { method: 'POST', body: JSON.stringify({ cwd: state.repo }) }); state.rmap.trace = t; renderPanel(); } catch (e) { toast(e.message); } });
  on('#traceStop', () => api('/api/repo/trace/stop', { method: 'POST', body: JSON.stringify({ cwd: state.repo }) }).catch((e) => toast(e.message)));
  on('#epPlay', () => { const e = state.rmap.map.endpoints.find((x) => x.id === state.selEp); if (e) playRequest(e); });
  on('#epClose', () => { state.selEp = null; state.playToken++; bots.get('req')?.say(null); drawRepo(false); renderPanel(); renderDock(); });
  on('#epDiscuss', () => { state.mode = 'discuss'; renderDock(); $('#cmd')?.focus(); });
  on('#peekClose', () => { state.peek = null; renderPanel(); });
  on('#epClear', () => { state.epStore = state.epSvc = state.epStrat = null; drawRepo(false); renderPanel(); });
  const f = $('#epFilter');
  if (f) f.addEventListener('input', throttle(() => { state.epFilter = f.value; const pos = f.selectionStart; drawRepo(false); renderPanel(); const g = $('#epFilter'); g.focus(); g.setSelectionRange(pos, pos); }, 250));
}

function epContext(e) {
  if (!e) return '';
  const flow = e.flow.map((f) => `  - ${f.kind}${f.store ? ' [' + f.store + ']' : ''}${f.when && f.when !== 'always' ? ' (on ' + f.when + ')' : ''}: ${f.what} @ ${f.where || '?'}`).join('\n');
  return `Context — endpoint ${e.method} ${e.path} (handler ${e.handler || '?'}). Currently: ${strat(e.strategy).say}.${flow ? '\nPath:\n' + flow : ''}${e.risks?.length ? '\nKnown risks: ' + e.risks.join('; ') : ''}\n\n`;
}

// ---------------------------------------------------------------- cross-repo: a session reaching into another repo
//   Floor: an arc flies from the session's block to the other repo (its platform, or a ghost block), "✎ 69 edits".
//   Session tab "Other repos": every file it touched out there, per-edit diffs, and the net git diff now, for review.
const short = (p) => (p || '').replace(/^\/Users\/[^/]+\//, '~/');
const xEdits = (s) => (s.xrepo || []).filter((r) => r.e > 0);
function arcPts(a, b, h0 = 0, h1 = 10, n = 14) {
  const d = Math.hypot(b[0] - a[0], b[1] - a[1]), H = 26 + d * 2.2, out = [];
  for (let k = 0; k <= n; k++) { const t = k / n; out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, h0 + (h1 - h0) * t + Math.sin(Math.PI * t) * H]); }
  return out;
}
// on the floor: which slab (or ghost) is this repo?
function floorTarget(scene, root) {
  for (const [id, e] of Object.entries(scene)) {
    if (!id.startsWith('p:')) continue;
    const p = id.slice(2);
    if (p === root || root.startsWith(p + '/') || p.startsWith(root + '/')) return [(e.x0 + e.x1) / 2, (e.y0 + e.y1) / 2, 10];
  }
  return null;
}
function floorArcs(scene) {
  state.xarcs = new Map();
  let ghost = 0;
  const ghosts = new Map();
  for (const [id, e] of Object.entries(scene)) {
    if (!id.startsWith('s:')) continue;
    const s = state.sessions.get(id.slice(2));
    if (!s) continue;
    const live = s.status !== 'idle';
    for (const r of (s.xrepo || []).filter((r) => r.e > 0 || (live && r.r > 0)).slice(0, 3)) {
      let to = floorTarget(scene, r.root);
      if (!to) {
        if (!ghosts.has(r.root)) {
          const g = { x: -9, y: 2 + ghost++ * 8 };
          ghosts.set(r.root, g);
          scene['xr:' + r.root] = { type: 'box', x: g.x, y: g.y, s: 4.2, h: 16, color: 'slab', glyph: 'disk', label: wrapWords(r.name, 10, 2), fs: 9.5, dim: 0.25, pick: true,
            tags: [{ text: 'other repo', tone: 'gray', size: 9 }] };
        }
        const g = ghosts.get(r.root); to = [g.x, g.y, 16];
      }
      const pts = arcPts([e.x, e.y, e.h], to, e.h, to[2]);
      const k = `${s.id}|${r.root}`, hot = state.hover === id || live;
      state.xarcs.set(k, pts);
      scene['xa:' + k] = { type: 'path', pts, color: r.e ? '#e8834d' : '#7fa7d6', width: r.e ? 2.4 : 1.8, style: r.e ? undefined : 'dashed', arrow: true,
        opacity: hot ? 1 : 0.55, label: hot ? (r.e ? `✎ ${r.edited} file${r.edited === 1 ? '' : 's'} in ${clip(r.name, 16)}` : `reading ${clip(r.name, 16)}`) : null, tone: r.e ? 'amber' : 'blue', labelAt: 7 };
    }
  }
}
// live: when a session edits another repo again, a packet flies along its arc
function xrepoPackets(prev, s) {
  if (state.view !== 'floor' || !prev) return;
  for (const r of s.xrepo || []) {
    const was = (prev.xrepo || []).find((x) => x.root === r.root);
    if (r.e > (was?.e || 0)) { const pts = state.xarcs?.get(`${s.id}|${r.root}`); if (pts) stage.packet(pts, { color: '#e8834d', dur: 1400 }); }
  }
}

// ---- session tab: Other repos
const reloadXrepo = throttle(() => loadXrepo(false), 1500);
async function loadXrepo(first) {
  const sid = state.sid;
  let d;
  try { d = await api(`/api/sessions/${sid}/xrepo`); } catch { $('#empty').hidden = false; $('#empty').textContent = 'Session not found'; return; }
  if (sid !== state.sid || state.tab !== 'xrepo') return;
  const prev = state.xr;
  state.xr = d;
  drawXrepo(first, prev);
  renderPanel(); renderCrumbs(); renderTabs();
}

function xrLayout(d) {
  // repos shelf-packed into a square block in front of home; home sits at the origin
  const repos = d.repos.filter((r) => r.files.length || r.x).slice(0, 10), COLS = 5, G = 3.6, L = { repo: new Map(), file: new Map() };
  const dims = repos.map((r) => { const n = Math.min(40, r.files.length) + (r.x ? 1 : 0); return [Math.min(COLS, Math.max(1, n)) * G + 2.4, Math.max(1, Math.ceil(n / COLS)) * G + 2.4]; });
  const area = dims.reduce((a, [wy, dx]) => a + (wy + 5) * (dx + 5), 0), SHELF = Math.max(dims[0]?.[0] || 10, Math.sqrt(area) * 1.1);
  let sx = 0, cy = 0, depth = 0;
  const placed = [];
  repos.forEach((r, k) => {
    const [wy, dx] = dims[k];
    if (cy > 0 && cy + wy > SHELF) { sx += depth + 5; cy = 0; depth = 0; }
    placed.push({ r, x0: sx, y0: cy, wy, dx });
    cy += wy + 5; depth = Math.max(depth, dx);
  });
  const W = sx + depth, ox = -W / 2, oy = 14; // centre the block on home, a step behind it
  for (const p of placed) {
    const r = p.r, files = r.files.slice(0, 40), x0 = ox + p.x0, y0 = oy + p.y0;
    const v = { x0, x1: x0 + p.dx, y0, y1: y0 + p.wy, r };
    L.repo.set(r.root, v);
    files.forEach((f, k) => L.file.set(f.path, { x: x0 + 3.1 + Math.floor(k / COLS) * G, y: y0 + 3.1 + (k % COLS) * G, f, r }));
    if (r.x) { const k = files.length; v.runs = { x: x0 + 3.1 + Math.floor(k / COLS) * G, y: y0 + 3.1 + (k % COLS) * G }; }
  }
  return L;
}

function drawXrepo(first, prev) {
  const d = state.xr, scene = {}, L = xrLayout(d);
  state.xlayout = L;
  scene.xhome = { type: 'slab', x0: -5, x1: 5, y0: -5, y1: 5, label: `home · ${d.homeName}`, active: true, dot: '#7fc278' };
  const s = state.sessions.get(state.sid);
  scene.xlead = { type: 'box', x: 0, y: 0, s: 5, h: 34, color: 'orange', glyph: 'agent', label: ['session'], fs: 11, heat: s?.status === 'running' ? 0.8 : 0, tags: s?.lastStep && s.status === 'running' ? [{ text: clip(`${s.lastStep.tool} · ${s.lastStep.label}`, 30), tone: 'blue', dot: '#7fc278' }] : [] };
  const sel = state.xsel;
  for (const [root, v] of L.repo) {
    const r = v.r, on = sel ? state.xlayout.file.get(sel)?.r.root === root : false;
    scene['xrs:' + root] = { type: 'slab', x0: v.x0, x1: v.x1, y0: v.y0, y1: v.y1, label: `${clip(r.name, 20)} · ✎${r.files.filter((f) => f.e).length}/${r.files.length}`, active: on || r.e > 0, dot: r.e ? '#e8834d' : null,
      more: r.sameRepo ? 'same git repo, other folder' : r.known ? null : 'no sessions of its own', pick: true };
    const mid = [(v.x0 + v.x1) / 2, (v.y0 + v.y1) / 2, 10];
    scene['xra:' + root] = { type: 'path', pts: arcPts([0, 0, 34], mid, 34, 10), color: r.e ? '#e8834d' : '#7fa7d6', width: r.e ? 2.4 : 1.8, style: r.e ? undefined : 'dashed', arrow: true, opacity: sel && !on ? 0.35 : 1 };
    if (v.runs) scene['xrr:' + root] = { type: 'box', x: v.runs.x, y: v.runs.y, s: 2.8, h: 8, color: 'green', glyph: 'run', radius: 5, dim: 0.2, tags: state.hover === 'xrr:' + root ? [{ text: `${r.x} commands ran here`, tone: 'green', size: 9.5 }] : [] };
  }
  for (const [path, p] of L.file) {
    const f = p.f, isSel = sel === path, hov = state.hover === 'xf:' + path;
    const failed = f.ops.some((o) => o.ok === false);
    scene['xf:' + path] = { type: 'box', x: p.x, y: p.y, s: 2.8, h: f.e ? Math.min(26, 10 + f.e * 3) : 6, color: f.e ? 'orange' : 'blue', radius: 5, pick: true, ring: isSel,
      dim: sel && !isSel ? 0.45 : 0, dead: failed && !f.e ? 0.3 : 0, sw: 1.5,
      tags: isSel || hov ? [{ text: `${f.e ? `✎${f.e}` : 'read'} · ${clip(f.rel, 30)}`, tone: f.e ? 'amber' : 'blue', size: 9.5 }] : [] };
  }
  stage.setScene(scene, { animate: true });
  $('#empty').hidden = L.repo.size > 0;
  $('#empty').textContent = 'This session has only worked inside its own folder.';
  renderLegend('xrepo');
  if (first || !stage.userCam) setTimeout(() => stage.fit(stage.boundsOf(), { pad: 40, dur: first ? 0 : 820 }), first ? 60 : 0);
  let b = bots.get('lead');
  if (!b) { b = new Bot(stage); bots.set('lead', b); setTimeout(() => { const t = stage.topOf('xlead'); if (t) { b.place(t); b.setMood(moodOf(s || {})); } }, first ? 950 : 300); }
  // live: a new edit out there → packet along that repo's arc, bot nudges
  if (prev) for (const r of d.repos) {
    const was = prev.repos.find((x) => x.root === r.root);
    if (r.e > (was?.e || 0) && L.repo.get(r.root)) { const v = L.repo.get(r.root); stage.packet(arcPts([0, 0, 34], [(v.x0 + v.x1) / 2, (v.y0 + v.y1) / 2, 10], 34, 10), { color: '#e8834d', dur: 1300 }); b.nudge(); }
  }
}

async function selectXFile(path) {
  state.xsel = state.xsel === path ? null : path;
  state.xnet = null; state.xpatch = {};
  drawXrepo(false, state.xr); renderPanel();
  $('#panel').scrollTop = 0;
  const p = state.xlayout.file.get(state.xsel), b = bots.get('lead');
  if (p && b) {
    b.hopTo(() => stage.topOf('xf:' + path), { arc: 46, onLand: () => b.say(p.f.e ? `edited ${p.f.e}× · ${clip(p.f.rel.split('/').pop(), 22)}` : `read ${clip(p.f.rel.split('/').pop(), 24)}`) });
    setTimeout(() => state.xsel === path && b.hopTo(() => stage.topOf('xlead'), { arc: 46, onLand: () => b.say(null) }), 4200);
  }
  if (!p) return;
  // the net change now, from git, plus each edit's own patch
  api(`/api/sessions/${state.sid}/xrepo/diff?path=${encodeURIComponent(path)}`).then((x) => { if (state.xsel === path) { state.xnet = x; renderPanel(); } }).catch(() => {});
  for (const o of p.f.ops.filter((o) => ['Edit', 'Write', 'MultiEdit'].includes(o.tool)).slice(-8)) {
    const url = o.agent === 'lead' ? `/api/sessions/${state.sid}/steps/${o.i}` : `/api/sessions/${state.sid}/agents/${o.agent}/steps/${o.i}`;
    api(url).then((st) => { if (state.xsel === path) { state.xpatch[o.agent + ':' + o.i] = st.patch || st.detail || ''; renderPanel(); } }).catch(() => {});
  }
}

function diffHtml(patch, max = 400) {
  if (!patch) return '<p class="muted-copy">No textual change.</p>';
  const lines = patch.split('\n');
  const rows = lines.slice(0, max).map((l) => `<div class="dl ${l.startsWith('+++') || l.startsWith('---') ? 'dl--h' : l.startsWith('+') ? 'dl--a' : l.startsWith('-') ? 'dl--d' : l.startsWith('@@') ? 'dl--h' : ''}">${esc(l) || ' '}</div>`).join('');
  return `<div class="diff">${rows}${lines.length > max ? `<div class="dl dl--h">… ${lines.length - max} more lines</div>` : ''}</div>`;
}

function xrepoPanel() {
  const d = state.xr;
  if (!d) return '';
  const agentName = (a) => (a === 'lead' ? 'lead' : clip(d.agents[a] || a.slice(0, 7), 22));
  let fileCard = '';
  const p = state.xsel && state.xlayout?.file.get(state.xsel);
  if (p) {
    const f = p.f, net = state.xnet;
    const ops = f.ops.slice().reverse().map((o) => {
      const patch = state.xpatch?.[o.agent + ':' + o.i];
      return `<div class="xop"><div class="xop__h"><span class="tag tag--${['Edit', 'Write', 'MultiEdit'].includes(o.tool) ? 'amber' : 'blue'}">${esc(o.tool)}</span><span>${esc(agentName(o.agent))}</span>${o.ok === false ? '<b class="bad">✕ failed</b>' : ''}<span class="muted-copy">${ago(o.t)} ago · step ${o.i + 1}</span></div>
        ${patch != null ? diffHtml(patch, 120) : ['Edit', 'Write', 'MultiEdit'].includes(o.tool) ? '<p class="muted-copy">loading diff…</p>' : ''}</div>`;
    }).join('');
    const netBlock = !net ? '<p class="muted-copy">checking git…</p>'
      : !net.git ? '<p class="muted-copy">Not a git repo, so there is no baseline to compare against. The per-edit diffs below are the record.</p>'
      : `<div class="legend-row"><span>state <b>${esc(net.state)}</b></span><span>branch <b>${esc(net.branch || '')}</b></span>${net.lastCommit ? `<span>last commit <b>${esc(clip(net.lastCommit, 60))}</b></span>` : ''}</div>
         ${net.state === 'clean' ? '<p class="muted-copy">No uncommitted change. The edits are already committed (or were reverted).</p>' : diffHtml(net.patch, 300)}`;
    fileCard = `<div class="card pcard" style="--slide:-8px">
      <div class="pcard__head"><span class="tag tag--${f.e ? 'amber' : 'blue'}">${f.e ? `✎ edited ${f.e}×` : 'read only'}</span><span><a class="tool" style="text-decoration:none;display:inline-flex" href="vscode://file${encodeURI(f.path)}">Open in editor</a> <button class="tool" id="xClose">×</button></span></div>
      <div class="ptitle" style="word-break:break-all">${esc(f.rel)}</div>
      <div class="muted-copy">in <b>${esc(short(p.r.root))}</b> · from session in <b>${esc(d.homeName)}</b></div>
      <div class="muted-copy" style="margin-top:10px">net change in that repo now (git)</div>${netBlock}
      ${ops ? `<div class="muted-copy" style="margin-top:10px">what this session did, newest first</div>${ops}` : ''}
      <div class="goal__row"><button class="tool" id="xExplain">Ask the session why</button></div>
    </div>`;
  }
  const repos = d.repos.map((r) => `<div class="xrepo">
      <div class="xrepo__h"><b>${esc(r.name)}</b>${r.sameRepo ? '<span class="tag tag--gray">same repo</span>' : ''}${r.known ? `<a class="tool" style="text-decoration:none;display:inline-flex" href="${repoHash(r.root)}">map →</a>` : ''}</div>
      <div class="legend-row" style="margin-top:2px"><span>✎ <b>${r.files.filter((f) => f.e).length}</b> files</span><span>read <b>${r.files.filter((f) => !f.e).length}</b></span><span>commands <b>${r.x}</b></span><span>${ago(r.last)} ago</span></div>
      <div class="xfiles">${r.files.slice(0, 60).map((f) => `<button class="trow ${state.xsel === f.path ? 'is-sel' : ''}" data-xf="${esc(f.path)}"><span class="trow__c"><i class="sdot" style="background:${f.e ? '#f3b47f' : '#a9c5e8'}"></i></span><span class="trow__n">${esc(f.rel)}</span>${f.e ? `<span class="tag tag--amber">✎${f.e}</span>` : ''}<span class="trow__m">${f.r ? f.r + ' read' : ''}</span></button>`).join('')}</div>
    </div>`).join('');
  const edited = d.repos.reduce((a, r) => a + r.files.filter((f) => f.e).length, 0);
  return fileCard + card('Outside its own folder', `<span class="tag tag--amber">✎ ${edited} files</span>`, `<p class="muted-copy" style="margin:4px 0 8px">Home is <b>${esc(short(d.home))}</b>. Everything below happened in <i>other</i> repos. Click a file to review what changed.</p>${repos}`);
}

// floor: a card listing sessions that changed other repos (to review)
function crossCard() {
  const rows = [...state.sessions.values()].filter((s) => xEdits(s).length && (s.updatedAt || 0) > Date.now() - 3 * 864e5)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 8)
    .map((s) => { const r = xEdits(s); return `<button class="qrow" data-go="#/s/${s.id}/x"><i class="dot dot--${s.status}"></i><span style="min-width:0"><div class="qrow__t">${esc(s.projectName)} → ${esc(r.map((x) => x.name).join(', '))}</div><div class="qrow__s">${esc(s.title)}</div></span><span class="tag tag--amber">✎ ${r.reduce((a, x) => a + x.edited, 0)}</span></button>`; });
  return rows.length ? card('Changed other repos', `<span class="tag tag--amber">${rows.length}</span>`, `<div class="queue">${rows.join('')}</div>`) : '';
}

// repo map: who changed this repo from elsewhere
function visitorsCard() {
  const rows = [...state.sessions.values()].filter((s) => (s.xrepo || []).some((r) => r.root === state.repo && r.e > 0))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 8)
    .map((s) => { const r = s.xrepo.find((x) => x.root === state.repo); return `<button class="qrow" data-go="#/s/${s.id}/x"><i class="dot dot--${s.status}"></i><span style="min-width:0"><div class="qrow__t">from ${esc(s.projectName)}</div><div class="qrow__s">${esc(s.title)} · ${ago(r.last)} ago</div></span><span class="tag tag--amber">✎ ${r.edited}</span></button>`; });
  return rows.length ? card('Changed from other sessions', `<span class="tag tag--amber">${rows.length}</span>`, `<p class="muted-copy" style="margin:2px 0 6px">Sessions started in another folder that edited this repo. Review them before you commit.</p><div class="queue">${rows.join('')}</div>`) : '';
}

// ---------------------------------------------------------------- goals: what each session is for, and what it needs from you
//   Board (home):  Needs you · Working · Done, review it · Stuck or stopped. One card per goal, in plain words.
//   Session "Goal" tab: the goal, where it stands, what you must do, each ask and its outcome, what's failing and why.
const BCOL = [
  { k: 'needs', title: 'Needs you', tone: 'amber', empty: 'Nothing is waiting on you.' },
  { k: 'working', title: 'Working', tone: 'green', empty: 'No agent is working right now.' },
  { k: 'done', title: 'Done, review it', tone: 'blue', empty: 'Nothing new to review.' },
  { k: 'stuck', title: 'Stuck or stopped', tone: 'red', empty: 'Nothing stuck.' },
];
const BSTATUS = { needs_you: 'needs', working: 'working', done: 'done', failed: 'stuck', idle: 'stuck' };
const showSheet = (on) => { $('#stageWrap').hidden = on; $('#sheet').hidden = !on; };

function boardItems() {
  const now = Date.now(), out = [];
  for (const s of state.sessions.values()) {
    if (s.headless || s.owner) continue;
    const b = s.brief, age = now - (s.updatedAt || 0);
    let col;
    if (s.attention?.kind === 'permission') col = 'needs';
    else if (s.status === 'running') col = 'working';
    else if (b && !b.stale) col = BSTATUS[b.status] || 'stuck';
    else if (b) col = s.status === 'stalled' ? 'stuck' : BSTATUS[b.status] || 'stuck';
    else col = s.status === 'waiting' ? 'needs' : s.status === 'stalled' ? 'stuck' : null;
    if (!col) continue;
    if (col === 'done' && (b?.reviewed || age > 3 * 864e5)) continue;
    if (col === 'stuck' && age > 2 * 864e5) continue;
    if (col === 'needs' && age > 3 * 864e5) continue;
    out.push({ type: 's', col, s, b, t: s.updatedAt || 0 });
  }
  for (const m of state.missions.values()) {
    const col = m.status === 'blocked' || m.status === 'review' ? 'needs' : m.status === 'running' || m.status === 'planning' ? 'working' : m.status === 'done' && now - (m.endedAt || 0) < 864e5 ? 'done' : m.status === 'paused' ? 'stuck' : null;
    if (col) out.push({ type: 'm', col, m, t: m.endedAt || m.startedAt || m.createdAt || 0 });
  }
  return out.sort((a, b) => b.t - a.t);
}

function teamLine(s) {
  if (!s.team?.n) return '';
  return `<div class="gcard__team"><span>🤖 ${s.team.n} agents</span>${s.team.running ? `<b>${s.team.running} working</b>` : ''}<span>${fmt$(s.team.cost)}</span></div>`;
}

function askBox(s, b) {
  if (s.attention?.kind === 'permission')
    return `<div class="gask gask--perm"><b>🔒 Approve in your editor</b><div>${esc(clip(s.attention.text || 'Claude is waiting for permission', 180))}</div><span class="muted-copy">Open “${esc(clip(s.title, 40))}” in VS Code to allow or deny it.</span></div>`;
  const n = b?.needs_you;
  if (!n) return '';
  const opts = (n.options || []).slice(0, 4).map((o) => `<button class="tag gopt" data-opt="${esc(o)}">${esc(clip(o, 46))}</button>`).join('');
  return `<div class="gask"><b>✋ ${esc(n.ask)}</b>${n.why ? `<div class="muted-copy">${esc(n.why)}</div>` : ''}${opts ? `<div class="gopts">${opts}</div>` : ''}
    <div class="greply"><textarea rows="1" placeholder="Reply to the agent…" data-reply="${s.id}"></textarea><button class="btn-pop" data-send="${s.id}">Send</button></div></div>`;
}

function sessionCard(it) {
  const s = it.s, b = it.b, st = STATUS[s.status] || STATUS.idle;
  const goal = b?.goal || s.title, line = b?.headline || (s.status === 'running' && s.lastStep ? `${s.lastStep.tool} · ${s.lastStep.label}` : 'Summarizing…');
  return `<div class="gcard gcard--${it.col}" data-open="#/s/${s.id}">
    <div class="gcard__top"><span class="proj">${esc(s.projectName)}</span>${s.status === 'running' ? '<i class="dot dot--running"></i>' : ''}<span class="muted-copy">${ago(s.updatedAt)}</span><span class="cost">${fmt$(s.cost)}</span></div>
    <div class="gcard__goal">${esc(clip(goal, 140))}</div>
    <div class="gcard__line">${esc(clip(line, 200))}${b?.stale && s.status !== 'running' ? ' <span class="muted-copy">· updating…</span>' : ''}</div>
    ${s.status === 'running' && s.lastStep ? `<div class="gcard__now"><span class="muted-copy">now</span> ${esc(clip(`${s.lastStep.tool} · ${s.lastStep.label}`, 70))}</div>` : ''}
    ${teamLine(s)}
    ${it.col === 'needs' ? askBox(s, b) : ''}
    ${it.col === 'done' && b?.review ? `<div class="gcard__review">🔎 ${esc(clip(b.review, 180))}</div>` : ''}
    <div class="gcard__foot">${it.col === 'done' ? `<button class="tool" data-reviewed="${s.id}">✓ Reviewed</button>` : ''}<span class="muted-copy">${esc(clip(s.title, 46))}</span></div>
  </div>`;
}

function missionCard(it) {
  const m = it.m;
  const line = m.status === 'blocked' ? `Blocked: ${m.blocker?.reason || ''}` : m.status === 'review' ? `Plan ready: ${m.milestones.length} milestones. Approve to start.` : m.live?.narration || `${m.progress[0]}/${m.progress[1]} milestones`;
  return `<div class="gcard gcard--${it.col}" data-open="#/m/${m.id}">
    <div class="gcard__top"><span class="proj">🏁 ${esc(m.cwd.split('/').pop())}</span><span class="muted-copy">mission</span><span class="cost">${fmt$(m.cost)}</span></div>
    <div class="gcard__goal">${esc(clip(m.title, 140))}</div>
    <div class="gcard__line">${esc(clip(line, 200))}</div>
    <div class="mrow__bar">${progressBar(m.progress[0], m.progress[1], m.status === 'blocked' ? '#e5534b' : '#7fc278')}</div>
    ${it.col === 'needs' ? `<div class="gask"><b>✋ ${m.status === 'blocked' ? esc(m.blocker?.needs || 'Give a hint and resume') : 'Review the plan and press Start'}</b></div>` : ''}
  </div>`;
}

function renderBoard() {
  if (state.view !== 'board') return;
  const items = boardItems();
  // keep a half-typed reply across live re-renders
  const typing = document.activeElement?.dataset?.reply ? { sid: document.activeElement.dataset.reply, v: document.activeElement.value } : null;
  const drafts = new Map([...document.querySelectorAll('#sheet [data-reply]')].map((t) => [t.dataset.reply, t.value]));
  $('#sheet').innerHTML = `<div class="board">${BCOL.map((c) => {
    const list = items.filter((x) => x.col === c.k);
    return `<section class="bcol bcol--${c.k}"><header><span class="eyebrow">${c.title}</span><span class="tag tag--${c.tone}">${list.length}</span></header>
      <div class="bcol__list">${list.map((x) => (x.type === 'm' ? missionCard(x) : sessionCard(x))).join('') || `<p class="muted-copy">${c.empty}</p>`}</div></section>`;
  }).join('')}</div>`;
  for (const [sid, v] of drafts) { const t = document.querySelector(`#sheet [data-reply="${sid}"]`); if (t) t.value = v; }
  if (typing) { const t = document.querySelector(`#sheet [data-reply="${typing.sid}"]`); if (t) { t.focus(); t.setSelectionRange(t.value.length, t.value.length); } }
  const need = items.filter((x) => x.col === 'needs').length;
  $('#bellCount').textContent = need || '';
  $('#bellBtn').classList.toggle('is-hot', need > 0);
}
const redrawBoard = throttle(renderBoard, 600);

async function replyTo(sid, text) {
  const s = state.sessions.get(sid);
  if (!text.trim() || !s) return;
  const fork = Date.now() - (s.updatedAt || 0) < 60 * 60e3; // probably still open in your editor: continue in a copy
  try {
    const r = await api(`/api/sessions/${sid}/command`, { method: 'POST', body: JSON.stringify({ prompt: text, mode: 'build', fork }) });
    r.parentId = sid; r.newSessionId = null; r.tag = null; state.runs.set(r.id, r);
    toast(fork ? 'Sent. It continues in a copy of the session (your editor keeps the original).' : 'Sent to the session.');
  } catch (e) { toast('Could not send: ' + e.message); }
}

$('#sheet').addEventListener('click', async (ev) => {
  const opt = ev.target.closest('[data-opt]');
  if (opt) { const t = opt.closest('.gask, .goal-ask')?.querySelector('textarea'); if (t) { t.value = opt.dataset.opt; t.focus(); } ev.stopPropagation(); return; }
  const send = ev.target.closest('[data-send]');
  if (send) { const t = send.parentElement.querySelector('textarea'); await replyTo(send.dataset.send, t.value); t.value = ''; ev.stopPropagation(); return; }
  const rv = ev.target.closest('[data-reviewed]');
  if (rv) { ev.stopPropagation(); await api(`/api/sessions/${rv.dataset.reviewed}/reviewed`, { method: 'POST' }); return; }
  const rf = ev.target.closest('#briefRefresh');
  if (rf) { rf.disabled = true; rf.textContent = 'Updating…'; try { state.brief = await api(`/api/sessions/${state.sid}/brief`, { method: 'POST' }); } catch (e) { toast(e.message); } renderGoal(); return; }
  if (ev.target.closest('textarea, button, a')) return;
  const card = ev.target.closest('[data-open]');
  if (card) location.hash = card.dataset.open;
});
$('#sheet').addEventListener('keydown', (ev) => {
  const t = ev.target.closest('textarea[data-reply]');
  if (t && ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { replyTo(t.dataset.reply, t.value); t.value = ''; }
});

// ---- session Goal tab
const reloadGoal = throttle(() => loadGoal(false), 1500);
async function loadGoal(first) {
  const sid = state.sid;
  try {
    const [b, d] = await Promise.all([api(`/api/sessions/${sid}/brief`), first || !state.detail ? api(sessionApi()) : Promise.resolve(state.detail)]);
    if (sid !== state.sid || state.tab !== 'goal') return;
    state.brief = b; state.detail = d;
  } catch { return; }
  renderGoal(); renderPanel(); renderCrumbs(); renderTabs();
  if (first && (!state.brief.brief || state.brief.stale) && state.sessions.get(sid)?.status !== 'running') {
    api(`/api/sessions/${sid}/brief`, { method: 'POST' }).then((b) => { if (state.sid === sid) { state.brief = b; renderGoal(); } }).catch(() => {});
  }
}

function renderGoal() {
  if (state.view !== 'session' || state.tab !== 'goal') return;
  const s = state.sessions.get(state.sid), rec = state.brief || {}, b = rec.brief;
  if (!s) return;
  if (!b) { $('#sheet').innerHTML = `<div class="goalv"><div class="goalv__goal">${esc(s.title)}</div><p class="muted-copy">Writing the brief: what this session is for, where it stands, what it needs from you…</p></div>`; return; }
  const col = s.attention?.kind === 'permission' ? 'needs' : s.status === 'running' ? 'working' : BSTATUS[b.status] || 'stuck';
  const label = { needs: '✋ Needs you', working: '⏳ Working', done: '✓ Done, review it', stuck: b.status === 'failed' ? '✕ Failed' : '⏸ Stopped midway' }[col];
  const askStatus = { done: ['✓', 'green'], working: ['⏳', 'blue'], needs_you: ['✋', 'amber'], failed: ['✕', 'red'], dropped: ['–', 'gray'], superseded: ['↷', 'gray'] };
  const team = state.detail?.subagentList || [];
  $('#sheet').innerHTML = `<div class="goalv">
    <div class="goalv__head"><span class="tag tag--${BCOL.find((c) => c.k === col).tone}">${label}</span><span class="muted-copy">${esc(s.projectName)} · ${fmt$(s.cost)} · ${ago(s.updatedAt)} ago</span></div>
    <div class="goalv__goal">${esc(b.goal)}</div>
    <div class="goalv__line">${esc(b.headline)}</div>
    ${col === 'needs' ? `<div class="goal-ask">${askBox(s, b).replace('class="gask', 'class="gask gask--big')}</div>` : ''}
    ${col === 'done' && b.review ? `<div class="gcard__review">🔎 Check: ${esc(b.review)}</div>` : ''}
    ${b.next ? `<div class="goalv__next"><span class="muted-copy">next</span> ${esc(b.next)}</div>` : ''}
    <h4>What you asked, and what happened</h4>
    <div class="asks">${(b.asks || []).map((a) => { const [ic, tone] = askStatus[a.status] || ['•', 'gray']; return `<div class="ask"><span class="ask__ic tag tag--${tone}">${ic}</span><div><div class="ask__q">#${a.turn} ${esc(a.ask)}</div>${a.goal && a.goal !== a.ask ? `<div class="ask__g">goal: ${esc(a.goal)}</div>` : ''}${a.result ? `<div class="ask__r">${esc(a.result)}</div>` : ''}</div></div>`; }).join('') || '<p class="muted-copy">No asks yet.</p>'}</div>
    ${(b.failing || []).length ? `<h4>What went wrong, and why</h4><div class="asks">${b.failing.map((f) => `<div class="ask"><span class="ask__ic tag tag--${f.state === 'fixed' ? 'green' : f.state === 'worked around' ? 'amber' : 'red'}">${f.state === 'fixed' ? '↺' : f.state === 'worked around' ? '~' : '✕'}</span><div><div class="ask__q">${esc(f.what)}</div><div class="ask__r">why: ${esc(f.why)} · <b>${esc(f.state)}</b></div></div></div>`).join('')}</div>` : ''}
    ${team.length ? `<h4>Agents (${team.length}) <a class="tool" style="text-decoration:none;display:inline-flex;margin-left:8px" href="#/s/${s.id}/team">watch them live →</a></h4><div class="lanes">${team.slice().sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1)).map((a) => {
      const note = (b.agents || []).find((x) => x.name && (a.name || '').toLowerCase().includes(x.name.toLowerCase().slice(0, 12)));
      return `<a class="lane lane--${a.status}" href="#/s/${s.id}/a/${a.id}"><i class="dot dot--${a.status === 'running' ? 'running' : 'idle'}" style="${a.status === 'done' ? 'background:#7fc278' : ''}"></i><div style="min-width:0"><div class="lane__t">${esc(a.name)}</div><div class="lane__s">${a.status === 'running' && a.current ? `now: ${esc(clip(`${a.current.tool} · ${a.current.label}`, 70))}` : a.status === 'done' ? `✓ ${esc(clip(note?.note || a.handback || 'handed back', 110))}` : esc(a.status)}</div></div>${a.stuck ? `<span class="tag tag--red">✕ ${a.stuck}</span>` : ''}<span class="tag">${fmt$(a.cost)}</span></a>`;
    }).join('')}</div>` : ''}
    <div class="goalv__foot"><span class="muted-copy">Brief written ${ago(rec.t)} ago by a small model from the transcript${rec.stale ? ' · <b>new activity since</b>' : ''}</span><button class="tool" id="briefRefresh">Refresh brief</button><a class="tool" style="text-decoration:none;display:inline-flex" href="#/s/${s.id}/steps">All steps →</a></div>
  </div>`;
}

// ---- right panel on the board
function boardPanel() {
  const log = (state.alerts || []).slice(0, 12).map((a) => `<button class="qrow" data-go="${a.url}"><i class="dot dot--${a.kind === 'done' ? 'idle' : a.kind === 'failed' ? 'stalled' : 'waiting'}" style="${a.kind === 'done' ? 'background:#7fc278' : ''}"></i><span style="min-width:0"><div class="qrow__t">${esc(a.title)} · ${esc(a.project || '')}</div><div class="qrow__s">${esc(a.text || '')}</div></span><span class="muted-copy">${ago(a.t)}</span></button>`).join('');
  const hooksOk = state.alertCfg?.hooks?.installed;
  return card('Alerts', `<button class="tool" id="alertsOpen">Settings</button>`, `${hooksOk === false ? '<div class="risk">Claude Code hooks are off, so approval prompts may be missed. Turn them on in Settings.</div>' : ''}<div class="queue">${log || '<p class="muted-copy">When an agent needs you or finishes, it shows up here and as a desktop notification.</p>'}</div>`)
    + crossCard();
}

// ---- toasts + alert log
function onAttention(msg) {
  state.alerts = [msg, ...(state.alerts || [])].slice(0, 50);
  const el = document.createElement('div');
  el.className = `ntoast ntoast--${msg.kind}`;
  el.innerHTML = `<div class="ntoast__h"><b>${esc(msg.title)}</b><span>${esc(msg.project || '')}${msg.sessionTitle ? ' · ' + esc(clip(msg.sessionTitle, 34)) : ''}</span></div><div class="ntoast__t">${esc(clip(msg.text || '', 220))}</div><div class="ntoast__a"><button class="tool" data-go="${msg.url}">Open</button><button class="tool" data-x>Dismiss</button></div>`;
  el.addEventListener('click', (ev) => {
    const go = ev.target.closest('[data-go]');
    if (go) location.hash = go.dataset.go;
    if (go || ev.target.closest('[data-x]')) el.remove();
  });
  $('#toasts').prepend(el);
  if (!['permission', 'needs_you', 'mission'].includes(msg.kind)) setTimeout(() => el.remove(), 12000);
  while ($('#toasts').children.length > 5) $('#toasts').lastChild.remove();
  if (state.view === 'board') renderPanel();
}

async function openAlerts() {
  const c = (state.alertCfg = await api('/api/attention/settings'));
  const h = c.hooks;
  $('#alertsBody').innerHTML = `<div class="eyebrow">Alerts</div>
    <p class="muted-copy">You get a desktop notification and a toast when an agent <b>needs you</b> (a question, a plan to approve, a permission prompt), <b>finishes</b> (review it) or <b>fails</b>.</p>
    <label class="chk"><input type="checkbox" id="desk" ${c.desktop ? 'checked' : ''}/> macOS notifications</label>
    <div class="pcard" style="margin-top:10px"><b>Claude Code hooks</b> ${h.installed ? '<span class="tag tag--green">on</span>' : '<span class="tag tag--red">off</span>'}
      <p class="muted-copy">They tell Agent Player the moment any session (VS Code, terminal or headless) asks for permission, waits for you or stops. Each is one 1-second <code>curl</code> to this app that always exits 0, in <code>${esc(h.file)}</code>.</p>
      ${h.installed ? '<button class="tool" id="hooksOff" type="button">Remove hooks</button>' : '<button class="btn-pop" id="hooksOn" type="button">Install hooks</button>'}</div>
    <p class="muted-copy">Briefs written this run: ${fmt$(c.briefSpend || 0)}</p>
    <div class="modal__actions"><button class="tool" id="testNote" type="button">Send a test</button><button value="close" class="btn-pop">Done</button></div>`;
  $('#desk').addEventListener('change', async (e) => { state.alertCfg = await api('/api/attention/settings', { method: 'PUT', body: JSON.stringify({ desktop: e.target.checked }) }); });
  $('#hooksOn')?.addEventListener('click', async () => { await api('/api/hooks/install', { method: 'POST' }); openAlerts(); });
  $('#hooksOff')?.addEventListener('click', async () => { if (confirm('Remove the Agent Player hooks from your Claude Code settings?')) { await api('/api/hooks/uninstall', { method: 'POST' }); openAlerts(); } });
  $('#testNote').addEventListener('click', () => api('/api/attention/test', { method: 'POST' }));
  if (!$('#alerts').open) $('#alerts').showModal();
}
$('#alertsBtn').addEventListener('click', openAlerts);
$('#bellBtn').addEventListener('click', () => { location.hash = '#/'; });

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
    const open = q || state.open.has(p.path) || p.sessions.some((s) => s.id === state.sid) || state.repo === p.path;
    const rows = list.slice(0, 40).map((s) => {
      const f = s.ctx / s.ctxWindow;
      return `<button class="srow ${s.id === state.sid ? 'is-active' : ''}" data-sid="${s.id}"><i class="dot dot--${s.status}"></i>
        <span class="srow__title" title="${esc(s.title)}">${s.owner?.mission || missionOfSession(s.id) ? '🏁 ' : s.headless ? '↗ ' : ''}${esc(s.title)}</span>
        <span class="srow__meta"><span class="mini" title="context ${Math.round(f * 100)}%"><i style="width:${Math.min(100, f * 100)}%;background:${f > 0.75 ? '#e5534b' : f > 0.4 ? '#efb041' : '#7fc278'}"></i></span>${ago(s.updatedAt)}</span></button>`;
    }).join('');
    return `<div class="mod ${open ? 'is-open' : ''}"><button class="mod__head" data-toggle="${esc(p.path)}">
        <svg class="mod__chev" width="10" height="10" viewBox="0 0 10 10"><path d="M3 1.5L7 5 3 8.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        ${p.live ? '<i class="dot dot--running"></i>' : ''}<span>${esc(p.name)}</span><span class="count">${p.sessions.length}</span></button>
      <div class="mod__body"><div class="mod__inner"><a class="srow srow--map ${state.view === 'repo' && state.repo === p.path ? 'is-active' : ''}" href="${repoHash(p.path)}"><span class="srow__title">▦ Repo map: endpoints · tree · data paths</span></a>${rows}</div></div></div>`;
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
    : view === 'xrepo'
      ? tag('#f3b47f', 'edited (taller = more edits)') + tag('#a9c5e8', 'read only') + tag('#b3d79f', 'commands ran there') + '<span class="tag tag--amber">arc = reached into another repo</span>'
    : view === 'repo'
      ? ['cache-first', 'db-every-time', 'db-write', 'external', 'disk-every-time', 'compute'].map((k) => tag(STRAT[k].css, STRAT[k].label)).join('') + '<span class="tag tag--gray">tall = writes</span><span class="tag tag--red">tinted = risks</span>'
    : view === 'team'
      ? tag('#f3b47f', 'lead') + tag('#a9c5e8', 'working') + tag('#b3d79f', 'done') + tag('#e3d7c8', 'stopped') + '<span class="tag tag--gray">● packet = a real message</span><span class="tag tag--gray">taller = more tool calls</span>'
      : view === 'session'
      ? ['prompt', 'read', 'edit', 'run', 'agent'].map((k) => tag(KIND[k].css, KIND[k].label)).join('') + '<span class="tag tag--amber">↺ failed, then fixed</span><span class="tag tag--red">✕ still failing</span><span class="tag tag--gray">taller = more tool calls</span>'
      : tag('#b3d79f', 'verified') + tag('#a9c5e8', 'working') + tag('#cbbae6', 'checking') + tag('#e9a99e', 'blocked') + tag('#e3d7c8', 'ahead') + '<span class="tag tag--red">● = failed attempt</span>';
}

// ---------------------------------------------------------------- panel
function renderPanel() {
  const el = $('#panel');
  if (state.view === 'board') el.innerHTML = boardPanel();
  else if (state.view === 'floor') el.innerHTML = floorPanel();
  else if (state.view === 'mission') el.innerHTML = missionPanel();
  else if (state.view === 'repo') { el.innerHTML = repoPanel(); bindRepoPanel(); }
  else if (state.tab === 'team') el.innerHTML = teamPanel();
  else if (state.tab === 'xrepo') {
    el.innerHTML = xrepoPanel();
    $('#xClose')?.addEventListener('click', () => selectXFile(state.xsel));
    $('#xExplain')?.addEventListener('click', () => {
      const f = state.xlayout.file.get(state.xsel);
      send({ prompt: `You changed ${f.f.path} (in ${f.r.root}, outside this session's own folder). In at most 8 short lines: why you changed it, what exactly changed, what could break in that repo, and whether it needs a commit or a follow-up there. Do not change any files.`, mode: 'discuss', fork: true });
    });
  }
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
    + crossCard()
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
  if (ev.target.closest('#alertsOpen')) { openAlerts(); return; }
  const go = ev.target.closest('[data-go]');
  if (go) { location.hash = go.dataset.go; return; }
  const xfb = ev.target.closest('[data-xf]');
  if (xfb) { selectXFile(xfb.dataset.xf); return; }
  const epb = ev.target.closest('[data-ep]');
  if (epb) { selectEndpoint(epb.dataset.ep, true, true); return; }
  const pk = ev.target.closest('[data-peek]');
  if (pk && pk.dataset.peek) { peek(pk.dataset.peek); return; }
  const sb = ev.target.closest('[data-strat]');
  if (sb) { state.epStrat = state.epStrat === sb.dataset.strat ? null : sb.dataset.strat; state.selEp = null; drawRepo(false); renderPanel(); return; }
  const dir = ev.target.closest('[data-dir]');
  if (dir) { const t = state.treeOpen; t.has(dir.dataset.dir) ? t.delete(dir.dataset.dir) : t.add(dir.dataset.dir); renderPanel(); return; }
  const file = ev.target.closest('[data-file]');
  if (file) {
    const e = state.rmap?.map.endpoints.find((x) => (x.handler || '').startsWith(file.dataset.file + ':'));
    if (e) { state.epFilter = file.dataset.file; selectEndpoint(e.id); } else peek(file.dataset.file + ':1');
    return;
  }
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
  const project = (state.view === 'floor' || state.view === 'repo') && state.project ? projectsSorted().find((p) => p.path === state.project) : null;
  const ep = state.view === 'repo' ? state.rmap?.map.endpoints.find((e) => e.id === state.selEp) : null;
  const cwd = s?.cwd || project?.path || null;
  const canFork = s && s.status !== 'idle';
  if (state.mode === 'mission' && !cwd) state.mode = 'discuss';
  const isMission = state.mode === 'mission';
  if (state.sub) {
    el.innerHTML = `<div class="dock__hint"><span>Subagents take instructions from their lead. <a href="#/s/${state.sid}/team">Talk to the lead →</a></span></div>`;
    return;
  }
  const target = isMission ? `New mission in <b>${esc((cwd || '').split('/').pop())}</b>: describe the goal; Agent Player plans milestones, then runs each in a fresh session until every check passes.`
    : s ? (state.tab === 'team' ? `Message the lead of “${esc(s.title)}” — it can relay to its agents` : `Message “${esc(s.title)}”`)
    : ep ? `New session in <b>${esc(project?.name || '')}</b> about <span class="tag tag--${METHOD_TONE[ep.method] || 'gray'}">${esc(ep.method)} ${esc(clip(ep.path, 40))}</span> — its handler and path are sent along`
    : project ? `New session in <b>${esc(project.name)}</b>${state.view === 'floor' ? ` · <a href="${repoHash(project.path)}">Open repo map →</a>` : ''}` : 'Pick a project on the floor (or in the list) to start a session or a mission';
  const runs = [...state.runs.values()].filter((r) => !r.tag && (s ? r.sessionId === s.id || r.parentId === s.id : project ? r.cwd === project.path : false)).slice(-1);
  el.innerHTML = `
    <div class="dock__hint"><span>${target}</span>${s && !isMission ? `<label title="Your editor keeps the original session; the reply lands in a fork."><input type="checkbox" id="fork" ${canFork ? 'checked' : ''}/> fork</label>` : ''}</div>
    <div class="dock__row">
      <div class="seg" id="seg">
        <button data-mode="discuss" class="${state.mode === 'discuss' ? 'is-on' : ''}" title="Plan mode: read-only">Discuss</button>
        <button data-mode="build" class="${state.mode === 'build' ? 'is-on' : ''}" title="Accepts file edits">Build</button>
        <button data-mode="mission" class="${isMission ? 'is-on' : ''}" ${cwd ? '' : 'disabled'} title="Goal → milestones → verified, one fresh session each">Mission</button>
      </div>
      <textarea id="cmd" rows="1" placeholder="${isMission ? 'Goal, e.g. “Add CSV export to the reports page, with tests”' : s ? 'Ask, steer, or give the next task…' : ep ? 'e.g. “Cache this in Redis for 5 minutes and clear it on writes”' : 'Describe what to discuss or build…'}" ${cwd ? '' : 'disabled'}></textarea>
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
        const m = await api('/api/missions', { method: 'POST', body: JSON.stringify({ goal: epContext(ep) + text, cwd, mode: 'auto', budget: +($('#mBudget').value || 0), done: ($('#mDone').value || '').split('\n').map((x) => x.trim()).filter(Boolean) }) });
        state.missions.set(m.id, m);
        location.hash = '#/m/' + m.id;
      } catch (e) { toast(e.message); }
      return;
    }
    send({ prompt: epContext(ep) + text, mode: state.mode, fork: $('#fork')?.checked ?? false });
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
  if (state.view === 'repo' && state.rmap?.trace?.runId === msg.runId) repoLive();
}
const repoLive = throttle(() => {
  if (state.view !== 'repo') return;
  const b = bots.get('req');
  if (b && !state.selEp) { b.setMood('work'); b.nudge(); }
  renderPanel();
}, 700);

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
setInterval(() => { renderRail(); if (state.view === 'floor') renderPanel(); if (state.view === 'board') renderBoard(); }, 30_000);

window.__ap = { stage, state, bots, focusMove, selectAgent };
boot();
