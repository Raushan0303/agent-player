// Agent Player UI. Two views over one iso stage:
//   Floor   — every project is a slab, every session a block (height = tokens spent,
//             colour = state). Live sessions carry a bot that hops on each new step.
//   Session — the session's steps as a climbing staircase of tiles. The bot hops
//             tile to tile as the agent works; failed steps are red, prompts are
//             yellow checkpoints. Click any tile to inspect it.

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

const state = {
  sessions: new Map(),
  goals: {},
  runs: new Map(),
  view: 'floor',
  sid: null,
  detail: null,
  focus: null, // step index the camera centres on (null = follow live)
  selected: null,
  project: null,
  open: new Set(),
  query: '',
  mode: 'discuss',
  progress: null,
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
const dur = (ms) => (ms == null ? '' : ms < 1000 ? ms + 'ms' : ms < 60000 ? (ms / 1000).toFixed(1) + 's' : Math.round(ms / 60000) + 'm');
const throttle = (fn, ms) => {
  let t = 0, timer = null;
  return (...a) => {
    const now = Date.now(), run = () => { t = Date.now(); timer = null; fn(...a); };
    if (now - t >= ms) run(); else if (!timer) timer = setTimeout(run, ms - (now - t));
  };
};
const wrapWords = (s, n, lines = 2) => {
  const out = [];
  let cur = '';
  for (const w of String(s).split(/\s+/)) {
    if (!w) continue;
    if ((cur + ' ' + w).trim().length <= n) cur = (cur + ' ' + w).trim();
    else { if (cur) out.push(cur); cur = w.length > n ? w.slice(0, n - 1) + '…' : w; }
    if (out.length === lines) break;
  }
  if (out.length < lines && cur) out.push(cur);
  if (out.length === lines && out.join(' ').length < String(s).length) out[lines - 1] = out[lines - 1].slice(0, n - 1).replace(/\s*$/, '') + '…';
  return out.slice(0, lines);
};

// ---------------------------------------------------------------- stage + bots
const stage = new Stage($('#stage'), { onPick: (id) => pick(id), onHover: (id) => hover(id) });
stage.onWheel = () => { $('#followBtn').hidden = false; };
const bots = new Map(); // floor: session id → Bot; session view: 'main' → Bot

function clearBots() { for (const b of bots.values()) b.destroy(); bots.clear(); }

// ---------------------------------------------------------------- router
function route() {
  const m = location.hash.match(/^#\/s\/([\w-]+)/);
  const next = m ? 'session' : 'floor';
  const sid = m ? m[1] : null;
  if (next !== state.view || sid !== state.sid) {
    clearBots();
    stage.setScene({}, { animate: false });
    stage.userCam = false;
    $('#followBtn').hidden = true;
    state.view = next; state.sid = sid; state.detail = null; state.focus = null; state.selected = null;
    if (next === 'session') loadSession(true);
    else { drawFloor(true); renderPanel(); }
  }
  renderCrumbs(); renderRail(); renderDock();
  $('#timeline').hidden = state.view !== 'session';
}
window.addEventListener('hashchange', route);

function renderCrumbs() {
  const s = state.sessions.get(state.sid);
  $('#crumbs').innerHTML = state.view === 'floor'
    ? `<b>Floor</b>`
    : `<a href="#/">Floor</a><span>/</span><span>${esc(s?.projectName || '')}</span><span>/</span><b>${esc(s?.title || state.sid)}</b>`;
}

// ---------------------------------------------------------------- data in
async function boot() {
  const d = await api('/api/sessions');
  for (const s of d.items) state.sessions.set(s.id, s);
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
    if (msg.type === 'sessions') onSessions(msg.items, msg.full);
    else if (msg.type === 'run') onRun(msg);
    else if (msg.type === 'progress') onProgress(msg);
    else if (msg.type === 'goal') { state.goals[msg.sessionId] = msg.goal; if (msg.sessionId === state.sid) renderPanel(); }
  };
  es.onerror = () => { $('#scan').textContent = 'reconnecting…'; };
  es.onopen = () => { if (!state.progress || state.progress.done >= state.progress.total) $('#scan').textContent = ''; };
}

function onProgress({ done, total }) {
  state.progress = { done, total };
  $('#scan').textContent = done < total ? `reading history ${Math.round((done / total) * 100)}%` : '';
}

const redrawFloor = throttle(() => drawFloor(false), 400);
const rerender = throttle(() => { renderRail(); renderKpis(); if (state.view === 'floor') renderPanel(); renderCrumbs(); }, 500);

function onSessions(items, full) {
  for (const s of items) {
    const prev = state.sessions.get(s.id);
    state.sessions.set(s.id, s);
    if (state.view === 'floor' && prev && s.steps > prev.steps) {
      const b = bots.get(s.id);
      if (b) { b.bounce(); if (s.lastStep?.ok === false) b.error(); else b.setMood(moodOf(s)); }
    }
    if (state.view === 'session' && s.id === state.sid && (!prev || s.steps !== prev.steps || s.status !== prev.status)) loadSession(false);
  }
  if (state.view === 'floor') redrawFloor();
  rerender();
}

// ---------------------------------------------------------------- floor view
const moodOf = (s) => (s.status === 'running' ? 'work' : s.status === 'waiting' ? 'wait' : s.status === 'stalled' ? 'error' : 'idle');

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
  const scene = {};
  const week = Date.now() - 7 * 864e5;
  // shelf-pack slabs along +y (screen up-right); wrap to a new shelf along +x
  let shelfX = 0, cursorY = 0, shelfDepth = 0;
  projects.forEach((p) => {
    const shown = p.sessions.filter((s) => s.status !== 'idle' || (s.updatedAt || 0) > week).slice(0, ROWS_IN * PER_ROW);
    if (!shown.length) shown.push(p.sessions[0]);
    const cols = Math.min(PER_ROW, shown.length), rows = Math.ceil(shown.length / PER_ROW);
    const wy = cols * 7 + 1, dx = rows * 6.4 + 1.6;
    if (cursorY > 0 && cursorY + wy > SHELF_W) { shelfX += shelfDepth + 7; cursorY = 0; shelfDepth = 0; }
    const x0 = shelfX, x1 = shelfX + dx, y0 = cursorY, y1 = cursorY + wy;
    cursorY += wy + 4;
    shelfDepth = Math.max(shelfDepth, dx);
    const more = p.sessions.length - shown.length;
    scene['p:' + p.path] = {
      type: 'slab', x0, x1, y0, y1, label: p.name, active: p.live > 0 || state.project === p.path,
      dot: p.live ? '#7fc278' : null, more: more > 0 ? `+${more} older` : null, pick: true,
    };
    shown.forEach((s, j) => {
      const r = Math.floor(j / PER_ROW), c = j % PER_ROW;
      const st = STATUS[s.status] || STATUS.idle;
      const old = s.status === 'idle' && Date.now() - (s.updatedAt || 0) > 2 * 864e5;
      const live = s.status !== 'idle';
      const tags = [];
      if (live || state.hover === 's:' + s.id) {
        tags.push({ meter: s.ctx / s.ctxWindow, text: 'ctx' });
        tags.push({ text: s.status === 'running' && s.lastStep ? `${s.lastStep.tool} · ${s.lastStep.label}`.slice(0, 26) : st.text, tone: st.tone, dot: st.dot });
      }
      scene['s:' + s.id] = {
        type: 'box', x: x0 + 3.9 + r * 6.4, y: y0 + 4 + c * 7, s: 4.4, h: Math.round(24 + Math.min(62, 9 * Math.log2(1 + s.total / 1e6))),
        color: old ? 'slab' : st.color, glyph: 'session', label: wrapWords(s.title, 9, 2), fs: 11, pick: true,
        heat: s.status === 'running' ? 0.9 : 0, dim: old ? 0.4 : 0, tags,
      };
    });
  });
  stage.setScene(scene, { animate: true });
  syncFloorBots();
  if (first || !stage.userCam) setTimeout(() => stage.fit(stage.boundsOf(), { pad: 30, dur: first ? 0 : 820 }), first ? 60 : 0);
  $('#empty').hidden = projects.length > 0;
  $('#empty').textContent = state.sessions.size ? '' : 'Reading ~/.claude/projects …';
  renderLegend('floor');
}

function syncFloorBots() {
  const want = new Set();
  for (const s of state.sessions.values()) {
    if (s.status === 'idle' || !stage.ents.has('s:' + s.id)) continue;
    want.add(s.id);
    if (!bots.has(s.id)) {
      const b = new Bot(stage, { scale: 0.85 });
      const anchor = () => stage.topOf('s:' + s.id);
      b.anchor = anchor;
      setTimeout(() => { const p = anchor(); if (p) { b.place(p); b.setMood(moodOf(s)); } }, 900);
      bots.set(s.id, b);
    } else bots.get(s.id).setMood(moodOf(s));
  }
  for (const [id, b] of bots) if (!want.has(id)) { b.destroy(); bots.delete(id); }
}
// keep floor bots glued to their (possibly tweening) blocks
stage.tickers.add(() => {
  if (state.view !== 'floor') return;
  for (const b of bots.values()) if (!b.hop && !b.queue.length && b.anchor) { const p = b.anchor(); if (p && b.pos) b.pos = p; }
});

// ---------------------------------------------------------------- session view
const SEG = 8, DX = 2.7, RISE = 8;
function stepPos(i) {
  const seg = Math.floor(i / SEG), k = i % SEG;
  const y = DX * (Math.ceil(seg / 2) * SEG + (seg % 2 === 0 ? k : 0));
  const x = -DX * (Math.floor(seg / 2) * SEG + (seg % 2 === 1 ? k : 0));
  return { x, y, z: i * RISE };
}

async function loadSession(first) {
  const sid = state.sid;
  const since = !first && state.detail ? state.detail.stepList.length : 0;
  let d;
  try { d = await api(`/api/sessions/${sid}?since=${since}`); } catch { $('#empty').hidden = false; $('#empty').textContent = 'Session not found'; return; }
  if (sid !== state.sid) return;
  const prevN = state.detail ? state.detail.stepList.length : 0;
  if (!first && state.detail) {
    const old = state.detail.stepList;
    // steps already on screen can change (a pending tool gets its result) — refresh the tail
    for (const st of d.stepList) old[st.i] = st;
    d.stepList = old;
  }
  // re-fetch the last few steps so pending → ok/failed transitions show up
  if (!first && prevN) {
    const tail = await api(`/api/sessions/${sid}?since=${Math.max(0, prevN - 6)}`).catch(() => null);
    if (tail) for (const st of tail.stepList) d.stepList[st.i] = st;
  }
  state.detail = d;
  state.goals[sid] = d.goal || state.goals[sid];
  drawSession(first, prevN);
  renderPanel();
  renderTimeline();
  renderCrumbs();
  renderDock();
}

function tileSpec(st, i, n) {
  const k = KIND[st.kind] || KIND.other;
  const pos = stepPos(i);
  const isPrompt = st.kind === 'prompt';
  const tags = [];
  const show = state.selected === i || state.hover === 't:' + i || (isPrompt && !st.command) || i === n - 1;
  if (show) {
    const text = (isPrompt ? '“' + st.label + '”' : (st.tool ? st.tool + ' · ' : '') + st.label).slice(0, isPrompt ? 40 : 34);
    tags.push({ text, tone: st.ok === false ? 'red' : isPrompt ? 'amber' : state.selected === i ? 'green' : 'paper' });
  }
  return {
    type: 'box', ...pos, s: isPrompt ? 3.2 : 2.4, h: isPrompt ? 12 : 9, radius: 6, color: k.color, glyph: st.kind in KIND ? st.kind : 'other',
    dead: st.ok === false ? 1 : 0, heat: st.ok === null && st.tool ? 0.7 : 0, ring: state.selected === i, pick: true, shadow: 0.18, tags,
  };
}

function windowRange(n) {
  const f = state.focus ?? n - 1;
  return [Math.max(0, f - 36), Math.min(n, f + 14)];
}

function drawSession(first, prevN) {
  const d = state.detail;
  if (!d) return;
  const steps = d.stepList, n = steps.length;
  const [a, b] = windowRange(n);
  const scene = {};
  for (let i = a; i < b; i++) scene['t:' + i] = tileSpec(steps[i], i, n);
  stage.setScene(scene, { animate: !first || true });
  $('#empty').hidden = n > 0;
  $('#empty').textContent = 'No steps yet';
  renderLegend('session');

  let bot = bots.get('main');
  const topOf = (i) => () => stage.topOf('t:' + i);
  if (!bot) {
    bot = new Bot(stage);
    bots.set('main', bot);
    const at = state.focus ?? n - 1;
    setTimeout(() => { const p = stage.topOf('t:' + at); if (p) bot.place(p); bot.at = at; bot.setMood(moodOf(d)); }, T_ENTER_SETTLE);
    setTimeout(() => focusCam(at, first ? 0 : 820), first ? 40 : 0);
    return;
  }
  if (state.focus == null && n > prevN) {
    // hop through every new step in order
    for (let i = Math.max(prevN, (bot.at ?? -1) + 1); i < n; i++) {
      const st = steps[i];
      bot.hopTo(topOf(i), {
        onLand: () => {
          bot.at = i;
          const p = stage.topOf('t:' + i);
          if (st.ok === false) { bot.error(); if (p) stage.burst(p[0], p[1], 'fail'); }
          else bot.setMood(i === n - 1 ? moodOf(d) : 'work');
          if (!stage.userCam) focusCam(i);
        },
      });
    }
  } else if (state.focus == null) bot.setMood(moodOf(d));
}
const T_ENTER_SETTLE = 900;

function focusCam(i, dur = 820) {
  const p = stage.topOf('t:' + i);
  const pos = p || P(stepPos(i).x, stepPos(i).y, stepPos(i).z);
  const w = 820, h = 560;
  stage.flyTo({ x: pos[0] - w * 0.5, y: pos[1] - h * 0.3, w, h }, dur); // history sits below the bot
}

function focusStep(i) {
  const n = state.detail.stepList.length;
  state.focus = i >= n - 1 ? null : i;
  stage.userCam = state.focus != null;
  $('#followBtn').hidden = state.focus == null;
  drawSession(false, n);
  const bot = bots.get('main');
  if (bot) bot.hopTo(() => stage.topOf('t:' + i), { onLand: () => { bot.at = i; } });
  setTimeout(() => focusCam(i), 30);
  renderTimeline();
}

// ---------------------------------------------------------------- picking
function pick(id) {
  if (id.startsWith('s:')) location.hash = '#/s/' + id.slice(2);
  else if (id.startsWith('p:')) { state.project = id.slice(2); state.open.add(state.project); renderDock(); renderRail(); drawFloor(false); setTimeout(() => $('#cmd')?.focus(), 50); }
  else if (id.startsWith('t:')) selectStep(+id.slice(2));
}

function hover(id) {
  const prev = state.hover;
  state.hover = id;
  if (state.view === 'floor' && (id?.startsWith('s:') || prev?.startsWith('s:'))) redrawFloor();
  if (state.view === 'session' && (id?.startsWith('t:') || prev?.startsWith('t:'))) drawSession(false, state.detail?.stepList.length || 0);
}

async function selectStep(i) {
  state.selected = i;
  drawSession(false, state.detail.stepList.length);
  renderPanel();
  try {
    const full = await api(`/api/sessions/${state.sid}/steps/${i}`);
    if (state.selected === i) { state.stepFull = full; renderPanel(); }
  } catch { /* keep the trimmed version */ }
}

// ---------------------------------------------------------------- timeline
function renderTimeline() {
  const d = state.detail, el = $('#timeline');
  if (!d || state.view !== 'session') return;
  const steps = d.stepList, n = steps.length;
  const W = 1000, bw = W / Math.max(n, 1);
  let rects = '';
  for (const st of steps) {
    const k = KIND[st.kind] || KIND.other;
    const fail = st.ok === false;
    const h = st.kind === 'prompt' ? 26 : fail ? 22 : 14;
    rects += `<rect x="${(st.i * bw).toFixed(2)}" y="${26 - h}" width="${Math.max(bw - (bw > 3 ? 1 : 0), 0.6).toFixed(2)}" height="${h}" fill="${fail ? '#e5534b' : k.css}"/>`;
  }
  const [a, b] = windowRange(n);
  const errs = steps.filter((s) => s.ok === false).length;
  el.innerHTML = `
    <div class="timeline__head"><span class="eyebrow">Steps</span>
      <span class="timeline__count">${n} steps · ${d.prompts} prompts · <span style="color:${errs ? '#c0392b' : 'inherit'}">${errs} failed</span></span></div>
    <div class="timeline__track" id="track">
      <svg viewBox="0 0 ${W} 26" preserveAspectRatio="none">${rects}</svg>
      <div class="timeline__win" style="left:${(a / Math.max(n, 1)) * 100}%;width:${Math.max(1.5, ((b - a) / Math.max(n, 1)) * 100)}%"></div>
    </div>`;
  $('#track').onclick = (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    const i = Math.min(n - 1, Math.max(0, Math.floor(((ev.clientX - r.left) / r.width) * n)));
    focusStep(i);
  };
}

// ---------------------------------------------------------------- rail
function renderKpis() {
  const all = [...state.sessions.values()];
  const live = all.filter((s) => s.status === 'running').length;
  const wait = all.filter((s) => s.status === 'waiting').length;
  const day = Date.now() - 864e5;
  const active = all.filter((s) => (s.updatedAt || 0) > day);
  const cost = active.reduce((a, s) => a + s.cost, 0);
  const ctx = active.reduce((a, s) => a + s.ctx, 0);
  const chips = [
    ['working', live, 'dot--running'], ['needs you', wait, 'dot--waiting'],
    ['spend · 24h sessions', fmt$(cost), ''], ['live context', fmtK(ctx), ''],
  ];
  const el = $('#kpis');
  const prev = el.dataset.v;
  const v = JSON.stringify(chips);
  if (prev === v) return;
  el.dataset.v = v;
  el.innerHTML = chips.map(([l, val, dot], i) => `<div class="chip ${prev && JSON.parse(prev)[i]?.[1] !== val ? 'is-changed' : ''}"><span class="chip__label">${dot ? `<i class="dot ${dot}"></i>` : ''}${l}</span><span class="chip__value">${val}</span></div>`).join('');
}

function renderRail() {
  renderKpis();
  const q = state.query.toLowerCase();
  const projects = projectsSorted();
  const html = projects.map((p) => {
    const list = q ? p.sessions.filter((s) => (s.title + ' ' + p.name).toLowerCase().includes(q)) : p.sessions;
    if (!list.length) return '';
    const open = q || state.open.has(p.path) || p.sessions.some((s) => s.id === state.sid);
    const rows = list.slice(0, 40).map((s) => `
      <button class="srow ${s.id === state.sid ? 'is-active' : ''}" data-sid="${s.id}">
        <i class="dot dot--${s.status}"></i>
        <span class="srow__title" title="${esc(s.title)}">${esc(s.title)}</span>
        <span class="srow__meta"><span class="mini" title="context ${Math.round((s.ctx / s.ctxWindow) * 100)}%"><i style="width:${Math.min(100, (s.ctx / s.ctxWindow) * 100)}%;background:${s.ctx / s.ctxWindow > 0.75 ? '#e5534b' : s.ctx / s.ctxWindow > 0.4 ? '#efb041' : '#7fc278'}"></i></span>${ago(s.updatedAt)}</span>
      </button>`).join('');
    return `<div class="mod ${open ? 'is-open' : ''}" data-p="${esc(p.path)}">
      <button class="mod__head" data-toggle="${esc(p.path)}">
        <svg class="mod__chev" width="10" height="10" viewBox="0 0 10 10"><path d="M3 1.5L7 5 3 8.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        ${p.live ? '<i class="dot dot--running"></i>' : ''}<span>${esc(p.name)}</span><span class="count">${p.sessions.length}</span>
      </button>
      <div class="mod__body"><div class="mod__inner">${rows}</div></div>
    </div>`;
  }).join('');
  $('#rail').innerHTML = html || `<p class="muted-copy">No sessions found.</p>`;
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

// ---------------------------------------------------------------- legend
function renderLegend(view) {
  const el = $('#legend');
  if (view === 'floor') {
    el.innerHTML = Object.entries(STATUS).map(([k, v]) => `<span class="tag"><i style="background:${v.dot}"></i>${v.text}</span>`).join('') + `<span class="tag tag--gray">height = tokens spent</span>`;
  } else {
    el.innerHTML = ['prompt', 'read', 'edit', 'run', 'agent', 'say'].map((k) => `<span class="tag"><i style="background:${KIND[k].css}"></i>${KIND[k].label}</span>`).join('') + `<span class="tag tag--red"><i style="background:#e5534b"></i>failed</span>`;
  }
}

// ---------------------------------------------------------------- panel
function tipsHtml(tips) {
  if (!tips?.length) return `<p class="muted-copy">Nothing to fix. 👌</p>`;
  return `<div class="tips">${tips.map((t) => `
    <div class="tip tip--${t.level}"><div class="tip__head"><span>${esc(t.title)}</span><span class="tag tag--${t.level === 'bad' ? 'red' : t.level === 'warn' ? 'amber' : 'green'}">${esc(t.metric)}</span></div>
    <div class="tip__act">${esc(t.action)}</div></div>`).join('')}</div>`;
}

function renderPanel() {
  const el = $('#panel');
  if (state.view === 'floor') { el.innerHTML = floorPanel(); return; }
  const d = state.detail;
  if (!d) { el.innerHTML = ''; return; }
  el.innerHTML = [stepCard(d), headCard(d), goalCard(d), contextCard(d), tokenCard(d), `<div class="card pcard"><div class="pcard__head"><span class="eyebrow">Coach</span><span class="tag tag--gray">${d.coach.length}</span></div>${tipsHtml(d.coach)}</div>`, toolsCard(d), filesCard(d)].join('');
  bindPanel();
}

function floorPanel() {
  const all = [...state.sessions.values()];
  const needs = all.filter((s) => s.status === 'waiting').sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  const working = all.filter((s) => s.status === 'running' || s.status === 'stalled');
  const row = (s, sub) => `<button class="qrow" data-go="${s.id}"><i class="dot dot--${s.status}"></i><span style="min-width:0"><div class="qrow__t">${esc(s.title)}</div><div class="qrow__s">${esc(s.projectName)} · ${sub}</div></span><span class="tag ${s.ctx / s.ctxWindow > 0.4 ? 'tag--amber' : ''}">${fmtK(s.ctx)}</span></button>`;
  const cacheLeft = (s) => Math.max(0, 60 - Math.round((Date.now() - s.updatedAt) / 60000));
  const heavy = all.filter((s) => (s.updatedAt || 0) > Date.now() - 7 * 864e5).sort((a, b) => b.cost - a.cost).slice(0, 5);
  return `
    <div class="card pcard"><div class="pcard__head"><span class="eyebrow">Needs you</span><span class="tag tag--amber">${needs.length}</span></div>
      <div class="queue">${needs.map((s) => row(s, `cache ${cacheLeft(s)}m left`)).join('') || '<p class="muted-copy">No one is waiting on you.</p>'}</div></div>
    <div class="card pcard"><div class="pcard__head"><span class="eyebrow">Working</span><span class="tag tag--green">${working.length}</span></div>
      <div class="queue">${working.map((s) => row(s, s.lastStep ? `${s.lastStep.tool} · ${esc(s.lastStep.label)}` : 'thinking')).join('') || '<p class="muted-copy">No agent is running.</p>'}</div></div>
    <div class="card pcard"><div class="pcard__head"><span class="eyebrow">Top spend · 7d</span></div>
      <div class="bars">${heavy.map((s) => `<div class="bar" title="${esc(s.title)}"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.projectName)}</span><div><i style="width:${(s.cost / (heavy[0]?.cost || 1)) * 100}%;background:#f3b47f"></i></div><b>${fmt$(s.cost)}</b></div>`).join('')}</div></div>`;
}

function headCard(d) {
  const st = STATUS[d.status] || STATUS.idle;
  return `<div class="card pcard">
    <div class="pcard__head"><span class="tag tag--${st.tone === 'gray' ? 'gray' : st.tone}"><i class="dot dot--${d.status}"></i>${st.text}</span><span class="muted-copy">${ago(d.updatedAt)} ago</span></div>
    <div class="ptitle">${esc(d.title)}</div>
    <dl class="kv" style="margin-top:9px"><dt>project</dt><dd>${esc(d.projectName)}</dd><dt>branch</dt><dd>${esc(d.branch || '—')}</dd><dt>model</dt><dd>${esc((d.model || '').replace('claude-', ''))}</dd><dt>where</dt><dd>${esc(d.entrypoint || '—')}</dd>${d.subagents ? `<dt>subagents</dt><dd>${d.subagents}</dd>` : ''}</dl>
  </div>`;
}

function goalCard(d) {
  const g = state.goals[d.id] || { text: '', budget: 0 };
  const pct = g.budget ? Math.min(1, d.cost / g.budget) : 0;
  return `<div class="card pcard goal">
    <div class="pcard__head"><span class="eyebrow">Goal</span>${g.budget ? `<span class="tag ${pct > 0.9 ? 'tag--red' : pct > 0.6 ? 'tag--amber' : 'tag--green'}">${fmt$(d.cost)} / ${fmt$(g.budget)}</span>` : ''}</div>
    <textarea id="goalText" placeholder="What does done look like?">${esc(g.text)}</textarea>
    ${g.budget ? `<div class="meter" style="margin-top:8px"><i style="width:${pct * 100}%;background:${pct > 0.9 ? '#e5534b' : pct > 0.6 ? '#efb041' : '#7fc278'}"></i></div>` : ''}
    <div class="goal__row"><span class="muted-copy">budget $</span><input id="goalBudget" type="number" min="0" step="1" value="${g.budget || ''}" placeholder="none"/><button class="tool" id="goalSave">Save</button></div>
  </div>`;
}

function contextCard(d) {
  const f = d.ctx / d.ctxWindow, col = f > 0.75 ? '#e5534b' : f > 0.4 ? '#efb041' : '#7fc278';
  return `<div class="card pcard">
    <div class="pcard__head"><span class="eyebrow">Context</span><span class="tag">${fmt$(d.turnCost)} / turn</span></div>
    <div class="big">${fmtK(d.ctx)} <small>of ${fmtK(d.ctxWindow)}</small></div>
    <div class="meter" style="margin-top:8px"><i style="width:${Math.max(1, f * 100)}%;background:${col}"></i></div>
    <div class="legend-row"><span>peak <b>${fmtK(d.ctxPeak)}</b></span><span>compactions <b>${d.compactions}</b></span><span>prompts <b>${d.prompts}</b></span></div>
  </div>`;
}

function tokenCard(d) {
  const t = d.tokens, tot = d.total || 1;
  const seg = [['cache read', t.cacheRead, '#a9c5e8'], ['cache write', t.cacheWrite, '#cbbae6'], ['input', t.input, '#f6cd82'], ['output', t.output, '#f3b47f']];
  return `<div class="card pcard">
    <div class="pcard__head"><span class="eyebrow">Spend</span>${d.lines.added ? `<span class="tag tag--green">+${d.lines.added} −${d.lines.removed}</span>` : ''}</div>
    <div class="big">${fmt$(d.cost)} <small>${fmtK(d.total)} tokens</small></div>
    <div class="meter" style="margin-top:8px">${seg.map(([, v, c]) => `<i style="width:${(v / tot) * 100}%;background:${c}"></i>`).join('')}</div>
    <div class="legend-row">${seg.map(([l, v, c]) => `<span><i style="background:${c}"></i>${l} <b>${fmtK(v)}</b></span>`).join('')}</div>
  </div>`;
}

function toolsCard(d) {
  const byKind = {};
  for (const [tool, n] of Object.entries(d.toolCounts)) {
    const k = { Read: 'read', Grep: 'read', Glob: 'read', WebFetch: 'read', WebSearch: 'read', Edit: 'edit', Write: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit', Bash: 'run', Agent: 'agent', Task: 'agent' }[tool] || 'other';
    byKind[k] = (byKind[k] || 0) + n;
  }
  const max = Math.max(1, ...Object.values(byKind));
  const fails = state.detail.stepList.filter((s) => s.ok === false).length;
  return `<div class="card pcard"><div class="pcard__head"><span class="eyebrow">Tools</span>${fails ? `<span class="tag tag--red">${fails} failed</span>` : ''}</div>
    <div class="bars">${['read', 'edit', 'run', 'agent', 'other'].filter((k) => byKind[k]).map((k) => `<div class="bar"><span>${KIND[k].label}</span><div><i style="width:${(byKind[k] / max) * 100}%;background:${KIND[k].css}"></i></div><b>${byKind[k]}</b></div>`).join('')}</div></div>`;
}

function filesCard(d) {
  if (!d.files.length) return '';
  return `<div class="card pcard"><div class="pcard__head"><span class="eyebrow">Files touched</span></div>
    <div class="files">${d.files.map((f) => `<div title="${esc(f.path)}"><span>${esc(f.name)}</span><span>${f.r ? `R×${f.r}` : ''} ${f.e ? `E×${f.e}` : ''}</span></div>`).join('')}</div></div>`;
}

function stepCard(d) {
  const i = state.selected;
  if (i == null || !d.stepList[i]) return '';
  const st = state.stepFull?.i === i ? state.stepFull : d.stepList[i];
  const k = KIND[st.kind] || KIND.other;
  const status = st.ok === false ? '<span class="tag tag--red">failed</span>' : st.ok === null ? '<span class="tag tag--green">running</span>' : '<span class="tag tag--green">ok</span>';
  let body = '';
  if (st.diff) {
    const lines = (s, cls, sign) => esc(s || '').split('\n').map((l) => `<span class="${cls}">${sign} ${l}</span>`).join('');
    body += `<pre class="code">${lines(st.diff.old, 'diff-del', '-')}${lines(st.diff.new, 'diff-add', '+')}</pre>`;
  } else if (st.detail) body += `<pre class="code">${esc(st.detail)}</pre>`;
  if (st.result) body += `<pre class="code ${st.ok === false ? 'err' : ''}">${esc(st.result)}</pre>`;
  return `<div class="card pcard" style="--slide:-8px">
    <div class="pcard__head"><span class="tag" style="background:${k.css}">${k.label}${st.tool ? ' · ' + esc(st.tool) : ''}</span><span style="display:flex;gap:6px;align-items:center">${status}<span class="muted-copy">#${i + 1}${st.ms ? ' · ' + dur(st.ms) : ''}</span></span></div>
    <div style="font-weight:800">${esc(st.label)}</div>
    ${body}
    <div class="goal__row">${st.ok === false ? '<button class="btn-pop" id="explainBtn">Why did this fail?</button>' : ''}<button class="tool" id="closeStep">Close</button></div>
  </div>`;
}

function bindPanel() {
  $('#goalSave')?.addEventListener('click', async () => {
    const goal = { text: $('#goalText').value, budget: parseFloat($('#goalBudget').value) || 0 };
    state.goals[state.sid] = await api(`/api/goals/${state.sid}`, { method: 'PUT', body: JSON.stringify(goal) });
    renderPanel();
  });
  $('#closeStep')?.addEventListener('click', () => { state.selected = null; state.stepFull = null; drawSession(false, state.detail.stepList.length); renderPanel(); });
  $('#explainBtn')?.addEventListener('click', () => {
    const st = state.stepFull?.i === state.selected ? state.stepFull : state.detail.stepList[state.selected];
    const prompt = `Review step #${state.selected + 1} of this session: ${st.tool} "${st.label}" failed with:\n${(st.result || '').slice(0, 1500)}\n\nIn at most 6 short lines: why it failed, what you should have done instead, and whether anything needs fixing now. Do not change any files.`;
    send({ prompt, mode: 'discuss', fork: true });
  });
}
$('#panel').addEventListener('click', (ev) => { const go = ev.target.closest('[data-go]'); if (go) location.hash = '#/s/' + go.dataset.go; });

// ---------------------------------------------------------------- dock: talk to agents
function renderDock() {
  const el = $('#dock');
  const s = state.view === 'session' ? state.sessions.get(state.sid) : null;
  const projectPath = state.view === 'floor' ? state.project : null;
  const project = projectPath ? projectsSorted().find((p) => p.path === projectPath) : null;
  const canFork = s && s.status !== 'idle';
  const target = s ? `Message “${esc(s.title)}”` : project ? `New session in <b>${esc(project.name)}</b>` : 'Pick a project on the floor (or in the list) to start a session';
  const runs = [...state.runs.values()].filter((r) => (s ? r.sessionId === s.id || r.parentId === s.id : project ? r.cwd === project.path : false)).slice(-1);
  el.innerHTML = `
    <div class="dock__hint"><span>${target}</span>${s ? `<label title="Your editor keeps the original session; the reply lands in a fork you can open from here."><input type="checkbox" id="fork" ${canFork ? 'checked' : ''}/> fork (session is open elsewhere)</label>` : ''}</div>
    <div class="dock__row">
      <div class="seg" id="seg"><button data-mode="discuss" class="${state.mode === 'discuss' ? 'is-on' : ''}" title="Plan mode: read-only, agree what to build">Discuss</button><button data-mode="build" class="${state.mode === 'build' ? 'is-on' : ''}" title="Accepts file edits">Build</button></div>
      <textarea id="cmd" rows="1" placeholder="${s ? 'Ask, steer, or give the next task…' : 'Describe the feature to discuss or build…'}" ${!s && !project ? 'disabled' : ''}></textarea>
      <button class="btn-pop" id="sendBtn" ${!s && !project ? 'disabled' : ''}>Send</button>
    </div>
    ${runs.map(runHtml).join('')}`;
  el.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => { state.mode = b.dataset.mode; renderDock(); }));
  const ta = $('#cmd');
  ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(140, ta.scrollHeight) + 'px'; });
  ta.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) $('#sendBtn').click(); });
  $('#sendBtn').addEventListener('click', () => {
    const prompt = ta.value.trim();
    if (!prompt) return;
    send({ prompt, mode: state.mode, fork: $('#fork')?.checked ?? false });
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
    const c = e.kind === 'tool' ? (KIND[e.toolKind]?.css || color.tool) : color[e.kind];
    return `<div class="runlog__line"><i class="k" style="background:${c}"></i><span class="txt">${esc(txt)}</span></div>`;
  }).join('');
  const forkedTo = r.forked && r.newSessionId && r.newSessionId !== r.parentId ? r.newSessionId : null;
  return `<div class="dock__hint"><span class="tag ${r.status === 'running' ? 'tag--green' : r.status === 'failed' ? 'tag--red' : 'tag--gray'}">${r.status === 'running' ? '<i class="dot dot--running"></i>' : ''}${r.mode} · ${r.status}</span>
    ${r.status === 'running' ? `<button class="tool" data-stop="${r.id}">Stop</button>` : ''}
    ${forkedTo || (!r.parentId && r.newSessionId) ? `<button class="tool" data-open="${forkedTo || r.newSessionId}">Open session →</button>` : ''}</div>
    <div class="runlog">${lines || '<span class="muted-copy">starting…</span>'}</div>`;
}

async function send({ prompt, mode, fork }) {
  try {
    let r;
    if (state.view === 'session') r = await api(`/api/sessions/${state.sid}/command`, { method: 'POST', body: JSON.stringify({ prompt, mode, fork }) });
    else r = await api('/api/projects/command', { method: 'POST', body: JSON.stringify({ prompt, mode, cwd: state.project }) });
    r.parentId = state.view === 'session' ? state.sid : null;
    r.newSessionId = null;
    state.runs.set(r.id, r);
    renderDock();
  } catch (e) {
    alert('Could not send: ' + e.message);
  }
}

function onRun(msg) {
  let r = state.runs.get(msg.runId);
  if (!r) { r = { id: msg.runId, events: [], status: msg.status, mode: '', sessionId: msg.sessionId }; state.runs.set(r.id, r); }
  r.events.push(msg.event);
  r.status = msg.status;
  if (msg.event.kind === 'init') r.newSessionId = msg.event.sessionId;
  if (!r.forked && r.parentId) r.sessionId = r.parentId;
  renderDock();
}

// ---------------------------------------------------------------- top bar
$('#fitBtn').addEventListener('click', () => {
  stage.userCam = false;
  if (state.view === 'floor') stage.fit(stage.boundsOf(), { pad: 30 });
  else { state.focus = null; $('#followBtn').hidden = true; drawSession(false, state.detail?.stepList.length || 0); stage.fit(stage.boundsOf(), { pad: 30 }); stage.userCam = true; $('#followBtn').hidden = false; }
});
$('#followBtn').addEventListener('click', () => {
  stage.userCam = false; $('#followBtn').hidden = true;
  if (state.view === 'session' && state.detail) { state.focus = null; const n = state.detail.stepList.length; drawSession(false, n); focusCam(n - 1); renderTimeline(); }
  else stage.fit(stage.boundsOf(), { pad: 30 });
});
$('#playbookBtn').addEventListener('click', async () => {
  const s = await api('/api/settings');
  $('#playbookText').value = s.playbook;
  $('#playbook').showModal();
});
$('#playbookSave').addEventListener('click', async (ev) => {
  ev.preventDefault();
  await api('/api/settings', { method: 'PUT', body: JSON.stringify({ playbook: $('#playbookText').value }) });
  $('#playbook').close();
});
setInterval(() => { renderRail(); if (state.view === 'floor') renderPanel(); }, 30_000); // keep "ago" fresh

boot();
window.__ap = { stage, state, bots, selectStep, focusStep };
