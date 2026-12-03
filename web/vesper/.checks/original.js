// Vesper — your agents, in plain sight. Home (what needs me), Agents (who is doing what), Ask (talk to Vesper).
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clip = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
const fmtK = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n || 0)));
const fmt$ = (n) => (n >= 100 ? '$' + Math.round(n) : n >= 10 ? '$' + n.toFixed(1) : '$' + (n || 0).toFixed(2));
const ago = (t) => { if (!t) return ''; const s = (Date.now() - t) / 1000; return s < 60 ? 'now' : s < 3600 ? Math.round(s / 60) + 'm' : s < 86400 ? Math.round(s / 3600) + 'h' : Math.round(s / 86400) + 'd'; };
const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const api = async (path, opts = {}) => {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'X-Agent-Player': '1', ...(opts.headers || {}) } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
  return r.json();
};
const ARROW = '<svg viewBox="0 0 24 24"><path d="M7 17L17 7M9 7h8v8"/></svg>';
const COL = { needs: 'st-needs', working: 'st-working', done: 'st-done', stuck: 'st-stuck' };
const LABEL = { needs: 'Needs you', working: 'Working', done: 'Done', stuck: 'Stopped' };
const BADGE = { needs: 'NEEDS YOU', working: 'RUNNING', done: 'DONE', stuck: 'STOPPED' };
const HEX = { needs: '#f59f1b', working: '#19b4d4', done: '#2fbf8a', stuck: '#ef5a6f' };
const GLOW = { needs: [255, 193, 99], working: [94, 230, 255], done: [108, 240, 181], stuck: [255, 122, 142] };
const BSTATUS = { needs_you: 'needs', working: 'working', done: 'done', failed: 'stuck', idle: 'stuck' };
const ON = { you: 'You', agent: 'Agent', other_session: 'Other session', outside: 'Outside' };
const XCOL = { system: '#c9c4e6', you: '#f59f1b', claude: '#8b7cf6', reads: '#19b4d4', commands: '#ff8f5e', search: '#2fbf8a', edits: '#ef5a6f', agents: '#5b8def', summary: '#9a97ad', images: '#f2c94c', listings: '#b8adff', other: '#d8d5e6' };
const AV = ['#8b7cf6', '#19b4d4', '#f59f1b', '#2fbf8a', '#ef5a6f', '#5b8def', '#c86dd7', '#e3794f'];
const avColor = (name) => AV[[...String(name)].reduce((a, c) => a + c.charCodeAt(0), 0) % AV.length];
const initials = (name) => String(name || '?').split(/[-_\s.]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
const avatar = (name) => `<span class="avatar" style="--av:${avColor(name)}">${esc(initials(name))}</span>`;

const state = {
  sessions: new Map(), missions: new Map(), view: 'home', sel: null, filter: 'all',
  sheet: null, brief: {}, ctx: {}, moves: {}, chat: JSON.parse(localStorage.getItem('vesper.chat') || '[]'), thinking: false, depsOpen: false, drafts: {},
};
let MASCOT = '', mascotN = 0;
// each inline copy gets its own gradient ids, so a copy inside a hidden view never blanks the others
const M = () => { const k = ++mascotN; return MASCOT.replace(/id="(m-[\w-]+)"/g, `id="$1-${k}"`).replace(/url\(#(m-[\w-]+)\)/g, `url(#$1-${k})`); };

// ---------------------------------------------------------------- classify
function items() {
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
    if (col === 'working' && age > 864e5) continue;
    out.push({ col, s, b: b || {}, t: s.updatedAt || 0 });
  }
  return out.sort((a, b) => b.t - a.t);
}
const task = (it) => it.b.task || it.s.title || 'Untitled';
const nowLine = (it) => (it.s.attention?.kind === 'permission' ? `Waiting for permission: ${it.s.attention.text || ''}` : it.b.headline || (it.s.status === 'running' ? 'Working…' : 'Summarizing…'));
const askLine = (it) => (it.s.attention?.kind === 'permission' ? `Approve: ${it.s.attention.text || 'a permission prompt'}` : it.b.needs_you?.ask || it.b.headline || 'Waiting for you');
const pct = (s) => Math.round((100 * (s.ctx || 0)) / (s.ctxWindow || 1));

// ---------------------------------------------------------------- particle brains
// density = how full the agent's context is; motion = how active it is; colour = state.
const SPHERES = new Map();
function sphere(n) {
  if (SPHERES.has(n)) return SPHERES.get(n);
  const pts = [], ga = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) { const y = 1 - (i / (n - 1)) * 2, r = Math.sqrt(1 - y * y), a = ga * i; pts.push([Math.cos(a) * r, y, Math.sin(a) * r, Math.random()]); }
  SPHERES.set(n, pts);
  return pts;
}
const orbHtml = (it, big = false) => `<canvas data-orb="${it.col}" data-fill="${((it.s.ctx || 0) / (it.s.ctxWindow || 1)).toFixed(3)}" data-big="${big ? 1 : 0}" data-live="${it.s.status === 'running' ? 1 : 0}"></canvas>`;
function drawOrbs(t) {
  const dpr = Math.min(2, devicePixelRatio || 1);
  for (const cv of document.querySelectorAll('canvas[data-orb]')) {
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) continue;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const g = cv.getContext('2d'), st = cv.dataset.orb, big = cv.dataset.big === '1', live = cv.dataset.live === '1';
    const fill = Math.min(1, +cv.dataset.fill || 0), [r, gr, b] = GLOW[st] || GLOW.done;
    const W = cv.width, H = cv.height, cx = W * (big ? 0.55 : 0.5), cy = H * 0.5;
    const breathe = st === 'needs' ? 1 + 0.04 * Math.sin(t / 420) : 1;
    const R = Math.min(W, H) * (big ? 0.36 : 0.34) * breathe;
    const n = Math.round((big ? 160 : 50) + fill * (big ? 900 : 260));
    const pts = sphere(n), spin = t / (live ? 2600 : st === 'stuck' ? 9000 : 6000), tilt = 0.4;
    g.clearRect(0, 0, W, H);
    const halo = g.createRadialGradient(cx, cy, 0, cx, cy, R * 1.6);
    halo.addColorStop(0, `rgba(${r},${gr},${b},${live ? 0.2 : 0.1})`); halo.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = halo; g.fillRect(0, 0, W, H);
    const fx = cx - R * 1.15, fy = cy + R * 0.15, ca = Math.cos(spin), sa = Math.sin(spin), ct = Math.cos(tilt), stl = Math.sin(tilt);
    for (let i = 0; i < pts.length; i++) {
      let [x, y, z, k] = pts[i];
      if (st === 'stuck') { const j = 1 + 0.18 * Math.sin(t / 300 + k * 40); x *= j; y *= j; z *= j; }
      const x1 = x * ca + z * sa, z1 = -x * sa + z * ca, y1 = y * ct - z1 * stl, z2 = y * stl + z1 * ct;
      const d = (z2 + 1) / 2, px = cx + x1 * R, py = cy + y1 * R;
      if (live && big && i % 3 === 0 && d > 0.35) {
        g.strokeStyle = `rgba(${r},${gr},${b},${0.05 + d * 0.08})`; g.lineWidth = dpr * 0.6;
        g.beginPath(); g.moveTo(fx, fy); g.quadraticCurveTo((fx + px) / 2, (fy + py) / 2 - R * 0.15, px, py); g.stroke();
      }
      const a = 0.18 + d * 0.82 * (st === 'stuck' && k < 0.3 ? 0.3 : 1), sz = (0.5 + d * (big ? 1.5 : 1.1)) * dpr;
      g.fillStyle = d > 0.85 && k > 0.92 ? `rgba(255,255,255,${a})` : `rgba(${r},${gr},${b},${a})`;
      g.fillRect(px - sz / 2, py - sz / 2, sz, sz);
    }
    if (live && big) { const p = g.createRadialGradient(fx, fy, 0, fx, fy, R * 0.25); p.addColorStop(0, `rgba(255,255,255,.9)`); p.addColorStop(1, 'rgba(0,0,0,0)'); g.fillStyle = p; g.fillRect(fx - R, fy - R, 2 * R, 2 * R); }
  }
  requestAnimationFrame(drawOrbs);
}
requestAnimationFrame(drawOrbs);

// ---------------------------------------------------------------- bits
function ring(s, size = 30) {
  const f = Math.min(1, (s.ctx || 0) / (s.ctxWindow || 1)), r = size / 2 - 3, c = 2 * Math.PI * r;
  const col = f > 0.75 ? 'var(--stuck)' : f > 0.45 ? 'var(--needs)' : 'var(--done)';
  return `<span class="ring" title="Context: ${fmtK(s.ctx)} of ${fmtK(s.ctxWindow)} tokens"><svg width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" style="stroke:var(--track)"/><circle cx="${size / 2}" cy="${size / 2}" r="${r}" stroke="${col}" stroke-linecap="round" stroke-dasharray="${(f * c).toFixed(1)} ${c.toFixed(1)}"/></svg>${Math.round(f * 100)}%</span>`;
}
const mascot = (mood = '', id = '') => `<div class="mascot ${mood ? 'is-' + mood : ''}" ${id ? `id="${id}"` : ''}>${M()}</div>`;

// ---------------------------------------------------------------- home
function renderHome() {
  const all = items(), by = (c) => all.filter((x) => x.col === c);
  const needs = by('needs'), working = by('working'), done = by('done');
  const h = new Date().getHours(), greet = h < 5 ? 'late night' : h < 12 ? 'good morning' : h < 17 ? 'good afternoon' : 'good evening';
  const head = needs.length ? `<em>${needs.length} ${needs.length === 1 ? 'thing needs' : 'things need'}</em> you` : working.length ? `All good. <em>${working.length} ${working.length === 1 ? 'agent is' : 'agents are'}</em> on it` : 'All quiet. <em>Nothing</em> needs you';
  const sub = [working.length && `${working.length} working`, done.length && `${done.length} ready to review`].filter(Boolean).join(' · ') || 'Start a new task whenever you’re ready.';
  let dn = 0, tot = 0;
  for (const it of all) { dn += it.b.asks_done || 0; tot += it.b.asks_total || 0; }
  if (!tot) { dn = done.length; tot = all.length; }
  const f = tot ? dn / tot : 0, L = Math.PI * 130;
  $('#view-home').innerHTML = `
    <div class="hello">
      <div class="hello__text"><span class="spark">✦ <b>Vesper</b> · ${greet}</span><h1>${head}</h1><p>${esc(sub)}</p></div>
      ${mascot(needs.length ? 'needs' : working.length ? 'busy' : '', 'homeMascot')}
    </div>
    <div class="home-grid">
      <div class="card overview">
        <div class="overview__head"><div class="h2">Today’s progress</div><a class="go" href="#/agents" aria-label="All agents">${ARROW}</a></div>
        <div class="gauge"><svg viewBox="0 0 300 165"><defs><linearGradient id="gg" x1="0" x2="1"><stop offset="0" stop-color="#a6e9cd"/><stop offset="1" stop-color="#8b7cf6"/></linearGradient></defs>
          <path d="M20 150 A130 130 0 0 1 280 150" fill="none" style="stroke:var(--track)" stroke-width="20" stroke-linecap="round"/>
          <path d="M20 150 A130 130 0 0 1 280 150" fill="none" stroke="url(#gg)" stroke-width="20" stroke-linecap="round" stroke-dasharray="${(f * L).toFixed(1)} ${L.toFixed(1)}"/></svg>
          <div class="gauge__txt"><small>Asks done</small><b>${dn}<span>/${tot}</span></b></div></div>
        <div class="tiles">
          <a class="tile st-working" href="#/agents?working"><div class="tile__k"><span class="tile__ic">●</span>Working</div><div class="tile__v">${working.length}</div></a>
          <a class="tile st-needs" href="#/agents?needs"><div class="tile__k"><span class="tile__ic">!</span>Needs you</div><div class="tile__v">${needs.length}</div></a>
          <a class="tile st-done" href="#/agents?done"><div class="tile__k"><span class="tile__ic">✓</span>Review</div><div class="tile__v">${done.length}</div></a>
        </div>
      </div>
      <div class="card queue" id="queue">
        <div class="h2">Needs you <small>${needs.length || ''}</small></div>
        <div class="queue__list">${needs.length ? needs.map((it) => `
          <button class="qrow" data-open="${it.s.id}">${avatar(it.s.projectName)}<div style="min-width:0"><div class="qrow__p">${esc(it.s.projectName)} · ${ago(it.t)}</div><div class="qrow__t">${esc(clip(askLine(it), 120))}</div></div><span class="go go--sm">${ARROW}</span></button>`).join('')
          : `<div class="empty">Nothing needs you right now.</div>`}</div>
      </div>
    </div>
    ${working.length || done.length ? `<div class="flight"><div class="h2">In flight <small>${working.length + done.length}</small></div><div class="flight__row">${[...working, ...done].slice(0, 8).map((it) => `
      <button class="card mini" data-open="${it.s.id}"><div class="screen">${orbHtml(it)}</div><div style="min-width:0"><div class="mini__t">${esc(task(it))}</div><div class="mini__s">${esc(it.s.projectName)} · ${LABEL[it.col]} · ${ago(it.t)}</div></div></button>`).join('')}</div></div>` : ''}`;
}

// ---------------------------------------------------------------- agents
function pickSel(list) {
  if (state.sel && list.some((x) => x.s.id === state.sel)) return list.find((x) => x.s.id === state.sel);
  return list.find((x) => x.col === 'working') || list.find((x) => x.col === 'needs') || list[0];
}
function renderAgents() {
  const all = items(), list = state.filter === 'all' ? all : all.filter((x) => x.col === state.filter);
  const sel = pickSel(list.length ? list : all);
  if (sel) { state.sel = sel.s.id; loadSide(sel.s.id); }
  const count = (c) => all.filter((x) => x.col === c).length;
  const f = (k, l) => `<button data-filter="${k}" class="${state.filter === k ? 'is-on' : ''}">${l}${k !== 'all' ? ` · ${count(k)}` : ''}</button>`;
  $('#view-agents').innerHTML = `
    <div class="ahead"><h1>Active agents</h1><div class="filters">${f('all', 'All')}${f('needs', 'Needs you')}${f('working', 'Working')}${f('done', 'Done')}${f('stuck', 'Stopped')}</div></div>
    ${sel ? `<div class="agrid"><div>${hero(sel)}<div class="cards">${list.filter((x) => x !== sel).map(acard).join('')}</div></div><div class="rail" id="rail">${railHtml(sel)}</div></div>` : '<div class="empty card">No agents in this view.</div>'}
    ${list.length ? `<div class="card table"><table><thead><tr><th>Agent</th><th>Status</th><th>Context</th><th>Asks</th><th>Cost</th><th>Active</th><th></th></tr></thead><tbody>${list.map((it) => `
      <tr class="r" data-open="${it.s.id}"><td><div class="t">${esc(task(it))}</div><div class="p">${esc(it.s.projectName)}</div></td><td><span class="tag ${COL[it.col]}">${LABEL[it.col]}</span></td><td>${ring(it.s, 26)}</td>
      <td class="num">${it.b.asks_total ? `${it.b.asks_done}/${it.b.asks_total}` : '—'}</td><td class="num">${fmt$(it.s.cost)}</td><td class="num">${ago(it.t)}</td><td><span class="go go--sm">${ARROW}</span></td></tr>`).join('')}</tbody></table></div>` : ''}`;
}
function hero(it) {
  const s = it.s, c = HEX[it.col];
  const stats = [[`${pct(s)}<em>%</em>`, 'Context used'], it.b.asks_total ? [`${it.b.asks_done}<em>/${it.b.asks_total}</em>`, 'Asks done'] : [`${s.steps}`, 'Steps'], [ago(it.t), 'Last active']];
  return `<div class="hero" style="--c:${c}">
    <div class="hero__in">
      <div class="hero__viz">${orbHtml(it, true)}</div>
      <div class="hero__body">
        <span class="hero__badge">${it.col === 'working' ? '<i class="dot dot--live" style="--c:' + c + '"></i>' : ''}${BADGE[it.col]}</span>
        <div class="hero__proj">${esc(s.projectName)}${s.team?.n ? ` · ${s.team.n} agents` : ''}</div>
        <div class="hero__t">${esc(task(it))}</div>
        <div class="hero__stats">${stats.map(([v, l]) => `<div class="hero__stat"><b>${v}</b><span>${l}</span></div>`).join('')}</div>
        <div class="hero__now"><p>${esc(clip(nowLine(it), 200))}</p>${it.col === 'working' ? `<div class="wave">${Array.from({ length: 16 }, (_, i) => `<i style="height:${6 + ((i * 7) % 15)}px;animation-delay:${(i % 5) * 0.12}s"></i>`).join('')}<span>LIVE</span></div>` : ''}</div>
      </div>
    </div>
    <div class="hero__foot">${it.col === 'needs' ? `<span class="need">✋ ${esc(clip(askLine(it), 110))}</span>` : '<span style="flex:1"></span>'}<button data-open="${s.id}">Details</button><button data-focus="${s.id}">Open in Devin</button></div>
  </div>`;
}
const acard = (it) => `<button class="acard ${it.s.id === state.sel ? 'is-sel' : ''}" data-sel="${it.s.id}"><div class="screen">${orbHtml(it)}<span class="tag" style="--c:${HEX[it.col]}">${BADGE[it.col]}</span></div>
  <div class="acard__b"><div class="acard__p"><span>${esc(it.s.projectName)}</span><span>${ago(it.t)}</span></div><div class="acard__t">${esc(task(it))}</div></div></button>`;

function railHtml(it) {
  const sid = it.s.id, mv = state.moves[sid], x = state.ctx[sid], deps = it.b.dependencies || [];
  const trace = mv ? mv.filter((m) => m.intent).slice(-7).reverse().map((m, i) => `<div class="tr ${i === 0 ? 'tr--first' : ''} ${m.fails ? 'tr--bad' : ''}"><time>${hhmm(m.t0)}</time><i style="--c:${i === 0 ? HEX[it.col] : ''}"></i><span>${esc(clip(m.intent, 110))}</span></div>`).join('') : '<div class="note">Loading…</div>';
  const ctx = x ? `<div class="ctxbar">${x.parts.map((p) => `<i style="width:${(100 * p.tokens) / (x.window || 1)}%;background:${XCOL[p.key] || '#ccc'}"></i>`).join('')}</div>
    <div class="ctxlist">${x.parts.slice(0, 5).map((p) => `<div><i style="background:${XCOL[p.key] || '#ccc'}"></i><span>${esc(p.label)}</span><b>${fmtK(p.tokens)}</b></div>`).join('')}</div>` : '';
  return `<div class="card rcard"><div class="h2">Activity</div><div class="trace">${trace}</div></div>
    <div class="card rcard"><div class="h2">Context</div><div class="big">${fmtK(it.s.ctx)}<small>of ${fmtK(it.s.ctxWindow)} · ${pct(it.s)}%</small></div>${ctx}</div>
    ${deps.length ? `<div class="card rcard"><div class="h2">Depends on <small>${deps.filter((d) => d.state !== 'met').length} open</small></div><div class="deplist" style="margin-top:12px">${deps.slice(0, 4).map(depHtml).join('')}</div></div>` : ''}`;
}
const loading = new Set();
async function loadSide(sid) {
  const s = state.sessions.get(sid);
  if (!s || loading.has(sid)) return;
  const key = `${s.steps}`;
  const need = [];
  if (state.moves[sid + ':k'] !== key) need.push(api(`/api/sessions/${sid}`).then((d) => { state.moves[sid] = d.moves || []; state.moves[sid + ':k'] = key; }));
  if (!state.ctx[sid] || state.ctx[sid].used !== s.ctx) need.push(api(`/api/sessions/${sid}/context`).then((d) => { state.ctx[sid] = d; }));
  if (!need.length) return;
  loading.add(sid);
  await Promise.allSettled(need);
  loading.delete(sid);
  const it = items().find((x) => x.s.id === sid);
  if (state.view === 'agents' && state.sel === sid && it && $('#rail')) $('#rail').innerHTML = railHtml(it);
}

// ---------------------------------------------------------------- details sheet
const depHtml = (d) => `<div class="dep dep--${esc(d.state)}"><span class="dep__i">${d.state === 'met' ? '✓' : d.state === 'blocked' ? '!' : ''}</span><span>${esc(d.what)}${d.detail ? `<small>${esc(d.detail)}</small>` : ''}</span><span class="dep__on">${esc(ON[d.on] || '')}</span></div>`;
async function openSheet(sid) {
  state.sheet = sid; state.depsOpen = false;
  $('#sheet').hidden = false;
  drawSheet();
  const [b] = await Promise.allSettled([api(`/api/sessions/${sid}/brief`), loadSide(sid)]);
  if (state.sheet !== sid) return;
  state.brief[sid] = b.status === 'fulfilled' ? b.value : {};
  drawSheet();
}
function closeSheet() { state.sheet = null; $('#sheet').hidden = true; if (location.hash.startsWith('#/s/')) history.replaceState(null, '', '#/' + (state.view === 'home' ? '' : state.view)); }
function drawSheet() {
  const sid = state.sheet, s = state.sessions.get(sid), el = $('#sheetPanel');
  if (!s) { el.innerHTML = `<div class="s__top"><button class="s__x" data-close>✕</button></div><div class="empty">Session not found.</div>`; return; }
  const it = items().find((x) => x.s.id === sid) || { col: 'stuck', s, b: s.brief || {}, t: s.updatedAt };
  const full = state.brief[sid]?.brief || {}, b = { ...it.b, ...full };
  const c = it.col;
  const deps = b.dependencies || [], open = deps.filter((d) => d.state !== 'met'), mine = open.filter((d) => d.on === 'you').length;
  const n = b.needs_you, fork = Date.now() - (s.updatedAt || 0) < 60 * 60e3;
  const ask = c === 'needs' ? (s.attention?.kind === 'permission'
    ? `<div class="sec"><div class="ask-box"><div class="ask-box__q">🔒 Waiting for your permission</div><div class="ask-box__w">${esc(s.attention.text || '')}</div><div class="opts"><button data-focus="${sid}">Open in Devin to approve</button></div></div></div>`
    : n ? `<div class="sec"><div class="ask-box"><div class="ask-box__q">${esc(n.ask)}</div>${n.why ? `<div class="ask-box__w">${esc(n.why)}</div>` : ''}
      ${(n.options || []).length ? `<div class="opts">${n.options.slice(0, 4).map((o) => `<button data-opt="${esc(o)}">${esc(clip(o, 80))}</button>`).join('')}</div>` : ''}
      <div class="reply"><textarea rows="1" data-reply="${sid}" placeholder="Your answer…">${esc(state.drafts[sid] || '')}</textarea><button class="send" data-send="${sid}" aria-label="Send"><svg viewBox="0 0 24 24"><path d="M4 12l16-8-6 16-2.5-6.5z"/></svg></button></div>
      ${fork ? '<div class="note">This goes to a copy of the session, so the tab open in Devin is never disturbed.</div>' : ''}</div></div>` : '') : '';
  const x = state.ctx[sid];
  el.innerHTML = `
    <div class="s__top">${avatar(s.projectName)}<div><div style="font-weight:700">${esc(s.projectName)}</div><div style="font-size:12.5px;color:var(--dim)">${ago(it.t)} ago${s.team?.n ? ` · ${s.team.n} agents` : ''} · ${fmt$(s.cost)}</div></div><button class="s__x" data-close aria-label="Close">✕</button></div>
    <div class="s__t">${esc(task(it))}</div>
    <div style="margin-top:10px"><span class="tag ${COL[c]}">${LABEL[c]}</span></div>
    ${ask}
    <div class="sec"><div class="sec__h">The path</div><div class="path">
      <div class="pstop ${COL[c]}"><span class="pstop__d"></span><div><div class="pstop__k">Now</div><div class="pstop__v">${esc(nowLine({ ...it, b }))}</div></div></div>
      ${b.goal ? `<div class="pstop" style="--c:var(--violet);--s:var(--violet-soft)"><span class="pstop__d"></span><div><div class="pstop__k">End goal</div><div class="pstop__v">${esc(b.goal)}</div></div></div>` : ''}
      <div class="pstop pstop--then" style="--c:var(--faint);--s:#f0eef7"><span class="pstop__d"></span><div><div class="pstop__k">After that</div><div class="pstop__v">${b.after_goal ? esc(b.after_goal) + (b.after_agreed === false ? ' <i>· Vesper’s guess</i>' : '') : b.next ? esc(b.next) : '<i>Nothing planned yet</i>'}</div></div></div>
    </div></div>
    ${deps.length ? `<div class="sec"><button class="deps-toggle ${state.depsOpen ? 'is-open' : ''}" data-deps>⛓ ${open.length ? `<b>${open.length}</b> open` : 'All met'}${mine ? ` · ${mine} on you` : ''} · ${deps.length} dependencies <span class="chev">⌄</span></button>
      <div class="collapse ${state.depsOpen ? 'is-open' : ''}" id="depsBody"><div><div class="deplist">${deps.map(depHtml).join('')}</div></div></div></div>` : ''}
    ${c === 'done' && b.review ? `<div class="sec"><div class="sec__h">Check before trusting it</div><div class="pstop__v">${esc(b.review)}</div></div>` : ''}
    <div class="sec"><div class="sec__h">Context <small>${x ? 'split is estimated' : ''}</small></div><div class="big" style="margin-top:0">${fmtK(s.ctx)}<small>of ${fmtK(s.ctxWindow)} · ${pct(s)}% used</small></div>
      ${x ? `<div class="ctxbar">${x.parts.map((p) => `<i style="width:${(100 * p.tokens) / (x.window || 1)}%;background:${XCOL[p.key] || '#ccc'}"></i>`).join('')}</div><div class="ctxlist">${x.parts.slice(0, 6).map((p) => `<div><i style="background:${XCOL[p.key] || '#ccc'}"></i><span>${esc(p.label)}</span><b>${fmtK(p.tokens)}</b></div>`).join('')}</div>` : ''}</div>
    ${(full.asks || []).length ? `<div class="sec"><div class="sec__h">What you asked</div><div class="asked">${full.asks.slice(-5).reverse().map((a) => `<div><i class="dot" style="--c:${{ done: 'var(--done)', working: 'var(--working)', needs_you: 'var(--needs)', failed: 'var(--stuck)' }[a.status] || 'var(--faint)'}"></i><span>${esc(clip(a.ask, 140))}<small>${esc(a.status.replace('_', ' '))}${a.result ? ' · ' + esc(clip(a.result, 140)) : ''}</small></span></div>`).join('')}</div></div>` : ''}
    <div class="s__actions">
      <button class="btn" data-focus="${sid}">Open in Devin</button>
      ${c === 'done' ? `<button class="btn btn--ghost" data-reviewed="${sid}">✓ Mark reviewed</button>` : ''}
      <button class="btn btn--ghost" data-brief="${sid}">Refresh</button>
      <a class="btn btn--ghost" href="/classic#/s/${sid}/steps">All steps ↗</a>
    </div>`;
}

// ---------------------------------------------------------------- ask vesper
const CHIPS = ['What needs me?', 'What’s running right now?', 'Summarize today', 'Which agent is low on context?', 'What is blocked on me?'];
const chatHtml = () => state.chat.map((m) => m.role === 'me'
    ? `<div class="msg msg--me"><div class="bubble">${esc(m.text)}</div></div>`
    : `<div class="msg"><div class="msg__av">${M()}</div><div class="bubble">${fmtAnswer(m.text)}${(m.refs || []).length ? `<div class="refs">${m.refs.map((id) => { const s = state.sessions.get(id); return s ? `<button data-open="${id}">${esc(s.projectName)} · ${esc(clip(s.brief?.task || s.title, 34))} →</button>` : ''; }).join('')}</div>` : ''}${m.err ? '<small>Couldn’t reach the model. Try again.</small>' : ''}</div></div>`).join('')
  + (state.thinking ? `<div class="msg"><div class="msg__av">${M()}</div><div class="bubble"><span class="typing"><i></i><i></i><i></i></span></div></div>` : '');
const chipsHtml = () => CHIPS.map((c) => `<button type="button" data-chip="${esc(c)}">${esc(c)}</button>`).join('');
function renderAsk() {
  const chat = $('#chat');
  if (!state.chat.length) chat.innerHTML = `<div class="chat__empty">${mascot(state.thinking ? 'thinking' : '')}<h1>How can I <em>help you</em><br/>today?</h1><p>Ask about any agent: Hindi, Hinglish or English.</p></div>`;
  else { chat.innerHTML = chatHtml(); requestAnimationFrame(() => { $('.main').scrollTop = 1e9; window.scrollTo(0, 1e9); }); }
  $('#askChips').innerHTML = chipsHtml();
}
function renderSky() {
  const sky = $('#sky');
  if (sky.hidden) return;
  sky.classList.toggle('is-thinking', state.thinking);
  $('#skyStatus').textContent = state.thinking ? 'Thinking…' : 'Here for you';
  $('#skyMascot').className = 'mascot' + (state.thinking ? ' is-thinking' : '');
  const b = $('#skyBody');
  b.innerHTML = state.chat.length ? chatHtml() : `<div class="sky__hint">Ask me what any agent is doing, what needs you, or say “open user-apis”.</div>`;
  b.scrollTop = 1e9;
}
function openSky() {
  if (matchMedia('(max-width: 820px)').matches) { location.hash = '#/ask'; return; }
  $('#sky').hidden = false; $('#dock').classList.add('is-hidden');
  $('#skyChips').innerHTML = chipsHtml();
  renderSky();
  setTimeout(() => $('#skyInput').focus(), 60);
}
function closeSky() { $('#sky').hidden = true; $('#dock').classList.remove('is-hidden'); }
$('#dock').addEventListener('click', openSky);
$('#skyX').addEventListener('click', closeSky);
$('#skyForm').addEventListener('submit', (ev) => { ev.preventDefault(); const t = $('#skyInput'); const q = t.value; t.value = ''; t.style.height = ''; askVesper(q); });
$('#skyInput').addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); $('#skyForm').requestSubmit(); } });
$('#skyInput').addEventListener('input', (ev) => { const t = ev.target; t.style.height = 'auto'; t.style.height = Math.min(110, t.scrollHeight) + 'px'; });
function fmtAnswer(t) {
  const lines = esc(t).split('\n'), out = [];
  let ul = [];
  const flush = () => { if (ul.length) { out.push(`<ul>${ul.map((l) => `<li>${l}</li>`).join('')}</ul>`); ul = []; } };
  for (const l of lines) { const m = l.match(/^\s*[-•*]\s+(.*)/); if (m) ul.push(m[1]); else { flush(); if (l.trim()) out.push(l); } }
  flush();
  return out.join('\n').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
}
async function askVesper(q) {
  q = q.trim();
  if (!q || state.thinking) return;
  const history = state.chat.slice(-6).map((m) => ({ role: m.role === 'me' ? 'user' : 'vesper', text: m.text }));
  state.chat.push({ role: 'me', text: q }); state.thinking = true; renderAsk(); renderSky();
  try {
    const a = await api('/api/vesper/ask', { method: 'POST', body: JSON.stringify({ q, history }) });
    state.chat.push({ role: 'vesper', text: a.answer, refs: a.session_ids });
    if (a.action === 'back') goBack();
    else if (a.action === 'focus' && a.session_ids?.[0]) focusEditor(a.session_ids[0]);
    else if (a.action === 'open' && a.session_ids?.[0]) openSheet(a.session_ids[0]);
  } catch (e) { state.chat.push({ role: 'vesper', text: e.message, err: true }); }
  state.thinking = false;
  state.chat = state.chat.slice(-40);
  localStorage.setItem('vesper.chat', JSON.stringify(state.chat));
  renderAsk(); renderSky();
}
$('#composer').addEventListener('submit', (ev) => { ev.preventDefault(); const t = $('#askInput'); const q = t.value; t.value = ''; t.style.height = ''; askVesper(q); });
$('#askInput').addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); $('#composer').requestSubmit(); } });
$('#askInput').addEventListener('input', (ev) => { const t = ev.target; t.style.height = 'auto'; t.style.height = Math.min(140, t.scrollHeight) + 'px'; });

// ---------------------------------------------------------------- actions
async function replyTo(sid, text) {
  const s = state.sessions.get(sid);
  if (!text.trim() || !s) return;
  const fork = Date.now() - (s.updatedAt || 0) < 60 * 60e3;
  try {
    await api(`/api/sessions/${sid}/command`, { method: 'POST', body: JSON.stringify({ prompt: text, mode: 'build', fork }) });
    delete state.drafts[sid];
    toast({ title: 'Sent', text: fork ? 'It continues in a copy; your Devin tab is untouched.' : 'Sent to the session.', tone: 'var(--done)' });
  } catch (e) { toast({ title: 'Could not send', text: e.message, tone: 'var(--stuck)' }); }
}
async function focusEditor(sid) {
  const s = state.sessions.get(sid);
  if (!s?.cwd) return;
  try {
    const r = await api('/api/focus', { method: 'POST', body: JSON.stringify({ cwd: s.cwd }) });
    toast({ title: `Taking you to ${s.projectName}`, text: r.cameFrom ? `Say “take me back” to return to ${r.cameFrom}.` : 'Opening it in Devin.', tone: 'var(--violet)' });
  }
  catch (e) { toast({ title: 'Could not open Devin', text: e.message, tone: 'var(--stuck)' }); }
}
async function goBack() {
  try { const r = await api('/api/back', { method: 'POST' }); toast({ title: 'Back', text: `Returning you to ${r.name}.`, tone: 'var(--violet)' }); }
  catch (e) { toast({ title: 'Can’t go back', text: e.message, tone: 'var(--stuck)' }); }
}
function toast({ title, text, sid, tone = 'var(--violet)' }) {
  const el = document.createElement('div');
  el.className = 'toast'; el.style.setProperty('--c', tone);
  if (sid) el.dataset.open = sid;
  el.innerHTML = `<img src="/static/brand/mascot.svg" alt="" /><div><div class="toast__k">${esc(title)}</div><div class="toast__t">${esc(clip(text, 200))}</div></div><button class="toast__x" data-toast-x>✕</button>`;
  $('#toasts').prepend(el);
  while ($('#toasts').children.length > 3) $('#toasts').lastChild.remove();
  setTimeout(() => el.remove(), sid ? 12000 : 5000);
  const m = $('#homeMascot'); if (m) { m.classList.add('is-needs'); setTimeout(() => m.classList.remove('is-needs'), 3000); }
}

document.addEventListener('click', async (ev) => {
  const t = ev.target;
  const on = (sel) => t.closest(sel);
  if (on('[data-toast-x]')) { ev.stopPropagation(); on('.toast').remove(); return; }
  if (on('[data-close]')) { closeSheet(); return; }
  if (on('[data-deps]')) { state.depsOpen = !state.depsOpen; on('[data-deps]').classList.toggle('is-open', state.depsOpen); $('#depsBody')?.classList.toggle('is-open', state.depsOpen); return; }
  const opt = on('[data-opt]'); if (opt) { const ta = $('[data-reply]'); if (ta) { ta.value = opt.dataset.opt; state.drafts[ta.dataset.reply] = ta.value; ta.focus(); } return; }
  const send = on('[data-send]'); if (send) { const ta = $(`[data-reply="${send.dataset.send}"]`); send.disabled = true; await replyTo(send.dataset.send, ta.value); send.disabled = false; ta.value = ''; return; }
  const fo = on('[data-focus]'); if (fo) { ev.stopPropagation(); focusEditor(fo.dataset.focus); return; }
  const rv = on('[data-reviewed]'); if (rv) { await api(`/api/sessions/${rv.dataset.reviewed}/reviewed`, { method: 'POST' }).catch(() => {}); closeSheet(); return; }
  const br = on('[data-brief]'); if (br) { br.disabled = true; br.textContent = 'Refreshing…'; try { await api(`/api/sessions/${br.dataset.brief}/brief`, { method: 'POST' }); } catch (e) { toast({ title: 'Refresh failed', text: e.message, tone: 'var(--stuck)' }); } openSheet(br.dataset.brief); return; }
  const fl = on('[data-filter]'); if (fl) { state.filter = fl.dataset.filter; state.sel = null; renderAgents(); return; }
  const sl = on('[data-sel]'); if (sl) { state.sel = sl.dataset.sel; renderAgents(); $('.main').scrollTo({ top: 0, behavior: 'smooth' }); window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  const ch = on('[data-chip]'); if (ch) { askVesper(ch.dataset.chip); return; }
  if (on('#homeMascot')) { location.hash = '#/ask'; return; }
  const op = on('[data-open]'); if (op) { location.hash = '#/s/' + op.dataset.open; return; }
});
document.addEventListener('input', (ev) => { const ta = ev.target.closest?.('[data-reply]'); if (ta) state.drafts[ta.dataset.reply] = ta.value; });
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') { if (state.sheet) closeSheet(); else if (!$('#sky').hidden) closeSky(); }
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') { ev.preventDefault(); $('#sky').hidden ? openSky() : closeSky(); }
});

// new task
$('#newTask').addEventListener('click', () => {
  const cwds = [...new Map([...state.sessions.values()].filter((s) => s.cwd && !s.headless).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map((s) => [s.cwd, s.projectName])).entries()].slice(0, 30);
  $('#newCwd').innerHTML = cwds.map(([c, n]) => `<option value="${esc(c)}">${esc(n)} · ${esc(c.replace(/^\/Users\/[^/]+/, '~'))}</option>`).join('');
  $('#newPrompt').value = '';
  $('#newDlg').showModal();
});
$('#newForm').addEventListener('submit', async (ev) => {
  if (ev.submitter?.value !== 'go') return;
  const prompt = $('#newPrompt').value.trim();
  if (!prompt) { ev.preventDefault(); $('#newPrompt').focus(); return; }
  try { await api('/api/projects/command', { method: 'POST', body: JSON.stringify({ cwd: $('#newCwd').value, prompt, mode: 'build' }) }); toast({ title: 'Agent started', text: clip(prompt, 120), tone: 'var(--done)' }); }
  catch (e) { toast({ title: 'Could not start', text: e.message, tone: 'var(--stuck)' }); }
});

// ---------------------------------------------------------------- frame + route
function renderSide() {
  const all = items(), c = (k) => all.filter((x) => x.col === k).length;
  $('#pills').innerHTML = `<span title="Needs you" style="color:var(--needs)">✋ ${c('needs')}</span><span title="Working" style="color:var(--working)">● ${c('working')}</span><span title="To review" style="color:var(--done)">✓ ${c('done')}</span>`;
  const byProj = new Map();
  for (const it of all) { const p = byProj.get(it.s.projectName) || { n: 0, col: it.col, id: it.s.id }; p.n++; if (it.col === 'needs') p.col = 'needs'; byProj.set(it.s.projectName, p); }
  $('#projects').innerHTML = [...byProj.entries()].map(([name, p]) => `<button class="proj-row" data-open="${p.id}"><i class="dot" style="--c:${HEX[p.col]}"></i>${esc(name)}<small>${p.n}</small></button>`).join('');
  $('#tabNeeds').textContent = c('needs') || '';
  document.title = c('needs') ? `(${c('needs')}) Vesper` : 'Vesper';
}
function renderView() {
  renderSide();
  if (state.view === 'home') renderHome();
  else if (state.view === 'agents') renderAgents();
  else if (state.view === 'ask') renderAsk();
}
function route() {
  const h = location.hash || '#/';
  const s = h.match(/^#\/s\/([\w-]+)/);
  if (s) { if (state.sheet !== s[1]) openSheet(s[1]); if (!document.querySelector('.view:not([hidden])')?.innerHTML) show(state.view); return; }
  if (state.sheet) { state.sheet = null; $('#sheet').hidden = true; }
  const [, v, q] = h.match(/^#\/(\w*)\??(\w*)/) || [];
  if (v === 'agents' && q) { state.filter = q; state.sel = null; }
  show(v === 'agents' || v === 'ask' ? v : 'home');
  if (v === 'needs') setTimeout(() => $('#queue')?.scrollIntoView({ behavior: 'smooth' }), 60);
}
function show(v) {
  state.view = v;
  document.body.dataset.view = v;
  if (v === 'ask' && !$('#sky').hidden) closeSky();
  for (const id of ['home', 'agents', 'ask']) $('#view-' + id).hidden = id !== v;
  const needsTab = location.hash === '#/needs';
  for (const a of document.querySelectorAll('[data-v]')) a.classList.toggle('is-on', needsTab ? a.dataset.v === 'needs' : a.dataset.v === v);
  renderView();
}
window.addEventListener('hashchange', route);

let raf = 0, lastFull = 0;
const schedule = () => {
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    if (document.activeElement?.matches?.('textarea, select') && state.view !== 'ask') return; // don't yank a half-typed answer
    renderSide();
    if (state.view !== 'ask') renderView();
    if (state.sheet && Date.now() - lastFull > 4000) { lastFull = Date.now(); const s = state.sessions.get(state.sheet); if (s?.brief?.t && s.brief.t !== state.brief[state.sheet]?.t) openSheet(state.sheet); }
  });
};

async function boot() {
  MASCOT = await fetch('/static/brand/mascot.svg').then((r) => r.text()).catch(() => '');
  $('#dockMascot').innerHTML = M(); $('#skyMascot').innerHTML = M();
  const d = await api('/api/sessions');
  for (const s of d.items) state.sessions.set(s.id, s);
  route();
  const es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'sessions') { for (const s of msg.items) state.sessions.set(s.id, s); schedule(); }
    else if (msg.type === 'attention') {
      const tone = { needs_you: 'var(--needs)', permission: 'var(--needs)', done: 'var(--done)', failed: 'var(--stuck)' }[msg.kind] || 'var(--violet)';
      toast({ title: `${msg.project || 'Vesper'} · ${msg.title}`, text: msg.text || '', sid: msg.sessionId, tone });
    }
  };
}
setInterval(schedule, 30_000);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
boot().catch((e) => { $('#view-home').innerHTML = `<div class="empty">Could not reach Agent Player: ${esc(e.message)}</div>`; });
