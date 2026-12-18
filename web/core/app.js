// Vesper Core: the Jarvis view of every agent. Live data from Agent Player, drawn by engine.js
// in the shapes from shapes.js. Routes: #/ fleet core, #/p/<project> project wheel,
// #/s/<session> work tree. The Mac app drives it with window.vesperGo and window.vesperLive.

import { Engine, TINT } from './engine.js';
import * as S from './shapes.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clip = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const ago = (t) => {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};
const COUNT = 3600;
const STATE_WORD = { needs: 'needs you', working: 'working', review: 'to review', idle: 'quiet' };

const eng = new Engine($('#stage'), $('#labels'), { count: COUNT });
const state = {
  sessions: new Map(), agents: [], projects: [], byName: new Map(), codes: new Map(), agentBySid: new Map(),
  details: new Map(), view: null, focus: null, sid: null, signature: '', previousStates: new Map(),
  agentsAt: 0, booted: false, pending: new Map(), scene: null,
};

// ---- data ------------------------------------------------------------------------
async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'X-Agent-Player': '1' } });
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}
const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data ?? {}) });

const initials = (name) => {
  const parts = String(name).split(/[-_.\s]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : String(name).slice(0, 2)).toUpperCase();
};
// Sessions run from a temporary folder are tests (Vesper's own checks, scratch runs): never shown.
// Claude Desktop's scratch workspaces get one plain project name instead of a dated folder name.
const TEMP_CWD = /^\/(?:private\/)?(?:tmp|var\/folders)\//;
const isTest = (item) => TEMP_CWD.test(String(item?.cwd || ''));
const tidy = (item, key) => {
  if (/\/scratch-workspaces\//.test(String(item?.cwd || ''))) item[key] = 'scratch';
  return item;
};
const short = (t) => {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  return s < 60 ? 'now' : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};
// Long local paths read as noise: home becomes ~ and deep paths keep their last two parts.
const tidyText = (t) => String(t || '').replace(/\/Users\/[^/\s]+\//g, '~/').replace(/~\/(?:[^/\s]+\/){2,}([^/\s]+\/[^/\s]+)/g, '…/$1');
const askOf = (a) => tidyText(String(a?.waiting?.text || a?.headline || a?.name || 'Waiting for you').replace(/^your review:\s*/i, '').trim());
const agentState = (a) => a.state === 'needs' ? 'needs' : a.state === 'working' ? 'working' : a.waiting?.kind === 'review' ? 'review' : 'idle';
const sessionState = (s) => {
  const a = state.agentBySid.get(s.id);
  return a ? agentState(a) : s.status === 'running' ? 'working' : 'idle';
};

function buildModel() {
  const now = Date.now();
  const P = new Map();
  const get = (name) => {
    if (!P.has(name)) P.set(name, { name, sessions: [], agents: [], links: new Map(), first: Infinity, last: 0 });
    return P.get(name);
  };
  for (const s of state.sessions.values()) {
    const p = get(s.projectName || 'other');
    p.sessions.push(s);
    p.first = Math.min(p.first, s.startedAt || now);
    p.last = Math.max(p.last, s.updatedAt || 0);
    for (const x of s.xrepo || []) {
      if (x.sameRepo || !x.name || x.name === p.name) continue;
      p.links.set(x.name, (p.links.get(x.name) || 0) + (x.x || 0) + 3 * (x.e || 0) + (x.r || 0));
    }
  }
  state.agentBySid = new Map();
  for (const a of state.agents) {
    state.agentBySid.set(a.sid, a);
    const p = get(a.project || 'other');
    p.agents.push(a);
    p.last = Math.max(p.last, a.updatedAt || 0);
  }
  for (const p of P.values()) {
    p.sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const st = p.agents.map(agentState);
    const running = p.sessions.some((s) => s.status === 'running');
    p.state = st.includes('needs') ? 'needs' : st.includes('working') || running ? 'working' : st.includes('review') ? 'review' : 'idle';
    p.needs = p.agents.filter((a) => agentState(a) === 'needs');
    const recent = p.sessions.filter((s) => now - (s.updatedAt || 0) < 7 * 864e5).length;
    p.activity = Math.min(1, recent / 6 + (p.state !== 'idle' ? 0.35 : 0));
  }
  const byFirst = [...P.values()].sort((a, b) => a.first - b.first || a.name.localeCompare(b.name));
  state.codes = new Map();
  byFirst.forEach((p, i) => { p.code = `${initials(p.name)}-${String(i + 1).padStart(2, '0')}`; state.codes.set(p.name, p.code); });
  const rank = { needs: 0, working: 1, review: 2, idle: 3 };
  state.byName = P;
  state.projects = [...P.values()].filter((p) => p.agents.length || now - p.last < 30 * 864e5)
    .sort((a, b) => rank[a.state] - rank[b.state] || b.last - a.last);
}

function stats() {
  const st = state.agents.map(agentState);
  return {
    agents: state.agents.length, needs: st.filter((x) => x === 'needs').length, working: st.filter((x) => x === 'working').length,
    review: st.filter((x) => x === 'review').length, sessions: state.sessions.size, projects: state.projects.length,
  };
}

async function loadAgents(force = false) {
  if (!force && Date.now() - state.agentsAt < 4000) return;
  state.agentsAt = Date.now();
  try { state.agents = ((await api('/api/agents')).items || []).filter((a) => !isTest(a)).map((a) => tidy(a, 'project')); } catch { /* keep the last list */ }
}

async function detail(sid, force = false) {
  const hit = state.details.get(sid);
  if (hit && !force && Date.now() - hit.at < 15000) return hit.data;
  const data = await api('/api/sessions/' + encodeURIComponent(sid));
  state.details.set(sid, { at: Date.now(), data });
  return data;
}

// ---- scene models ------------------------------------------------------------------
function fleetModel() {
  const blocks = state.projects.slice(0, 16).map((p) => ({ name: p.name, code: p.code, state: p.state, activity: p.activity }));
  const index = new Map(blocks.map((b, i) => [b.name, i]));
  const now = Date.now();
  const leads = [];
  // Inside a project: needs you, ready for review, working, quiet; newest first within each.
  const order = { needs: 0, review: 1, working: 2, idle: 3 };
  for (const b of blocks) {
    const list = state.byName.get(b.name).sessions.map((s) => ({ s, st: sessionState(s) }))
      .sort((x, y) => order[x.st] - order[y.st]).slice(0, 14);
    for (const { s, st } of list) leads.push({ sid: s.id, project: b.name, hot: now - (s.updatedAt || 0) < 45 * 60e3, state: st });
  }
  const pairs = new Map();
  for (const b of blocks) {
    for (const [other, w] of state.byName.get(b.name).links) {
      if (!index.has(other) || other === b.name) continue;
      const [x, y] = [b.name, other].sort();
      pairs.set(`${x}|${y}`, (pairs.get(`${x}|${y}`) || 0) + w);
    }
  }
  const max = Math.max(1, ...pairs.values());
  const routes = [...pairs].sort((a, b) => b[1] - a[1]).map(([key, w]) => {
    const [x, y] = key.split('|');
    return { a: index.get(x), b: index.get(y), aName: x, bName: y, w: w / max };
  });
  return { blocks, leads, routes, codes: state.codes, stats: stats(), story: story(blocks), sceneLeft: 300, sceneRight: 40, shift: 0.57 };
}

/** What the fleet says in words: who needs you (longest waiting first), what is working,
 *  what is ready for review, and how many projects are quiet. */
function story(blocks) {
  const of = (st) => state.agents.filter((a) => agentState(a) === st);
  const newest = (x, y) => (y.updatedAt || 0) - (x.updatedAt || 0);
  const needs = of('needs').sort((x, y) => (x.updatedAt || 0) - (y.updatedAt || 0))
    .map((a) => ({ sid: a.sid, project: a.project, ask: askOf(a), age: short(a.updatedAt) }));
  const working = of('working').sort(newest).map((a) => ({ sid: a.sid, project: a.project, task: a.name || a.doing || a.headline || '' }));
  const review = of('review').sort(newest).map((a) => ({ sid: a.sid, project: a.project, task: a.name || askOf(a) }));
  const quiet = (blocks || []).filter((b) => b.state === 'idle').length;
  return { needs, working, review, quiet };
}

/** "3 need you · 2 working · 2 to review", for the rail and the status line. */
function summary(st, html = false) {
  const parts = [];
  if (st.needs) parts.push(html ? `<b class="amber">${st.needs}</b> ${st.needs === 1 ? 'needs' : 'need'} you` : S.needWords(st.needs));
  if (st.working) parts.push(`${st.working} working`);
  if (st.review) parts.push(`${st.review} to review`);
  return parts.length ? parts.join(' · ') : 'All quiet. Nothing is running.';
}

function linksOf(p) {
  const out = new Map(p.links);
  for (const q of state.byName.values()) {
    if (q !== p && q.links.has(p.name)) out.set(q.name, (out.get(q.name) || 0) + q.links.get(p.name));
  }
  return out;
}

function wheelModel(p) {
  const ring = [p, ...state.projects.filter((q) => q !== p)].slice(0, 22);
  const index = new Map(ring.map((q, i) => [q.name, i]));
  const cells = p.sessions.slice(0, 8).map((s) => {
    const a = state.agentBySid.get(s.id);
    return { sid: s.id, state: sessionState(s), label: a?.name || s.brief?.task || s.title || 'Session', when: s.updatedAt };
  });
  const all = linksOf(p);
  const max = Math.max(1, ...all.values());
  const links = [...all].filter(([n]) => index.has(n)).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([name, w]) => ({ name, code: state.codes.get(name) || '', index: index.get(name), w: w / max }));
  return { ring: ring.map((q) => ({ name: q.name, code: q.code, state: q.state, activity: q.activity })), cells, links, shift: 0.485 };
}

function treeModel(s, d) {
  const a = state.agentBySid.get(s.id);
  const p = state.byName.get(s.projectName) || { code: '', name: s.projectName };
  const brief = d?.brief || s.brief || {};
  const leaves = [];
  const add = (leaf) => { if (leaves.length < 8 && leaf.text) leaves.push({ key: `${leaf.kind}-${leaves.length}`, ...leaf }); };
  const waiting = a?.waiting;
  if (waiting?.on === 'you') add({ kind: 'need', text: clip(waiting.text, 50), state: agentState(a) === 'needs' ? 'needs' : 'review', glyph: 'diamond' });
  else if (brief.needs_you?.ask) add({ kind: 'need', text: clip(brief.needs_you.ask, 50), state: 'needs', glyph: 'diamond' });
  if (a?.doing) add({ kind: 'doing', text: clip(a.doing, 56), state: 'working', glyph: 'dot' });
  else if (brief.headline) add({ kind: 'now', text: clip(brief.headline, 50), state: sessionState(s) === 'working' ? 'working' : 'idle', glyph: 'dot' });
  for (const dep of (a?.deps || brief.dependencies || []).slice(0, 3)) {
    add({ kind: 'dep', text: clip(dep.what, 52), state: dep.on === 'you' ? 'needs' : dep.state === 'blocked' ? 'failing' : 'idle', glyph: dep.on === 'you' ? 'diamond' : 'dot' });
  }
  const files = (d?.files || []).filter((f) => f.e > 0).sort((x, y) => y.e - x.e).slice(0, 3);
  for (const f of files) {
    const repo = (d.xrepo || []).find((x) => f.path.startsWith(x.root + '/'));
    add({ kind: 'file', text: f.name, state: 'idle', glyph: 'square', ref: repo ? { name: repo.name, code: state.codes.get(repo.name) } : null });
  }
  for (const sub of (d?.subagentList || []).sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0)).slice(0, 2)) {
    add({ kind: 'sub', text: clip(sub.name, 48), state: sub.status === 'running' ? 'working' : 'idle', glyph: 'dot' });
  }
  for (const x of (s.xrepo || []).filter((r) => !r.sameRepo).sort((x, y) => (y.x + y.e) - (x.x + x.e)).slice(0, 2)) {
    add({ kind: 'xrepo', text: `Reads ${x.name}`, state: 'idle', glyph: 'dot', ref: { name: x.name, code: state.codes.get(x.name) } });
  }
  const others = state.agents.filter((o) => o.sid !== s.id).map((o) => ({ sid: o.sid, code: state.codes.get(o.project) || initials(o.project), state: agentState(o) }));
  return { agent: { sid: s.id, code: p.code, name: a?.name || brief.task || s.title, state: sessionState(s) }, leaves, others, shift: 0.47 };
}

// ---- views ------------------------------------------------------------------------
function show(scene, mode) {
  state.scene = scene;
  eng.show(scene, { mode });
}

function selectProject(name) {
  eng.select(name ? ['p:' + name] : []);
}

function fleetView(mode) {
  state.view = 'fleet';
  state.focus = null;
  state.sid = null;
  document.body.dataset.view = 'fleet';
  panel(null);
  rail();
  tabs();
  const m = fleetModel();
  show(S.fleet(m, { cap: COUNT }), mode);
  selectProject(null);
  const [first, ready] = fleetLines(m);
  if (mode === 'launch') sequence([[0, `READING ${m.stats.sessions} SESSIONS // ${m.stats.projects} PROJECTS`], [0.95, first], [2.2, ready]]);
  else if (mode === 'morph') sequence([[0, first], [1.2, ready]]);
  sound.morph(mode);
}

/** The status line for the fleet, in words: what is moving, then who needs you. */
function fleetLines(m) {
  const st = m.stats, names = [...new Set(m.story.needs.map((n) => n.project))];
  const first = st.working || st.review ? [st.working && `${st.working} WORKING`, st.review && `${st.review} READY FOR REVIEW`].filter(Boolean).join(' // ') : 'NOTHING IS RUNNING';
  const ready = st.needs ? `${S.needWords(st.needs).toUpperCase()} // ${names.join(' · ').toUpperCase()}` : 'NOTHING NEEDS YOU // EVERY AGENT CAN CARRY ON';
  return [first, ready];
}

function wheelView(name, mode) {
  const p = state.byName.get(name);
  if (!p) return fleetView(mode);
  state.view = 'wheel';
  state.focus = name;
  state.sid = null;
  document.body.dataset.view = 'wheel';
  const m = wheelModel(p);
  panel(projectPanel(p, m));
  rail();
  tabs();
  show(S.wheel(m, { cap: COUNT }), mode);
  selectProject(name);
  const locked = `${p.name} // ${STATE_WORD[p.state]} // ${m.cells.length} SESSIONS // ${m.links.length} LINKED PROJECTS`.toUpperCase();
  if (mode !== 'quiet') sequence([[0, `OPENING ${p.name.toUpperCase()}`], [1.2, locked]]);
  sound.morph(mode);
}

async function treeView(sid, mode) {
  let s = state.sessions.get(sid);
  if (!s) {
    try { s = tidy(await detail(sid), 'projectName'); state.sessions.set(sid, s); buildModel(); } catch { return fleetView(mode); }
  }
  state.view = 'tree';
  state.sid = sid;
  state.focus = s.projectName;
  document.body.dataset.view = 'tree';
  rail();
  tabs();
  const cached = state.details.get(sid)?.data;
  const draw = (d, how) => {
    if (state.sid !== sid) return;
    const m = treeModel(s, d);
    panel(agentPanel(s, d));
    show(S.tree(m, { cap: COUNT }), how);
    selectProject(null);
    return m;
  };
  const m = draw(cached, mode);
  const where = String(s.projectName || '').toUpperCase();
  if (mode !== 'quiet') sequence([[0, `TRACING ${where} // ${clip(m.agent.name, 48)}`], [1.3, `WORK TREE // ${where} // ${m.leaves.length} BRANCHES`]]);
  sound.morph(mode);
  try {
    const d = await detail(sid, mode !== 'quiet');
    if (!cached && state.sid === sid) draw(d, 'quiet');
    else if (state.sid === sid) panel(agentPanel(s, d));
  } catch { /* the summary is enough to draw */ }
}

function route(mode) {
  const h = location.hash || '#/';
  let m;
  if ((m = h.match(/^#\/s\/([\w-]+)/))) return treeView(m[1], mode);
  if ((m = h.match(/^#\/p\/(.+)$/))) return wheelView(decodeURIComponent(m[1]), mode);
  if (h.startsWith('#/ask')) { location.href = '/tasks#/ask'; return; }
  return fleetView(mode);
}

// ---- rail, tabs, panel -------------------------------------------------------------
function rail() {
  const st = stats();
  $('#subtitle').innerHTML = summary(st, true);
  $('#search').placeholder = `Search ${state.projects.length} projects`;
  const q = $('#search').value.trim().toLowerCase();
  const list = state.projects.filter((p) => !q || p.name.toLowerCase().includes(q) ||
    p.agents.some((a) => (a.name || '').toLowerCase().includes(q)));
  // Projects that need you come first and say what they are asking; a click opens that ask.
  $('#rail').innerHTML = list.map((p) => {
    const ask = p.state === 'needs' && p.needs[0] ? p.needs[0] : null;
    const href = ask ? '#/s/' + encodeURIComponent(ask.sid) : '#/p/' + encodeURIComponent(p.name);
    const on = p.name === state.focus;
    return `<li><a href="${href}" data-name="${esc(p.name)}" class="is-${p.state}${on ? ' is-on' : ''}"${on ? ' aria-current="page"' : ''}>
    <i class="st" aria-hidden="true"></i><span class="nm">${esc(p.name)}</span><em>${STATE_WORD[p.state]}</em>${ask ? `<small>${esc(clip(askOf(ask), 96))}</small>` : ''}</a></li>`;
  }).join('');
}

function tabs() {
  const focus = state.byName.get(state.focus) || state.projects[0];
  const sid = state.sid || focus?.needs?.[0]?.sid || focus?.agents?.[0]?.sid || focus?.sessions?.[0]?.id ||
    state.agents.find((a) => agentState(a) === 'needs')?.sid || state.agents[0]?.sid;
  $('#tab-fleet').href = '#/';
  $('#tab-wheel').href = focus ? '#/p/' + encodeURIComponent(focus.name) : '#/';
  $('#tab-tree').href = sid ? '#/s/' + sid : '#/';
  for (const [id, v] of [['#tab-fleet', 'fleet'], ['#tab-wheel', 'wheel'], ['#tab-tree', 'tree']]) {
    const on = state.view === v;
    $(id).classList.toggle('is-on', on);
    if (on) $(id).setAttribute('aria-current', 'page'); else $(id).removeAttribute('aria-current');
  }
}

function panel(html, force = false) {
  const el = $('#panel');
  if (!html) { el.hidden = true; el.innerHTML = ''; return; }
  // Never pull the box out from under someone typing in it.
  if (!force && el.contains(document.activeElement) && document.activeElement.matches('textarea, input')) return;
  const scroll = el.scrollTop;
  el.innerHTML = html;
  el.hidden = false;
  el.scrollTop = scroll;
}

const glyph = (st) => `<i class="glyph glyph--${st === 'needs' || st === 'review' ? 'diamond' : 'dot'} is-${st}"></i>`;

function projectPanel(p, m) {
  const lead = p.needs[0] || p.agents.find((a) => agentState(a) === 'working') || p.agents[0];
  const s0 = p.sessions[0];
  const text = lead?.headline || s0?.brief?.headline || 'Quiet. Nothing is running here right now.';
  const working = m.cells.filter((c) => c.state === 'working').length, waiting = m.cells.filter((c) => c.state === 'needs' || c.state === 'review').length;
  const share = Math.round((p.sessions.filter((s) => Date.now() - (s.updatedAt || 0) < 7 * 864e5).length / Math.max(1, p.sessions.length)) * 100);
  return `<div class="pn-head"><code class="teal">${esc(p.code)}</code><code>${p.sessions.length} sessions · ${esc(ago(p.last))}</code></div>
  <h2>${esc(p.name)}</h2>
  <p class="pn-label">What’s happening</p>
  <p class="pn-text">${esc(clip(text, 220))}</p>
  <ul class="pn-list">${m.cells.map((c, i) => `<li data-row="${i}"><a href="#/s/${c.sid}" class="is-${c.state}">${glyph(c.state)}<span>${esc(clip(c.label, 46))}</span><em>${STATE_WORD[c.state]}</em></a></li>`).join('')}</ul>
  <p class="pn-hint">Point at a session to see what it is doing, what it touched and where it is stuck.</p>
  <div class="pn-foot">
    <div class="pn-stats"><span>Sessions <b>${String(p.sessions.length).padStart(2, '0')}</b></span><span>Links <b>${String(m.links.length).padStart(2, '0')}</b></span></div>
    <div class="pn-bar" title="Sessions active this week"><i style="width:${share}%"></i></div>
    <div class="pn-legend"><span>${glyph('working')}Working ${working}</span><span>${glyph('needs')}Waiting ${waiting}</span></div>
    <a class="pn-back" href="#/">← Return to Fleet core</a>
  </div>`;
}

function agentPanel(s, d) {
  const a = state.agentBySid.get(s.id);
  const brief = d?.brief || s.brief || {};
  const code = state.codes.get(s.projectName) || '';
  const st = sessionState(s);
  const w = a?.waiting;
  const ctx = s.ctx && s.ctxWindow ? Math.min(100, Math.max(1, Math.round((s.ctx / s.ctxWindow) * 100))) : null;
  const pending = state.pending.get(s.id);
  let ask = '';
  if (w?.on === 'you' && w.kind !== 'review') {
    ask = `<div class="pn-need"><p class="pn-label amber">Waiting on you</p><p>${esc(w.text)}</p>
      ${(w.options || []).length ? `<div class="pn-options">${w.options.map((o) => `<button type="button" data-say="${esc(o)}">${esc(o)}</button>`).join('')}</div>` : ''}
      ${w.why ? `<p class="pn-why">${esc(w.why)}</p>` : ''}</div>`;
  } else if (w?.kind === 'review') {
    ask = `<div class="pn-need is-review"><p class="pn-label">Your review</p><p>${esc(w.text.replace(/^your review:\s*/i, ''))}</p>
      <div class="pn-options"><button type="button" data-reviewed>Mark reviewed</button></div></div>`;
  }
  const deps = (a?.deps || brief.dependencies || []).slice(0, 5);
  return `<div class="pn-head"><code class="teal">${esc(code)}</code><code>${esc((s.model || '').replace('claude-', ''))} · ${esc(ago(s.updatedAt))}</code></div>
  <h2>${esc(clip(a?.name || brief.task || s.title || 'Session', 80))}</h2>
  ${brief.goal ? `<p class="pn-label">Goal</p><p class="pn-text">${esc(clip(brief.goal, 240))}</p>` : ''}
  <p class="pn-label">${st === 'working' ? 'Doing now' : 'Where it stands'}</p>
  <p class="pn-text">${esc(clip(a?.doing || brief.headline || s.lastStep?.label || 'No summary yet.', 260))}</p>
  ${ask}
  ${deps.length ? `<ul class="pn-list is-deps">${deps.map((x) => `<li><span class="is-${x.on === 'you' ? 'needs' : x.state === 'blocked' ? 'failing' : 'idle'}">${glyph(x.on === 'you' ? 'needs' : 'idle')}<span>${esc(clip(x.what, 60))}</span><em>${esc(x.on === 'you' ? 'on you' : x.on === 'other_session' ? 'other session' : x.state || '')}</em></span></li>`).join('')}</ul>` : ''}
  <form class="pn-reply" data-sid="${s.id}">
    ${pending ? `<p class="pn-sending">Sending in <b>${pending.left}</b>… <button type="button" data-cancel>Cancel</button></p>` : ''}
    <textarea rows="2" placeholder="Tell ${esc(s.projectName)} what to do next…" aria-label="Message to this session">${esc(state.drafts?.get(s.id) || '')}</textarea>
    <div class="pn-actions"><button type="button" data-focus>Open in Devin</button><button type="submit" class="primary">Send</button></div>
  </form>
  <div class="pn-foot">
    <div class="pn-stats"><span>Steps <b>${(s.steps || 0).toLocaleString('en-US')}</b></span><span>Files <b>${String(d?.files?.length ?? '—').padStart(2, '0')}</b></span></div>
    ${ctx ? `<div class="pn-bar" title="Context used"><i style="width:${ctx}%"></i></div><div class="pn-legend"><span>Context used ${ctx}%</span></div>` : ''}
    <a class="pn-back" href="#/p/${encodeURIComponent(s.projectName)}">← Return to ${esc(s.projectName)}</a>
  </div>`;
}

// ---- actions ----------------------------------------------------------------------
state.drafts = new Map();
function queueSend(sid, text) {
  text = text.trim();
  if (!text || state.pending.has(sid)) return;
  const job = { text, left: 3, timer: 0 };
  state.pending.set(sid, job);
  const tick = () => {
    if (!state.pending.has(sid)) return;
    if (job.left <= 0) { state.pending.delete(sid); send(sid, text); return; }
    refreshPanel(true);
    job.left -= 1;
    job.timer = setTimeout(tick, 1000);
  };
  tick();
}

async function send(sid, text) {
  const s = state.sessions.get(sid);
  if (!s) return;
  const fork = Date.now() - (s.updatedAt || 0) < 60 * 60 * 1000;
  try {
    await post(`/api/sessions/${encodeURIComponent(sid)}/command`, { prompt: text, mode: 'build', fork });
    state.drafts.delete(sid);
    toast(fork ? 'Sent. Work continues in a copy of the session.' : 'Sent.');
    tell(`SENT // ${clip(s.projectName, 30)} // ${clip(text, 60)}`);
    if (state.view === 'tree' && state.sid === sid) {
      // the words travel down the trunk into the agent
      eng.pulse([0, 0.86, 0, 0, 0.5, 0, 0, 0.16, 0], { tint: TINT.WHITE, dur: 0.8, len: 0.5 });
      eng.wave(0, 0.12, 0, { kick: 0.6, speed: 2.4, width: 0.3, delay: 0.7 });
    }
  } catch {
    toast('I couldn’t send that. Your words are still in the box.');
    state.drafts.set(sid, text);
  }
  refreshPanel(true);
}

function refreshPanel(force = false) {
  if (state.view === 'tree' && state.sid) {
    const s = state.sessions.get(state.sid);
    const box = $('#panel textarea');
    if (box) state.drafts.set(state.sid, box.value);
    if (s) panel(agentPanel(s, state.details.get(state.sid)?.data), force);
  }
}

$('#panel').addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  const sid = state.sid;
  if (t.dataset.say != null && sid) queueSend(sid, t.dataset.say);
  else if (t.hasAttribute('data-cancel') && sid) {
    const job = state.pending.get(sid);
    if (job) { clearTimeout(job.timer); state.pending.delete(sid); state.drafts.set(sid, job.text); toast('Cancelled. Nothing was sent.'); refreshPanel(true); }
  } else if (t.hasAttribute('data-reviewed') && sid) {
    try { await post(`/api/sessions/${encodeURIComponent(sid)}/reviewed`); toast('Marked as reviewed.'); await loadAgents(true); buildModel(); refreshPanel(); } catch { toast('I couldn’t mark that as reviewed.'); }
  } else if (t.hasAttribute('data-focus') && sid) {
    const s = state.sessions.get(sid);
    try { const r = await post('/api/focus', { cwd: s.cwd }); toast(r.cameFrom ? `Say “take me back” to return to ${r.cameFrom}.` : `Opening ${s.projectName} in Devin.`); } catch { toast('I couldn’t open this project in Devin.'); }
  }
});
$('#panel').addEventListener('submit', (e) => {
  e.preventDefault();
  const box = $('#panel textarea');
  if (state.sid && box) queueSend(state.sid, box.value);
});
$('#panel').addEventListener('keydown', (e) => {
  if (e.target.matches('textarea') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('#panel form')?.requestSubmit(); }
});
$('#panel').addEventListener('input', (e) => { if (e.target.matches('textarea') && state.sid) state.drafts.set(state.sid, e.target.value); });

// ---- pointer, labels, rail hover -----------------------------------------------------
const tip = $('#tip');
eng.onHover = (h) => {
  if (!h) { tip.hidden = true; return; }
  let html = '';
  if (h.kind === 'project') {
    const p = state.byName.get(h.name);
    if (p) html = `${esc(p.name)} <em class="is-${p.state}">${STATE_WORD[p.state]}</em>` + (p.state === 'needs' && p.needs[0] ? `<br><small>${esc(clip(askOf(p.needs[0]), 90))}</small>` : '');
  } else if (h.kind === 'session' || h.kind === 'agent') {
    const s = state.sessions.get(h.sid), a = state.agentBySid.get(h.sid);
    if (s) html = `${esc(clip(a?.name || s.brief?.task || s.title, 60))} <em class="is-${sessionState(s)}">${STATE_WORD[sessionState(s)]}</em>`;
  } else if (h.kind === 'leaf') html = esc(h.leaf.text) + (h.leaf.ref ? ` <em>open ${esc(h.leaf.ref.name)}</em>` : '');
  else if (h.kind === 'fleet') html = 'Back to the fleet';
  tip.innerHTML = html;
  tip.hidden = !html;
  sound.tick();
};
$('#stage').addEventListener('pointermove', (e) => {
  if (!tip.hidden) tip.style.transform = `translate(${e.clientX + 16}px, ${e.clientY + 14}px)`;
});
eng.onPick = (h) => {
  if (!h) return;
  if (h.kind === 'project') location.hash = '#/p/' + encodeURIComponent(h.name);
  else if (h.kind === 'session' || h.kind === 'agent') location.hash = '#/s/' + h.sid;
  else if (h.kind === 'fleet') location.hash = '#/';
  else if (h.kind === 'leaf' && h.leaf.ref && state.byName.has(h.leaf.ref.name)) location.hash = '#/p/' + encodeURIComponent(h.leaf.ref.name);
};
$('#labels').addEventListener('click', (e) => {
  const el = e.target.closest('[data-id^="go:"]');
  if (!el) return;
  const id = el.dataset.id.slice(3);
  const p = id.startsWith('p:') ? state.byName.get(id.slice(2)) : null;
  const sid = p?.needs?.[0]?.sid;
  location.hash = sid ? '#/s/' + sid : '#/p/' + encodeURIComponent(id.slice(2));
});
$('#rail').addEventListener('pointerover', (e) => {
  const a = e.target.closest('a[data-name]');
  if (a) eng.select(['p:' + a.dataset.name]);
});
$('#rail').addEventListener('pointerleave', () => selectProject(state.view === 'wheel' ? state.focus : null));

// ---- status line, telemetry, toast, answer -------------------------------------------------
const status = { text: '', shown: 0, timer: 0, seq: [] };
function tell(text) {
  status.text = String(text).toUpperCase();
  status.shown = 0;
  clearInterval(status.timer);
  const el = $('#statusText');
  status.timer = setInterval(() => {
    status.shown = Math.min(status.text.length, status.shown + 2);
    el.textContent = status.text.slice(0, status.shown);
    if (status.shown >= status.text.length) clearInterval(status.timer);
  }, 22);
}
function sequence(steps) {
  for (const t of status.seq) clearTimeout(t);
  status.seq = steps.map(([at, text]) => setTimeout(() => tell(text), at * 1000));
}
// Frame rate only, and only when asked for (press F): the camera numbers meant nothing to anyone.
eng.onTelemetry = ({ fps }) => {
  if (document.body.dataset.fps === '1') $('#telemetry').textContent = `${Math.round(fps)} FPS`;
};
let toastTimer = 0;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4200);
}
let answerTimer = 0;
function showAnswer(text) {
  const el = $('#answer');
  el.textContent = clip(text, 320);
  el.hidden = !text;
  clearTimeout(answerTimer);
  if (text) answerTimer = setTimeout(() => { el.hidden = true; }, 14000);
}

// ---- sound (off until you turn it on) ---------------------------------------------------
const sound = {
  on: localStorage.getItem('core.sound') === '1',
  ctx: null,
  tone(freq, dur, gain = 0.03, to = null, type = 'sine') {
    if (!this.on) return;
    try {
      this.ctx ||= new AudioContext();
      const c = this.ctx, t = c.currentTime, o = c.createOscillator(), g = c.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, t);
      if (to) o.frequency.exponentialRampToValueAtTime(to, t + dur);
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(gain, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(c.destination);
      o.start(t);
      o.stop(t + dur + 0.05);
    } catch { /* no audio */ }
  },
  tick() { this.tone(2400, 0.035, 0.01); },
  morph(mode) { if (mode !== 'quiet') { this.tone(140, 1.1, 0.035, 560); setTimeout(() => this.tone(990, 0.16, 0.02), mode === 'launch' ? 2100 : 1250); } },
  hand() { this.tone(660, 0.18, 0.03); setTimeout(() => this.tone(880, 0.26, 0.03), 140); },
};
function soundButton() {
  const b = $('#sound');
  b.setAttribute('aria-pressed', String(sound.on));
  b.setAttribute('aria-label', sound.on ? 'Sound on' : 'Sound off');
  b.classList.toggle('is-on', sound.on);
}
$('#sound').addEventListener('click', () => {
  sound.on = !sound.on;
  localStorage.setItem('core.sound', sound.on ? '1' : '0');
  soundButton();
  sound.tick();
});
soundButton();

// ---- live -------------------------------------------------------------------------
function signature() {
  if (state.view === 'fleet') {
    const m = fleetModel();
    return 'f' + JSON.stringify([m.blocks.map((b) => b.name + b.state), m.routes.length, m.leads.map((l) => l.state[0] + (l.hot ? 1 : 0)).join('')]);
  }
  if (state.view === 'wheel') {
    const p = state.byName.get(state.focus);
    return p ? 'w' + JSON.stringify(wheelModel(p).cells.map((c) => c.sid + c.state)) + state.projects.map((q) => q.state[0]).join('') : '';
  }
  if (state.view === 'tree') {
    const s = state.sessions.get(state.sid), a = state.agentBySid.get(state.sid);
    return 't' + JSON.stringify([s?.status, a?.state, a?.doing, a?.waiting?.text]);
  }
  return '';
}

function handRaises() {
  for (const p of state.projects) {
    const was = state.previousStates.get(p.name);
    if (state.booted && was && was !== 'needs' && p.state === 'needs') {
      tell(`NEEDS YOU // ${p.name} // ${clip(p.needs[0] ? askOf(p.needs[0]) : '', 70)}`);
      sound.hand();
      eng.wave(0, 0.5, 0, { kick: 0.9, speed: 2.6, width: 0.35 });
      document.querySelector(`#rail a[data-name="${CSS.escape(p.name)}"]`)?.classList.add('is-raised');
    }
    state.previousStates.set(p.name, p.state);
  }
}

let refreshTimer = 0, refreshing = false;
function scheduleRefresh(delay = 1500) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, delay);
}
async function refresh() {
  if (refreshing) return scheduleRefresh(800);
  refreshing = true;
  try {
    await loadAgents();
    buildModel();
    handRaises();
    const sig = signature();
    if (sig !== state.signature) {
      state.signature = sig;
      if (state.view === 'fleet') fleetView('quiet');
      else if (state.view === 'wheel') wheelView(state.focus, 'quiet');
      else if (state.view === 'tree') treeView(state.sid, 'quiet');
    } else {
      rail();
      if (state.view === 'tree') refreshPanel();
    }
  } finally { refreshing = false; }
}

function livePulse(s) {
  if (state.view === 'fleet' && state.scene?.leadPaths) {
    const m = fleetModel();
    const j = m.leads.findIndex((l) => l.sid === s.id);
    const path = state.scene.leadPaths[j];
    if (path) eng.pulse(path.flat(), { tint: TINT.TEAL, dur: 1.2, len: 0.25 });
  } else if (state.view === 'tree' && state.sid === s.id) {
    eng.pulse([0, 0.86, 0, 0, 0.5, 0, 0, 0.16, 0], { tint: TINT.TEAL, dur: 0.9, len: 0.4 });
  }
}

function connect() {
  const es = new EventSource('/api/events');
  es.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'sessions') {
      for (const item of msg.items || []) {
        if (isTest(item)) continue;
        tidy(item, 'projectName');
        const prev = state.sessions.get(item.id);
        state.sessions.set(item.id, item);
        if (prev && item.status === 'running' && (item.lastStep?.label !== prev.lastStep?.label || item.steps !== prev.steps)) livePulse(item);
      }
      scheduleRefresh(msg.full ? 200 : 1500);
    } else if (['attention', 'verdict', 'mission', 'run', 'hook'].includes(msg.type)) {
      state.agentsAt = 0;
      scheduleRefresh(600);
    }
  };
}

// ---- the Mac app's hooks ------------------------------------------------------------------
function vesperLive(u) {
  try {
    if (!u || typeof u !== 'object') return false;
    const heard = typeof u.heard === 'string' ? u.heard.trim() : '';
    if (u.phase === 'listening' && heard) tell(`LISTENING // “${clip(heard, 90)}”`);
    else if (typeof u.doing === 'string' && u.doing.trim()) tell(`${u.phase === 'working' ? 'DOING' : 'VESPER'} // ${clip(u.doing, 90)}`);
    else if (u.phase === 'thinking') tell('THINKING // ' + clip(heard, 80));
    if (typeof u.answer === 'string') showAnswer(u.answer.trim());
    document.body.dataset.voice = u.phase || 'idle';
    return true;
  } catch { return false; }
}
function vesperGo(target) {
  try {
    const r = String(target ?? '');
    if (!/^#\/(s\/[\w-]+|p\/[^\s#]+|ask|agents(\?\w+)?|needs)?$/.test(r)) return false;
    if ((location.hash || '#/') === r) route('morph');
    else location.hash = r;
    return true;
  } catch { return false; }
}

// ---- keyboard, search, replay --------------------------------------------------------
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea')) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }
  if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
  else if (e.key === 'Escape') {
    if (state.view === 'tree') location.hash = '#/p/' + encodeURIComponent(state.focus);
    else if (state.view === 'wheel') location.hash = '#/';
  } else if (e.key === '1') location.hash = $('#tab-fleet').getAttribute('href');
  else if (e.key === '2') location.hash = $('#tab-wheel').getAttribute('href');
  else if (e.key === '3') location.hash = $('#tab-tree').getAttribute('href');
  else if (e.key === 'r') replay();
  else if (e.key === 'f') {
    document.body.dataset.fps = document.body.dataset.fps === '1' ? '' : '1';
    $('#telemetry').textContent = '';
  }
});
$('#search').addEventListener('input', () => rail());
$('#search').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const first = $('#rail a');
  if (first) { location.hash = first.getAttribute('href'); e.target.blur(); }
});
function replay() {
  if (!state.scene) return;
  eng.show(state.scene, { mode: 'launch' });
  sound.morph('launch');
  if (state.view === 'fleet') {
    const m = fleetModel();
    const [first, ready] = fleetLines(m);
    sequence([[0, `REPLAY // READING ${m.stats.sessions} SESSIONS`], [0.95, first], [2.2, ready]]);
  } else sequence([[0, 'REPLAY // RE-FORMING'], [1.6, 'READY']]);
}
$('#replay').addEventListener('click', replay);
window.addEventListener('hashchange', () => route('morph'));

// ---- boot -----------------------------------------------------------------------------
async function boot() {
  tell('WAKING THE CORE //');
  try {
    const [sessions] = await Promise.all([api('/api/sessions'), loadAgents(true)]);
    for (const s of sessions.items || []) if (!isTest(s)) state.sessions.set(s.id, tidy(s, 'projectName'));
  } catch {
    tell('AGENT PLAYER IS NOT ANSWERING // RETRYING');
    setTimeout(boot, 3000);
    return;
  }
  buildModel();
  handRaises();
  state.booted = true;
  route('launch');
  state.signature = signature();
  connect();
  window.vesperLive = vesperLive;
  window.vesperGo = vesperGo;
  for (const [kind, arg] of window.__vesperQueue || []) (kind === 'live' ? vesperLive : vesperGo)(arg);
  window.__vesperQueue = [];
  setInterval(() => scheduleRefresh(0), 30000);
}
boot();
