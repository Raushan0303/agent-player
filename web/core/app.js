// Vesper Core: every agent, live, in three views.
//   Fleet core    #/             who needs me, and what is everyone doing?
//   Project wheel #/p, #/p/<p>   who is on each project, from where, since when?
//   Work tree     #/t, #/s/<id>  what did this agent do to its project, and where is it stuck?
// Live data from Agent Player, drawn by the engine in the shapes from shapes.js. The Mac app
// drives it with window.vesperGo and window.vesperLive.

import { Engine, TINT } from './engine.js';
import * as S from './shapes.js';
import { createChannels } from './channels.js';
import { createFiles } from './files.js';

const $ = (s, el = document) => el.querySelector(s);
const { esc, cut } = S;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const COUNT = 3600;
const DAY = 864e5;
const RANK = { needs: 0, working: 1, review: 2, idle: 3 };
const WORD = { needs: 'needs you', working: 'working', review: 'to review', idle: 'quiet' };
const SEND_SECONDS = 4;

const eng = new Engine($('#stage'), $('#labels'), { count: COUNT });
const state = {
  stage: [], agents: new Map(), sessions: new Map(), extra: new Map(),
  all: new Map(), projects: [], byName: new Map(),
  view: null, focus: null, sid: null, lastFocus: null, lastSid: null, area: null,
  details: new Map(), repos: new Map(), loading: new Map(),
  pending: new Map(), drafts: new Map(), prev: new Map(),
  signature: '', booted: false, scene: null,
};

// ---- data ----------------------------------------------------------------------------
async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'X-Agent-Player': '1' } });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data ?? {}) });

// Sessions run from a temporary folder are tests (Vesper's own checks, scratch runs): never shown.
const TEMP_CWD = /^\/(?:private\/)?(?:tmp|var\/folders)\//;
const isTest = (x) => TEMP_CWD.test(String(x?.cwd || ''));
// Long local paths read as noise: home becomes ~ and deep paths keep their last two parts.
const tidyText = (t) => String(t || '').replace(/\/Users\/[^/\s]+\//g, '~/').replace(/~\/(?:[^/\s]+\/){2,}([^/\s]+\/[^/\s]+)/g, '…/$1').trim();
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const capital = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
/** How long: "now", "4 min", "2 h", "3 days". */
function age(t) {
  if (!t) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  const d = Math.round(s / 86400);
  return d === 1 ? '1 day' : `${d} days`;
}
const ago = (t) => { const a = age(t); return !a || a === 'now' ? a : a + ' ago'; };
const listWords = (names, n = 3) => (names.length <= n ? names.join(', ').replace(/, ([^,]*)$/, ' and $1') : `${names.slice(0, n).join(', ')} and ${names.length - n} more`);

function hostWords(host, headless) {
  const h = String(host || '');
  if (h === 'codex') return 'Codex';
  if (headless || /sdk/.test(h)) return 'Vesper (background)';
  if (h === 'claude-vscode') return 'Claude Code in Devin';
  if (/desktop/.test(h)) return 'Claude Desktop';
  if (h === 'cli') return 'Terminal';
  return 'Claude Code';
}

function stageState(it) {
  switch (it.state) {
    case 'needs': return 'needs';
    case 'stuck': return it.waitingOn === 'you' ? 'needs' : 'working';
    case 'working': case 'waiting': return 'working';
    case 'done': return 'review';
    default: return 'idle';
  }
}

/** One agent session in our words, from the stage tile, the roster entry and the session list. */
function sessionOf(it, a, sm) {
  const st = it ? stageState(it) : sm?.status === 'running' ? 'working' : 'idle';
  const team = a?.team || sm?.team || null;
  const ctx = a?.ctx ?? (sm?.ctx && sm?.ctxWindow ? Math.round((100 * sm.ctx) / sm.ctxWindow) : null);
  return {
    sid: it?.sid || a?.sid || sm?.id, kind: it?.kind || 'claude', state: st,
    cwd: it?.cwd || a?.cwd || sm?.cwd || '',
    title: tidyText(it?.name || a?.name || sm?.brief?.task || sm?.title || 'Untitled session'),
    ask: st === 'needs' ? tidyText(it?.waiting || a?.waiting?.text || '') : '',
    options: (st === 'needs' && (it?.options?.length ? it.options : a?.waiting?.options)) || [],
    headline: tidyText(it?.headline || a?.headline || sm?.brief?.headline || ''),
    doing: tidyText(it?.doing || a?.doing || ''),
    said: tidyText(it?.said || a?.said || ''),
    host: hostWords(it?.host || a?.entrypoint || sm?.entrypoint, a?.headless),
    startedAt: it?.startedAt || a?.startedAt || sm?.startedAt || null,
    updatedAt: Math.max(it?.updatedAt || 0, a?.updatedAt || 0, sm?.updatedAt || 0),
    waitingSince: it?.waitingSince || it?.updatedAt || a?.updatedAt || 0,
    ctx: Number.isFinite(ctx) ? ctx : null,
    helpers: team ? { total: team.total ?? team.n ?? 0, running: team.running ?? 0 } : null,
    verdict: it?.verdict || null,
    xrepo: (sm?.xrepo || []).filter((x) => !x.sameRepo && (x.edited || 0) > 0).map((x) => ({ name: x.name, root: x.root, files: x.edited })),
  };
}
const nowText = (s) => s.doing || s.said || s.headline || s.title;
const bySession = (x, y) => RANK[x.state] - RANK[y.state] ||
  (x.state === 'needs' ? (x.waitingSince || 0) - (y.waitingSince || 0) : (y.updatedAt || 0) - (x.updatedAt || 0));

function buildModel() {
  const now = Date.now();
  const all = new Map();
  for (const it of state.stage) {
    if (isTest(it) || all.has(it.sid)) continue;
    all.set(it.sid, sessionOf(it, state.agents.get(it.sid), state.sessions.get(it.sid)));
  }
  for (const sm of state.sessions.values()) {
    if (all.has(sm.id) || isTest(sm) || now - (sm.updatedAt || 0) > 7 * DAY) continue;
    all.set(sm.id, sessionOf(null, state.agents.get(sm.id), sm));
  }
  for (const [sid, s] of state.extra) if (!all.has(sid)) all.set(sid, s);
  // A project is the outermost folder any session runs in: work in a sub-folder counts toward it.
  const deep = [...new Set([...all.values()].map((s) => s.cwd).filter((c) => c.split('/').length >= 5))].sort((x, y) => x.length - y.length);
  const rootOf = (cwd) => deep.find((r) => cwd === r || cwd.startsWith(r + '/')) || cwd || 'other';
  const P = new Map();
  for (const s of all.values()) {
    const root = /\/scratch-workspaces\//.test(s.cwd) ? 'scratch' : rootOf(s.cwd);
    s.root = root;
    s.sub = root !== 'scratch' && s.cwd.length > root.length ? s.cwd.slice(root.length + 1) : '';
    if (!P.has(root)) P.set(root, { root, name: root === 'scratch' ? 'scratch' : root.split('/').pop() || 'other', sessions: [] });
    P.get(root).sessions.push(s);
  }
  const named = new Map();
  for (const p of P.values()) named.set(p.name, (named.get(p.name) || 0) + 1);
  for (const p of P.values()) if (named.get(p.name) > 1) p.name = p.root.split('/').slice(-2).join('/');
  const list = [...P.values()];
  for (const p of list) {
    p.sessions.sort(bySession);
    const c = { needs: 0, working: 0, review: 0, idle: 0 };
    const same = new Map();
    for (const s of p.sessions) { s.project = p.name; c[s.state]++; same.set(s.title, (same.get(s.title) || 0) + 1); }
    // The same title twice in one project: say which folder (or when) each one is.
    for (const s of p.sessions) s.label = same.get(s.title) > 1 ? `${s.sub ? s.sub.split('/').pop() : age(s.updatedAt)} · ${s.title}` : s.title;
    p.counts = c;
    p.state = c.needs ? 'needs' : c.working ? 'working' : c.review ? 'review' : 'idle';
    p.last = Math.max(0, ...p.sessions.map((s) => s.updatedAt || 0));
    p.firstAsk = Math.min(Infinity, ...p.sessions.filter((s) => s.state === 'needs').map((s) => s.waitingSince || s.updatedAt || 0));
  }
  list.sort((x, y) => RANK[x.state] - RANK[y.state] || (x.state === 'needs' ? x.firstAsk - y.firstAsk : y.last - x.last));
  // Edits in another project on the board.
  const byRoot = new Map(list.map((p) => [p.root, p]));
  const byName = new Map(list.map((p) => [p.name, p]));
  for (const s of all.values()) {
    s.links = [];
    for (const x of s.xrepo) {
      const q = byRoot.get(x.root) || byName.get(x.name);
      if (q && q.name !== s.project) s.links.push({ to: q.name, files: x.files });
    }
  }
  state.all = all;
  state.projects = list;
  state.byName = byName;
}

function totals() {
  const c = { needs: 0, working: 0, review: 0, idle: 0 };
  for (const s of state.all.values()) c[s.state]++;
  return { ...c, sessions: state.all.size, projects: state.projects.length };
}

function story() {
  const of = (st) => [...state.all.values()].filter((s) => s.state === st);
  const newest = (x, y) => (y.updatedAt || 0) - (x.updatedAt || 0);
  return {
    needs: of('needs').sort((x, y) => (x.waitingSince || 0) - (y.waitingSince || 0)),
    working: of('working').sort(newest),
    review: of('review').sort(newest),
    idle: of('idle').sort(newest),
  };
}

async function loadLive() {
  const [stage, agents] = await Promise.all([api('/api/stage').catch(() => null), api('/api/agents').catch(() => null)]);
  if (stage) state.stage = stage.items || [];
  if (agents) state.agents = new Map((agents.items || []).map((a) => [a.sid, a]));
  return !!(stage || agents);
}

/** Fetch once, keep for `ttl`; `sum` is what the drawing depends on, so a refetch that changes
 *  nothing redraws nothing. */
function cached(map, key, ttl, fetcher, sum, force = false) {
  const hit = map.get(key);
  if (hit && !force && Date.now() - hit.at < ttl) return Promise.resolve(hit.data);
  const tag = (map === state.details ? 'd:' : 'r:') + key;
  if (state.loading.has(tag)) return state.loading.get(tag);
  const p = fetcher().then((data) => { map.set(key, { at: Date.now(), data, sum: sum(data) }); return data; })
    .finally(() => state.loading.delete(tag));
  state.loading.set(tag, p);
  return p;
}
const detailSum = (d) => JSON.stringify([(d?.changes || []).map((c) => [c.path, c.state, c.added, c.removed]), d?.brief?.needs_you, d?.brief?.headline,
  d?.brief?.next, d?.brief?.goal, d?.verdict?.headline, d?.reviewed]);
const repoSum = (r) => `${(r?.tree || []).length}|${r?.head || ''}|${r?.branch || ''}`;
const loadDetail = (s, force) => cached(state.details, s.sid, 20000, () => api(`/api/stage/${s.kind}/${encodeURIComponent(s.sid)}`), detailSum, force);
const loadRepo = (root, force) => (!root || root === 'scratch' || root === 'other' ? Promise.resolve(null)
  : cached(state.repos, root, 120000, () => api('/api/repo?cwd=' + encodeURIComponent(root)), repoSum, force));
let prefetchTimer = 0;
function prefetch(sid) {
  clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(() => {
    const s = state.all.get(sid);
    if (s) { loadDetail(s).catch(() => {}); loadRepo(s.root).catch(() => {}); }
  }, 120);
}

// ---- views -------------------------------------------------------------------------------
const EXPLAIN = {
  fleet: 'One block per project, one pin per session.',
  wheel: 'Each arc is a project; its sessions are written around it.',
  tree: 'Branches are the parts of the project. Squares are files this agent changed; faint dots are the rest.',
  whole: 'Each branch is a project; each leaf is one of its sessions.',
};
const shiftFor = (panelOpen) => clamp((300 + innerWidth - (panelOpen ? 400 : 40)) / 2 / innerWidth, 0.35, 0.65);
/** Screen pixels per world unit at the focus (the engine's own scale). */
const unitPx = () => Math.min(innerWidth * 0.62, innerHeight) * 0.31;
/** Half the width a tree may take, in world units, between the list and the panel. */
const halfFor = (panelOpen) => clamp(((innerWidth - 300 - (panelOpen ? 400 : 40)) / 2 - 36) / unitPx(), 0.8, 1.9);
/** The chip shrinks in a narrow window so the corner callouts keep clear of it. */
const chipScale = () => clamp((innerWidth - 340) / 1180, 0.72, 1.06);
/** The wheel's radius fits the room left after the names written around it. */
function wheelScale(panelOpen) {
  const room = Math.min((innerWidth - 300 - (panelOpen ? 400 : 40)) / 2, (innerHeight - 112) / 2) - 190;
  return clamp(room / (0.755 * unitPx()), 0.6, 1.25);
}
const SCENE = { sceneLeft: 300, sceneRight: 40 };

function setView(view, focus, sid) {
  const changed = state.view !== view || state.sid !== sid;
  state.view = view;
  state.focus = focus;
  state.sid = sid;
  if (focus) state.lastFocus = focus;
  if (sid) state.lastSid = sid;
  document.body.dataset.view = view;
  closeCard();
  rail();
  tabs();
  if (changed) { closeHandoff(); closePop(); }
  hud();
  dayHud();
  paintWork();
}

function show(scene, mode) {
  state.scene = scene;
  eng.show(scene, { mode });
  eng.select(baseSelection());
}
const baseSelection = () => (state.view === 'wheel' && state.focus ? ['p:' + state.focus] : state.area ? state.area.ids
  : state.view === 'machine' && state.handoff ? [state.handoff.startsWith('s:') ? state.handoff : 'l:' + state.handoff]
  : state.view === 'agent' && state.handoff ? [workSel(state.handoff)]
  : state.view === 'app' && state.handoff ? [appSel(state.handoff)] : []);
/** The mark on the App view that the open glass panel is about. */
const appSel = (h) => { const [, k, ...r] = h.split(':'), a = r.join(':'); return k === 'area' ? 'aa:' + a : k === 'group' ? 'ag:' + a : k === 'store' ? 'ast:' + a : k === 'step' ? 'as:' + a : 'a-root'; };
/** The mark on the close-up that the open glass panel is about. */
const workSel = (h) => { const [, k, ...r] = h.split(':'), a = r.join(':'); return k === 'node' ? 'n:' + a : k === 'call' ? 'c:' + a : k === 'move' ? 'mv:' + a : k === 'h' ? 'h:' + a : 'core'; };

const row = (s, text, meta) => `<a class="co-row is-${s.state}" href="#/s/${encodeURIComponent(s.sid)}${s.state === 'needs' ? '/reply' : ''}" data-sid="${esc(s.sid)}"><em>${esc(meta)}</em><i>${esc(cut(text, 110))}</i></a>`;
const more = (n) => (n > 0 ? `<a class="co-more" href="#/p">and ${n} more in the Project wheel</a>` : '');
const lede = (t) => `<span class="co-lede">${esc(t)}</span>`;

/** The four corner callouts of the fleet: each says what its mark means and lists who it is. */
function fleetCallouts(st) {
  const out = [], notes = [];
  const { needs, working, review, idle } = st;
  if (needs.length) {
    out.push({ corner: 'tl', sids: needs.map((s) => s.sid), tint: TINT.AMBER, cls: 'is-needs', big: `${plural(needs.length, 'agent needs', 'agents need')} you`,
      small: lede('Amber diamonds. Each one has stopped until you answer; oldest first.') +
        needs.slice(0, 3).map((s) => row(s, s.ask || s.headline || s.label, `${s.project} · waiting ${age(s.waitingSince || s.updatedAt)}`)).join('') + more(needs.length - 3) });
  } else notes.push({ corner: 'tl', big: 'Nobody needs you', small: 'Every agent can carry on on its own.' });
  if (working.length) {
    out.push({ corner: 'tr', sids: working.map((s) => s.sid), tint: TINT.TEAL, cls: 'is-working', big: `${plural(working.length, 'agent is', 'agents are')} working`,
      small: lede('Teal light runs along a pin’s line while its agent works.') +
        working.slice(0, 3).map((s) => row(s, nowText(s), `${s.project} · ${cut(s.label, 34)}`)).join('') + more(working.length - 3) });
  } else notes.push({ corner: 'tr', big: 'Nothing is working', small: 'No agent is running right now.' });
  if (review.length) {
    out.push({ corner: 'br', sids: review.map((s) => s.sid), tint: TINT.WHITE, cls: 'is-review', big: `${plural(review.length, 'result')} to review`,
      small: lede('White rings. The work is done and waits for your check.') +
        review.slice(0, 3).map((s) => row(s, s.label, `${s.project} · done ${ago(s.updatedAt)}`)).join('') + more(review.length - 3) });
  } else notes.push({ corner: 'br', big: 'Nothing to review', small: 'Finished work waits here until you check it.' });
  if (idle.length) {
    const names = [...new Set(idle.map((s) => s.project))];
    out.push({ corner: 'bl', sids: idle.map((s) => s.sid), tint: TINT.WHITE, cls: 'is-idle', big: `${plural(idle.length, 'session is', 'sessions are')} quiet`,
      small: lede(`Small slate dots. Nothing running, nothing waiting: ${listWords(names)}.`) });
  } else notes.push({ corner: 'bl', big: 'No quiet sessions', small: 'Every session this week is busy or waiting.' });
  return { out, notes };
}

function routes() {
  const pairs = new Map();
  for (const s of state.all.values()) for (const L of s.links) pairs.set(s.project + '|' + L.to, (pairs.get(s.project + '|' + L.to) || 0) + L.files);
  return [...pairs].map(([k, files]) => { const [a, b] = k.split('|'); return { a, b, files }; });
}

const statusCounts = (t) => [t.needs && `${t.needs} ${t.needs === 1 ? 'NEEDS' : 'NEED'} YOU`, t.working && `${t.working} WORKING`,
  t.review && `${t.review} TO REVIEW`].filter(Boolean).join(' · ') || 'ALL QUIET';

function fleetView(mode) {
  setView('fleet', null, null);
  panel(null);
  const { out, notes } = fleetCallouts(story());
  show(S.fleet({ cap: COUNT, projects: state.projects, routes: routes(), callouts: out, shift: shiftFor(false), k: chipScale(), ...SCENE }), mode);
  showNotes(notes, mode);
  const t = totals();
  const ready = `FLEET READY // ${statusCounts(t)} // CHOOSE A PROJECT`;
  if (mode === 'launch') sequence([[0, `READING ${plural(t.sessions, 'SESSION')} IN ${plural(t.projects, 'PROJECT')}`], [1.3, ready]]);
  else say(ready, mode);
  sound.morph(mode);
}

// ---- machine -------------------------------------------------------------------------------
// The home: this Mac as a chip, one block for each session that is On (agent_player/machine.py
// decides On and Off, and measures CPU, memory, processes and quota burn).
const MSTATE = { needs: 'needs', stuck: 'needs', working: 'working', waiting: 'working', done: 'review' };
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n || 0));
const fmtMem = (mb) => (mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb || 0)} MB`);
/** Compact age for a block: 12m, 6h, 35h, 3d. */
function sage(t) {
  const m = Math.max(0, (Date.now() - (t || 0)) / 60000);
  return m < 60 ? `${Math.max(1, Math.round(m))}m` : m < 48 * 60 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}
const CLOCK = '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6"/><path d="M8 5v3.2l2.2 1.3"/></svg>';
const optText = (o) => (typeof o === 'string' ? o : o?.label || o?.text || '');

async function loadMachine() {
  try {
    state.machine = await api('/api/machine');
  } catch {
    return false;
  }
  return true;
}

/** A few words from the front of a text, cut at a word. With clause, only its first clause. */
function words(text, n, clause = true) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  if (clause) {
    const c = t.split(/\s[·|—–-]\s|[:;(]|\.\s/)[0].trim();
    if (c.length >= 8) t = c;
  }
  if (t.length <= n) return t;
  const at = t.lastIndexOf(' ', n - 1);
  return (at > n * 0.5 ? t.slice(0, at) : t.slice(0, n - 1)).replace(/[\s,.;:·–—-]+$/, '') + '…';
}
/** The question in an agent's message: the sentence with its first question mark, else its opening. */
function askWords(text, n) {
  const t = String(text || '').replace(/\s+/g, ' ').trim(), q = t.indexOf('?');
  if (q > 0) {
    const from = Math.max(t.lastIndexOf('. ', q) + 2, t.lastIndexOf(': ', q) + 2, 0);
    const sent = t.slice(from, q + 1).trim();
    if (sent.length >= 8) return words(sent, n, false);
  }
  return words(t, n);
}

/** Which session leads a window's block: the one working, else the one waiting on you, the one to
 *  review, the one resting; the most recent first. */
const LEAD = { working: 4, needs: 3, review: 2, idle: 1 };
const ICON = {
  cpu: '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><rect x="4.5" y="4.5" width="7" height="7" rx="1"/><path d="M6.5 2v2.5M9.5 2v2.5M6.5 11.5V14M9.5 11.5V14M2 6.5h2.5M2 9.5h2.5M11.5 6.5H14M11.5 9.5H14"/></svg>',
  tok: '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5 2.5 5.2 8 8l5.5-2.8zM2.5 8 8 10.8 13.5 8M2.5 10.8 8 13.5l5.5-2.7"/></svg>',
  ask: '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.6 13.4 8 8 13.4 2.6 8z"/></svg>',
};
/** A block's label, as on the mock: the window's name, what its lead agent is on in a few words, and
 *  one line of numbers. More than one agent in the window adds how many. */
function blockLabel(B) {
  const a = B.lead, s = a.s, n = B.sessions.length;
  // The name, and ×N when the window runs more than one agent (each one is a lit tile on the block).
  const proj = `<em>${esc(cut(B.project, 22))}/${n > 1 ? `<sup>×${n}</sup>` : ''}</em>`;
  const title = (k) => { const t = titleWords(s?.label || a.title, k); return t ? `<b>${esc(t)}</b>` : ''; };
  // As on the mock: a mark above a window that waits on you; the working one's CPU and memory, then
  // its tokens; a finished one's result and a way to see its changes.
  if (a.state === 'needs') return `<i class="mk-ic">${ICON.ask}</i>${proj}<span>${CLOCK}${sage(s?.waitingSince || a.waitingSince || a.updatedAt)}</span>`;
  if (a.state === 'working') {
    const mem = fmtMem(B.memMB).split(' ');
    return `${proj}${title(18)}<span>${ICON.cpu}<i>${Math.round(B.cpu)}<small>%</small></i><s></s><i>${mem[0]}<small>${mem[1] || ''}</small></i></span>`
      + (B.tokens ? `<span>${ICON.tok}<i>${fmtTok(B.tokens)}</i></span>` : '');
  }
  if (a.state === 'review') {
    const t = titleWords(s?.label || a.title, 15);
    return `${proj}<b>${esc(t)}${B.tokens ? ` <small>${fmtTok(B.tokens)}</small>` : ''}</b><a class="see" href="#/tree/${encodeURIComponent(a.sid)}">See changes</a>`;
  }
  return `${proj}<span>${sage(a.updatedAt)}</span>`;
}
/** A title in two or three whole words, never cut mid-word and with no trailing "…" or "and". */
function titleWords(text, n) {
  const t = String(text || '').replace(/…$/, '').replace(/\s+/g, ' ').trim().split(/\s[·|—–-]\s|[:;(,]|\.\s/)[0].trim();
  const out = [];
  for (const w of t.split(' ')) {
    if (out.length && (out.join(' ') + ' ' + w).length > n) break;
    out.push(w);
  }
  while (out.length > 1 && /^(and|or|the|a|an|to|of|for|with|in|on|at|from|by|into)$/i.test(out[out.length - 1])) out.pop();
  return out.join(' ').slice(0, n + 4);
}

function askActs(sid, opts) {
  const job = state.pending.get(sid);
  if (job) return `<span class="co-sending">Sending “${esc(cut(job.text, 26))}” in ${job.left}s</span><button type="button" data-mcancel="${esc(sid)}">Cancel</button>`;
  // Two buttons, as on the mock: its first two answers, or one and Reply…, or Reply… alone.
  const btn = (o, i) => `<button type="button" class="${i ? '' : 'is-first'}" title="${esc(o)}" data-msay="${esc(o)}" data-sid="${esc(sid)}">${esc(words(o, 16))}</button>`;
  const reply = `<a class="co-btn${opts.length ? '' : ' is-first'}" href="#/s/${encodeURIComponent(sid)}/reply">Reply…</a>`;
  return opts.length >= 2 ? opts.slice(0, 2).map(btn).join('') : (opts.length ? btn(opts[0], 0) : '') + reply;
}
function askCallout(a, s) {
  const opts = (s?.options?.length ? s.options : a.options || []).map(optText).filter(Boolean).slice(0, 3);
  a.opts = opts;
  return {
    big: `<span title="${esc(s?.ask || a.waiting || '')} (${esc(a.project)}, waiting ${esc(age(s?.waitingSince || a.waitingSince || a.updatedAt))})">${esc(askWords(s?.ask || a.waiting || 'Waiting on you', 30))}</span>`,
    small: `<span class="co-acts" data-acts="${esc(a.sid)}">${askActs(a.sid, opts)}</span>`,
  };
}
/** The countdown of a send shows where its buttons were, without redrawing the chip. */
function paintAsk(sid) {
  const el = document.querySelector(`.co-acts[data-acts="${CSS.escape(sid)}"]`);
  const a = state.mAgents?.get(sid);
  if (el && a) el.innerHTML = askActs(sid, a.opts || []);
}

function railHtml(q) {
  const name = q.provider === 'codex' ? 'Codex' : 'Claude';
  const short = (n) => (n === '5 h' ? '5h' : n === 'week' ? '7d' : n);
  const part = (l) => (l.stale ? `<b class="is-stale" title="${esc(l.name)} was ${Math.round(l.pct)}%${q.seenAt ? `, ${esc(age(q.seenAt))} ago` : ''}">${short(l.name)} ?</b>`
    : `<b class="${l.pct >= 90 ? 'is-hot' : ''}">${short(l.name)} <i>${Math.round(l.pct)}%</i></b>`);
  return `<span>${name}</span>${q.limits.map(part).join('')}`;
}

/** The chip's model: each session that is On, then one block per project window with its sessions
 *  inside, the busiest leading, and the helpers they started (sub-agents and Codex runs). */
function machineModel() {
  const snap = state.machine;
  const agents = [];
  state.mAgents = new Map();
  for (const r of snap?.agents || []) {
    if (isTest(r)) continue;
    const sid = r.kind === 'codex' ? String(r.id).replace(/^codex:/, '') : r.id;
    const s = state.all.get(sid);
    const a = {
      id: r.id, sid, kind: r.kind, project: s?.project || r.project, title: r.title, state: s ? s.state : MSTATE[r.state] || 'idle',
      cpu: r.cpu || 0, memMB: r.memMB || 0, processes: r.processes || 0, open: !!r.open, burn: r.burn || {},
      share: r.burn?.share || 0, perMin: r.burn?.perMin || 0, updatedAt: r.updatedAt, waitingSince: r.waitingSince,
      waiting: r.waiting, options: r.options, why: r.why,
    };
    a.s = s;
    agents.push(a);
    state.mAgents.set(sid, a);
  }
  const links = snap?.links || [];
  for (const l of links) l.html = `<b>${esc(words(l.name, 18))}</b>`;
  state.mLinks = new Map(links.map((l) => [l.id, l]));
  // A Codex run a session started is that session's helper, inside its window, not a window of its own.
  const ids = new Set(agents.map((a) => a.id));
  const helperRun = new Set(links.filter((l) => l.child && ids.has(l.lead)).map((l) => l.child));
  const byProj = new Map();
  for (const a of agents) {
    if (helperRun.has(a.id)) continue;
    if (!byProj.has(a.project)) byProj.set(a.project, []);
    byProj.get(a.project).push(a);
  }
  const blocks = [];
  for (const [project, list] of byProj) {
    list.sort((x, y) => LEAD[y.state] - LEAD[x.state] || (y.updatedAt || 0) - (x.updatedAt || 0));
    const mine = new Set(list.map((a) => a.id));
    const helpers = links.filter((l) => mine.has(l.lead))
      .sort((x, y) => (x.state === 'working' ? 0 : 1) - (y.state === 'working' ? 0 : 1) || (y.updatedAt || 0) - (x.updatedAt || 0));
    const sum = (k) => list.reduce((t, a) => t + (a[k] || 0), 0);
    const runs = helpers.filter((l) => l.kind === 'codex'), own = list.filter((a) => a.kind === 'codex');
    const codexTok = runs.reduce((t, l) => t + (l.tokens || 0), 0) + own.reduce((t, a) => t + (a.burn.tokens || 0), 0);
    const B = {
      id: 'b:' + project, project, lead: list[0], sessions: list, helpers, state: list[0].state,
      cpu: sum('cpu'), memMB: sum('memMB'), processes: sum('processes'), open: list.some((a) => a.open),
      share: list.filter((a) => a.kind !== 'codex').reduce((t, a) => t + a.share, 0), perMin: sum('perMin'),
      tokens: list.reduce((t, a) => t + (a.burn.tokens || 0), 0),
      claudeLive: list.some((a) => a.kind !== 'codex' && a.state === 'working' && a.perMin > 0),
      needs: list.filter((a) => a.state === 'needs'),
      codex: runs.length || own.length ? {
        live: runs.some((l) => l.state === 'working') || own.some((a) => a.state === 'working'),
        share: clamp(codexTok / 4e6, 0.14, 1), perMin: own.reduce((t, a) => t + a.perMin, 0) || 2e4, runs, own, tokens: codexTok,
      } : null,
    };
    B.html = blockLabel(B);
    if (B.needs.length) B.ask = askCallout(B.needs[0], B.needs[0].s);
    blocks.push(B);
  }
  state.mBlocks = new Map(blocks.map((B) => [B.project, B]));
  state.md = { agents, blocks, links };
  const quotas = {};
  for (const q of snap?.quotas || []) {
    const lim = (name) => q.limits.find((l) => l.name === name) || null;
    quotas[q.provider] = { fiveHour: lim('5 h'), week: lim('week'), html: railHtml(q) };
  }
  return { agents, blocks, quotas, links };
}

/** Vesper's one line about the machine, as on the mock: who spends most, against everything spent. */
function machineLine(md) {
  const top = [...md.blocks].sort((x, y) => y.share - x.share)[0];
  const all = md.blocks.reduce((t, B) => t + B.tokens, 0);
  const needs = md.blocks.reduce((t, B) => t + B.needs.length, 0);
  const text = top && top.share > 0 ? `${top.project} used ${Math.round(top.share * 100)}%.` : 'Nothing spent in 5 h.';
  return { text, sub: top && all ? `${fmtTok(top.tokens)} / ${fmtTok(all)} · 5h` : '', needs, top };
}

/** The board's size for this window: as wide as it can be with room for the HUD round it. The
 *  engine's unit is min(W·0.62, H)·0.31 px; the board is 3.17 units across and ~1.95 tall. */
function machineScale() {
  const unit = Math.min(innerWidth * 0.62, innerHeight) * 0.31;
  return clamp(Math.min((innerWidth - 170) / (3.17 * unit), (innerHeight - 178) / (1.9 * unit)), 0.7, 1.7);
}
/** Where the question cards hang: under the On/Off switch and New session. */
const askAt = () => ({ l: [40, 146], r: [-40, 146] });

function machineView(mode) {
  setView('machine', null, null);
  panel(null);
  showNotes([], mode);
  const md = machineModel();
  show(S.machine({ cap: COUNT, ...md, shift: 0.5, k: machineScale(), askAt: askAt(), sceneLeft: 40, sceneRight: 40 }), mode);
  hud();
  say('', 'quiet');
  sound.morph(mode);
}

// ---- work: one agent, close up -------------------------------------------------------------------
// The Machine's block, opened: one session's agent seen corner-on. Its last sixteen tool calls are
// the tiles on top (rose failed, the newest at the front corner), its last twelve moves the ring
// around it (the current one at the top), how it is going the five arcs outside, and what it works
// with the boxes around it, joined by traces that carry light the way the work flows. Everything on
// it opens in the glass panel; the frame around it says where it is, whether it is on track, and
// lets you open the session or tell it what to do next.

const WORK_WINDOW = 200;
const agentData = new Map();
/** The session's last 200 steps with its moves and failures, fetched again once it has moved on
 *  (at most every 3 s while it works). */
function loadAgent(s, force = false) {
  const steps = state.sessions.get(s.sid)?.steps ?? 0;
  const hit = agentData.get(s.sid);
  if (hit && !force && (hit.steps === steps || Date.now() - hit.at < 3000)) return Promise.resolve(hit.data);
  const tag = 'a:' + s.sid;
  if (state.loading.has(tag)) return state.loading.get(tag);
  const p = api(`/api/sessions/${encodeURIComponent(s.sid)}?since=${Math.max(0, steps - WORK_WINDOW)}`)
    .catch(() => null)
    .then((data) => { agentData.set(s.sid, { at: Date.now(), steps, data }); return data; })
    .finally(() => state.loading.delete(tag));
  state.loading.set(tag, p);
  return p;
}

const WICON = {
  folder: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.8 4.2h4.3l1.5 1.5h6.6v6.6H1.8z"/></svg>',
  file: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.8 1.8h5.4l3 3v9.4H3.8z"/><path d="M9.2 1.8v3h3M6 8.6h4M6 11h4"/></svg>',
  term: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.2"/><path d="m4.6 6.4 2 1.6-2 1.6M8.4 10.2h3"/></svg>',
  web: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.2"/><path d="M1.8 6h12.4M4 4.4h.1M5.6 4.4h.1"/></svg>',
  agents: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="3.6" r="1.6"/><circle cx="12" cy="3.6" r="1.6"/><circle cx="8" cy="12.6" r="1.6"/><path d="M4 5.2c0 3 4 2.6 4 5.8M12 5.2c0 3-4 2.6-4 5.8"/></svg>',
  tool: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.4 2.2a3.2 3.2 0 0 0-3.2 4.3L2.2 11.5l2.3 2.3 5-5a3.2 3.2 0 0 0 4.3-3.2l-2 1.2-1.9-.6-.6-1.9z"/></svg>',
  open: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 11 11 5M6 4.6h5.4V10"/></svg>',
  alert: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="M8 4.6v4.2M8 10.9v.3"/></svg>',
  ok: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="m5.3 8.2 1.8 1.8 3.6-3.8"/></svg>',
  wait: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.9 14.1 8 8 14.1 1.9 8z"/></svg>',
  rest: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="M5.6 8h4.8"/></svg>',
};

// Commands that check the work: tests, linters, type checks and builds.
const CHECK_RE = /(?:^|[\s;&|/(])(?:pytest|jest|vitest|mocha|eslint|ruff|flake8|pylint|mypy|tsc|swiftlint|ktlint|xcodebuild|check\.sh|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|build|check|typecheck)|cargo\s+(?:test|check|build|clippy)|go\s+(?:test|vet|build)|flutter\s+(?:test|analyze|build)|dart\s+(?:test|analyze)|swift\s+(?:test|build)|\.?\/?gradlew\s+\S*(?:test|lint|build|assemble)|python3?\s+-m\s+(?:pytest|unittest|mypy|ruff))\b/i;
const checkKind = (cmd) => (/lint|eslint|ruff|flake8|pylint|clippy|analyze|\bvet\b|swiftlint|ktlint/i.test(cmd) ? 'lint'
  : /test|pytest|jest|vitest|mocha|unittest/i.test(cmd) ? 'tests' : /tsc|typecheck|mypy/i.test(cmd) ? 'types' : 'builds');
const CHECK_WORD = { lint: 'Lint', tests: 'Tests', types: 'Type checks', builds: 'Builds', mixed: 'Checks' };

// The first real command in a line of shell: past cd, export, variable assignments and comments.
const SHELL_SKIP = /^(?:cd|pushd|popd|export|set|source|unset|alias|true|false|echo|printf|sleep|wait|trap|local|read|mkdir|rm|cp|mv|touch|chmod|open|for|do|done|if|then|fi|while)$/;
function shellWords(cmd) {
  for (const seg of String(cmd || '').split(/\n|&&|\|\||;|\|/)) {
    const c = seg.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s*)+/, '').replace(/^(?:sudo|time|nohup|exec|env|command)\s+/, '');
    if (!c || c.startsWith('#')) continue;
    const w = c.split(/\s+/);
    const p = w[0].replace(/^.*\//, '').replace(/^["'(]+|["')]+$/g, '');
    if (!p || SHELL_SKIP.test(p) || /^[^a-z0-9._-]/i.test(p)) continue;
    return { p, w };
  }
  return null;
}
/** The program a shell command runs, in a word or two: "flutter build", "check.sh", "git push". */
function program(cmd) {
  const sw = shellWords(cmd);
  if (!sw) return null;
  const { p, w } = sw;
  const next = w[1] && !w[1].startsWith('-') ? w[1].replace(/^.*\//, '') : '';
  if (/^(?:npm|pnpm|yarn|bun|npx|cargo|go|flutter|dart|git|gh|make|swift|docker|uv|pip3?|brew|xcrun)$/.test(p) && next) {
    return `${p} ${next === 'run' && w[2] ? w[2].replace(/^.*\//, '') : next}`;
  }
  if (/^(?:python3?|node|bash|sh|zsh|ruby|deno)$/.test(p) && next && /\.\w+$/.test(next)) return next;
  return p;
}
// Shell tools that only look at files (or edit them in place): the box is the folder, not the tool.
const FILE_UTILS = /^(?:cat|head|tail|sed|grep|egrep|rg|ls|find|wc|awk|jq|diff|stat|file|tree|du|sort|uniq|cut|xxd|od|strings|plutil|sips|mdls)$/;
const homePath = (x) => String(x || '').replace(/^\/Users\/[^/]+\//, '~/').replace(/\/+$/, '');
/** The folder a path is in, named as you would say it: "screens/", or the project's own name. */
function folderThing(path, s, dir, isDir) {
  const p = homePath(path), cwd = homePath(s.cwd);
  if (/^\/(?:private\/)?(?:tmp|var\/folders)\//.test(p)) return { key: 'f:scratch', type: 'folder', name: 'scratchpad/', folder: p, file: null, path, dir };
  const rel = cwd && p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p === cwd ? '' : null;
  const full = rel ?? p, k = full.lastIndexOf('/');
  const folder = isDir ? full : k > 0 ? full.slice(0, k) : rel == null ? full : '';
  const file = isDir ? null : full.slice(k + 1);
  return { key: 'f:' + (folder || '.'), type: 'folder', name: folder ? `${folder.split('/').pop()}/` : `${s.project}/`, folder, file, path, dir };
}

/** A file or folder name in n letters that still says what it is: "047d04ad….jsonl", "long-name….py". */
function cutName(name, n) {
  name = String(name || '');
  if (name.length <= n) return name;
  const m = name.match(/^(.+?)(\.[A-Za-z0-9]{1,8}|\/)$/);
  const room = m ? n - m[2].length - 1 : 0;
  if (room < 4) return cut(name, n);
  // an id (a uuid or a long hex run) says nothing past its first part
  const id = m[1].match(/^([0-9a-f]{8})[-_]?[0-9a-f-]{8,}$/i);
  let head = id ? id[1] : m[1].slice(0, room);
  const k = Math.max(head.lastIndexOf('-'), head.lastIndexOf('_'), head.lastIndexOf('.'), head.lastIndexOf(' '));
  if (!id && k >= 4) head = head.slice(0, k);
  return head + '…' + m[2];
}

/** A tool's MCP server in plain words: "Chrome", "Google Sheets". */
function mcpName(tool) {
  const srv = String(tool).split('__')[1] || 'tool';
  if (/chrome/i.test(srv)) return 'Chrome';
  if (/computer/i.test(srv)) return 'Computer';
  return srv.replace(/^claude[_-]ai[_-]/i, '').replace(/^claude[_-]/i, '').replace(/[_-]+/g, ' ').trim() || 'tool';
}

const SKIP_TOOLS = /^(?:ToolSearch|Skill|AskUserQuestion|TodoWrite|ExitPlanMode|EnterPlanMode|ScheduleWakeup|Cron\w+|ListAgents|PushNotification|Workflow|ReportFindings|SubagentHandback|CrossSessionMessage)$/;

/** What one call worked with: a folder or file, a program, the web, sub-agents or an MCP server. */
function thingOf(st, s) {
  const tool = st.tool || '';
  if (SKIP_TOOLS.test(tool)) return null;
  if (/^mcp__/.test(tool)) {
    const name = mcpName(tool);
    return { key: 'm:' + name, type: name === 'Chrome' ? 'web' : 'tool', name, dir: 'both' };
  }
  if (/^(?:Agent|Task|SendMessage|TaskStop|TaskOutput)$/.test(tool)) return { key: 'agents', type: 'agents', name: 'Sub-agents', dir: 'out' };
  if (/^(?:WebSearch|WebFetch)$/.test(tool)) return { key: 'web', type: 'web', name: 'Web', dir: 'in' };
  if (st.kind === 'run') {
    const sw = shellWords(st.detail);
    if (!sw) return null;
    if (FILE_UTILS.test(sw.p)) {
      const cmd = String(st.detail || ''), path = (st.paths || [])[0] || (cmd.match(/^\s*cd\s+("[^"]+"|'[^']+'|\S+)/)?.[1] || '').replace(/^["']|["']$/g, '');
      if (!path) return null;
      const writes = (sw.p === 'sed' && /\s-i\b/.test(cmd)) || (sw.p === 'cat' && />/.test(cmd));
      return folderThing(path, s, writes ? 'out' : 'in', !/\.\w{1,8}$/.test(path));
    }
    const p = program(st.detail);
    return p ? { key: 'x:' + p, type: 'term', name: p, dir: 'both' } : null;
  }
  const path = st.file || (st.paths || [])[0];
  if (!path) return null;
  return folderThing(path, s, st.kind === 'edit' ? 'out' : 'in', !st.file && !/\.\w{1,8}$/.test(path));
}

const SLOT_PREF = { term: ['tr', 'br', 'tl', 'bl', 'b'], folder: ['bl', 'b', 'tl', 'br', 'tr'], web: ['tl', 'tr', 'bl', 'br', 'b'],
  tool: ['tl', 'tr', 'br', 'bl', 'b'], agents: ['tl', 'b', 'tr', 'bl', 'br'] };
const NODE_WORD = { live: 'In use now', bad: 'Its last call here failed', ok: 'Used in the last 200 steps', idle: 'Not used lately' };

/** Everything the close-up shows, from the session (s) and its last 200 steps (d). */
function agentModel(s, d) {
  const sm = state.sessions.get(s.sid) || {};
  const list = d?.stepList || [];
  const calls = list.filter((st) => st.tool);
  const byI = new Map(list.map((st) => [st.i, st]));
  const working = s.state === 'working';

  // Tiles: the last sixteen calls.
  const last16 = calls.slice(-16);
  const tiles = last16.map((st, j) => ({ ok: st.ok !== false, fresh: (j + 1) / last16.length, hit: 'c:' + st.i, i: st.i }));

  // The ring: the last twelve moves.
  const moveList = (d?.moves || []).slice(-12);
  const moves = moveList.map((mv) => ({ id: mv.i, hit: 'mv:' + mv.i, fails: mv.fails, running: mv.running }));
  const lastCall = calls[calls.length - 1];
  const cur = moveList[moveList.length - 1];
  const nowRaw = s.state === 'needs' ? 'Waiting on you'
    : working ? (s.doing || (lastCall?.desc ? lastCall.label : '') || cur?.intent || '')
    : (lastCall?.desc ? lastCall.label : '') || cur?.intent || s.headline || '';
  const now = nowRaw ? esc(words(tidyText(nowRaw).replace(/[`*_[\]]/g, ''), 34)) : '';

  // The five arcs.
  const last50 = calls.slice(-50);
  const fails50 = last50.filter((st) => st.ok === false);
  const interrupts = list.filter((st) => st.kind === 'interrupt');
  const checks = list.filter((st) => st.kind === 'run' && CHECK_RE.test(' ' + (st.detail || '')) && st.ok != null)
    .map((st) => ({ st, kind: checkKind(st.detail || ''), ok: st.ok !== false }));
  const last12 = checks.slice(-12);
  const kinds = new Set(last12.map((c) => c.kind));
  const ckWord = CHECK_WORD[kinds.size === 1 ? [...kinds][0] : kinds.size ? 'mixed' : 'mixed'];
  const ckFail = last12.filter((c) => !c.ok).length, ckLastBad = last12.length && !last12[last12.length - 1].ok;
  const from = d?.stepsFrom ?? 0;
  const stories = (d?.failures || []).filter((f) => f.i >= from);
  const repeats = stories.reduce((t, f) => t + Math.max(0, (f.tries || 1) - 1), 0);
  const ctxPct = sm.ctx && sm.ctxWindow ? Math.round((100 * sm.ctx) / sm.ctxWindow) : s.ctx;
  const pad = (arr, n) => [...arr.slice(-n), ...Array(Math.max(0, n - arr.length)).fill(false)];
  const ticksAt = (idx, n) => { const t = Array(n).fill(false); for (const i of idx) t[clamp(Math.floor(((i - from) / WORK_WINDOW) * n), 0, n - 1)] = true; return t; };
  const health = [
    { key: 'fails', at: 'top', ticks: last50.map((st) => (st.ok === false ? 'bad' : false)),
      tone: fails50.length >= 3 ? 'bad' : fails50.length ? 'warn' : 'ok',
      html: `<span>Failed tool calls</span><b>${fails50.length}/${last50.length || 0}</b>` },
    { key: 'interrupts', at: 'left', ticks: ticksAt(interrupts.map((st) => st.i), 12),
      tone: interrupts.length ? 'warn' : 'ok', html: `<b>${interrupts.length}</b><span>Your interrupts</span>` },
    { key: 'checks', at: 'right', ticks: pad(last12.map((c) => (c.ok ? true : 'bad')), 12),
      tone: ckLastBad ? 'bad' : ckFail ? 'warn' : 'ok',
      html: last12.length ? `<span>${ckWord}</span><b>${ckFail || last12.length}</b><em>${ckFail ? 'failed' : 'passed'}</em>` : '<span>Checks</span><em>none yet</em>' },
    { key: 'repeats', at: 'bl', ticks: ticksAt(stories.filter((f) => (f.tries || 1) > 1).map((f) => f.i), 10),
      tone: repeats >= 3 ? 'bad' : repeats ? 'warn' : 'ok', html: `<span>Repeats</span><b>${repeats}</b>` },
    { key: 'context', at: 'br', ticks: Array.from({ length: 24 }, (_, i) => ((i + 0.5) / 24 < (ctxPct || 0) / 100 ? (i >= 19 ? 'bad' : true) : false)),
      tone: ctxPct >= 85 ? 'bad' : ctxPct >= 65 ? 'warn' : 'ok', html: `<span>Context</span><b>${ctxPct ?? '–'}%</b>` },
  ];

  // What it works with: the five things it used most, the latest counting most.
  const groups = new Map();
  calls.forEach((st, j) => {
    const th = thingOf(st, s);
    if (!th) return;
    let g = groups.get(th.key);
    if (!g) groups.set(th.key, (g = { ...th, calls: [], files: new Set(), reads: 0, writes: 0, runs: 0, fails: 0, score: 0 }));
    g.calls.push(st);
    if (th.file) g.files.add(th.file);
    if (st.kind === 'edit') g.writes++; else if (st.kind === 'run') g.runs++; else g.reads++;
    if (st.ok === false) g.fails++;
    g.score += 0.985 ** (calls.length - 1 - j);
    g.last = st;
  });
  const top = [...groups.values()].sort((x, y) => y.score - x.score).slice(0, 5);
  const free = new Set(['tl', 'tr', 'bl', 'br', 'b']);
  const nodes = [];
  for (const g of top) {
    const slot = SLOT_PREF[g.type].find((x) => free.has(x));
    free.delete(slot);
    // a folder with one file in it is that file
    if (g.type === 'folder' && g.files.size === 1) { g.name = [...g.files][0]; g.type = 'file'; }
    if (g.type === 'folder' || g.type === 'file') g.dir = g.writes && !g.reads ? 'out' : g.reads && !g.writes ? 'in' : 'both';
    g.state = g.last.ok === false ? 'bad' : (working && (g.last === lastCall || g.last.ok == null)) ? 'live' : 'ok';
    const many = g.type === 'agents' || g.type === 'web' || g.type === 'tool';
    g.sig = `${g.calls.length}|${g.state}|${g.last.i}`;
    nodes.push({ id: g.key, slot, state: g.state, dir: g.dir, icon: WICON[g.type === 'file' ? 'file' : g.type],
      html: `<em>${esc(g.type === 'folder' || g.type === 'file' ? cutName(g.name, 24) : cut(g.name, 24))}${many && g.calls.length > 1 ? `<sup>×${g.calls.length}</sup>` : ''}</em>` });
  }

  // The verdict, as on the mock: on track, needs a look, stuck, or waiting on you.
  const tail = calls.slice(-3);
  let verdict;
  if (s.state === 'needs') verdict = { tone: 'needs', word: 'Waiting on you', why: '' };
  else if (working && tail.length === 3 && tail.every((st) => st.ok === false)) verdict = { tone: 'bad', word: 'Stuck', why: 'its last 3 calls failed' };
  else if (ckLastBad && ckFail >= 2) verdict = { tone: 'bad', word: 'Needs a look', why: `${ckWord.toLowerCase()} failing ${ckFail}×` };
  else if (fails50.length >= 5) verdict = { tone: 'bad', word: 'Needs a look', why: `${fails50.length} of its last ${last50.length} calls failed` };
  else if (repeats >= 3) verdict = { tone: 'bad', word: 'Needs a look', why: `it repeated failing calls ${repeats}×` };
  else if (ctxPct >= 85) verdict = { tone: 'bad', word: 'Needs a look', why: `its context is ${ctxPct}% full` };
  else if (working) verdict = { tone: 'ok', word: 'On track', why: fails50.length ? `${fails50.length} of ${last50.length} calls failed, then recovered` : `no failed calls in the last ${last50.length}` };
  else if (s.state === 'review') verdict = { tone: 'ok', word: 'Finished', why: 'its result is ready to review' };
  else verdict = { tone: 'rest', word: 'Resting', why: `last active ${ago(s.updatedAt) || 'a while ago'}` };

  return { s, d, sm, list, calls, byI, tiles, moves, moveList, now, health, groups: new Map(top.map((g) => [g.key, g])), nodes, verdict,
    fails50, last50, interrupts, checks: last12, ckWord, stories, repeats, ctxPct };
}

/** Pixels per world unit, and where the boxes sit, so the arcs, the boxes and their names fit
 *  between the header and the strip at the bottom. */
function agentLayout() {
  const W = innerWidth, H = innerHeight, sinT = Math.sin(S.AG_TILT);
  const s = Math.min((H - 232) / 2.06, (W / 2 - 190) / 1.47, 380);
  const top = 86, up = (S.AG.RH + 0.075) * sinT * s + 36;
  const cy = top + up, half = S.AG.NODE * 2 * Math.SQRT1_2 * sinT * s;
  const nodeY = clamp(cy - 204 - half, 0.34 * s, 0.62 * s);
  return {
    k: s / unitPx(), lift: cy / H - 0.5, nodeY, nodeB: 0.9 * s,
    nodeX: clamp(W / 2 - 200, 1.5 * s, 640),
    // the two top boxes are named above them, as on the mock, when that clears the header
    labelsUp: cy - nodeY - half - 34 >= 196,
  };
}

/** Where the close-up sits: in the middle, or, while a glass panel is open on the right, beside
 *  it and smaller, between the title and the strip, so every box stays in view and can be clicked. */
function workFrame() {
  const L = agentLayout();
  if (state.view !== 'agent' || !state.handoff) return { shift: 0.5, fit: 1, lift: L.lift };
  const W = innerWidth, H = innerHeight, s = L.k * unitPx(), gap = 20;
  const ho = $('#handoff').getBoundingClientRect();
  const right = (ho.width ? ho.left : W - 464) - gap;
  // half its width: out to the side boxes and their names
  const half = L.nodeX + Math.max(S.AG.NODE * Math.SQRT2 * s, 100) + 16;
  // its height: what scales, and the names above and below it, which keep their size
  const tall = 2.06 * s - 72;
  const head = $('#work .wk-head').getBoundingClientRect(), strip = $('#work .wk-strip').getBoundingClientRect();
  const y0 = (head.height ? head.bottom : 180) + 14, y1 = (strip.height ? strip.top : H - 90) - 8;
  const fit = clamp(Math.min((right - gap) / (2 * half), (y1 - y0 - 72) / tall), 0.55, 1);
  const top = y0 + Math.max(0, y1 - y0 - (fit * tall + 72)) / 2;
  const cy = top + 36 + fit * (S.AG.RH + 0.075) * Math.sin(S.AG_TILT) * s;
  return { shift: (gap + right) / 2 / W, fit, lift: cy / H - 0.5 };
}

function agentView(sid, mode, reply = false) {
  let s = state.all.get(sid);
  if (!s) {
    const sm = state.sessions.get(sid);
    if (!sm) { location.replace('#/'); return; }
    state.extra = new Map([[sid, sessionOf(null, state.agents.get(sid), sm)]]);
    buildModel();
    s = state.all.get(sid);
    if (!s) { location.replace('#/'); return; }
  }
  setView('agent', s.project, sid);
  state.area = null;
  panel(null);
  showNotes([], mode);
  const have = agentData.has(sid);
  const draw = () => {
    if (state.sid !== sid || state.view !== 'agent') return;
    drawAgent(state.all.get(sid) || s, mode);
    if (reply) setTimeout(() => openComposer(), mode === 'quiet' ? 0 : 600);
    reply = false;
  };
  if (have || mode === 'quiet') draw();
  const before = agentData.get(sid)?.data?.stepList?.length + '|' + agentData.get(sid)?.steps;
  loadAgent(s).then(() => {
    if (state.sid !== sid || state.view !== 'agent') return;
    if (!have && mode !== 'quiet') { mode = 'morph'; draw(); return; }
    if (agentData.get(sid)?.data?.stepList?.length + '|' + agentData.get(sid)?.steps !== before) {
      state.signature = signature();
      drawAgent(state.all.get(sid) || s, 'quiet');
    }
  });
}

function drawAgent(s, mode) {
  const d = agentData.get(s.sid)?.data || null;
  const A = agentModel(s, d);
  state.agent = A;
  const L = agentLayout();
  show(S.agentCore({ cap: COUNT, S: unitPx(), state: s.state, tiles: A.tiles, moves: A.moves, now: A.now, health: A.health, nodes: A.nodes,
    k: L.k, lift: L.lift, nodeX: L.nodeX, nodeY: L.nodeY, nodeB: L.nodeB, labelsUp: L.labelsUp, ...workFrame() }), mode);
  paintWork(true);
  paintHandoff();
  say('', 'quiet');
  if (mode !== 'quiet') sound.morph(mode);
}

/** The frame around the close-up: where it is, how it is going, its numbers and what you can do. */
function paintWork(full = false) {
  const el = $('#work');
  const A = state.agent, s = A && state.all.get(state.sid);
  el.hidden = state.view !== 'agent' || !s;
  if (el.hidden) return;
  const a = state.mAgents?.get(s.sid), sm = state.sessions.get(s.sid) || {};
  if (full || el.dataset.sid !== s.sid) {
    el.dataset.sid = s.sid;
    $('#wkProj').textContent = `${s.project}/${s.sub ? s.sub + '/' : ''}`;
    $('#wkTitle').textContent = s.label;
    $('#wkTitle').title = s.headline || s.label;
    // The project's sessions: the two most recently active, and the rest behind "All".
    const p = state.byName.get(s.project);
    const recent = (p?.sessions || []).slice().sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0));
    const shown = recent.slice(0, 2);
    if (!shown.includes(s)) shown[1] = s;
    $('#wkSessions').innerHTML = recent.length > 1 ? shown.map((x) => `<a href="#/s/${encodeURIComponent(x.sid)}" class="is-${x.state}${x.sid === s.sid ? ' is-on' : ''}"${x.sid === s.sid ? ' aria-current="page"' : ''} title="${esc(x.label)}"><i></i>${esc(titleWords(x.label, 22))}</a>`).join('')
      + (recent.length > 2 ? `<button type="button" id="wkAll" aria-haspopup="dialog">All ${recent.length}</button>` : '') : '';
  }
  const v = A.verdict;
  const vIcon = v.tone === 'needs' ? WICON.wait : v.tone === 'bad' ? WICON.alert : v.tone === 'rest' ? WICON.rest : WICON.ok;
  let vHtml = `<p class="wk-v is-${v.tone}">${vIcon}<b>${esc(v.word)}</b></p>`;
  if (v.tone === 'needs') {
    const opts = (s.options || []).map(optText).filter(Boolean).slice(0, 3);
    if (a) a.opts = opts;
    vHtml += `<p class="wk-ask" title="${esc(s.ask)}">${esc(askWords(s.ask || 'It is waiting on you', 70))}</p><span class="co-acts" data-acts="${esc(s.sid)}">${askActs(s.sid, opts)}</span>`;
  } else if (v.why) vHtml += `<p class="wk-why">${esc(v.why)}</p>`;
  const vk = $('#wkVerdict');
  if (vk.dataset.html !== vHtml) { vk.innerHTML = vHtml; vk.dataset.html = vHtml; }
  // The strip: this session's processes on the Mac, its spend, its helpers.
  const sep = '<i class="wk-sep" aria-hidden="true"></i>';
  const mem = a?.open ? fmtMem(a.memMB).split(' ') : null;
  const helpers = s.helpers?.total ?? sm.subagents ?? 0;
  const stats = [
    `<span title="CPU its processes use now">${ICON.cpu}CPU <b class="${a?.open ? 'is-on' : ''}">${a?.open ? Math.round(a.cpu) + '%' : '–'}</b></span>`,
    `<span title="Memory its processes hold">${MEM_IC}<b>${mem ? mem[0] : '–'}</b>${mem ? `<small>${mem[1] || ''}</small>` : ''}</span>`,
    `<span><b>${a?.processes ?? 0}</b> ${a?.processes === 1 ? 'process' : 'processes'}</span>`,
    `<span>${ICON.tok}<b>${fmtTok(a?.burn?.tokens || 0)}</b> tokens in <b>5h</b></span>`,
    `<span title="Sub-agents it started">${BRANCH_IC}<b>${helpers}</b> ${helpers === 1 ? 'sub-agent' : 'sub-agents'}</span>`,
  ].join(sep);
  const st = $('#wkStats');
  if (st.dataset.html !== stats) { st.innerHTML = stats; st.dataset.html = stats; }
  $('#wkApp').href = '#/app/' + encodeURIComponent(s.sid);
  paintComposer();
}
const MEM_IC = '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="5" width="12" height="6" rx="1"/><path d="M4.5 11v2M7 11v2M9.5 11v2M12 11v2"/></svg>';
const BRANCH_IC = '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="5" cy="3.4" r="1.5"/><circle cx="5" cy="12.6" r="1.5"/><circle cx="11.4" cy="6" r="1.5"/><path d="M5 4.9v6.2M11.4 7.5c0 2.2-6.4 1.4-6.4 3.6"/></svg>';

// Continue…: a few words to the session, sent after a 4 s countdown you can cancel. A session active
// in the last hour gets them in a copy (the server forks it), and the box says so first.
function composerHtml(s) {
  const job = state.pending.get(s.sid);
  const fork = s.kind !== 'codex' && Date.now() - (s.updatedAt || 0) < 3600e3;
  if (job) return `<h3>Sending to ${esc(titleWords(s.label, 30))}</h3><p class="pn-sending">“${esc(cut(job.text, 80))}” goes in ${job.left}s</p>`
    + '<div class="pop-acts"><button type="button" data-wk-cancel>Cancel</button></div>';
  return `<h3>Continue ${esc(titleWords(s.label, 30))}</h3>`
    + `<p>${fork ? 'It was active in the last hour, so your words start a copy of it; this one keeps its place.' : 'Your words go to this session as its next message.'}</p>`
    + `<form data-wk-form><textarea rows="3" placeholder="What should it do next?">${esc(state.drafts.get(s.sid) || '')}</textarea>`
    + '<div class="pop-acts"><button type="button" data-wk-close>Close</button><button type="submit" class="is-first">Send</button></div></form>';
}
function openComposer() {
  const s = state.all.get(state.sid);
  if (!s || state.view !== 'agent') return;
  pop(composerHtml(s), $('#wkCont'));
  $('#pop').dataset.kind = 'composer';
  $('#pop textarea')?.focus();
}
function paintComposer() {
  const el = $('#pop');
  if (el.hidden || el.dataset.kind !== 'composer' || el.dataset.for !== 'wkCont') return;
  const s = state.all.get(state.sid);
  if (!s) return;
  const box = el.querySelector('textarea');
  if (box && document.activeElement === box && !state.pending.has(s.sid)) return;
  el.innerHTML = composerHtml(s);
}
$('#work').addEventListener('click', (e) => {
  const s = state.all.get(state.sid);
  if (!s) return;
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'wkCont' || b.id === 'wkAll') e.stopPropagation();
  if (b.id === 'wkOpen') openInDevin(s.cwd, s.project);
  else if (b.id === 'wkCont') { if (!$('#pop').hidden && $('#pop').dataset.for === 'wkCont') closePop(); else openComposer(); }
  else if (b.id === 'wkAll') {
    const p = state.byName.get(s.project);
    const rows = (p?.sessions || []).slice().sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0)).map((x) =>
      `<li><i class="mk mk-${x.state}"></i><span>${esc(cut(x.label, 60))}<small>${esc(WORD[x.state])} · ${esc(ago(x.updatedAt) || 'now')}</small></span><button type="button" data-go="${esc(x.sid)}">${x.sid === s.sid ? 'Shown' : 'Open'}</button></li>`).join('');
    pop(`<h3>${esc(s.project)}</h3><p>${plural(p?.sessions.length || 0, 'session')}, the most recent first.</p><ol>${rows}</ol>`, b);
    $('#pop').dataset.kind = 'sessions';
  } else if (b.dataset.msay != null && b.dataset.sid) queueSend(b.dataset.sid, b.dataset.msay);
  else if (b.dataset.mcancel) cancelSend(b.dataset.mcancel);
});
$('#pop').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.go) { closePop(); go('#/s/' + encodeURIComponent(b.dataset.go)); }
  else if (b.hasAttribute('data-wk-close')) closePop();
  else if (b.hasAttribute('data-wk-cancel') && state.sid) cancelSend(state.sid);
});
$('#pop').addEventListener('submit', (e) => {
  if (!e.target.matches('[data-wk-form]')) return;
  e.preventDefault();
  const text = e.target.querySelector('textarea')?.value || '';
  if (state.sid && text.trim()) { queueSend(state.sid, text); paintComposer(); }
});
$('#pop').addEventListener('keydown', (e) => {
  if (e.target.matches('[data-wk-form] textarea') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.target.form.requestSubmit(); }
});
$('#pop').addEventListener('input', (e) => { if (e.target.matches('[data-wk-form] textarea') && state.sid) state.drafts.set(state.sid, e.target.value); });
function cancelSend(sid) {
  const job = state.pending.get(sid);
  if (!job) return;
  clearTimeout(job.timer);
  state.pending.delete(sid);
  state.drafts.set(sid, job.text);
  toast('Cancelled. Nothing was sent.');
  paintAsk(sid);
  refreshPanel(true);
}

// ---- the glass panel for the close-up: a box, a tile, a move, an arc, or the core --------------
const tm = (t) => (t ? clock(t) : '');
const stepLine = (st) => `<li class="${st.ok === false ? 'is-bad' : ''}"><time>${tm(st.t)}</time><span>${esc(cut(tidyText(st.label || st.tool || ''), 110))}${st.ok === false ? ' · failed' : ''}</span></li>`;
const hoHead = (kicker, title) => `<header class="ho-head"><div class="ho-who"><div class="ho-node"><em>${esc(kicker)}</em><b>${esc(title)}</b></div></div><button type="button" class="ho-x" data-ho-close aria-label="Close">×</button></header>`;
const hoLine = (tone, text) => `<p class="ho-state is-${tone}"><i></i><span>${esc(text)}</span></p>`;
const hoMsg = (h, text, cls = '') => `<div class="ho-msg ${cls}"><h4>${esc(h)}</h4><p${text ? '' : ' class="none"'}>${esc(text || 'Nothing recorded.')}</p></div>`;
const NODE_KIND = { folder: 'A folder it works in', file: 'A file it works on', term: 'A command it runs', web: 'The web', tool: 'A tool it uses', agents: 'Helpers it started' };

function workHo(h) {
  const A = state.agent;
  if (!A || state.view !== 'agent') return null;
  const [, kind, ...rest] = h.split(':'), arg = rest.join(':');
  if (kind === 'node') {
    const g = A.groups.get(arg);
    if (!g) return null;
    const tone = g.state === 'live' ? 'working' : g.state === 'bad' ? 'bad' : 'idle';
    const facts = [g.reads && `${g.reads} read`, g.writes && `${g.writes} ${g.writes === 1 ? 'edit' : 'edits'}`, g.runs && plural(g.runs, 'run'), g.fails && `<span class="bad">${g.fails} failed</span>`].filter(Boolean).join(' · ');
    const where = g.path ? tidyText(g.type === 'file' ? g.path : g.path.slice(0, g.path.lastIndexOf('/'))) : '';
    return { sig: h + '|' + g.sig, html: () => hoHead(NODE_KIND[g.type] || 'It works with', g.name) + hoLine(tone, NODE_WORD[g.state] || '')
      + `<p class="ho-facts">${facts}${where ? `<br>${esc(where)}` : ''}</p>`
      + `<section class="ho-steps"><h4><span>Its calls here</span><span>${g.calls.length}</span></h4><ol>${g.calls.slice(-14).reverse().map(stepLine).join('')}</ol></section>` };
  }
  if (kind === 'call') {
    const st = A.byI.get(Number(arg));
    if (!st) return null;
    const tone = st.ok === false ? 'bad' : st.ok == null ? 'working' : 'review';
    const took = st.ms ? ` · took ${span(st.ms)}` : '';
    return { sig: `${h}|${st.ok}|${(st.result || '').length}`, html: () => hoHead(`${st.tool} · ${tm(st.t)}`, tidyText(st.label || st.tool))
      + hoLine(tone, (st.ok === false ? 'Failed' : st.ok == null ? 'Running now' : 'Worked') + took)
      + hoMsg(st.kind === 'run' ? 'Command' : 'Input', tidyText(st.detail || ''))
      + (st.ok != null ? hoMsg(st.ok === false ? 'What came back (an error)' : 'What came back', tidyText(st.result || ''), st.ok === false ? 'is-bad' : 'is-answer') : '') };
  }
  if (kind === 'move') {
    const mv = A.moveList.find((x) => String(x.i) === arg);
    if (!mv) return null;
    const n = A.moveList.length - A.moveList.indexOf(mv) - 1;
    const steps = A.list.filter((st) => st.i >= mv.start && st.i <= mv.end && st.tool);
    const tone = mv.running ? 'working' : mv.fails ? 'bad' : 'review';
    return { sig: `${h}|${mv.end}|${mv.fails}|${mv.running}`, html: () => hoHead(n ? `${plural(n, 'move')} ago · ${tm(mv.t0)}` : `Its current move · ${tm(mv.t0)}`, words(tidyText(mv.intent).replace(/[`*]/g, ''), 120, false))
      + hoLine(tone, `${plural(mv.tools, 'call')}${mv.fails ? `, ${mv.fails} failed` : ''} · ${mv.t1 && mv.t0 ? span(mv.t1 - mv.t0) : 'a moment'}`)
      + (steps.length ? `<section class="ho-steps"><h4><span>Its calls</span><span>${steps.length}</span></h4><ol>${steps.slice(-14).map(stepLine).join('')}</ol></section>` : '') };
  }
  if (kind === 'h') return healthHo(A, arg, h);
  if (kind === 'core') {
    const s = A.s, sm = A.sm, b = sm.brief || {};
    return { sig: `${h}|${s.state}|${A.calls.length}|${b.headline || ''}`, html: () => hoHead(`${s.project} · ${s.host}`, s.label)
      + hoLine(s.state === 'working' ? 'working' : s.state === 'needs' ? 'needs' : 'idle', `${capital(WORD[s.state])} · started ${ago(s.startedAt) || 'today'} · ${plural(sm.steps || 0, 'step')}`)
      + (b.goal ? hoMsg('What it is for', tidyText(b.goal)) : '') + (s.headline ? hoMsg('Where it is', tidyText(s.headline), 'is-answer') : '')
      + `<p class="ho-facts">${esc(sm.model || '')}${sm.model ? ' · ' : ''}${plural(sm.prompts || 0, 'message')} from you · ${plural(sm.subagents || 0, 'sub-agent')}</p>` };
  }
  return null;
}

function healthHo(A, key, h) {
  const fail = (f) => `<li class="is-bad"><time>${tm(A.byI.get(f.i)?.t)}</time><span>${esc(cut(tidyText(f.tried), 80))}: ${esc(cut(tidyText(f.got), 90))}${f.recovered ? ` <em class="ok">then ${esc(cut(tidyText(f.fix || 'fixed'), 50))}</em>` : ''}</span></li>`;
  if (key === 'fails') {
    const rows = A.stories.filter((f) => A.fails50.some((st) => st.i === f.i)).reverse().map(fail).join('');
    return { sig: `${h}|${A.fails50.length}|${A.last50.length}`, html: () => hoHead('How it is going', 'Failed tool calls')
      + hoLine(A.fails50.length >= 3 ? 'bad' : 'review', `${A.fails50.length} of its last ${A.last50.length} calls failed`)
      + (rows ? `<section class="ho-steps"><h4><span>What failed, and what it did next</span></h4><ol>${rows}</ol></section>` : '<p class="ho-none">None failed.</p>') };
  }
  if (key === 'interrupts') {
    const rows = A.interrupts.slice().reverse().map((st) => {
      const next = A.list.find((x) => x.i > st.i && x.kind === 'prompt');
      return `<li><time>${tm(st.t)}</time><span>You stopped it${next ? `, then said “${esc(cut(tidyText(next.label), 80))}”` : ''}</span></li>`;
    }).join('');
    return { sig: `${h}|${A.interrupts.length}`, html: () => hoHead('How it is going', 'Your interrupts')
      + hoLine(A.interrupts.length ? 'needs' : 'review', A.interrupts.length ? `You stopped it ${plural(A.interrupts.length, 'time')} in its last 200 steps` : 'You have not had to stop it lately')
      + (rows ? `<section class="ho-steps"><ol>${rows}</ol></section>` : '') };
  }
  if (key === 'checks') {
    const rows = A.checks.slice().reverse().map((c) => `<li class="${c.ok ? '' : 'is-bad'}"><time>${tm(c.st.t)}</time><span>${esc(cut(tidyText(c.st.label), 90))}${c.ok ? '' : ' · failed'}</span></li>`).join('');
    const bad = A.checks.filter((c) => !c.ok).length;
    return { sig: `${h}|${A.checks.length}|${bad}`, html: () => hoHead('How it is going', `${A.ckWord}: tests, lint, type checks, builds`)
      + hoLine(bad ? 'bad' : 'review', A.checks.length ? `${A.checks.length - bad} passed, ${bad} failed in its last ${plural(A.checks.length, 'check')}` : 'It has not run a check in its last 200 steps')
      + (rows ? `<section class="ho-steps"><ol>${rows}</ol></section>` : '') };
  }
  if (key === 'repeats') {
    const rows = A.stories.filter((f) => (f.tries || 1) > 1).reverse().map((f) => fail({ ...f, tried: `${f.tried} (${f.tries}×)` })).join('');
    return { sig: `${h}|${A.repeats}`, html: () => hoHead('How it is going', 'Repeats: the same failing call again')
      + hoLine(A.repeats >= 3 ? 'bad' : 'review', A.repeats ? `It retried failing calls ${plural(A.repeats, 'time')}` : 'It has not repeated a failing call')
      + (rows ? `<section class="ho-steps"><ol>${rows}</ol></section>` : '') };
  }
  if (key === 'context') {
    const sm = A.sm, d = A.d || {};
    return { sig: `${h}|${A.ctxPct}`, html: () => hoHead('How it is going', 'Context: how full its memory is')
      + hoLine(A.ctxPct >= 85 ? 'bad' : 'review', `${A.ctxPct ?? '–'}% full`)
      + `<p class="ho-facts">${(sm.ctx || 0).toLocaleString()} of ${(sm.ctxWindow || 0).toLocaleString()} tokens${d.ctxPeak ? ` · peak ${d.ctxPeak.toLocaleString()}` : ''}${d.compactions ? ` · compacted ${plural(d.compactions, 'time')}` : ''}</p>` };
  }
  return null;
}

// ---- the app (mock-3): what the project is made of, and how a request goes through it ----------
// From the repo map (agent_player/repomap.py: a free scan, read from disk): its parts, its
// endpoints and the stores they use. The files this session changed light up, and the loop round
// it is one request's way: the endpoint this session's work touches, or the one you pick.
const AICON = {
  external: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c2 2 2 10 0 12M8 2c-2 2-2 10 0 12"/></svg>',
  'memory-cache': '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="4.6" width="12" height="6.8" rx="0.8"/><path d="M4.6 7v2M7 7v2M9.4 7v2M11.8 7v2M4 11.4v1.6M12 11.4v1.6"/></svg>',
  disk: '<svg viewBox="0 0 16 16" aria-hidden="true"><ellipse cx="8" cy="3.8" rx="5" ry="1.8"/><path d="M3 3.8v8.4c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V3.8M3 8c0 1 2.2 1.8 5 1.8S13 9 13 8"/></svg>',
  queue: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.8" y="4.4" width="3.2" height="7.2" rx="0.6"/><rect x="6.4" y="4.4" width="3.2" height="7.2" rx="0.6"/><rect x="11" y="4.4" width="3.2" height="7.2" rx="0.6"/></svg>',
};
const STORE_WORD = { external: 'external calls', 'memory-cache': 'memory cache', disk: 'disk', queue: 'queue' };
const STORE_ORDER = ['external', 'memory-cache', 'disk', 'queue'];
const STEP_WORD = { 'cache-read': 'reads the cache', 'cache-write': 'writes the cache', 'db-read': 'reads the database', 'db-write': 'writes the database',
  'file-read': 'reads a file', 'file-write': 'writes a file', external: 'calls out', queue: 'queues work', compute: 'works it out' };
const appFns = new Map(); // 'file:line' -> the function's name there, read from the source once
const fileOf = (w) => String(w || '').split(':')[0];
const lineOf = (w) => Number(String(w || '').split(':')[1]) || 1;
const baseWhere = (w) => { const f = fileOf(w); return f ? `${f.split('/').pop()}${String(w).includes(':') ? ':' + lineOf(w) : ''}` : ''; };
// The call a line of code makes, in a word: "return self.cache.get(sid)" is cache.get().
const SKIP_CALL = /^(?:await|return|print|len|str|int|dict|list|set|tuple|isinstance|asyncio\.to_thread|json\.(?:loads|dumps)|Path|open|super|range|enumerate)$/;
function callName(what) {
  const calls = [...String(what || '').matchAll(/([A-Za-z_$][\w$.]*)\s*\(/g)].map((x) => x[1].replace(/^(?:self|this|cls)\./, ''));
  const pick = calls.filter((c) => !SKIP_CALL.test(c)).pop() || calls[0];
  return pick ? pick + '()' : '';
}

/** A path the session used, relative to the project (null outside it). */
function appRel(s, p) {
  if (!p) return null;
  const root = String(s.root || s.cwd || '').replace(/\/+$/, '');
  p = String(p);
  if (root && p.startsWith(root + '/')) return p.slice(root.length + 1);
  return null;
}
/** The project's files this session changed lately, the newest first. */
function appTouched(s) {
  const out = new Map();
  const data = agentData.get(s.sid)?.data, list = data?.stepList || [];
  for (let i = list.length - 1; i >= 0; i--) {
    const st = list[i];
    if (st.kind !== 'edit') continue;
    for (const p of [st.file, ...(st.paths || [])]) { const r = appRel(s, p); if (r && !out.has(r)) out.set(r, st.t || 0); }
  }
  // Its recent steps can all be commands: the files it edited most over the whole session count too.
  for (const f of (data?.files || []).filter((f) => f.e > 0).sort((a, b) => b.e - a.e)) { const r = appRel(s, f.path); if (r && !out.has(r)) out.set(r, 0); }
  for (const c of state.details.get(s.sid)?.data?.changes || []) { const r = appRel(s, c.path); if (r && !out.has(r)) out.set(r, 0); }
  return out;
}

/** Everything the App view shows, from the repo map and the session. */
function appModel(s, repo) {
  const map = repo?.map || {}, eps = map.endpoints || [], files = repo?.tree || [];
  const touched = appTouched(s), mine = [...touched.keys()];
  const epFiles = (e) => [fileOf(e.handler), ...(e.flow || []).map((st) => fileOf(st.where))].filter(Boolean);
  const epHot = (e) => epFiles(e).some((f) => touched.has(f));
  // When it last named each path (a read, a command, an edit), to tell where it works now.
  const seen = new Map();
  (agentData.get(s.sid)?.data?.stepList || []).forEach((st, i) => { for (const p of [st.file, ...(st.paths || [])]) { const r = appRel(s, p); if (r) seen.set(r, i); } });
  const newest = (pre) => { let n = -1; for (const [r, i] of seen) if (i > n && (r === pre || r.startsWith(pre + '/'))) n = i; return n; };
  const order = new Map(mine.map((f, i) => [f, i]));
  const byNow = (a, b) => newest(b) - newest(a) || (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9);

  // Its parts: the API (its endpoints by path), then its biggest folders.
  const areas = [];
  const apiDirs = new Set(eps.map((e) => fileOf(e.handler).split('/')).filter((p) => p.length > 1).map((p) => p[0]));
  if (eps.length) {
    const by = new Map();
    for (const e of eps) {
      const seg = e.path.split('/').filter(Boolean), key = seg[0] === 'api' && seg[1] ? `/api/${seg[1]}` : seg[0] ? `/${seg[0]}` : '/';
      if (!by.has(key)) by.set(key, []);
      by.get(key).push(e);
    }
    const gs = [...by].sort((a, b) => b[1].length - a[1].length);
    const rest = gs.slice(4).flatMap(([, l]) => l);
    const groups = gs.slice(0, 4).map(([key, l]) => ({ id: 'api' + key, name: key, count: l.length, eps: l }));
    if (rest.length) groups.push({ id: 'api:others', name: 'others', count: rest.length, eps: rest });
    for (const G of groups) {
      const hotEps = G.eps.filter(epHot);
      G.hot = hotEps.length > 0;
      G.files = [...new Set(hotEps.flatMap(epFiles).filter((f) => touched.has(f)))].sort(byNow);
      G.names = hotEps.map((e) => ({ name: `${e.method} ${cut(e.path, 26)}`, at: Math.max(-1, ...epFiles(e).map(newest)) }))
        .sort((x, y) => y.at - x.at).slice(0, 2);
      G.html = `<em>${esc(G.name)}</em><small>${G.count}</small>`;
    }
    const dirs = [...apiDirs];
    areas.push({ id: 'api', kind: 'api', name: 'API', groups, eps, dirs, hot: groups.some((G) => G.hot),
      html: `<b>API</b><small>${plural(eps.length, 'endpoint')}</small>` });
  }
  const tops = new Map();
  for (const [f] of files) {
    const i = f.indexOf('/');
    if (i <= 0 || f.startsWith('.')) continue;
    const d = f.slice(0, i);
    if (eps.length && apiDirs.has(d)) continue;
    tops.set(d, (tops.get(d) || 0) + 1);
  }
  const dirs = [...tops].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, eps.length ? 3 : 4).sort((a, b) => a[1] - b[1]);
  for (const [d, n] of dirs) {
    const subs = new Map();
    for (const [f, lines] of files) {
      if (!f.startsWith(d + '/')) continue;
      const rest = f.slice(d.length + 1), j = rest.indexOf('/');
      const key = j > 0 ? rest.slice(0, j) : null;
      if (!key) continue;
      const o = subs.get(key) || { count: 0, lines: 0 };
      o.count++; o.lines += lines || 0;
      subs.set(key, o);
    }
    const groups = [...subs].sort((a, b) => b[1].count - a[1].count).slice(0, 3).map(([name, o]) => {
      const pre = d + '/' + name, hot = mine.filter((f) => f.startsWith(pre + '/')).sort(byNow);
      return { id: 'd:' + pre, name, path: pre, count: o.count, lines: o.lines, hot: hot.length > 0, mine: hot, files: hot,
        names: hot.slice(0, 2).map((f) => ({ name: f.split('/').pop(), path: f })), html: `<em>${esc(name)}</em><small>${o.count}</small>` };
    });
    const hot = mine.filter((f) => f.startsWith(d + '/'));
    areas.push({ id: 'd:' + d, kind: 'folder', name: d, path: d, count: n, groups, mine: hot, hot: hot.length > 0,
      html: `<b>${esc(cutName(d, 18))}</b><small>${plural(n, 'file')}</small>` });
  }

  // Files get their names only where it works now: the two changed parts it touched last. The rest
  // stay lit, unnamed. A name in both is told apart by its folder.
  const first = (G) => Math.min(...G.files.map((f) => order.get(f) ?? 1e9));
  const named = areas.flatMap((A) => A.groups.filter((G) => G.hot))
    .sort((x, y) => Math.max(-1, ...y.files.map(newest)) - Math.max(-1, ...x.files.map(newest)) || first(x) - first(y)).slice(0, 2);
  const twice = new Map();
  for (const G of named) for (const x of G.names) twice.set(x.name, (twice.get(x.name) || 0) + 1);
  for (const A of areas) for (const G of A.groups) {
    G.leaves = named.includes(G) ? G.names.map((x) => `<em>${esc(cutName(twice.get(x.name) > 1 && x.path ? x.path.split('/').slice(-2).join('/') : x.name, 24))}</em>`) : [];
  }

  // The stores its endpoints use (what the scan found in their code, not every name it saw).
  const used = new Map();
  for (const e of eps) for (const st of e.flow || []) if (st.store) { const u = used.get(st.store) || new Set(); u.add(e); used.set(st.store, u); }
  const known = new Map((map.stores || []).map((x) => [x.id, x]));
  const rank = (id) => { const i = STORE_ORDER.indexOf(id); return i < 0 ? 9 : i; };
  const storeIds = [...used.keys()].sort((a, b) => used.get(b).size - used.get(a).size).slice(0, 4).sort((a, b) => rank(a) - rank(b));

  // The request round it: the one you picked, else the endpoint this session's work touches most.
  const score = (e) => (e.flow?.length || 0) + (epHot(e) ? 10 : 0) + (e.method !== 'GET' ? 0.3 : 0);
  const auto = [...eps].sort((a, b) => score(b) - score(a))[0] || null;
  const ep = eps.find((e) => e.id === state.appEp?.[s.root]) || auto;
  const groupOf = (e) => (e && areas[0]?.kind === 'api' ? areas[0].groups.find((G) => G.eps.includes(e))?.id || null : null);
  let chain = null;
  if (ep) {
    const hf = fileOf(ep.handler), fn = appFns.get(ep.handler);
    const steps = [{ id: 'h', kind: 'handler', name: fn ? fn + '()' : 'handler', where: ep.handler, file: hf, hot: touched.has(hf) }]
      .concat((ep.flow || []).map((st, i) => ({ id: 'f' + i, kind: st.kind, name: callName(st.what) || STEP_WORD[st.kind] || st.kind, where: st.where,
        file: fileOf(st.where), store: st.store, what: st.what, when: st.when, bad: st.ok === false, hot: touched.has(fileOf(st.where)) })));
    for (const st of steps) {
      st.tone = st.bad ? 'bad' : st.hot ? 'hot' : 'ok';
      st.html = `<b>${esc(cut(st.name, 28))}</b><small>${esc(baseWhere(st.where))}${st.bad ? ' · failed its check' : st.hot ? ' · changed by this session' : ''}</small>`;
    }
    const last = (ep.flow || []).filter((st) => st.store).pop();
    const endName = last ? STORE_WORD[last.store] || known.get(last.store)?.name || last.store : 'the response';
    // `home` is the tree of the request it shows by itself: the picture is laid out round that one,
    // so picking another request moves the light, not the trees
    chain = { ep, steps, group: groupOf(ep), home: groupOf(auto), strategy: ep.strategy,
      startHtml: `<i>${esc(ep.method)}</i><em>${esc(cut(ep.path, 44))}</em>`,
      endHtml: `<b>${esc(endName)}</b><small>${esc(STRATEGY_WORD[ep.strategy] || ep.strategy || '')}</small>`,
      endNote: esc(STRATEGY_WORD[ep.strategy] || ep.strategy || endName) };
  }
  const chainStores = new Set((ep?.flow || []).map((st) => st.store).filter(Boolean));
  const stores = storeIds.map((id) => ({ id, name: STORE_WORD[id] || known.get(id)?.name || id, eps: [...used.get(id)], used: chainStores.has(id),
    icon: AICON[id] || AICON[known.get(id)?.kind === 'db' ? 'disk' : 'external'] || AICON.disk,
    html: `<em>${esc(STORE_WORD[id] || known.get(id)?.name || id)}</em>` }));

  const fw = (repo?.stack || []).filter((x) => x.kind === 'framework').map((x) => x.label);
  const lang = Object.entries(repo?.langs || {}).filter(([l]) => l !== 'Docs').sort((a, b) => b[1] - a[1])[0]?.[0];
  const sub = [fw.slice(0, 2).join(' + ') || lang, repo?.branch].filter(Boolean).join(' · ');
  const root = { name: repo?.name || s.project, sub, html: `<b>${esc(cut(repo?.name || s.project, 22))}</b><small>${esc(sub)}</small>` };
  return { s, repo, root, areas, stores, chain, ep, eps, touched, mine };
}
const STRATEGY_WORD = { 'cache-only': 'answered from memory', compute: 'worked out each time', 'disk-every-time': 'read from disk each time',
  'disk-write': 'written to disk', queue: 'handed to a queue', external: 'calls another service', 'db-read': 'read from the database', 'db-write': 'written to the database' };

/** The handler's own name, read once from its source (a decorator sits just above the def). */
function appFnName(s, ep) {
  if (!ep || appFns.has(ep.handler)) return;
  appFns.set(ep.handler, '');
  const f = fileOf(ep.handler), line = lineOf(ep.handler);
  api(`/api/repo/file?cwd=${encodeURIComponent(s.root)}&path=${encodeURIComponent(f)}&line=${line}&around=12`).then((r) => {
    const at = line - r.start, L = r.lines || [];
    const re = /(?:def|function|func|fn)\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*[:=]\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;
    for (const i of [at, at + 1, at + 2, at + 3, at + 4, at - 1]) {
      const m = re.exec(L[i] || '');
      if (m) { appFns.set(ep.handler, m[1] || m[2]); break; }
    }
    if (appFns.get(ep.handler) && state.view === 'app' && state.sid === s.sid) drawApp(state.all.get(s.sid) || s, 'quiet');
  }).catch(() => {});
}

/** Pixels per world unit and where the middle sits, so the loop fits under the tabs. */
function appLayout() {
  const W = innerWidth, H = innerHeight, top = 84, w = W - 48, h = H - top - 22;
  const s = Math.min(w / 4.6, h / 2.75);
  const cy = top + h * 0.56;
  return { k: s / unitPx(), lift: cy / H - 0.5, w, h, s };
}
/** Beside an open glass panel, the scene eases left and shrinks to fit. */
function appFrame() {
  const L = appLayout();
  if (state.view !== 'app' || !state.handoff) return { shift: 0.5, fit: 1, lift: L.lift };
  const W = innerWidth, gap = 20, ho = $('#handoff').getBoundingClientRect();
  const right = (ho.width ? ho.left : W - 464) - gap;
  return { shift: (gap + right) / 2 / W, fit: clamp((right - gap) / L.w, 0.55, 1), lift: L.lift };
}

async function appView(sid, mode) {
  let s = state.all.get(sid);
  if (!s) {
    const sm = state.sessions.get(sid);
    if (!sm) { location.replace('#/'); return; }
    state.extra = new Map([[sid, sessionOf(null, state.agents.get(sid), sm)]]);
    buildModel();
    s = state.all.get(sid);
    if (!s) { location.replace('#/'); return; }
  }
  setView('app', s.project, sid);
  state.area = null;
  panel(null);
  showNotes([], mode);
  const have = state.repos.has(s.root);
  if (!have && mode !== 'quiet') await Promise.race([loadRepo(s.root).catch(() => {}), new Promise((r) => setTimeout(r, 600))]);
  if (state.sid !== sid || state.view !== 'app') return;
  drawApp(s, mode);
  const before = signature();
  Promise.all([loadRepo(s.root).catch(() => {}), loadAgent(s), loadDetail(s).catch(() => {})]).then(() => {
    if (state.sid !== sid || state.view !== 'app') return;
    const sig = signature();
    if (sig !== before) { state.signature = sig; drawApp(state.all.get(sid) || s, 'quiet'); }
  });
}

function drawApp(s, mode) {
  const repo = state.repos.get(s.root)?.data || null;
  const A = appModel(s, repo);
  state.app = A;
  const L = appLayout();
  if (!repo) {
    showNotes([{ corner: 'tl', big: 'Reading the project…', small: 'Its parts, its endpoints and the stores they use appear in a moment.' }], mode);
  } else if (!A.areas.length) {
    showNotes([{ corner: 'tl', big: 'Nothing to map here', small: 'This folder has no source files the scan can read.' }], mode);
  } else showNotes([], mode);
  show(S.appMap({ cap: COUNT, S: unitPx(), k: L.k, W: L.w, H: L.h, root: A.root, areas: A.areas, stores: A.stores, chain: A.chain, ...appFrame() }), mode);
  if (A.ep) appFnName(s, A.ep);
  paintHandoff();
  say(repo ? `APP // ${s.project} // ${plural(A.eps.length, 'ENDPOINT')}${A.mine.length ? ` // ${plural(A.mine.length, 'FILE')} CHANGED BY THIS SESSION` : ''}` : `READING ${s.project} //`, mode);
  if (mode !== 'quiet') sound.morph(mode);
}

/** The glass panel for a mark on the App view. */
function appHo(h) {
  const A = state.app;
  if (!A || state.view !== 'app') return null;
  const [, kind, ...rest] = h.split(':'), arg = rest.join(':');
  const sig = `${h}|${A.repo?.head || ''}|${A.mine.length}|${A.ep?.id || ''}|${appFns.get(A.ep?.handler) || ''}`;
  const epRow = (e) => `<li><button type="button" data-app-ep="${esc(e.id)}"${e === A.ep ? ' class="is-on"' : ''}><i class="m">${esc(e.method)}</i><span>${esc(e.path)}</span><time>${esc(STRATEGY_WORD[e.strategy] || e.strategy || '')}</time></button></li>`;
  const list = (title, n, rows) => `<section class="ho-list"><h4><span>${esc(title)}</span><span>${n}</span></h4><ol>${rows}</ol></section>`;
  const fileRow = (f, lines, mineSet) => `<li><button type="button" disabled><span${mineSet?.has(f) ? ' class="is-mine"' : ''}>${esc(f)}</span><time>${lines ? plural(lines, 'line') : ''}</time></button></li>`;
  if (kind === 'root') {
    const r = A.repo || {}, langs = Object.entries(r.langs || {}).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([l, n]) => `${l} ${n.toLocaleString()}`).join(' · ');
    return { sig, html: () => hoHead('The project', A.root.name) + hoLine('review', A.root.sub || 'A project')
      + `<p class="ho-facts">${plural((r.tree || []).length, 'file')} · ${(r.lines || 0).toLocaleString()} lines${langs ? `<br>${esc(langs)}` : ''}${r.head ? `<br>${esc(r.branch || '')} at ${esc(r.head)}${r.dirty ? ` · ${plural(r.dirty, 'file')} not committed` : ''}` : ''}</p>`
      + (A.mine.length ? list('Changed by this session', A.mine.length, A.mine.slice(0, 12).map((f) => fileRow(f, 0)).join('')) : '') };
  }
  if (kind === 'area') {
    const P = A.areas.find((x) => x.id === arg);
    if (!P) return null;
    if (P.kind === 'api') {
      return { sig, html: () => hoHead('Its API', `${plural(P.eps.length, 'endpoint')}`) + hoLine(P.hot ? 'working' : 'review', P.hot ? 'This session changed code some endpoints run' : `Served from ${P.dirs.join(', ') || 'the project'}`)
        + list('By path', P.groups.length, P.groups.map((G) => `<li><button type="button" data-app-group="${esc(G.id)}"><span>${esc(G.name)}</span><time>${plural(G.count, 'endpoint')}</time></button></li>`).join('')) };
    }
    return { sig, html: () => hoHead('A part of the project', P.name + '/') + hoLine(P.hot ? 'working' : 'review', P.hot ? `This session changed ${plural(P.mine.length, 'file')} here` : plural(P.count, 'file'))
      + list('Its biggest folders', P.groups.length, P.groups.map((G) => `<li><button type="button" data-app-group="${esc(G.id)}"><span>${esc(G.name)}/</span><time>${plural(G.count, 'file')}</time></button></li>`).join(''))
      + (P.mine.length ? list('Changed by this session', P.mine.length, P.mine.slice(0, 10).map((f) => fileRow(f.slice(P.path.length + 1), 0)).join('')) : '') };
  }
  if (kind === 'group') {
    const P = A.areas.find((x) => x.groups.some((G) => G.id === arg)), G = P?.groups.find((x) => x.id === arg);
    if (!G) return null;
    if (P.kind === 'api') {
      return { sig, html: () => hoHead('Endpoints', G.name) + hoLine(G.hot ? 'working' : 'review', 'Pick one to follow its way through the app')
        + list('Endpoints', G.eps.length, G.eps.map(epRow).join('')) };
    }
    const inside = (A.repo?.tree || []).filter(([f]) => f.startsWith(G.path + '/')).sort((a, b) => (b[1] || 0) - (a[1] || 0));
    const mineSet = new Set(G.mine.map((f) => f.slice(G.path.length + 1)));
    const rows = [...G.mine.map((f) => [f, (A.repo.tree.find((t) => t[0] === f) || [])[1]]), ...inside.filter(([f]) => !G.mine.includes(f))].slice(0, 14)
      .map(([f, n]) => fileRow(f.slice(G.path.length + 1), n, mineSet)).join('');
    return { sig, html: () => hoHead('A folder', G.path + '/') + hoLine(G.hot ? 'working' : 'review', G.hot ? `This session changed ${plural(G.mine.length, 'file')} here` : `${plural(G.count, 'file')} · ${G.lines.toLocaleString()} lines`)
      + list(G.hot ? 'Its files, the ones changed first' : 'Its biggest files', G.count, rows) };
  }
  if (kind === 'store') {
    const st = A.stores.find((x) => x.id === arg);
    if (!st) return null;
    return { sig, html: () => hoHead('A store its endpoints use', st.name) + hoLine(st.used ? 'review' : 'idle', `${plural(st.eps.length, 'endpoint')} use it${st.used ? ', the one round the edge among them' : ''}`)
      + list('Endpoints that use it', st.eps.length, st.eps.slice(0, 16).map(epRow).join('')) };
  }
  if (kind === 'step') {
    const C = A.chain;
    if (!C) return null;
    if (arg === 'start' || arg === 'end') {
      return { sig, html: () => hoHead(arg === 'start' ? 'The request' : 'Where it ends', `${C.ep.method} ${C.ep.path}`)
        + hoLine('review', capital(STRATEGY_WORD[C.ep.strategy] || C.ep.strategy || 'served'))
        + `<p class="ho-facts">Handled in ${esc(baseWhere(C.ep.handler))}${C.ep.source === 'static' ? '<br>Read from the code, not watched running: the scan follows each handler one call deep.' : ''}</p>`
        + list('Its steps', C.steps.length, C.steps.map((st) => `<li><button type="button" disabled><span>${esc(st.name)}</span><time>${esc(baseWhere(st.where))}</time></button></li>`).join('')) };
    }
    const st = C.steps[Number(arg)];
    if (!st) return null;
    return { sig: sig + '|' + (appCode.get(st.where)?.lines?.length || 0), html: () => {
      const code = appCode.get(st.where);
      if (!code) loadCode(A.s, st.where);
      return hoHead(st.kind === 'handler' ? 'Its handler' : `Step ${Number(arg) + 1} · ${STEP_WORD[st.kind] || st.kind}`, st.name)
        + hoLine(st.tone === 'bad' ? 'bad' : st.tone === 'hot' ? 'working' : 'review', `${baseWhere(st.where)}${st.when && st.when !== 'always' ? ` · ${st.when}` : ''}${st.hot ? ' · changed by this session' : ''}`)
        + (st.what ? hoMsg('The line', st.what) : '')
        + (code ? `<pre class="ho-code">${code.lines.map((t, i) => `<span${code.start + i === lineOf(st.where) ? ' class="is-at"' : ''}><i>${code.start + i}</i>${esc(t)}</span>`).join('\n')}</pre>` : '<p class="ho-none">Reading the code…</p>');
    } };
  }
  return null;
}
const appCode = new Map();
function loadCode(s, where) {
  if (appCode.has(where)) return;
  appCode.set(where, null);
  api(`/api/repo/file?cwd=${encodeURIComponent(s.root)}&path=${encodeURIComponent(fileOf(where))}&line=${lineOf(where)}&around=16`)
    .then((r) => { appCode.set(where, { start: r.start, lines: r.lines || [] }); paintHandoff(true); })
    .catch(() => appCode.delete(where));
}

// ---- hand-offs: work one agent gave another -----------------------------------------------------
// A tether on the chip opens this glass panel: who asked whom, what was asked, each step the helper
// took (a tick on its lane, rose if it failed), and what came back. machine.py finds them.
const HO_STATE = { working: ['working', 'Working'], done: ['review', 'Answered'], stopped: ['idle', 'Stopped'] };
const hoState = (l) => (l.state === 'done' && !l.answer ? ['idle', 'Ended without a report'] : HO_STATE[l.state] || ['idle', l.state]);
const clock = (t) => (t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '');
function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.round((s % 3600) / 60)).padStart(2, '0')}m`;
}
const hoStart = (l) => l.ask?.t || l.startedAt || l.updatedAt || Date.now();
const hoEnd = (l) => (l.state === 'working' ? Date.now() : l.answer?.t || l.updatedAt || hoStart(l));
const hoSpan = (l) => (l.state === 'working' ? `working ${span(Date.now() - hoStart(l))}` : `took ${span(hoEnd(l) - hoStart(l))}`);
const hoSig = (l) => `${l.state}|${l.updatedAt}|${l.answer?.t || ''}|${l.steps}`;
/** An agent's markdown as plain words: no stars, link targets, heading marks or backticks. */
const plain = (t) => String(t || '')
  .replace(/```\w*\n?/g, '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1').replace(/`([^`\n]+)`/g, '$1')
  .replace(/^#{1,6}\s+/gm, '').replace(/^\s*[-*]\s+/gm, '• ');
/** A step as a person would say it: Codex's code-mode calls show the command they ran. */
function stepWords(s) {
  s = String(s || '').replace(/^exec:\s*/, '');
  const cmd = /exec_command\(\{\s*cmd:\s*[`'"]([^`'"]*)/.exec(s);
  if (cmd) return '$ ' + cmd[1].trim();
  const gen = /load\(['"]gen['"]\)\)\(\s*["'`]([^"'`]+)/.exec(s);
  if (gen) return `Made an image · ${gen[1]}`;
  if (/^view.?image/i.test(s)) return 'Looked at an image';
  const tool = /tools\.(\w+)\(\{?\s*(?:\w+:\s*)?[`'"]?([^`'"})]*)/.exec(s);
  if (tool) return `${tool[1].replace(/_/g, ' ')} ${tool[2]}`.trim();
  return s.replace(/^Running\s+/, '$ ');
}

/** The exchange as a sequence: the lead's lane above, the helper's below, time left to right. */
function hoSeq(l) {
  const W = 404, X0 = 66, X1 = W - 6, YA = 26, YB = 92, S = 18;
  const t0 = hoStart(l), t1 = Math.max(hoEnd(l), t0 + 1000);
  const xs = X0 + S, xe = X1 - S, x = (t) => xs + ((clamp(t, t0, t1) - t0) / (t1 - t0)) * (xe - xs);
  const work = l.state === 'working', ans = !!l.answer;
  const ticks = (l.trace || []).filter((s) => s.t >= t0 - 1000).map((s) => {
    const v = x(s.t).toFixed(1);
    return `<line class="tk${s.ok === false ? ' is-bad' : ''}" x1="${v}" y1="${YB - 8}" x2="${v}" y2="${YB + 8}"/>`;
  }).join('');
  const back = ans ? `<path class="ar is-back" d="M${xe},${YB} L${X1},${YA + 4}" marker-end="url(#hoB)"/>`
    : work ? `<circle class="now" cx="${xe}" cy="${YB}" r="4"/>` : `<path class="ar is-none" d="M${xe},${YB} L${X1},${YA + 4}"/>`;
  const route = ans ? `M${X0},${YA} L${xs},${YB} L${xe},${YB} L${X1},${YA}` : `M${X0},${YA} L${xs},${YB} L${xe},${YB}`;
  const who = l.kind === 'codex' ? 'CODEX' : 'HELPER';
  return `<svg class="ho-seq" viewBox="0 0 ${W} 122" role="img" aria-label="Asked at ${clock(t0)}, ${esc(hoSpan(l))}, ${ans ? 'answered' : work ? 'still working' : 'no answer'}">
    <defs><marker id="hoA" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L8,4 L0,8 z"/></marker>
      <marker id="hoB" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L8,4 L0,8 z"/></marker></defs>
    <text class="ln" x="0" y="${YA + 3}">LEAD</text><text class="ln" x="0" y="${YB + 3}">${who}</text>
    <line class="lane" x1="${X0}" y1="${YA}" x2="${X1}" y2="${YA}"/>
    <line class="lane is-work" x1="${xs}" y1="${YB}" x2="${xe}" y2="${YB}"/>
    <path class="ar is-ask" d="M${X0},${YA} L${xs},${YB - 4}" marker-end="url(#hoA)"/>
    ${ticks}${back}
    <circle class="dot" cx="${X0}" cy="${YA}" r="3"/>${ans ? `<circle class="dot is-back" cx="${X1}" cy="${YA}" r="3"/>` : ''}
    <circle class="pk" r="3"><animateMotion dur="${ans ? 4.4 : 3.2}s" repeatCount="indefinite" path="${route}"/></circle>
    <text class="tm" x="${X0}" y="118">${clock(t0)}</text>
    <text class="tm" x="${(X0 + X1) / 2}" y="118" text-anchor="middle">${esc(hoSpan(l))} · ${plural(l.steps, 'step')}</text>
    <text class="tm" x="${X1}" y="118" text-anchor="end">${work ? 'now' : clock(t1)}</text>
  </svg>`;
}

function handoffHtml(l) {
  const lead = state.mAgents?.get(l.lead);
  const leadName = words(lead?.s?.label || lead?.title || 'Session', 30);
  const role = l.kind === 'codex' ? 'Codex run' : `Sub-agent${l.type && !['general-purpose', 'fork'].includes(l.type) ? ' · ' + esc(l.type) : ''}`;
  return `<header class="ho-head"><div class="ho-who">
      <span class="ho-node"><em>${esc(lead?.project || 'Lead')} · Claude</em><b>${esc(leadName)}</b></span>
      <svg class="ho-to" viewBox="0 0 28 12" aria-hidden="true"><path d="M1 6h24M20 1l5 5-5 5"/></svg>
      <span class="ho-node is-${esc(l.provider)}"><em>${role}</em><b>${esc(words(l.name, 34, false))}</b></span>
    </div><button type="button" class="ho-x" data-ho-close aria-label="Close">×</button></header>` + hoBody(l);
}
function hoBody(l) {
  const lead = state.mAgents?.get(l.lead);
  const leadName = words(lead?.s?.label || lead?.title || 'Session', 30);
  const st = hoState(l);
  const facts = [l.model && esc(l.model), l.tokens ? `${fmtTok(l.tokens)} tokens` : l.cost ? `$${l.cost.toFixed(2)}` : '',
    l.errors ? `<span class="bad">${plural(l.errors, 'error')}</span>` : '', l.stuck ? `<span class="bad">${l.stuck} stuck</span>` : '',
    l.via ? `through ${esc(l.via)}` : ''].filter(Boolean).join(' · ');
  const msg = (cls, title, m, none) => `<section class="ho-msg ${cls}"><h4><span>${title}</span>${m?.t ? `<time>${clock(m.t)}</time>` : ''}</h4>`
    + (m ? `<p title="Click to read all">${esc(plain(m.text))}</p>` : `<p class="none">${none}</p>`) + '</section>';
  const steps = (l.trace || []).slice(-8).reverse()
    .map((x) => `<li class="${x.ok === false ? 'is-bad' : ''}"><time>${clock(x.t)}</time><span>${esc(stepWords(x.label))}</span></li>`).join('');
  const codexSid = l.kind === 'codex' ? l.id.split('>codex:')[1] : null;
  return `<p class="ho-state is-${st[0]}"><i></i>${st[1]}${l.now ? ` <span>· ${esc(l.now)}</span>` : ''}</p>
    ${hoSeq(l)}
    ${facts ? `<p class="ho-facts">${facts}</p>` : ''}
    ${msg('is-ask', 'Asked', l.ask, 'The instruction is not in the transcript.')}
    ${msg('is-answer', l.answer ? 'Answered' : 'Answer', l.answer, l.state === 'working' ? 'Still working. Its report shows here when it comes back.' : 'It stopped without sending a report back.')}
    ${steps ? `<section class="ho-steps"><h4><span>Last steps</span></h4><ol>${steps}</ol></section>` : ''}
    <footer class="ho-acts"><a href="#/s/${encodeURIComponent(l.lead)}">Open ${esc(leadName)}</a>${codexSid && state.all.get(codexSid) ? `<a href="#/s/${encodeURIComponent(codexSid)}">Open the run</a>` : ''}</footer>`;
}
// A green line from a gauge opens what flows along it: the Codex runs this window started, or the
// Claude tokens its agents spend and the sub-agents they started. Each run unfolds into the
// exchange above.
const ARROW = '<svg class="ho-to" viewBox="0 0 28 12" aria-hidden="true"><path d="M1 6h24M20 1l5 5-5 5"/></svg>';
function streamItems(prov, B) { return prov === 'codex' ? B.codex?.runs || [] : B.helpers.filter((l) => l.kind !== 'codex'); }
function streamHtml(prov, project) {
  const B = state.mBlocks?.get(project);
  if (!B) return '';
  const items = streamItems(prov, B), lead = words(B.lead.s?.label || B.lead.title, 28);
  const head = prov === 'codex'
    ? `<span class="ho-node"><em>${esc(project)} · Claude</em><b>${esc(lead)}</b></span>${ARROW}<span class="ho-node is-codex"><em>Codex</em><b>${plural(items.length, 'run')}${B.codex?.tokens ? ` · ${fmtTok(B.codex.tokens)}` : ''}</b></span>`
    : `<span class="ho-node is-claude"><em>Claude · 5 h</em><b>${fmtTok(B.tokens)} tokens</b></span>${ARROW}<span class="ho-node"><em>${esc(project)}</em><b>${plural(B.sessions.length, 'agent')}</b></span>`;
  let body = '';
  if (prov === 'claude') {
    const max = Math.max(1, ...B.sessions.map((a) => a.burn.tokens || 0));
    body += `<p class="ho-state is-${B.claudeLive ? 'working' : 'idle'}"><i></i>${B.claudeLive ? `Flowing now · ${fmtTok(B.perMin)} tokens a minute` : 'Quiet now'}`
      + ` <span>· ${Math.round(B.share * 100)}% of your Claude use in 5 h</span></p>`
      + `<section class="ho-spend"><h4><span>Who spends it</span></h4><ol>${B.sessions.map((a) => `<li class="is-${a.state}"><i></i><span>${esc(words(a.s?.label || a.title, 32))}</span>`
        + `<b><s style="width:${(((a.burn.tokens || 0) / max) * 100).toFixed(0)}%"></s></b><em>${fmtTok(a.burn.tokens || 0)}</em></li>`).join('')}</ol></section>`;
  }
  if (items.length) {
    const open = items.find((l) => l.id === state.hoPick) || items[0];
    body += `<section class="ho-list"><h4><span>${prov === 'codex' ? 'Runs, newest first' : 'Sub-agents they started'}</span></h4><ol>${items.map((l) => {
      const st = hoState(l), on = l === open;
      return `<li class="${on ? 'is-open' : ''}"><button type="button" data-ho-pick="${esc(l.id)}" aria-expanded="${on}"><i class="dot is-${st[0]}"></i>`
        + `<span>${esc(words(l.name, 46, false))}</span><time>${clock(hoStart(l))}</time></button>${on ? `<div class="ho-sub">${hoBody(l)}</div>` : ''}</li>`;
    }).join('')}</ol></section>`;
  } else if (prov === 'claude') body += '<p class="ho-none">No sub-agents started from this window in the last 12 hours.</p>';
  return `<header class="ho-head"><div class="ho-who">${head}</div><button type="button" class="ho-x" data-ho-close aria-label="Close">×</button></header>${body}`;
}
function hoView() {
  const h = state.handoff;
  if (!h) return null;
  if (h.startsWith('w:')) return workHo(h);
  if (h.startsWith('a:')) return appHo(h);
  if (h.startsWith('d:')) return dayHo(h);
  if (h.startsWith('s:')) {
    const [, prov, ...rest] = h.split(':'), project = rest.join(':'), B = state.mBlocks?.get(project);
    if (!B) return null;
    const items = streamItems(prov, B);
    return { html: () => streamHtml(prov, project), sig: `${h}|${state.hoPick}|${B.tokens}|${B.claudeLive}|${items.map(hoSig).join(',')}` };
  }
  const l = state.mLinks?.get(h);
  return l ? { html: () => handoffHtml(l), sig: hoSig(l) } : null;
}
function openHandoff(lid) { showHandoff(lid); }
function openStream(prov, project) { showHandoff(`s:${prov}:${project}`); }
function showHandoff(id) {
  state.handoff = id;
  state.hoPick = null;
  const v = hoView();
  if (!v) { state.handoff = null; return; }
  const el = $('#handoff');
  el.innerHTML = v.html();
  el.dataset.sig = v.sig;
  el.hidden = false;
  el.scrollTop = 0;
  document.body.classList.add('has-ho');
  eng.select(baseSelection());
  if (state.view === 'agent') eng.aim(workFrame());
  else if (state.view === 'app') eng.aim(appFrame());
  placeTip();
}
function closeHandoff() {
  if (!state.handoff) return;
  state.handoff = null;
  const el = $('#handoff');
  el.hidden = true;
  el.innerHTML = '';
  document.body.classList.remove('has-ho');
  eng.select(baseSelection());
  if (state.view === 'agent') eng.aim(workFrame());
  else if (state.view === 'app') eng.aim(appFrame());
}
/** After new data: redraw the open panel only if what it shows changed; close it if it is gone. */
function paintHandoff(force) {
  if (!state.handoff) return;
  const v = state.view === 'machine' || state.view === 'agent' || state.view === 'app' || state.view === 'day' ? hoView() : null;
  if (!v) { closeHandoff(); return; }
  const el = $('#handoff');
  if (force || el.dataset.sig !== v.sig) { const top = el.scrollTop; el.innerHTML = v.html(); el.dataset.sig = v.sig; el.scrollTop = top; }
}
$('#handoff').addEventListener('click', (e) => {
  const pick = e.target.closest('[data-ho-pick]');
  if (e.target.closest('[data-ho-close]')) closeHandoff();
  else if (pick) { state.hoPick = pick.dataset.hoPick; paintHandoff(true); }
  else if (e.target.matches('.ho-msg p:not(.none)')) e.target.classList.toggle('open');
  else if (e.target.closest('[data-app-group]')) showHandoff('a:group:' + e.target.closest('[data-app-group]').dataset.appGroup);
  else if (e.target.closest('[data-app-ep]') && state.app) {
    // follow this endpoint round the edge; the panel stays
    const s = state.app.s;
    state.appEp = { ...(state.appEp || {}), [s.root]: e.target.closest('[data-app-ep]').dataset.appEp };
    state.signature = signature();
    drawApp(state.all.get(s.sid) || s, 'quiet');
  }
});

const WAVE = '<svg class="ic wave" viewBox="0 0 20 16" aria-hidden="true"><path d="M2 7v2M5 4.5v7M8 2v12M11 5v6M14 3.5v9M17 6.5v3"/></svg>';
/** A ring of ticks, lit up to the share used, as on the mock. */
function gauge(sel, frac, html) {
  const el = $(sel);
  if (!el) return;
  const g = el.querySelector('.g-ticks');
  if (!g.childElementCount) {
    const T = 46;
    g.innerHTML = Array.from({ length: T }, (_, k) => {
      const a = ((135 + (270 * k) / (T - 1)) * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), r0 = k % 5 === 0 ? 38.5 : 41;
      return `<line x1="${(50 + c * r0).toFixed(2)}" y1="${(50 + s * r0).toFixed(2)}" x2="${(50 + c * 46.5).toFixed(2)}" y2="${(50 + s * 46.5).toFixed(2)}"/>`;
    }).join('');
  }
  const on = Math.round(clamp(frac, 0, 1) * g.childElementCount);
  [...g.children].forEach((t, k) => t.classList.toggle('on', k < on));
  el.querySelector('b').innerHTML = html;
}
function hud() {
  paintHandoff();
  const snap = state.machine, el = $('#hud');
  el.hidden = state.view !== 'machine' || !snap;
  if (el.hidden) return;
  const M = snap.machine;
  $('#hudOnN').textContent = state.mAgents?.size ?? snap.agents.length;
  $('#hudOffN').textContent = snap.off?.count ?? 0;
  gauge('#gCpu', M.cpu / 100, `${Math.round(M.cpu)}%`);
  const gb = M.memMB / 1024;
  gauge('#gMem', M.memGB ? M.memMB / (M.memGB * 1024) : 0, gb >= 1 ? `${gb.toFixed(1)}<small>GB</small>` : `${Math.round(M.memMB)}<small>MB</small>`);
  const open = [...(state.mAgents?.values() || [])].filter((a) => a.open).sort((x, y) => y.cpu - x.cpu || y.memMB - x.memMB);
  const bars = open.map((a) => `<i class="is-${a.state}" style="height:${Math.round(8 + 24 * clamp(a.cpu / 40, 0, 1))}px" title="${esc(a.project)} · ${Math.round(a.cpu)}% · ${fmtMem(a.memMB)}"></i>`);
  for (let k = open.length; k < Math.min(M.processes, open.length + 14); k++) bars.push('<i class="is-idle"></i>');
  $('#hudBars').innerHTML = bars.join('');
  $('#hudProcs').innerHTML = `<b>${M.processes}</b> processes <span>·</span> <b>${M.idle}</b> idle`;
  $('#hudProcs').title = `${M.processes} agent processes on this Mac; ${M.idle} of them idle, holding ${fmtMem(M.idleMB)}.`;
  const line = state.md ? machineLine(state.md) : null;
  $('#hudLine').innerHTML = line ? `${WAVE}<span>${esc(line.text)}</span>${line.sub ? `<i class="hud-sep"></i>${ICON.tok}<span class="mono">${esc(line.sub)}</span>` : ''}` : '';
}

// The On and Off lists, and New session: small popovers over the chip.
function pop(html, anchor) {
  const el = $('#pop');
  el.innerHTML = html;
  el.hidden = false;
  delete el.dataset.kind;
  const r = anchor.getBoundingClientRect();
  const left = clamp(r.left, 12, innerWidth - el.offsetWidth - 12);
  // below its button, or above it when the button sits at the bottom
  const top = r.bottom + 10 + el.offsetHeight <= innerHeight - 12 ? r.bottom + 10 : Math.max(12, r.top - 10 - el.offsetHeight);
  el.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  el.dataset.for = anchor.id;
}
const closePop = () => { const el = $('#pop'); el.hidden = true; el.innerHTML = ''; delete el.dataset.for; delete el.dataset.kind; };
function shownPop(on) {
  const snap = state.machine;
  const items = on ? [...state.mAgents.values()].map((a) => ({ id: a.id, project: a.project, title: a.title, updatedAt: a.updatedAt, why: a.why }))
    : (snap.off?.items || []).filter((x) => !isTest(x));
  const head = on ? `<h3>On the chip · ${items.length}</h3><p>Used in the last 2 days, the latest of a project used this week, or waiting on you.</p>`
    : `<h3>Off · ${items.length}</h3><p>Not drawn. Ask Vesper about any of them, or turn one on.</p>`;
  const rows = items.slice(0, 60).map((x) => `<li><span><em>${esc(x.project)}</em>${esc(cut(x.title, 52))}<small>${esc(ago(x.updatedAt) || 'now')} · ${esc(x.why || '')}</small></span>`
    + `<button type="button" data-shown="${esc(x.id)}" data-on="${on ? '0' : '1'}">${on ? 'Turn off' : 'Turn on'}</button></li>`).join('');
  pop(`${head}<ol>${rows}</ol>`, $(on ? '#hudOn' : '#hudOff'));
}
function projectsForNew() {
  const seen = new Map();
  for (const s of [...state.all.values()].sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0))) {
    if (!s.cwd || s.root === 'scratch' || seen.has(s.project)) continue;
    const exact = [...state.all.values()].some((o) => o.cwd === s.root);
    seen.set(s.project, exact ? s.root : s.cwd);
  }
  return [...seen].slice(0, 16);
}
function newPop() {
  const opts = projectsForNew().map(([name, cwd]) => `<option value="${esc(cwd)}">${esc(name)}</option>`).join('');
  pop(`<h3>New session</h3><label class="pop-field">Project<select id="nsProj">${opts}</select></label>`
    + `<textarea id="nsText" rows="3" placeholder="What should it do?"></textarea>`
    + `<div class="pop-acts" id="nsActs"><button type="button" data-ns="discuss">Plan it first</button><button type="button" class="is-first" data-ns="build">Start building</button></div>`, $('#hudNew'));
  setTimeout(() => $('#nsText')?.focus(), 30);
}
let newJob = null;
function startNew(mode) {
  const cwd = $('#nsProj')?.value, prompt = $('#nsText')?.value.trim();
  if (!cwd || !prompt || newJob) return;
  const name = $('#nsProj').selectedOptions[0]?.textContent || 'the project';
  newJob = { left: SEND_SECONDS, timer: 0 };
  const tick = async () => {
    if (!newJob) return;
    const acts = $('#nsActs');
    if (newJob.left <= 0) {
      newJob = null;
      try {
        await post('/api/projects/command', { cwd, prompt, mode });
        toast(`Started a new session in ${name}.`);
        closePop();
        scheduleRefresh(1500);
      } catch { toast('I couldn’t start that session. Your words are still in the box.'); if (acts) acts.innerHTML = '<button type="button" data-ns="build">Try again</button>'; }
      return;
    }
    if (acts) acts.innerHTML = `<span class="co-sending">Starting in ${name} in ${newJob.left}s</span><button type="button" data-ns-cancel>Cancel</button>`;
    newJob.left -= 1;
    newJob.timer = setTimeout(tick, 1000);
  };
  tick();
}
$('#hudOn').addEventListener('click', (e) => { e.stopPropagation(); $('#pop').dataset.for === 'hudOn' ? closePop() : shownPop(true); });
$('#hudOff').addEventListener('click', (e) => { e.stopPropagation(); $('#pop').dataset.for === 'hudOff' ? closePop() : shownPop(false); });
$('#hudNew').addEventListener('click', (e) => { e.stopPropagation(); $('#pop').dataset.for === 'hudNew' ? closePop() : newPop(); });
$('#pop').addEventListener('click', async (e) => {
  e.stopPropagation();
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.shown) {
    const on = t.dataset.on === '1';
    t.disabled = true;
    try {
      await post(`/api/sessions/${encodeURIComponent(t.dataset.shown.replace(/^codex:/, ''))}/shown`, { on });
      toast(on ? 'On the chip.' : 'Off the chip. Vesper still knows it.');
      await loadMachine();
      closePop();
      state.signature = '';
      route('quiet');
    } catch { t.disabled = false; toast('I couldn’t change that.'); }
  } else if (t.dataset.ns) startNew(t.dataset.ns);
  else if (t.hasAttribute('data-ns-cancel') && newJob) {
    clearTimeout(newJob.timer);
    newJob = null;
    toast('Cancelled. Nothing was started.');
    $('#nsActs').innerHTML = '<button type="button" data-ns="discuss">Plan it first</button><button type="button" class="is-first" data-ns="build">Start building</button>';
  }
});
document.addEventListener('click', (e) => { if (!$('#pop').hidden && !e.target.closest('#pop')) closePop(); });
// Answers on the chip: the same four-second send as everywhere else.
$('#labels').addEventListener('click', (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.dlane) showHandoff('d:' + t.dataset.dlane);
  else if (t.dataset.msay != null && t.dataset.sid) queueSend(t.dataset.sid, t.dataset.msay);
  else if (t.dataset.mcancel) {
    const sid = t.dataset.mcancel, job = state.pending.get(sid);
    if (job) { clearTimeout(job.timer); state.pending.delete(sid); toast('Cancelled. Nothing was sent.'); paintAsk(sid); }
  }
});

function wheelLinks() {
  const out = [];
  for (const s of state.all.values()) for (const L of s.links) out.push({ sid: s.sid, from: s.project, to: L.to, files: L.files });
  return out;
}

function wheelView(name, mode) {
  const p = name ? state.byName.get(name) : null;
  if (name && !p) { location.replace('#/p'); return; }
  setView('wheel', p ? p.name : null, null);
  const links = wheelLinks(), t = totals();
  const callouts = [], notes = [];
  if (!p && state.projects.length) {
    callouts.push({ corner: 'tl', target: { arc: '*' }, tint: TINT.WHITE, big: `${plural(t.projects, 'project')} · ${plural(t.sessions, 'session')}`,
      small: lede('Each arc is a project. Its sessions are written around the outside; click one to open its work tree.') });
    callouts.push({ corner: 'bl', target: { ring: 'needs' }, tint: TINT.WHITE, big: '4 rings sort the sessions',
      small: lede('Needs you on the outside, then working, then to review. Quiet sessions sit nearest the centre.') });
    if (links.length) {
      callouts.push({ corner: 'br', target: { link: true }, tint: TINT.WHITE, big: `${plural(links.length, 'link')} between projects`,
        small: lede('A teal curve joins a session to another project whose files its agent edited.') });
    } else notes.push({ corner: 'br', big: 'No links', small: 'No agent edited another project’s files this week.' });
  }
  show(S.wheel({ cap: COUNT, projects: state.projects, focus: p?.name || null, links, callouts, shift: shiftFor(!!p), k: wheelScale(!!p), px: 1 / unitPx(), ...SCENE }), mode);
  showNotes(notes, mode);
  panel(p ? whoPanel(p) : null, mode !== 'quiet');
  const text = p ? `PROJECT WHEEL // ${p.name} // ${plural(p.sessions.length, 'SESSION')} // CHOOSE A SESSION`
    : `PROJECT WHEEL // ALL PROJECTS // ${plural(t.projects, 'PROJECT')} · ${plural(t.sessions, 'SESSION')} // CHOOSE A PROJECT`;
  if (mode === 'launch') sequence([[0, 'DRAWING THE WHEEL //'], [1.2, text]]);
  else say(text, mode);
  sound.morph(mode);
}

/** The parts of a project: its top folders, the biggest split into its sub-folders, at most 8. */
function splitAreas(files, edited, max = 8) {
  const keyAt = (f, depth) => {
    const parts = f.split('/');
    return parts.length > depth ? parts.slice(0, depth).join('/') : parts.slice(0, -1).join('/');
  };
  let groups = new Map();
  const put = (map, key, f, depth) => { if (!map.has(key)) map.set(key, { key, files: [], depth }); map.get(key).files.push(f); };
  for (const f of files) put(groups, keyAt(f, 1), f, 1);
  for (let round = 0; round < 4 && groups.size < max; round++) {
    const big = [...groups.values()].sort((a, b) => b.files.length - a.files.length)[0];
    if (!big || !big.key || big.files.length < files.length * 0.45) break;
    const sub = new Map();
    for (const f of big.files) put(sub, keyAt(f, big.depth + 1), f, big.depth + 1);
    if (sub.size <= 1) break;
    groups.delete(big.key);
    for (const [k, g] of sub) groups.set(k, g);
  }
  let list = [...groups.values()].map((g) => ({ ...g, edited: g.files.filter((f) => edited.has(f)).length }));
  if (list.length > max) {
    list.sort((a, b) => (b.edited > 0) - (a.edited > 0) || b.files.length - a.files.length);
    const keep = list.slice(0, max - 1), rest = list.slice(max - 1);
    keep.push({ key: '…', files: rest.flatMap((g) => g.files), edited: rest.reduce((s, g) => s + g.edited, 0) });
    list = keep;
  }
  return list.sort((a, b) => (a.key === '' || a.key === '…') - (b.key === '' || b.key === '…') || a.key.localeCompare(b.key));
}

const FILE_STATE = { uncommitted: 'not committed yet', committed: 'committed', 'edited (no git)': 'outside git' };
function treeModel(s, d, repo) {
  const changes = d?.changes || [];
  const own = new Map(), other = new Map();
  for (const c of changes) {
    const path = String(c.path || '');
    const item = { kind: 'file', added: c.added || 0, removed: c.removed || 0, state: c.state || '', note: c.note || '' };
    if (s.root && path.startsWith(s.root + '/')) own.set(path.slice(s.root.length + 1), item);
    else if (c.root && c.repo) {
      if (!other.has(c.repo)) other.set(c.repo, { root: c.root, files: [] });
      other.get(c.repo).files.push({ ...item, rel: c.rel || path.split('/').pop() });
    }
  }
  const files = (repo?.tree || []).map((x) => x[0]).filter(Boolean);
  const known = new Set(files);
  for (const rel of own.keys()) if (!known.has(rel)) files.push(rel);
  const edited = new Set(own.keys());
  const groups = splitAreas(files, edited).map((g) => {
    const items = g.files.filter((f) => edited.has(f)).map((f) => ({
      ...own.get(f), id: 'f:' + f, path: f, name: f.split('/').pop(), mark: 'square', state: own.get(f).state === 'uncommitted' ? 'working' : 'review',
    }));
    const name = g.key === '' ? 'top level' : g.key === '…' ? 'other folders' : g.key;
    return { id: 'a:' + g.key, kind: 'area', name, sub: items.length ? `${items.length} of ${g.files.length} changed` : plural(g.files.length, 'file'),
      items, dust: g.files.length - items.length, tint: TINT.WHITE, flow: s.state === 'working' && items.length > 0 };
  });
  // Other projects this agent changed hang on a branch of their own, on the right.
  const xr = new Map(s.xrepo.map((x) => [x.name, x]));
  for (const [name, o] of other) {
    groups.push({ id: 'x:' + name, kind: 'area', other: true, name, sub: `${xr.get(name)?.files || o.files.length} changed`,
      items: o.files.slice(0, 14).map((f) => ({ ...f, id: 'f:' + name + '/' + f.rel, path: name + '/' + f.rel, name: f.rel.split('/').pop(), mark: 'square', state: 'review', tint: TINT.TEAL, other: name })),
      dust: 0, tint: TINT.TEAL });
  }
  for (const x of s.xrepo) {
    if (other.has(x.name) || groups.length >= 11) continue;
    groups.push({ id: 'x:' + x.name, kind: 'area', other: true, name: x.name, sub: `${x.files} changed`,
      items: Array.from({ length: Math.min(x.files, 8) }, (_, i) => ({ id: `f:${x.name}#${i}`, kind: 'file', name: '', mark: 'square', state: 'review', tint: TINT.TEAL, other: x.name, path: '' })),
      dust: 0, tint: TINT.TEAL });
  }
  // Files that share a name (four SKILL.md) are told apart by their folder.
  const seen = new Map();
  for (const g of groups) for (const it of g.items) if (it.name) seen.set(it.name, (seen.get(it.name) || 0) + 1);
  for (const g of groups) for (const it of g.items) if (it.name && seen.get(it.name) > 1 && it.path.includes('/')) it.name = it.path.split('/').slice(-2).join('/');
  const fileCount = groups.reduce((n, g) => n + (g.other ? (xr.get(g.name)?.files || g.items.length) : g.items.length), 0);
  const parts = groups.filter((g) => g.items.length).length;
  const firstLeaf = groups.find((g) => g.items.length)?.items[0]?.id;
  const callouts = [], notes = [];
  if (firstLeaf && innerWidth >= 1400) {
    callouts.push({ corner: 'tl', target: 'root', tint: TINT.WHITE, big: `${plural(fileCount, 'file')} changed in ${plural(parts, 'part')}`,
      small: lede(`Bright squares are files this agent changed; their names run down the bottom. Faint dots are the rest of the project.${other.size || s.xrepo.length ? ' Teal branches on the right are other projects it changed.' : ''}`) });
  } else if (!firstLeaf) {
    notes.push({ corner: 'tl', big: d ? 'No files changed yet' : 'Reading the project…', small: d ? 'Faint dots are the project’s files. They light up as squares when this agent changes them.' : 'Its parts and the files this agent changed appear in a moment.' });
  }
  const leaders = s.state === 'needs' ? [{ target: 'root', el: '#panel .need h3', tint: TINT.AMBER, alpha: 0.7 }]
    : [{ target: 'root', el: '#panel .where h2', tint: TINT.WHITE, alpha: 0.42 }];
  return { cap: COUNT, root: { title: s.label, state: s.state, hit: 's:' + s.sid, sid: s.sid }, groups, callouts, leaders, notes, fileCount, parts,
    shift: shiftFor(true), half: halfFor(true), px: 1 / unitPx(), titleMax: Math.max(16, Math.floor((innerWidth - 400 - shiftFor(true) * innerWidth - 70) / 8.8)), ...SCENE };
}

async function treeView(sid, mode, reply = false) {
  if (!sid) return wholeTree(mode);
  let s = state.all.get(sid);
  if (!s) {
    // Not on the board (an older session): read its tile and keep it while it is open.
    try {
      const d = await api(`/api/stage/claude/${encodeURIComponent(sid)}`).catch(() => api(`/api/stage/codex/${encodeURIComponent(sid)}`));
      state.extra = new Map([[sid, sessionOf(d.tile, state.agents.get(sid), state.sessions.get(sid))]]);
      state.details.set(sid, { at: Date.now(), data: d, sum: detailSum(d) });
      buildModel();
      s = state.all.get(sid);
    } catch { /* fall through */ }
    if (!s) { location.replace('#/t'); return; }
  }
  setView('tree', s.project, sid);
  state.area = null;
  const fresh = state.details.has(sid) && state.repos.has(s.root);
  if (!fresh && mode !== 'quiet') await Promise.race([Promise.all([loadDetail(s), loadRepo(s.root)]).catch(() => {}), new Promise((r) => setTimeout(r, 450))]);
  if (state.sid !== sid) return;
  drawTree(s, mode);
  if (reply) setTimeout(() => $('#panel textarea')?.focus(), mode === 'quiet' ? 0 : 500);
  const before = [state.details.get(sid)?.sum, state.repos.get(s.root)?.sum].join();
  Promise.all([loadDetail(s, mode !== 'quiet'), loadRepo(s.root)]).then(() => {
    if (state.sid !== sid || state.view !== 'tree') return;
    if ([state.details.get(sid)?.sum, state.repos.get(s.root)?.sum].join() !== before) {
      state.signature = signature();
      drawTree(state.all.get(sid) || s, 'quiet');
    }
  }).catch(() => {});
}

function drawTree(s, mode) {
  const d = state.details.get(s.sid)?.data, repo = state.repos.get(s.root)?.data;
  const m = treeModel(s, d, repo);
  // The panel first, so the leaders find its headings.
  panel(treePanel(s, d), mode !== 'quiet');
  show(S.branches(m), mode);
  showNotes(m.notes, mode);
  const text = `WORK TREE // ${s.project} // ${m.fileCount ? `${plural(m.fileCount, 'FILE')} CHANGED IN ${plural(m.parts, 'PART')}` : 'NO FILES CHANGED YET'}`;
  if (mode === 'launch' || mode === 'morph') sequence([[0, `TRACING ${cut(s.label, 48)} //`], [1.1, text]]);
  else say(text, mode);
  if (mode !== 'quiet') sound.morph(mode);
}

function wholeTree(mode) {
  setView('tree', null, null);
  state.area = null;
  panel(null);
  const groups = state.projects.map((p) => ({
    id: 'p:' + p.name, kind: 'project', name: p.name, sub: plural(p.sessions.length, 'session'), state: p.state,
    tint: p.state === 'idle' ? TINT.SLATE : S.STATE_TINT[p.state],
    items: p.sessions.map((s) => ({ id: 's:' + s.sid, kind: 'session', sid: s.sid, name: s.label, mark: s.state, state: s.state,
      tint: S.STATE_TINT[s.state], flow: s.state === 'working', dim: s.state === 'idle' })),
    dust: 0,
  }));
  const t = totals();
  const first = story().needs[0] || [...state.all.values()][0];
  const callouts = first ? [{ corner: 'tl', target: 'root', tint: TINT.WHITE,
    big: `${plural(t.projects, 'project')}, ${plural(t.sessions, 'session')}`,
    small: lede('Each branch is a project and each leaf one of its sessions, named at the bottom. Click a leaf to open its work tree.') }] : [];
  show(S.branches({ cap: COUNT, root: { title: 'Vesper · every agent', state: 'idle', hit: 'core', sid: null }, groups, callouts, shift: shiftFor(false),
    half: Math.min(1.7, halfFor(false)), px: 1 / unitPx(), ...SCENE }), mode);
  showNotes([], mode);
  const text = `WORK TREE // ALL PROJECTS // ${statusCounts(t)} // CHOOSE A SESSION`;
  if (mode === 'launch') sequence([[0, 'GROWING THE TREE //'], [1.2, text]]);
  else say(text, mode);
  sound.morph(mode);
}

function route(mode) {
  const h = location.hash || '#/c';
  const onChannels = h === '#/c' || h.startsWith('#/c/');
  eng.rest(onChannels);
  if (onChannels) return channelsView(h === '#/c' ? null : decodeURIComponent(h.slice(4)), mode);
  chan.hide();
  let m;
  if ((m = h.match(/^#\/s\/([^/#?]+)(\/reply)?$/))) return agentView(decodeURIComponent(m[1]), mode, !!m[2]);
  if ((m = h.match(/^#\/app\/([^/#?]+)$/))) return appView(decodeURIComponent(m[1]), mode);
  if ((m = h.match(/^#\/tree\/([^/#?]+)$/))) return treeView(decodeURIComponent(m[1]), mode);
  if ((m = h.match(/^#\/files\/([^/#?]+)$/))) return files.view(decodeURIComponent(m[1]), mode);
  if ((m = h.match(/^#\/p\/(.+)$/))) return wheelView(decodeURIComponent(m[1]), mode);
  if (h === '#/p') return wheelView(null, mode);
  if (h === '#/t') return treeView(null, mode);
  if (h === '#/day') return dayView(mode);
  if (h === '#/needs') {
    const s = story().needs[0];
    if (s) { location.replace(`#/s/${encodeURIComponent(s.sid)}/reply`); return; }
  }
  if (h.startsWith('#/ask')) { location.href = '/tasks#/ask'; return; }
  if (h === '#/fleet') return fleetView(mode);
  return machineView(mode);
}

// ---- projects: one channel per project, and what waits on you (channels.js) -----------------------
function channelsView(name, mode) {
  setView('channels', null, null);
  panel(null);
  showNotes([], mode);
  chan.show(name);
}

// ---- day: today's goals, and where the time went ------------------------------------------------
// Vesper (the Mac app) notes what is in front every 15 s while you are at the Mac and which tabs are
// open; Agent Player sorts each place under one of the day's goals (day.py). The board: one lane per
// goal, time left to right, light up to now on the lane you are on, past now the tabs open for each.

const HOUR = 3600e3;
const CHECK = '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.4 2.9 2.8 6.1-6.4"/></svg>';
const LANE_NAME = { elsewhere: 'Not on a goal', other: 'Tools and other', unsorted: 'Not sorted yet' };
const LANE_WORD = {
  elsewhere: 'Time and tabs that serve none of today’s goals.',
  other: 'Tools and system windows that serve no goal in particular, private windows, and titles too vague to judge.',
  unsorted: 'Vesper hasn’t sorted these under a goal yet.',
};
/** A length of time in words: "45 min", "1 h 20 min". */
function dur(secs) {
  const s = Math.round(secs || 0);
  if (s < 60) return s > 0 ? 'under a minute' : '0 min';
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
}
/** The same, short, for a column of numbers: "45m", "1h 05m". */
function durShort(secs) {
  const s = Math.round(secs || 0), h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}
const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const floorHour = (t) => { const d = new Date(t); d.setMinutes(0, 0, 0); return d.getTime(); };
const ceilHour = (t) => { const f = floorHour(t); return f === t ? t : f + HOUR; };

async function loadDay() {
  try {
    state.day = await api('/api/day');
  } catch {
    return false;
  }
  return true;
}

/** The board's model: the time it covers, its hours, and its lanes: one per goal, then the time on
 *  none of them, in tools, and not sorted yet. With no goals yet, the apps used most. */
function dayModel() {
  const D = state.day;
  if (!D) return { lanes: [], t0: Date.now() - 6 * HOUR, t1: Date.now() + 2 * HOUR, now: Date.now(), hours: [] };
  const now = D.today ? D.now : D.start + 24 * HOUR;
  const first = D.tracking?.since || now;
  // From the hour you sat down to two hours past now (six at least): the day so far fills the board,
  // and the room after now holds the open tabs.
  const t0 = Math.max(D.start, floorHour(Math.min(first, now - HOUR)));
  const t1 = Math.min(D.start + 24 * HOUR, ceilHour(Math.max(now + 2 * HOUR, t0 + 6 * HOUR)));
  const every = (t1 - t0) / HOUR > 14 ? 3 : (t1 - t0) / HOUR > 8 ? 2 : 1;
  const hours = [];
  for (let t = ceilHour(t0); t <= t1; t += HOUR) {
    const h = new Date(t).getHours();
    hours.push({ t, label: h % every === 0 ? `${String(h).padStart(2, '0')}:00` : '' });
  }
  const cur = D.current;
  const spansOf = (key, list = D.spans) => (list || []).filter((s) => s[2] === key).map((s) => [s[0], s[1]]);
  const lanes = [];
  if (D.goals.length) {
    for (const g of D.goals) {
      lanes.push({ id: g.id, kind: 'goal', look: g.done ? 'done' : g.secs > 0 ? 'goal' : 'idle', title: g.text, secs: g.secs,
        spans: spansOf(g.id), tabs: g.tabs, now: cur?.lane === g.id, g });
    }
    for (const k of ['elsewhere', 'other', 'unsorted']) {
      const x = D[k];
      if (k !== 'elsewhere' && !x.secs && !x.tabs.length) continue;
      lanes.push({ id: k, kind: k, look: k, title: LANE_NAME[k], secs: x.secs, spans: spansOf(k), tabs: x.tabs, now: cur?.lane === k, x });
    }
  } else {
    for (const a of (D.apps || []).slice(0, 5)) {
      const key = a.bundle || a.app;
      lanes.push({ id: 'app:' + key, kind: 'app', look: 'app', title: a.app, secs: a.secs, spans: spansOf(key, D.appSpans),
        tabs: (D.other?.tabs || []).filter((t) => t.browser === a.app), now: cur && (cur.bundle || cur.app) === key, a });
    }
  }
  for (const L of lanes) {
    const time = L.secs >= 60 ? dur(L.secs) : L.kind === 'goal' ? (L.look === 'done' ? 'done' : 'not started') : L.secs ? 'under a minute' : '';
    const mark = L.look === 'done' ? `<i class="d-ck">${CHECK}</i>` : L.now ? '<i class="d-nw"></i>' : '';
    L.html = `<button type="button" class="d-name" data-dlane="${esc(L.id)}" title="${esc(L.title)}"><b>${mark}${esc(cut(L.title, 38))}</b></button>`;
    L.timeHtml = time ? esc(time.replace(/ min$/, 'm').replace(/ h /, 'h ').replace(/ h$/, 'h')) : '';
  }
  state.dLanes = new Map(lanes.map((L) => [L.id, L]));
  return { lanes, t0, t1, now, hours, nowHtml: D.today ? `<b>Now</b> ${hhmm(now)}` : '' };
}

/** As big as the window allows, with room for the corners round it. The camera turns the board 0.3
 *  rad and looks down 0.66 rad; its unit is the engine's. */
const DAY_NAMES = 250;
/** The board's size and place: as big as fits between the corners (the date and Goals above, the
 *  gauges and the apps below) with its names to the left of it. Worked out with the engine's own
 *  projection, perspective included, so the board's corners land where they are meant to. */
function dayFit(lanes) {
  const unit = unitPx(), { X0, X1, Z0, Z1 } = S.dayBoard(S.dayLanes(lanes).deep);
  const cy = Math.cos(S.DAY_YAW), sy = Math.sin(S.DAY_YAW), ct = Math.cos(S.DAY_TILT), st = Math.sin(S.DAY_TILT), dist = 9;
  const pts = [[X0, Z0], [X1, Z0], [X1, Z1], [X0, Z1]].map(([x, z]) => {
    const x1 = x * cy - z * sy, z1 = x * sy + z * cy, f = dist / (dist + z1 * ct);
    return [x1 * f, z1 * st * f];
  });
  const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  // Room: under the date, over the gauges; the hours hang 26 px under the front edge.
  const left = 40 + DAY_NAMES, right = innerWidth - 140, top = 140, bottom = innerHeight - 218;
  const k = clamp(Math.min((right - left) / ((maxX - minX) * unit), (bottom - top - 26) / ((maxY - minY) * unit)), 0.45, 1.5);
  const ox = (left + right) / 2 - ((minX + maxX) / 2) * k * unit;
  const oy = (top + bottom - 26) / 2 + ((minY + maxY) / 2) * k * unit;
  return { k, shift: ox / innerWidth, lift: oy / innerHeight - 0.5 };
}

function dayView(mode) {
  setView('day', null, null);
  panel(null);
  showNotes([], mode);
  if (!state.day) loadDay().then((ok) => { if (ok && state.view === 'day') { state.signature = signature(); drawDay('morph'); } });
  drawDay(mode);
}
function drawDay(mode) {
  const M = dayModel();
  show(S.day({ cap: COUNT, ...M, ...dayFit(M.lanes) }), mode);
  dayHud();
  sound.morph(mode);
}

function dayHud() {
  const el = $('#dhud'), D = state.day;
  el.hidden = state.view !== 'day';
  if (el.hidden) return;
  paintHandoff();
  if (!D) { $('#dState').textContent = 'Reading the day…'; return; }
  $('#dDate').textContent = D.today ? 'Today' : new Date(D.start + 12 * HOUR).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
  const done = D.goals.filter((g) => g.done).length;
  const watch = !D.tracking.on ? 'Vesper isn’t watching right now' : D.tracking.away ? 'Away from the Mac' : 'Vesper is watching';
  $('#dState').innerHTML = `<span>${esc(new Date(D.start + 12 * HOUR).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' }))}</span>`
    + `<i class="hud-sep"></i><span>${D.goals.length ? `${done} of ${plural(D.goals.length, 'goal')} done` : 'No goals yet'}</span>`
    + `<i class="hud-sep"></i><span class="d-watch${D.tracking.on && !D.tracking.away ? ' is-on' : ''}"><i></i>${esc(watch)}</span>`
    + (D.sorting ? '<i class="hud-sep"></i><span class="d-sorting">Sorting…</span>' : '');
  const onGoals = D.goals.reduce((t, g) => t + g.secs, 0), judged = onGoals + D.elsewhere.secs;
  gauge('#gGoals', judged ? onGoals / judged : 0, D.goals.length && judged ? `${Math.round((100 * onGoals) / judged)}%` : '–');
  const h = D.active / 3600;
  gauge('#gDesk', h / 10, h >= 1 ? `${h.toFixed(1)}<small>h</small>` : `${Math.round(D.active / 60)}<small>min</small>`);
  const top = (D.apps || []).filter((a) => a.secs >= 60).slice(0, 5), most = top[0]?.secs || 1;
  $('#dApps').innerHTML = top.map((a) => `<li title="${esc(a.app)}${a.sites.length ? ': ' + esc(a.sites.map((s) => `${s.site} ${durShort(s.secs)}`).join(', ')) : ''}">`
    + `<span>${esc(cut(a.app, 18))}</span><i style="width:${Math.max(4, Math.round(72 * a.secs / most))}px"></i><b>${durShort(a.secs)}</b></li>`).join('');
  $('#dLine').innerHTML = dayLine(D);
}

/** Vesper's one line about the day: where you are now, and the time on goals against the rest. */
function dayLine(D) {
  const c = D.current, L = c && state.dLanes?.get(c.lane);
  let text;
  if (!D.tracking.on) text = D.active ? 'Vesper isn’t watching now; this is the day so far.' : D.goals.length ? 'Vesper records the day while it runs.' : 'Add today’s goals. Vesper records the day while it runs.';
  else if (D.tracking.away) text = 'Away from the Mac.';
  else if (!D.goals.length) text = c ? `Now in ${c.app}. Add today’s goals to see which work counts.` : 'Add today’s goals to see which work counts.';
  else if (L?.kind === 'goal') text = `Now on “${cut(L.title, 40)}”.`;
  else if (c?.lane === 'elsewhere') text = `Now on none of the goals: ${cut(c.site || c.app, 30)}.`;
  else text = c ? `Now in ${cut(c.site || c.app, 30)}.` : '';
  const onGoals = D.goals.reduce((t, g) => t + g.secs, 0);
  const sub = D.goals.length ? `${durShort(onGoals)} on goals · ${durShort(D.elsewhere.secs)} elsewhere` : `${durShort(D.active)} at the Mac`;
  return `${WAVE}<span>${esc(text)}</span>${sub ? `<i class="hud-sep"></i><span class="mono">${esc(sub)}</span>` : ''}`;
}

// The goals: a popover to add them, mark them done or take them off; the same in a lane's panel.
function goalsPop() {
  const D = state.day;
  const rows = (D?.goals || []).map((g) => `<li class="${g.done ? 'is-done' : ''}"><button type="button" class="d-tick" data-dg-done="${esc(g.id)}" data-on="${g.done ? '0' : '1'}" aria-label="${g.done ? 'Not done' : 'Done'}">${g.done ? CHECK : ''}</button>`
    + `<span>${esc(g.text)}<small>${g.secs >= 60 ? esc(dur(g.secs)) + ' today' : g.done ? 'done' : 'not started'}${g.tabs.length ? ` · ${plural(g.tabs.length, 'open tab')}` : ''}</small></span>`
    + `<button type="button" data-dg-remove="${esc(g.id)}" aria-label="Remove">×</button></li>`).join('');
  const full = (D?.goals || []).length >= 8;
  pop(`<h3>Today’s goals</h3><p>What do you want to get done today? Vesper sorts your time and your open tabs under each one.</p>`
    + `<form class="d-form" data-dg-form><input id="dgText" type="text" maxlength="140" placeholder="${full ? 'Eight goals is the most for a day' : 'Ship the Play Store release'}" autocomplete="off"${full ? ' disabled' : ''} />`
    + `<button type="submit" class="is-first"${full ? ' disabled' : ''}>Add</button></form>`
    + (rows ? `<ol class="d-goals">${rows}</ol>` : `<div class="pop-acts"><button type="button" data-dg-carry>Carry over yesterday’s unfinished goals</button></div>`), $('#dAdd'));
  $('#pop').dataset.kind = 'goals';
  setTimeout(() => $('#dgText')?.focus(), 30);
}
async function goalChange(fn, done) {
  try {
    await fn();
  } catch {
    toast('I couldn’t change that.');
    return;
  }
  await loadDay();
  state.signature = signature();
  drawDay('quiet');
  if ($('#pop').dataset.kind === 'goals') goalsPop();
  if (done) toast(done);
}
const goalApi = {
  add: (text) => post('/api/day/goals', { text }),
  done: (id, on) => api(`/api/day/goals/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ done: on }) }),
  rename: (id, text) => api(`/api/day/goals/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ text }) }),
  remove: (id) => api(`/api/day/goals/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  carry: () => post('/api/day/carry', {}),
};
$('#dAdd').addEventListener('click', (e) => { e.stopPropagation(); $('#pop').dataset.for === 'dAdd' ? closePop() : goalsPop(); });
$('#pop').addEventListener('submit', (e) => {
  if (!e.target.matches('[data-dg-form]')) return;
  e.preventDefault();
  const text = $('#dgText')?.value.trim();
  if (text) goalChange(() => goalApi.add(text));
});
$('#pop').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.dgDone) goalChange(() => goalApi.done(b.dataset.dgDone, b.dataset.on === '1'), b.dataset.on === '1' ? 'Done. Nice.' : '');
  else if (b.dataset.dgRemove) goalChange(() => goalApi.remove(b.dataset.dgRemove), 'Goal removed.');
  else if (b.hasAttribute('data-dg-carry')) goalChange(() => goalApi.carry(), '');
});

/** A lane's panel: what the time went to, its open tabs, and (for a goal) done, rename, remove. */
function dayHo(h) {
  const L = state.dLanes?.get(h.slice(2));
  const D = state.day;
  if (!L || !D) return null;
  const src = L.g || L.x || null;
  const places = L.kind === 'app' ? (L.a.sites || []).map((s) => ({ app: L.a.app, site: s.site, title: '', secs: s.secs })) : src?.places || [];
  const count = L.kind === 'app' ? places.length : src?.count || places.length;
  const tone = L.now ? 'working' : L.look === 'done' ? 'review' : 'idle';
  const state0 = L.kind === 'goal'
    ? (L.look === 'done' ? `Done${L.g.doneAt ? ' at ' + hhmm(L.g.doneAt) : ''} · ${dur(L.secs)} on it today` : L.now ? `On it now · ${dur(L.secs)} today` : L.secs ? `${dur(L.secs)} today · last at ${hhmm(L.g.last)}` : 'Not started today')
    : `${L.now ? 'Here now · ' : ''}${dur(L.secs)} today`;
  const placeRow = (p) => `<li><span><em>${esc(p.app)}${p.site ? ' · ' + esc(p.site) : ''}</em>${p.title ? esc(cut(p.title, 80)) : p.hidden ? '<i>private, not recorded</i>' : ''}</span><b>${esc(durShort(p.secs))}</b></li>`;
  const tabRow = (t) => `<li class="${t.active ? 'is-front' : ''}"><span><em>${esc(t.site || t.browser)}</em>${esc(cut(t.title || t.url, 80))}</span></li>`;
  const acts = L.kind === 'goal' ? `<div class="d-acts"><button type="button" class="is-first" data-dh-done="${L.look === 'done' ? '0' : '1'}">${L.look === 'done' ? 'Not done yet' : 'Mark done'}</button>`
    + '<button type="button" data-dh-rename>Rename</button><button type="button" data-dh-remove>Remove</button></div>' : '';
  const html = () => hoHead(L.kind === 'goal' ? 'Goal' : L.kind === 'app' ? 'App' : 'Today', L.title)
    + hoLine(tone, state0) + (LANE_WORD[L.kind] ? `<p class="d-note">${esc(LANE_WORD[L.kind])}</p>` : '') + acts
    + `<div class="d-list"><h4>Where the time went${count > places.length ? ` · top ${places.length} of ${count}` : ''}</h4>`
    + (places.length ? `<ol>${places.map(placeRow).join('')}</ol>` : '<p class="none">Nothing yet today.</p>') + '</div>'
    + `<div class="d-list"><h4>${L.kind === 'goal' ? 'Tabs open for it' : 'Open tabs'}${L.tabs.length ? ' · ' + L.tabs.length : ''}</h4>`
    + (L.tabs.length ? `<ol class="d-tabs">${L.tabs.slice(0, 40).map(tabRow).join('')}</ol>` : '<p class="none">None open now.</p>') + '</div>';
  return { html, sig: `${h}|${L.look}|${L.now}|${Math.round(L.secs / 60)}|${L.tabs.length}|${places.length}|${L.title}` };
}
$('#handoff').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  const L = state.handoff?.startsWith('d:') ? state.dLanes?.get(state.handoff.slice(2)) : null;
  if (!b || !L || L.kind !== 'goal') return;
  if (b.dataset.dhDone) goalChange(() => goalApi.done(L.id, b.dataset.dhDone === '1'), b.dataset.dhDone === '1' ? 'Done. Nice.' : '');
  else if (b.hasAttribute('data-dh-remove')) { closeHandoff(); goalChange(() => goalApi.remove(L.id), 'Goal removed.'); }
  else if (b.hasAttribute('data-dh-rename')) {
    const head = $('#handoff .ho-node b');
    if (!head) return;
    head.innerHTML = `<form data-dh-form><input type="text" maxlength="140" value="${esc(L.title)}" aria-label="Goal" /></form>`;
    const input = head.querySelector('input');
    input.focus();
    input.select();
  }
});
$('#handoff').addEventListener('submit', (e) => {
  if (!e.target.matches('[data-dh-form]')) return;
  e.preventDefault();
  const L = state.dLanes?.get(state.handoff?.slice(2) || ''), text = e.target.querySelector('input')?.value.trim();
  if (L && text && text !== L.title) goalChange(() => goalApi.rename(L.id, text), 'Renamed.');
  else paintHandoff(true);
});
// The board stays current on its own: what's in front moves every few seconds.
setInterval(async () => {
  if (state.view !== 'day' || document.hidden || refreshing || !state.booted) return;
  if (!(await loadDay())) return;
  const sig = signature();
  if (sig !== state.signature) { state.signature = sig; route('quiet'); } else dayHud();
}, 15000);

// ---- rail, tabs, panel, notes ----------------------------------------------------------------
function railWords(p) {
  const c = p.counts;
  if (!c.needs && !c.working && !c.review) return `${plural(c.idle, 'quiet session')} · last active ${ago(p.last)}`;
  return [c.needs && `${c.needs} ${c.needs === 1 ? 'needs' : 'need'} you`, c.working && `${c.working} working`,
    c.review && `${c.review} to review`, c.idle && `${c.idle} quiet`].filter(Boolean).join(' · ');
}

function rail() {
  const t = totals();
  $('#subtitle').textContent = `${plural(t.sessions, 'agent session')} in ${plural(t.projects, 'project')}`;
  $('#explain').textContent = state.view === 'tree' && !state.sid ? EXPLAIN.whole : EXPLAIN[state.view] || '';
  const q = $('#search').value.trim().toLowerCase();
  const hit = (s) => !q || s.label.toLowerCase().includes(q);
  const list = state.projects.filter((p) => !q || p.name.toLowerCase().includes(q) || p.sessions.some(hit));
  $('#rail').innerHTML = list.map((p) => {
    const on = p.name === state.focus;
    const marks = p.sessions.slice(0, 5).map((s) => `<i class="mk mk-${s.state}"></i>`).join('') + (p.sessions.length > 5 ? `<i class="mk-more">+${p.sessions.length - 5}</i>` : '');
    const open = (on && state.view !== 'fleet') || (q && !p.name.toLowerCase().includes(q));
    const subs = open ? `<ol class="sub">${p.sessions.filter((s) => !q || p.name.toLowerCase().includes(q) || hit(s)).map((s) =>
      `<li><a href="#/s/${encodeURIComponent(s.sid)}" data-sid="${esc(s.sid)}" class="is-${s.state}${s.sid === state.sid ? ' is-on' : ''}"><i class="mk mk-${s.state}"></i><span>${esc(cut(s.label, 46))}</span></a></li>`).join('')}</ol>` : '';
    return `<li><a href="#/p/${encodeURIComponent(p.name)}" data-p="${esc(p.name)}" class="is-${p.state}${on ? ' is-on' : ''}"${on ? ' aria-current="page"' : ''}>`
      + `<span class="nm">${esc(p.name)}</span><span class="mks" aria-hidden="true">${marks}</span><small>${esc(railWords(p))}</small></a>${subs}</li>`;
  }).join('') || `<li class="none">Nothing matches “${esc(q)}”.</li>`;
}

/** Machine › Work › App. Work is the session you last opened (or the one that most needs you);
 *  App is its project. Until those two views are rebuilt they open the work tree. */
function tabs() {
  const pick = (state.sid || state.lastSid) && state.all.has(state.sid || state.lastSid) ? state.sid || state.lastSid
    : (story().needs[0] || story().working[0] || [...state.all.values()][0])?.sid;
  $('#tab-machine').href = '#/';
  $('#tab-work').href = pick ? '#/s/' + encodeURIComponent(pick) : '#/';
  $('#tab-app').href = pick ? '#/app/' + encodeURIComponent(pick) : '#/t';
  const cur = state.view === 'channels' || state.view === 'files' ? 'chan' : state.view === 'machine' || state.view === 'fleet' ? 'machine' : state.view === 'agent' ? 'work' : state.view === 'day' ? 'day' : 'app';
  for (const v of ['chan', 'machine', 'work', 'app', 'day']) {
    const el = $('#tab-' + v), on = cur === v;
    el.classList.toggle('is-on', on);
    if (on) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  }
}

function panel(html, fresh = false) {
  const el = $('#panel');
  if (!html) { el.hidden = true; el.innerHTML = ''; document.body.classList.remove('has-panel'); return; }
  // Never pull the box out from under someone typing in it.
  const box = el.querySelector('textarea');
  if (!fresh && box && document.activeElement === box) return;
  if (box && state.sid) state.drafts.set(state.sid, box.value);
  const scroll = fresh ? 0 : el.scrollTop;
  el.innerHTML = html;
  el.hidden = false;
  el.scrollTop = scroll;
  document.body.classList.add('has-panel');
}

/** Callout-style notes for an empty corner: they have no mark to point at, so no leader. */
function showNotes(list, mode) {
  const el = $('#notes');
  const html = (list || []).map((n) => `<div class="note note--${n.corner}"><b>${esc(n.big)}</b><span>${esc(n.small)}</span></div>`).join('');
  if (mode === 'quiet' && el.dataset.html === html) return;
  el.dataset.html = html;
  el.classList.toggle('is-late', mode === 'launch');
  el.innerHTML = html;
  placeNotes();
}
function placeNotes() {
  const W = innerWidth, H = innerHeight, left = SCENE.sceneLeft, right = W - SCENE.sceneRight;
  const pos = { tl: [left + (right - left) * 0.02, H * 0.1], tr: [right - (right - left) * 0.2, H * 0.12], bl: [left + (right - left) * 0.02, H * 0.78], br: [right - (right - left) * 0.2, H * 0.82] };
  for (const n of document.querySelectorAll('#notes .note')) {
    const p = pos[n.className.match(/note--(\w+)/)[1]];
    n.style.transform = `translate(${Math.round(p[0])}px, ${Math.round(p[1])}px)`;
  }
}

const mk = (st) => `<i class="mk mk-${st}" aria-hidden="true"></i>`;

function whoRow(s) {
  const now = s.state === 'needs' ? `<span class="now is-needs">Needs you: ${esc(cut(s.ask || s.headline, 170))}</span>`
    : s.state === 'working' ? `<span class="now is-working">Doing now: ${esc(cut(nowText(s), 170))}</span>`
      : s.state === 'review' ? `<span class="now">Done; waiting for your review${s.verdict?.headline ? ': ' + esc(cut(s.verdict.headline, 130)) : '.'}</span>`
        : s.headline ? `<span class="now is-idle">Last: ${esc(cut(s.headline, 150))}</span>` : '';
  const where = [s.host, s.sub && 'in ' + s.sub].filter(Boolean).join(' · ');
  const when = [s.startedAt && `started ${ago(s.startedAt)}`, s.updatedAt && `active ${ago(s.updatedAt)}`].filter(Boolean).join(' · ');
  const meta = [s.ctx != null && `memory ${s.ctx}% used`,
    s.helpers?.total ? `${plural(s.helpers.total, 'helper agent')}, ${s.helpers.running ? s.helpers.running + ' running' : 'none running'}` : ''].filter(Boolean).join(' · ');
  return `<li class="is-${s.state}"><a href="#/s/${encodeURIComponent(s.sid)}" data-sid="${esc(s.sid)}">
    <b>${mk(s.state)}${esc(cut(s.label, 90))}</b>
    <span class="where">${esc(where)}${when ? ' · ' + esc(when) : ''}</span>
    ${now}
    ${meta ? `<span class="meta">${esc(capital(meta))}</span>` : ''}
    <em>Open work tree →</em></a></li>`;
}

function whoPanel(p) {
  return `<section class="who">
    <p class="pn-kicker">${esc(tidyText(p.root))}</p>
    <h2>Who’s on ${esc(p.name)}</h2>
    <p class="pn-sub">${plural(p.sessions.length, 'agent session')} · ${esc(railWords(p))}</p>
    <ol class="who-list">${p.sessions.map(whoRow).join('')}</ol>
    <a class="pn-back" href="#/">← Fleet core</a>
  </section>`;
}

function treePanel(s, d) {
  const brief = d?.brief || {};
  const ny = brief.needs_you || {};
  const pending = state.pending.get(s.sid);
  const after = brief.after_goal && !/^not stated/i.test(brief.after_goal) ? brief.after_goal : '';
  const facts = [
    ['Task', brief.task || s.title],
    ['Goal', brief.goal],
    ['Now', s.state === 'working' ? nowText(s) : brief.headline || s.headline],
    ['Next', brief.next],
    ['After that', after],
  ].filter(([, v]) => v);
  let need;
  if (s.state === 'needs') {
    const options = (ny.options?.length ? ny.options : s.options) || [];
    need = `<div class="need is-needs"><h3>Needs you</h3><p class="ask">${esc(ny.ask || s.ask || s.headline)}</p>
      ${ny.why ? `<p class="why">Why: ${esc(ny.why)}</p>` : ''}
      ${options.length ? `<div class="pn-options">${options.map((o) => { const t = typeof o === 'string' ? o : o?.label || o?.text || ''; return `<button type="button" data-say="${esc(t)}">${esc(t)}</button>`; }).join('')}</div>` : ''}</div>`;
  } else if (s.state === 'review') {
    need = `<div class="need is-review"><h3>Ready for your review</h3><p class="ask">${esc(s.verdict?.headline || brief.review || 'The work is done. Check it, then mark it reviewed.')}</p>
      <div class="pn-options"><button type="button" data-reviewed>Mark reviewed</button></div></div>`;
  } else {
    need = `<div class="need"><h3>Nothing needed from you</h3><p class="ask">${esc(s.state === 'working' ? 'It is working and can carry on on its own.' : 'It is quiet. Tell it what to do next below.')}</p></div>`;
  }
  const open = (brief.dependencies || []).filter((x) => !/^(done|met|ok|resolved|ready)$/i.test(String(x.state || '')));
  const blockers = open.length ? `<ul class="blockers">${open.slice(0, 5).map((x) => {
    const on = x.on === 'you' ? 'waiting on you' : x.on === 'other_session' ? 'waiting on another agent' : x.state || '';
    return `<li>${mk(x.on === 'you' ? 'needs' : 'idle')}<span>${esc(cut(x.what, 90))}</span><em>${esc(on)}</em></li>`;
  }).join('')}</ul>` : '';
  const where = [s.project, s.host, s.sub && 'in ' + s.sub].filter(Boolean).join(' · ');
  const when = [s.startedAt && `Started ${ago(s.startedAt)}`, s.updatedAt && `active ${ago(s.updatedAt)}`].filter(Boolean).join(' · ');
  const helpers = s.helpers?.total ? `${plural(s.helpers.total, 'helper agent')}, ${s.helpers.running ? s.helpers.running + ' running' : 'none running'}` : '';
  const stands = `<h2>Where it stands</h2>
    <dl>${facts.map(([k, v]) => `<dt>${k}</dt><dd>${esc(cut(v, k === 'Now' ? 220 : 200))}</dd>`).join('')}</dl>`;
  const first = s.state === 'needs';
  return `<section class="where${first ? ' is-asking' : ''}">
    <p class="pn-kicker">${esc(where)}</p>
    ${first ? need : stands}
    ${first ? '' : need}
    <form class="pn-reply">
      ${pending ? `<p class="pn-sending">Sending in <b>${pending.left}</b> s… <button type="button" data-cancel>Cancel</button></p>` : ''}
      <textarea rows="3" placeholder="Tell ${esc(s.project)} what to do next…" aria-label="Message to this session">${esc(state.drafts.get(s.sid) || '')}</textarea>
      <div class="pn-actions"><button type="button" data-focus>Open in Devin</button><span class="hint">⌘↵ to send</span><button type="submit" class="primary">Send</button></div>
    </form>
    ${first ? stands : ''}
    ${blockers}
    <div class="pn-facts">
      ${when ? `<p>${esc(when)}</p>` : ''}
      ${s.ctx != null ? `<p>Memory ${s.ctx}% used${helpers ? ' · ' + esc(helpers) : ''}</p><div class="pn-bar" title="How full this session’s memory is"><i style="width:${clamp(s.ctx, 1, 100)}%"></i></div>` : helpers ? `<p>${esc(capital(helpers))}</p>` : ''}
    </div>
    <a class="pn-back" href="#/p/${encodeURIComponent(s.project)}">← ${esc(s.project)}</a>
  </section>`;
}

function refreshPanel(force = false) {
  if (state.view === 'tree' && state.sid) {
    const s = state.all.get(state.sid);
    if (s) panel(treePanel(s, state.details.get(state.sid)?.data), force);
  } else if (state.view === 'wheel' && state.focus) {
    const p = state.byName.get(state.focus);
    if (p) panel(whoPanel(p));
  } else if (state.view === 'agent') paintComposer();
}

// ---- actions ---------------------------------------------------------------------------
function queueSend(sid, text) {
  text = String(text || '').trim();
  if (!text || state.pending.has(sid)) return;
  state.drafts.set(sid, text);
  const job = { text, left: SEND_SECONDS, timer: 0 };
  state.pending.set(sid, job);
  const tick = () => {
    if (state.pending.get(sid) !== job) return;
    if (job.left <= 0) { state.pending.delete(sid); paintAsk(sid); send(sid, text); return; }
    refreshPanel(true);
    paintAsk(sid);
    job.left -= 1;
    job.timer = setTimeout(tick, 1000);
  };
  tick();
}

async function send(sid, text) {
  const s = state.all.get(sid);
  if (!s) return;
  try {
    if (s.kind === 'codex') {
      await post(`/api/stage/codex/${encodeURIComponent(sid)}/send`, { prompt: text });
      toast('Sent to Codex.');
    } else {
      const fork = Date.now() - (s.updatedAt || 0) < 3600e3;
      await post(`/api/sessions/${encodeURIComponent(sid)}/command`, { prompt: text, mode: 'build', fork });
      toast(fork ? 'Sent. The work continues in a copy of the session.' : 'Sent.');
    }
    state.drafts.delete(sid);
    tell(`SENT // ${s.project} // ${cut(text, 60)}`);
    if ($('#pop').dataset.kind === 'composer') closePop();
    if ((state.view === 'tree' || state.view === 'agent') && state.sid === sid) eng.wave(0, 1.1, 0, { kick: 0.6, speed: 2.4, width: 0.3 });
  } catch {
    toast('I couldn’t send that. Your words are still in the box.');
    state.drafts.set(sid, text);
  }
  refreshPanel(true);
}

$('#panel').addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  const sid = state.sid, s = sid && state.all.get(sid);
  if (t.dataset.say != null && sid) queueSend(sid, t.dataset.say);
  else if (t.hasAttribute('data-cancel') && sid) {
    const job = state.pending.get(sid);
    if (job) { clearTimeout(job.timer); state.pending.delete(sid); state.drafts.set(sid, job.text); toast('Cancelled. Nothing was sent.'); refreshPanel(true); }
  } else if (t.hasAttribute('data-reviewed') && s) {
    try {
      await post(`/api/stage/${s.kind}/${encodeURIComponent(sid)}/reviewed`);
      toast('Marked as reviewed.');
      scheduleRefresh(100);
    } catch { toast('I couldn’t mark that as reviewed.'); }
  } else if (t.hasAttribute('data-focus') && s) openInDevin(s.cwd, s.project);
});
async function openInDevin(cwd, name) {
  try {
    const r = await post('/api/focus', { cwd });
    toast(r?.cameFrom ? `Say “take me back” to return to ${r.cameFrom}.` : `Opening ${name} in Devin.`);
  } catch { toast(`I couldn’t open ${name} in Devin.`); }
}
$('#panel').addEventListener('submit', (e) => {
  e.preventDefault();
  const box = $('#panel textarea');
  if (state.sid && box) queueSend(state.sid, box.value);
});
$('#panel').addEventListener('keydown', (e) => {
  if (e.target.matches('textarea') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('#panel form')?.requestSubmit(); }
});
$('#panel').addEventListener('input', (e) => { if (e.target.matches('textarea') && state.sid) state.drafts.set(state.sid, e.target.value); });

// ---- pointer: tooltips, clicks, the file card ------------------------------------------------------
const tip = $('#tip');
function sessionLine(s) {
  if (s.state === 'needs') return `<small class="ask">Needs you: ${esc(cut(s.ask || s.headline, 110))}</small>`;
  if (s.state === 'working') return `<small>Doing now: ${esc(cut(nowText(s), 110))}</small>`;
  if (s.state === 'review') return '<small>Done; waiting for your review.</small>';
  return s.headline ? `<small>Last: ${esc(cut(s.headline, 110))}</small>` : '';
}
function fileWords(it) {
  if (it.other && !it.path) return `One of the files this agent changed in ${it.other}.`;
  const lines = it.added || it.removed ? ` · +${it.added} −${it.removed} lines` : '';
  return `Changed by this agent${lines} · ${FILE_STATE[it.state] || it.state || 'changed'}${it.other ? ` · in ${it.other}` : ''}`;
}
function tipFor(h) {
  switch (h.kind) {
    case 'agent': {
      const a = state.mAgents?.get(h.sid), s = state.all.get(h.sid);
      if (!a) return '';
      const use = a.open ? `${Math.round(a.cpu)}% CPU · ${fmtMem(a.memMB)} · ${plural(a.processes, 'process', 'processes')}` : 'Not running on this Mac now';
      const spend = a.burn.tokens ? ` · ${fmtTok(a.burn.tokens)} tokens in 5 h${a.kind !== 'codex' ? ` (${Math.round(a.share * 100)}% of Claude)` : ''}` : '';
      return `<b>${esc(cut(s?.label || a.title, 70))}</b> <em class="is-${a.state}">${WORD[a.state]}</em><small>${esc(a.project)} · ${esc(use)}${esc(spend)}</small>`
        + (s ? sessionLine(s) : '');
    }
    case 'project': {
      const p = state.byName.get(h.name);
      return p ? `<b>${esc(p.name)}</b> <em class="is-${p.state}">${plural(p.sessions.length, 'session')}</em><small>${esc(railWords(p))}</small>`
        + (p.state === 'needs' ? `<small class="ask">Needs you: ${esc(cut(p.sessions[0].ask, 100))}</small>` : '') : '';
    }
    case 'session': case 'root': {
      const s = state.all.get(h.sid);
      if (!s) return h.kind === 'root' ? 'Vesper: every agent reports here' : '';
      return `<b>${esc(cut(s.label, 70))}</b> <em class="is-${s.state}">${WORD[s.state]}</em><small>${esc(s.project)} · ${esc(s.host)} · active ${esc(ago(s.updatedAt) || 'now')}</small>${sessionLine(s)}`;
    }
    case 'route': return `An agent in <b>${esc(h.a)}</b> edited ${plural(h.files, 'file')} in <b>${esc(h.b)}</b>.`;
    case 'block': {
      const B = state.mBlocks?.get(h.project);
      if (!B) return '';
      const counts = ['working', 'needs', 'review', 'idle'].map((k) => [k, B.sessions.filter((a) => a.state === k).length]).filter(([, n]) => n)
        .map(([k, n]) => `${n} ${WORD[k].toLowerCase()}`).join(' · ');
      const rows = B.sessions.slice(0, 4).map((a) => `<small class="tip-row is-${a.state}"><i></i>${esc(words(a.s?.label || a.title, 54))}</small>`).join('');
      const use = B.open ? `${Math.round(B.cpu)}% CPU · ${fmtMem(B.memMB)}` : 'Not running on this Mac now';
      return `<b>${esc(B.project)}</b> <em class="is-${B.state}">${plural(B.sessions.length, 'agent')}</em><small>${esc(counts)} · ${esc(use)}${B.tokens ? ` · ${fmtTok(B.tokens)} tokens in 5 h` : ''}</small>`
        + rows + (B.helpers.length ? `<small>${plural(B.helpers.length, 'helper')} they started: ${B.helpers.filter((l) => l.kind === 'codex').length} Codex, ${B.helpers.filter((l) => l.kind !== 'codex').length} sub-agents</small>` : '')
        + '<small>Click to open its agent</small>';
    }
    case 'stream': {
      const B = state.mBlocks?.get(h.project);
      if (!B) return '';
      if (h.prov === 'codex') {
        const runs = B.codex?.runs || [];
        return `<b>${esc(B.project)} → Codex</b><small>${plural(runs.length, 'run')} this window started${B.codex?.tokens ? ` · ${fmtTok(B.codex.tokens)} tokens` : ''}${B.codex?.live ? ' · one working now' : ''}</small><small>Click to see what it asked and what came back</small>`;
      }
      return `<b>Claude → ${esc(B.project)}</b><small>${fmtTok(B.tokens)} tokens in 5 h · ${Math.round(B.share * 100)}% of your Claude use${B.perMin ? ` · ${fmtTok(B.perMin)}/min now` : ''}</small><small>Click to see what flows on this line</small>`;
    }
    case 'handoff': {
      const l = state.mLinks?.get(h.lid);
      if (!l) return '';
      const lead = state.mAgents?.get(l.lead);
      return `<b>${esc(words(l.name, 60, false))}</b> <em class="is-${HO_STATE[l.state]?.[0] || 'idle'}">${HO_STATE[l.state]?.[1] || l.state}</em>`
        + `<small>${l.kind === 'codex' ? 'A Codex run' : 'A sub-agent'} that ${esc(words(lead?.s?.label || lead?.title || 'a session', 40))} started · ${esc(hoSpan(l))} · ${plural(l.steps, 'step')}</small>`
        + '<small>Click to see what was asked and what came back</small>';
    }
    case 'link': {
      const s = state.all.get(h.sid);
      return `<b>${esc(cut(s?.label || 'A session', 60))}</b><small>Its agent edited ${plural(h.files, 'file')} in ${esc(h.to)}.</small>`;
    }
    case 'area': {
      const g = h.group;
      return `<b>${esc(g.name)}</b> <em>${esc(g.sub || '')}</em><small>${g.items.length ? `${plural(g.items.length, 'file')} changed by this agent. Click to light them.` : 'This agent did not change anything here.'}</small>`;
    }
    case 'file': return `<b>${esc(h.item.path || h.item.name || 'A file')}</b><small>${esc(fileWords(h.item))}</small>`;
    case 'core': return 'Vesper: every agent reports here';
    case 'dlane': case 'dspan': case 'dtab': {
      const L = state.dLanes?.get(h.lane);
      if (!L) return '';
      if (h.kind === 'dtab') {
        const t = L.tabs[h.i];
        return t ? `<b>${esc(cut(t.title || t.url, 70))}</b><small>${esc(t.site || t.browser)} · open in ${esc(t.browser)}${t.active ? ', the front tab of its window' : ''}</small><small>${L.kind === 'goal' ? `For “${esc(cut(L.title, 50))}”` : esc(L.title)}</small>` : '';
      }
      const what = L.kind === 'goal' ? (L.look === 'done' ? 'done' : L.now ? 'on it now' : L.secs ? 'goal' : 'not started') : L.now ? 'here now' : '';
      const span = h.kind === 'dspan' ? `<small>${hhmm(h.from)}–${hhmm(h.to)} · ${esc(dur((h.to - h.from) / 1000))}</small>` : '';
      return `<b>${esc(cut(L.title, 70))}</b>${what ? ` <em class="${L.now ? 'is-working' : L.look === 'done' ? 'is-review' : ''}">${esc(what)}</em>` : ''}${span}`
        + `<small>${esc(dur(L.secs))} today${L.tabs.length ? ` · ${plural(L.tabs.length, 'open tab')}` : ''}</small><small>Click for where the time went</small>`;
    }
    case 'dnow': {
      const c = state.day?.current;
      return `<b>Now ${hhmm(Date.now())}</b>${c ? `<small>${esc(c.app)}${c.site ? ' · ' + esc(c.site) : ''}${c.title ? ' · ' + esc(cut(c.title, 60)) : ''}</small>` : ''}`;
    }
    case 'wcore': {
      const s = state.agent?.s;
      return s ? `<b>${esc(cut(s.label, 70))}</b> <em class="is-${s.state}">${WORD[s.state]}</em><small>The tiles on top are its last 16 tool calls: lit worked, rose failed, the newest in front. Click for the session.</small>` : '';
    }
    case 'wcall': {
      const st = state.agent?.byI.get(h.i);
      return st ? `<b>${esc(cut(tidyText(st.label || st.tool), 70))}</b> <em class="${st.ok === false ? 'is-bad' : st.ok == null ? 'is-working' : ''}">${st.ok === false ? 'failed' : st.ok == null ? 'running' : 'worked'}</em><small>${esc(st.tool)} · ${tm(st.t)} · click for what came back</small>` : '';
    }
    case 'wmove': {
      const mv = state.agent?.moveList.find((x) => x.i === h.mid);
      return mv ? `<b>${esc(words(tidyText(mv.intent).replace(/[`*]/g, ''), 80, false))}</b><small>${plural(mv.tools, 'call')}${mv.fails ? `, ${mv.fails} failed` : ''} · ${tm(mv.t0)}</small>` : '';
    }
    case 'whealth': {
      const x = state.agent?.health.find((y) => y.key === h.key);
      const what = { fails: 'Its last 50 tool calls: each tick one call, rose if it failed.', interrupts: 'Each time you stopped it, in its last 200 steps.',
        checks: 'Its last tests, lint, type checks and builds: lit passed, rose failed.', repeats: 'The same failing call made again.', context: 'How full its context window is.' }[h.key];
      return x ? `<b>${x.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}</b><small>${what} Click for the list.</small>` : '';
    }
    case 'wnode': {
      const g = state.agent?.groups.get(h.node);
      return g ? `<b>${esc(g.name)}</b> <em class="${g.state === 'live' ? 'is-working' : g.state === 'bad' ? 'is-bad' : ''}">${esc(NODE_WORD[g.state] || '')}</em><small>${plural(g.calls.length, 'call')} in its last 200 steps · click for them</small>` : '';
    }
    case 'aroot': { const A = state.app; return A ? `<b>${esc(A.root.name)}</b> <em>${esc(A.root.sub)}</em><small>The project · click for its numbers</small>` : ''; }
    case 'aarea': {
      const P = state.app?.areas.find((x) => x.id === h.area);
      return P ? `<b>${esc(P.kind === 'api' ? 'API' : P.name + '/')}</b> <em class="${P.hot ? 'is-working' : ''}">${P.hot ? 'changed by this session' : P.kind === 'api' ? plural(P.eps.length, 'endpoint') : plural(P.count, 'file')}</em><small>Click for its parts</small>` : '';
    }
    case 'agroup': {
      const G = state.app?.areas.flatMap((x) => x.groups).find((x) => x.id === h.group);
      return G ? `<b>${esc(G.name)}</b> <em class="${G.hot ? 'is-working' : ''}">${G.eps ? plural(G.count, 'endpoint') : plural(G.count, 'file')}</em><small>${G.eps ? 'Click to pick one to follow' : 'Click for its files'}</small>` : '';
    }
    case 'astore': {
      const st = state.app?.stores.find((x) => x.id === h.store);
      return st ? `<b>${esc(st.name)}</b> <em>${plural(st.eps.length, 'endpoint')} use it</em><small>Click for them</small>` : '';
    }
    case 'astep': {
      const C = state.app?.chain;
      if (!C) return '';
      if (h.step === 'start' || h.step === 'end') return `<b>${esc(C.ep.method)} ${esc(C.ep.path)}</b><small>${esc(capital(STRATEGY_WORD[C.ep.strategy] || C.ep.strategy || ''))} · click for its steps</small>`;
      const st = C.steps[h.step];
      return st ? `<b>${esc(st.name)}</b> <em class="${st.tone === 'bad' ? 'is-bad' : st.tone === 'hot' ? 'is-working' : ''}">${esc(baseWhere(st.where))}</em><small>Click to read the code</small>` : '';
    }
    default: return '';
  }
}
eng.onHover = (h) => {
  if (!h) { tip.hidden = true; return; }
  tip.innerHTML = tipFor(h);
  tip.hidden = !tip.innerHTML;
  placeTip();
  if (h.sid) prefetch(h.sid);
  sound.tick();
};
const pointer = { x: 0, y: 0 };
/** The tip beside the pointer: up to the screen's edge, or to an open panel's where it would reach under it. */
function placeTip() {
  if (tip.hidden) return;
  const ho = state.handoff ? $('#handoff').getBoundingClientRect() : null, y = pointer.y + 14;
  const under = ho?.width && y < ho.bottom && y + tip.offsetHeight > ho.top;
  const edge = (under ? ho.left : innerWidth) - 12;
  tip.style.transform = `translate(${Math.max(12, Math.min(pointer.x + 16, edge - tip.offsetWidth))}px, ${y}px)`;
}
$('#stage').addEventListener('pointermove', (e) => {
  pointer.x = e.clientX; pointer.y = e.clientY;
  placeTip();
});
const go = (hash) => { if (location.hash !== hash) location.hash = hash; else route('morph'); };
eng.onPick = (h, e) => {
  if (files.pick(h)) return;
  if (!h) { if (state.area) lightArea(null); closeCard(); closeHandoff(); return; }
  if (h.kind === 'handoff') openHandoff(h.lid);
  else if (h.kind === 'wnode') showHandoff('w:node:' + h.node);
  else if (h.kind === 'wcall') showHandoff('w:call:' + h.i);
  else if (h.kind === 'wmove') showHandoff('w:move:' + h.mid);
  else if (h.kind === 'whealth') showHandoff('w:h:' + h.key);
  else if (h.kind === 'wcore') showHandoff('w:core');
  else if (h.kind === 'aroot') showHandoff('a:root');
  else if (h.kind === 'aarea') showHandoff('a:area:' + h.area);
  else if (h.kind === 'agroup') showHandoff('a:group:' + h.group);
  else if (h.kind === 'astore') showHandoff('a:store:' + h.store);
  else if (h.kind === 'astep') showHandoff('a:step:' + h.step);
  else if (h.kind === 'dlane' || h.kind === 'dspan' || h.kind === 'dtab') showHandoff('d:' + h.lane);
  else if (h.kind === 'dnow' && state.day?.current?.lane) showHandoff('d:' + state.day.current.lane);
  else if (h.kind === 'stream') openStream(h.prov, h.project);
  else if (h.kind === 'block' && h.sid) go('#/s/' + encodeURIComponent(h.sid));
  else if (h.kind === 'agent' && h.sid) go('#/s/' + encodeURIComponent(h.sid));
  else if (h.kind === 'project') go('#/p/' + encodeURIComponent(h.name));
  else if ((h.kind === 'session' || h.kind === 'link') && h.sid) go('#/s/' + encodeURIComponent(h.sid));
  else if (h.kind === 'root') go(h.sid ? '#/p/' + encodeURIComponent(state.all.get(h.sid)?.project || '') : '#/');
  else if (h.kind === 'route') go('#/p/' + encodeURIComponent(h.b));
  else if (h.kind === 'area') lightArea(state.area?.id === h.group.id ? null : h.group);
  else if (h.kind === 'file') fileCard(h.item, e);
  else if (h.kind === 'core') go('#/');
};
function lightArea(g) {
  state.area = g ? { id: g.id, ids: [g.id, ...g.items.map((it) => it.id)] } : null;
  eng.select(baseSelection());
  if (g) tell(`${g.name} // ${g.sub}`);
}
function fileCard(it, e) {
  const s = state.all.get(state.sid);
  const card = $('#card');
  card.innerHTML = `<b>${esc(it.path || it.name)}</b><p>${esc(fileWords(it))}</p>${it.note ? `<p class="note">Last commit: ${esc(cut(it.note, 120))}</p>` : ''}
    ${s ? '<button type="button" data-card-focus>Open the project in Devin</button>' : ''}`;
  card.hidden = false;
  const x = clamp((e?.clientX ?? innerWidth / 2) + 14, 12, innerWidth - card.offsetWidth - 12);
  const y = clamp((e?.clientY ?? innerHeight / 2) - card.offsetHeight - 14, 70, innerHeight - card.offsetHeight - 60);
  card.style.transform = `translate(${x}px, ${y}px)`;
}
function closeCard() { const c = $('#card'); if (c) c.hidden = true; }
$('#card').addEventListener('click', (e) => {
  if (!e.target.closest('[data-card-focus]')) return;
  const s = state.all.get(state.sid);
  if (s) openInDevin(s.cwd, s.project);
  closeCard();
});

// Hovering a list row or a callout row lights its marks on the stage.
function lightFor(el) {
  if (!el) return;
  if (el.dataset.p) {
    const p = state.byName.get(el.dataset.p);
    eng.select(p ? ['p:' + p.name, ...p.sessions.map((s) => 's:' + s.sid)] : []);
  } else if (el.dataset.sid) {
    eng.select(['s:' + el.dataset.sid]);
    prefetch(el.dataset.sid);
  }
}
$('#rail').addEventListener('pointerover', (e) => lightFor(e.target.closest('a[data-p], a[data-sid]')));
$('#rail').addEventListener('pointerleave', () => eng.select(baseSelection()));
$('#labels').addEventListener('pointerover', (e) => lightFor(e.target.closest('a[data-sid]')));
$('#labels').addEventListener('pointerout', (e) => { if (e.target.closest('a[data-sid]') && !e.relatedTarget?.closest?.('a[data-sid]')) eng.select(baseSelection()); });
$('#panel').addEventListener('pointerover', (e) => lightFor(e.target.closest('a[data-sid]')));
$('#panel').addEventListener('pointerleave', () => eng.select(baseSelection()));

// ---- status line, telemetry, toast, answer ------------------------------------------------------
const status = { text: '', shown: 0, timer: 0, seq: [], hold: 0 };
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
/** A live update changes the line only when the words change, and never over a fresh alert. */
function say(text, mode) {
  if (mode === 'quiet' && (Date.now() < status.hold || status.text === String(text).toUpperCase())) return;
  sequence([[0, text]]);
}
// The F readout: frames drawn in the last second, and why the picture is softer or slower when the
// engine is saving work because the Mac is busy (a lower drawing resolution, or every other frame).
eng.onTelemetry = ({ fps, quality, halfRate }) => {
  if (document.body.dataset.fps !== '1') return;
  const notes = [`${Math.round(fps)} FPS`];
  if (quality) notes.push(quality === 1 ? '3/4 RES' : '1/2 RES');
  if (halfRate) notes.push('HALF RATE');
  $('#telemetry').textContent = notes.join(' · ');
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
  el.textContent = cut(text, 320);
  el.hidden = !text;
  clearTimeout(answerTimer);
  if (text) answerTimer = setTimeout(() => { el.hidden = true; }, 14000);
}

// ---- sound (off until you turn it on) -------------------------------------------------------------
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
  morph(mode) { if (mode && mode !== 'quiet') { this.tone(140, 1.1, 0.035, 560); setTimeout(() => this.tone(990, 0.16, 0.02), mode === 'launch' ? 2100 : 1250); } },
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

// ---- live ------------------------------------------------------------------------------------
function signature() {
  const ss = [...state.all.values()].map((s) => `${s.sid}:${s.state}:${s.project}:${s.label}`).sort().join('|');
  if (state.view === 'fleet') return 'f' + ss + JSON.stringify(fleetCallouts(story()).out.map((c) => c.big + c.small));
  if (state.view === 'machine') {
    // Redraw the chip only when something you would see changes: CPU in steps of 10%, memory in
    // 100 MB steps, the share of spend in 5% steps and the spending rate by order of magnitude.
    const snap = state.machine;
    const step = (v, k) => Math.round((v || 0) / k);
    const rows = (snap?.agents || []).map((a) => [a.id, a.state, step(a.cpu, 10), step(a.memMB, 100), Math.min(a.processes || 0, 36),
      step(a.burn?.share, 0.05), Math.round(Math.log10(1 + (a.burn?.perMin || 0))), a.open, a.waiting].join(':'));
    const q = (snap?.quotas || []).map((x) => x.limits.map((l) => `${l.name}${Math.round(l.pct)}${l.stale}`).join()).join('|');
    const ls = (snap?.links || []).map((l) => `${l.id}:${l.state}:${l.answer ? 1 : 0}`).join('|');
    return 'm' + ss + rows.join('|') + q + ls + innerWidth + 'x' + innerHeight;
  }
  if (state.view === 'wheel') return 'w' + state.focus + ss + innerWidth;
  if (state.view === 'day') {
    // Redraw the board when a lane gains a minute, a tab opens or closes, or now moves on 2 minutes.
    const D = state.day, min = (v) => Math.round((v || 0) / 60);
    return 'd' + JSON.stringify([D?.date, (D?.goals || []).map((g) => [g.id, g.text, g.done, min(g.secs), g.tabs.length]),
      ['elsewhere', 'other', 'unsorted'].map((k) => [min(D?.[k]?.secs), D?.[k]?.tabs?.length]), (D?.apps || []).slice(0, 5).map((a) => [a.app, min(a.secs)]),
      (D?.spans || []).length, D?.current?.lane, D?.current?.bundle, Math.round((D?.now || 0) / 120000), D?.tracking?.on, D?.tracking?.away]) + innerWidth + 'x' + innerHeight;
  }
  if (state.view === 'agent') {
    const s = state.all.get(state.sid), A = agentData.get(state.sid);
    return 'a' + [state.sid, s?.state, s?.label, s?.ask, s?.doing, A?.steps, A?.data?.stepList?.length, A?.data?.updatedAt, innerWidth, innerHeight].join('|');
  }
  if (state.view === 'app') {
    const s = state.all.get(state.sid);
    return 'p' + [state.sid, state.repos.get(s?.root)?.sum, s ? [...appTouched(s).keys()].slice(0, 40).join() : '', state.appEp?.[s?.root], innerWidth, innerHeight].join('|');
  }
  if (state.view === 'tree' && state.sid) {
    const s = state.all.get(state.sid);
    return 't' + [state.sid, s?.state, s?.label, state.details.get(state.sid)?.sum, state.repos.get(s?.root)?.sum, innerWidth].join('|');
  }
  return 'x' + ss + innerWidth;
}

function handRaises() {
  for (const s of state.all.values()) {
    const was = state.prev.get(s.sid);
    if (state.booted && was && was !== 'needs' && s.state === 'needs') {
      sequence([[0, `NEEDS YOU // ${s.project} // ${cut(s.ask, 70)}`]]);
      status.hold = Date.now() + 8000;
      sound.hand();
      document.querySelector(`#rail a[data-p="${CSS.escape(s.project)}"]`)?.classList.add('is-raised');
    }
    state.prev.set(s.sid, s.state);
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
    await Promise.all([loadLive(), state.view === 'machine' || state.view === 'agent' ? loadMachine() : null, state.view === 'day' ? loadDay() : null]);
    buildModel();
    handRaises();
    if (state.view === 'agent' && state.all.has(state.sid)) await loadAgent(state.all.get(state.sid));
    if (state.view === 'app' && state.all.has(state.sid)) { const s = state.all.get(state.sid); await Promise.all([loadAgent(s), loadRepo(s.root).catch(() => {})]); }
    const sig = signature();
    if (sig !== state.signature) {
      state.signature = sig;
      route('quiet');
    } else {
      rail();
      refreshPanel();
      if (state.view === 'machine') { machineModel(); hud(); }
      else if (state.view === 'agent') { machineModel(); paintWork(); }
      else if (state.view === 'day') dayHud();
    }
  } finally { refreshing = false; }
}
// The machine moves faster than the sessions do: CPU, memory and spend every 4 s, on their own.
setInterval(async () => {
  if ((state.view !== 'machine' && state.view !== 'agent') || document.hidden || refreshing || !state.booted) return;
  if (!(await loadMachine())) return;
  if (state.view === 'agent') { machineModel(); paintWork(); return; }
  const sig = signature();
  if (sig !== state.signature) { state.signature = sig; route('quiet'); } else { machineModel(); hud(); }
}, 4000);

function connect() {
  const es = new EventSource('/api/events');
  es.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (state.view === 'channels' && ['sessions', 'attention', 'hook', 'run', 'coordinator'].includes(msg.type)) chan.refreshSoon(msg.type === 'sessions' ? 1500 : msg.type === 'coordinator' ? 200 : 600);
    if (msg.type === 'sessions') {
      for (const item of msg.items || []) if (!isTest(item)) state.sessions.set(item.id, item);
      scheduleRefresh(msg.full ? 200 : 1500);
    } else if (['attention', 'verdict', 'mission', 'run', 'hook', 'shown'].includes(msg.type)) scheduleRefresh(600);
    else if (msg.type === 'day' && state.view === 'day') scheduleRefresh(300);
  };
}

// ---- the Mac app's hooks ------------------------------------------------------------------------
function vesperLive(u) {
  try {
    if (!u || typeof u !== 'object') return false;
    const heard = typeof u.heard === 'string' ? u.heard.trim() : '';
    if (u.phase === 'listening' && heard) tell(`LISTENING // “${cut(heard, 90)}”`);
    else if (typeof u.doing === 'string' && u.doing.trim()) tell(`${u.phase === 'working' ? 'DOING' : 'VESPER'} // ${cut(u.doing, 90)}`);
    else if (u.phase === 'thinking') tell('THINKING // ' + cut(heard, 80));
    if (typeof u.answer === 'string') showAnswer(u.answer.trim());
    document.body.dataset.voice = u.phase || 'idle';
    return true;
  } catch { return false; }
}
/** For Vesper: which view this is and what the pointer is on, in plain words. */
function vesperHere() {
  try {
    const s = state.sid && state.all.get(state.sid), D = state.day;
    const view = {
      channels: chan.here(),
      files: files.here(),
      machine: `Vesper Core's Machine view: one block per project window with its agents${state.md ? ` (${plural(state.md.blocks.length, 'block')})` : ''}`,
      agent: s ? `Vesper Core's Work view of the session “${cut(s.label, 60)}” in ${s.project}` : 'Vesper Core’s Work view',
      app: s ? `Vesper Core's App view: the system design of ${s.project}` : 'Vesper Core’s App view',
      day: `Vesper Core's Day view: today's goals and where the time went${D ? ` (${plural(D.goals.length, 'goal')}${D.goals.length ? ': ' + D.goals.map((g) => `“${cut(g.text, 40)}”${g.done ? ' done' : ''}`).join(', ') : ''})` : ''}`,
    }[state.view] || `Vesper Core (${location.hash || '#/'})`;
    const hover = tip.hidden ? '' : tip.textContent.replace(/\s+/g, ' ').trim().slice(0, 220);
    const open = state.handoff ? $('#handoff .ho-node b')?.textContent?.trim() : '';
    return { view: view + (open ? `; its side panel shows “${cut(open, 60)}”` : ''), hover, hash: location.hash };
  } catch { return { hash: location.hash }; }
}
function vesperGo(target) {
  try {
    const r = String(target ?? '');
    if (!/^#\/(s\/[\w-]+(\/reply)?|p(\/[^\s#]+)?|t|day|ask|agents(\?\w+)?|needs)?$/.test(r)) return false;
    go(r || '#/');
    return true;
  } catch { return false; }
}

// ---- keyboard, search, replay, resize -------------------------------------------------------------
document.addEventListener('keydown', (e) => {
  if (e.target.matches?.('input, textarea')) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
  else if (e.key === 'Escape') {
    if (!$('#card').hidden) closeCard();
    else if (state.handoff) closeHandoff();
    else if (!$('#pop').hidden) closePop();
    else if ((state.view === 'tree' || state.view === 'app') && state.sid) go('#/s/' + encodeURIComponent(state.sid));
    else if (state.view === 'files') go('#/c/' + encodeURIComponent(files.current() || ''));
    else if (state.view !== 'machine' && state.view !== 'channels') go('#/');
  } else if (e.key === '0' || e.key === 'c') go('#/c');
  else if (e.key === '1') go($('#tab-machine').getAttribute('href'));
  else if (e.key === '2') go($('#tab-work').getAttribute('href'));
  else if (e.key === '3') go($('#tab-app').getAttribute('href'));
  else if (e.key === '4' || e.key === 'd') go('#/day');
  else if (e.key === 'g' && state.view === 'day') { e.preventDefault(); goalsPop(); }
  else if (e.key === 'r') replay();
  else if (e.key === 'f') {
    document.body.dataset.fps = document.body.dataset.fps === '1' ? '' : '1';
    $('#telemetry').textContent = '';
  }
});
$('#search').addEventListener('input', () => rail());
$('#search').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const q = e.target.value.trim().toLowerCase();
  const p = state.projects.find((x) => x.name.toLowerCase().includes(q));
  const s = !p && [...state.all.values()].find((x) => x.label.toLowerCase().includes(q));
  if (p) go('#/p/' + encodeURIComponent(p.name));
  else if (s) go('#/s/' + encodeURIComponent(s.sid));
  e.target.blur();
});
function replay() {
  if (!state.scene) return;
  eng.show(state.scene, { mode: 'launch' });
  eng.select(baseSelection());
  const notes = $('#notes');
  notes.classList.remove('is-late');
  void notes.offsetWidth;
  notes.classList.add('is-late');
  sound.morph('launch');
  const now = $('#statusText').textContent || status.text;
  sequence([[0, 'REPLAY //'], [1.3, now]]);
}
$('#replay').addEventListener('click', replay);
window.addEventListener('hashchange', () => route('morph'));
let resizeTimer = 0;
window.addEventListener('resize', () => {
  placeNotes();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.booted) { state.signature = signature(); route('quiet'); } }, 220);
});

// ---- boot --------------------------------------------------------------------------------------
async function boot() {
  tell('WAKING THE CORE //');
  try {
    const [sessions] = await Promise.all([api('/api/sessions'), loadLive(), loadMachine()]);
    for (const s of sessions.items || []) if (!isTest(s)) state.sessions.set(s.id, s);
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
  window.vesperHere = vesperHere;
  // Opens a hand-off's panel: by id, or the most recent one (for Vesper, and for checks).
  window.vesperHandoff = (lid) => { const id = lid || [...(state.mLinks?.keys() || [])][0]; if (id) openHandoff(id); return id || null; };
  for (const [kind, arg] of window.__vesperQueue || []) (kind === 'live' ? vesperLive : vesperGo)(arg);
  window.__vesperQueue = [];
  setInterval(() => scheduleRefresh(0), 30000);
  // Warm the work trees most likely to be opened next: the ones that need you.
  setTimeout(() => { for (const s of story().needs.slice(0, 3)) { loadDetail(s).catch(() => {}); loadRepo(s.root).catch(() => {}); } }, 2500);
}
const files = createFiles({
  $, esc, cut, api, post, toast: (t) => toast(t), plural, ago, S, TINT, splitAreas, show, panel, showNotes, say, setView,
  go: (h) => go(h), shiftFor, halfFor, unitPx, SCENE, COUNT, lightArea: (g) => lightArea(g),
});
const chan = createChannels({
  $, esc, cut, api, post, age, ago, plural, host: (h) => hostWords(h),
  queueSend: (sid, text) => queueSend(sid, text), cancelSend: (sid) => cancelSend(sid),
  pending: (sid) => state.pending.get(sid), known: (sid) => state.all.has(sid),
  go: (h) => go(h), toast: (t) => toast(t),
});
boot();

// ---- stay current ------------------------------------------------------------------------------
// A window can stay open for days: Vesper keeps its dashboard alive and only moves it between
// views. So the page watches its own files and, when they change, reloads itself on the same view.
const OWN_FILES = ['index.html', 'app.js', 'channels.js', 'files.js', 'shapes.js', 'engine.js', 'gl.js', 'core.css']
  .map((f) => new URL(f, import.meta.url).href);
async function filesStamp() {
  const tags = await Promise.all(OWN_FILES.map(async (url) => {
    const r = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    if (!r.ok) throw new Error(String(r.status));
    return r.headers.get('etag') || r.headers.get('last-modified') || '';
  }));
  return tags.join(' ');
}
function stayCurrent() {
  try {
    const at = Number(sessionStorage.getItem('core-updated') || 0);
    sessionStorage.removeItem('core-updated');
    if (Date.now() - at < 30000) toast('Updated to the latest version.');
  } catch { /* no session storage: no note */ }
  let mine = '';
  let busy = false;
  const check = async () => {
    if (busy || document.hidden) return;
    busy = true;
    try {
      const now = await filesStamp();
      if (!mine) mine = now;
      else if (now !== mine) {
        // A file may still be mid-write: load the new version once it has held still.
        await new Promise((done) => setTimeout(done, 900));
        if ((await filesStamp()) === now) {
          try { sessionStorage.setItem('core-updated', String(Date.now())); } catch { /* reload anyway */ }
          location.reload();
          return;
        }
      }
    } catch { /* Agent Player away: try again on the next check */ }
    busy = false;
  };
  check();
  setInterval(check, 4000);
  document.addEventListener('visibilitychange', check);
}
stayCurrent();
