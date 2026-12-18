// Vesper Core: every agent, live, in three views.
//   Fleet core    #/             who needs me, and what is everyone doing?
//   Project wheel #/p, #/p/<p>   who is on each project, from where, since when?
//   Work tree     #/t, #/s/<id>  what did this agent do to its project, and where is it stuck?
// Live data from Agent Player, drawn by the engine in the shapes from shapes.js. The Mac app
// drives it with window.vesperGo and window.vesperLive.

import { Engine, TINT } from './engine.js';
import * as S from './shapes.js';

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
  state.view = view;
  state.focus = focus;
  state.sid = sid;
  if (focus) state.lastFocus = focus;
  if (sid) state.lastSid = sid;
  document.body.dataset.view = view;
  closeCard();
  rail();
  tabs();
}

function show(scene, mode) {
  state.scene = scene;
  eng.show(scene, { mode });
  eng.select(baseSelection());
}
const baseSelection = () => (state.view === 'wheel' && state.focus ? ['p:' + state.focus] : state.area ? state.area.ids : []);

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
  const h = location.hash || '#/';
  let m;
  if ((m = h.match(/^#\/s\/([^/#?]+)(\/reply)?$/))) return treeView(decodeURIComponent(m[1]), mode, !!m[2]);
  if ((m = h.match(/^#\/p\/(.+)$/))) return wheelView(decodeURIComponent(m[1]), mode);
  if (h === '#/p') return wheelView(null, mode);
  if (h === '#/t') return treeView(null, mode);
  if (h === '#/needs') {
    const s = story().needs[0];
    if (s) { location.replace(`#/s/${encodeURIComponent(s.sid)}/reply`); return; }
  }
  if (h.startsWith('#/ask')) { location.href = '/tasks#/ask'; return; }
  return fleetView(mode);
}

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

function tabs() {
  const focus = state.focus || state.lastFocus, sid = state.sid || state.lastSid;
  $('#tab-fleet').href = '#/';
  $('#tab-wheel').href = focus && state.byName.has(focus) ? '#/p/' + encodeURIComponent(focus) : '#/p';
  $('#tab-tree').href = sid && state.all.has(sid) ? '#/s/' + encodeURIComponent(sid) : '#/t';
  for (const [id, v] of [['#tab-fleet', 'fleet'], ['#tab-wheel', 'wheel'], ['#tab-tree', 'tree']]) {
    const on = state.view === v;
    $(id).classList.toggle('is-on', on);
    if (on) $(id).setAttribute('aria-current', 'page'); else $(id).removeAttribute('aria-current');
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
  }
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
    if (job.left <= 0) { state.pending.delete(sid); send(sid, text); return; }
    refreshPanel(true);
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
    if (state.view === 'tree' && state.sid === sid) eng.wave(0, 1.1, 0, { kick: 0.6, speed: 2.4, width: 0.3 });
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
    default: return '';
  }
}
eng.onHover = (h) => {
  if (!h) { tip.hidden = true; return; }
  tip.innerHTML = tipFor(h);
  tip.hidden = !tip.innerHTML;
  if (h.sid) prefetch(h.sid);
  sound.tick();
};
$('#stage').addEventListener('pointermove', (e) => {
  if (!tip.hidden) tip.style.transform = `translate(${Math.min(e.clientX + 16, innerWidth - tip.offsetWidth - 12)}px, ${e.clientY + 14}px)`;
});
const go = (hash) => { if (location.hash !== hash) location.hash = hash; else route('morph'); };
eng.onPick = (h, e) => {
  if (!h) { if (state.area) lightArea(null); closeCard(); return; }
  if (h.kind === 'project') go('#/p/' + encodeURIComponent(h.name));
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
  if (state.view === 'wheel') return 'w' + state.focus + ss + innerWidth;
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
    await loadLive();
    buildModel();
    handRaises();
    const sig = signature();
    if (sig !== state.signature) {
      state.signature = sig;
      route('quiet');
    } else {
      rail();
      refreshPanel();
    }
  } finally { refreshing = false; }
}

function connect() {
  const es = new EventSource('/api/events');
  es.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'sessions') {
      for (const item of msg.items || []) if (!isTest(item)) state.sessions.set(item.id, item);
      scheduleRefresh(msg.full ? 200 : 1500);
    } else if (['attention', 'verdict', 'mission', 'run', 'hook'].includes(msg.type)) scheduleRefresh(600);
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
function vesperGo(target) {
  try {
    const r = String(target ?? '');
    if (!/^#\/(s\/[\w-]+(\/reply)?|p(\/[^\s#]+)?|t|ask|agents(\?\w+)?|needs)?$/.test(r)) return false;
    go(r || '#/');
    return true;
  } catch { return false; }
}

// ---- keyboard, search, replay, resize -------------------------------------------------------------
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea')) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
  else if (e.key === 'Escape') {
    if (!$('#card').hidden) closeCard();
    else if (state.view === 'tree' && state.sid) go('#/p/' + encodeURIComponent(state.focus));
    else if (state.view !== 'fleet') go('#/');
  } else if (e.key === '1') go($('#tab-fleet').getAttribute('href'));
  else if (e.key === '2') go($('#tab-wheel').getAttribute('href'));
  else if (e.key === '3') go($('#tab-tree').getAttribute('href'));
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
    const [sessions] = await Promise.all([api('/api/sessions'), loadLive()]);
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
  for (const [kind, arg] of window.__vesperQueue || []) (kind === 'live' ? vesperLive : vesperGo)(arg);
  window.__vesperQueue = [];
  setInterval(() => scheduleRefresh(0), 30000);
  // Warm the work trees most likely to be opened next: the ones that need you.
  setTimeout(() => { for (const s of story().needs.slice(0, 3)) { loadDetail(s).catch(() => {}); loadRepo(s.root).catch(() => {}); } }, 2500);
}
boot();

// ---- stay current ------------------------------------------------------------------------------
// A window can stay open for days: Vesper keeps its dashboard alive and only moves it between
// views. So the page watches its own files and, when they change, reloads itself on the same view.
const OWN_FILES = ['index.html', 'app.js', 'shapes.js', 'engine.js', 'gl.js', 'core.css']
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
