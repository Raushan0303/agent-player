// Vesper uses the same session summaries as the mobile overview.
const $ = (selector, root = document) => root.querySelector(selector);
const mobile = matchMedia('(max-width: 820px)');
const input = $('#askInput');
const scrollArea = $('#scroll');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clip = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#${name}"/></svg>`;
const portrait = '<img class="msg__av" alt="" src="/static/brand/presence.svg">';
const aura = '<div class="aura" aria-hidden="true"><img src="/static/brand/presence.svg" alt=""></div>';
const current = (yes) => yes ? 'aria-current="page"' : '';
const sessionLink = (sid) => '#/s/' + encodeURIComponent(sid);
const sessionPath = (sid) => '/api/sessions/' + encodeURIComponent(sid);
const ago = (t) => {
  const seconds = (Date.now() - t) / 1000;
  if (!t) return '';
  if (seconds < 60) return 'now';
  if (seconds < 3600) return Math.round(seconds / 60) + 'm';
  if (seconds < 86400) return Math.round(seconds / 3600) + 'h';
  return Math.round(seconds / 86400) + 'd';
};

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'X-Agent-Player': '1' } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
  return r.json();
}
const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data) });

function stored(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Private windows may disallow storage. */ }
}
const chat = stored('vesper.chat');
const state = {
  sessions: new Map(), view: '', sid: null, filter: 'all', previous: '#/',
  chat: Array.isArray(chat) ? chat.filter((m) => typeof m?.text === 'string' && !m.err).slice(-40) : [],
  daily: null, briefing: false, thinking: false, offline: false,
  drafts: new Map(), replies: new Map(), sending: new Set(), session: null,
};
const LABEL = { needs: 'Needs you', working: 'Working', done: 'Done', stuck: 'Stopped' };
const BSTATUS = { needs_you: 'needs', working: 'working', done: 'done', failed: 'stuck', idle: 'stuck' };
function status(s, b = s.brief) {
  if (s.attention?.kind === 'permission') return 'needs';
  if (s.status === 'running') return 'working';
  if (s.status === 'stalled' && (!b || b.stale)) return 'stuck';
  return BSTATUS[b?.status] || (s.status === 'waiting' ? 'needs' : 'stuck');
}
function items() {
  const now = Date.now(), out = [];
  for (const s of state.sessions.values()) {
    if (s.headless || s.owner) continue;
    if (!s.brief && !s.attention && !['running', 'waiting', 'stalled'].includes(s.status)) continue;
    const col = status(s), age = s.updatedAt ? now - s.updatedAt : 0;
    if (col === 'done' && s.brief?.reviewed) continue;
    const days = col === 'working' ? 1 : col === 'stuck' ? 2 : 3;
    if (age > days * 864e5) continue;
    out.push({ col, s, b: s.brief || {}, t: s.updatedAt || 0 });
  }
  return out.sort((a, b) => b.t - a.t);
}
const task = (it) => it.b.task || it.s.title || 'Untitled task';
const askLine = (it) => it.s.attention?.kind === 'permission' ? 'Review a permission request' :
  it.b.needs_you?.ask || it.b.headline || 'Waiting for your reply';
const project = (s) => s.projectName || s.brief?.task || 'Project';

// Keep focused links and expanded disclosures stable during live updates.
const rendered = new WeakMap();
function paint(el, html) {
  if (rendered.get(el) === html) return;
  const open = $('details[open]', el);
  const controls = 'a, button, summary';
  const focused = [...el.querySelectorAll(controls)].indexOf(document.activeElement);
  el.innerHTML = html;
  rendered.set(el, html);
  if (open && $('details', el)) $('details', el).open = true;
  if (focused >= 0) el.querySelectorAll(controls)[focused]?.focus({ preventScroll: true });
}

function renderSide(all) {
  const count = (k) => all.filter((it) => it.col === k).length;
  $('#tabNeeds').textContent = count('needs') || '';
  document.title = (count('needs') ? `(${count('needs')}) ` : '') + 'Vesper';
  if (mobile.matches) return;
  const projects = new Map();
  for (const it of all) {
    const key = it.s.cwd || project(it.s);
    const prev = projects.get(key);
    if (!prev || it.s.id === state.sid || (prev.s.id !== state.sid && it.col === 'needs' && prev.col !== 'needs')) projects.set(key, it);
  }
  const rows = [...projects.values()].sort((a, b) => Number(b.s.id === state.sid) - Number(a.s.id === state.sid)).slice(0, 6);
  paint($('#projects'), rows.map(({ s, col }) => `
    <a href="${sessionLink(s.id)}" ${current(s.id === state.sid)} title="${esc(project(s))} · ${LABEL[col]}">
      ${icon('chatIcon')}<span>${esc(project(s))}</span><i class="dot st-${col}" aria-hidden="true"></i>
      <span class="sr-only">${LABEL[col]}</span>
    </a>`).join(''));
  const counters = { working: 'activity', needs: 'chatIcon', done: 'check' };
  paint($('#pills'), Object.entries(counters).map(([key, symbol]) => `
    <a href="#/agents?${key}" title="${LABEL[key]}" aria-label="${LABEL[key]}, ${count(key)}" ${current(state.view === 'agents' && state.filter === key)}>
      ${icon(symbol)}${count(key)}
    </a>`).join(''));
}

// All agents: one place for every agent (each session's lead and its helpers) showing what it
// is doing now, its state, and what it is waiting on. The roster comes from /api/agents.
const AGENT_STATE = { needs: 'Needs you', working: 'Working', waiting: 'Waiting', quiet: 'Quiet', done: 'To review', stuck: 'Stopped', idle: 'Idle', stopped: 'Stopped' };
const STATE_COL = { needs: 'needs', working: 'working', waiting: 'working', quiet: 'stuck', done: 'done', stuck: 'stuck', idle: 'stuck', stopped: 'stuck' };
const WAIT_ON = { you: 'You', agents: 'Agents', command: 'Command', unknown: 'Unclear' };
const RUN_KIND = { task: 'New task', reply: 'Reply', mission: 'Mission step', repomap: 'Repo map' };
const roster = { data: null, at: 0, loading: false, timer: 0, opened: new Set(), closed: new Set() };
const span = (t) => {
  const s = Math.max(0, (Date.now() - t) / 1000);
  return s < 60 ? `${Math.max(1, Math.round(s))}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
};
async function loadRoster() {
  if (roster.loading) return;
  roster.loading = true;
  try {
    roster.data = await api('/api/agents');
    roster.at = Date.now();
  } catch { /* keep the last roster; the summaries still render */ }
  finally { roster.loading = false; }
  if (state.view === 'agents') schedule();
}
// Live updates arrive many times a second; refetch at most every 3 s, and only on this view.
function wantRoster() {
  if (state.view !== 'agents' || roster.timer) return;
  roster.timer = setTimeout(() => { roster.timer = 0; loadRoster(); }, Math.max(0, roster.at + 3000 - Date.now()));
}
function waitLine(w, extra = '') {
  if (!w) return '';
  const on = w.on || 'unknown';
  return `<div class="ros-line ros-line--wait on-${esc(on)}"><span class="ros-k">Waiting on</span>
    <span class="ros-v"><b class="ros-on">${esc(WAIT_ON[on] || on)}</b>${esc(w.text || '')}${w.since ? ` <i class="ros-t">· ${span(w.since)}</i>` : ''}${extra}</span></div>`;
}
function nowLine(doing, since) {
  return doing ? `<div class="ros-line"><span class="ros-k">Now</span><span class="ros-v">${esc(doing)}${since ? ` <i class="ros-t">· ${span(since)}</i>` : ''}</span></div>` : '';
}
function rosterActions(r) {
  const w = r.waiting || {};
  const open = `<a href="${sessionLink(r.sid)}">Open ${icon('forward')}</a>`;
  if (w.on === 'you' && ['permission', 'question', 'plan'].includes(w.kind)) {
    return `<button type="button" class="ros-primary" data-focus-sid="${esc(r.sid)}">Answer in Devin</button>${open}`;
  }
  if (w.on === 'you' && w.kind === 'reply') {
    const opts = (w.options || []).slice(0, 3).map((o) =>
      `<button type="button" class="ros-opt" data-draft="${esc(o)}" data-sid="${esc(r.sid)}" title="Draft this reply: ${esc(o)}">${esc(clip(String(o), 48))}</button>`).join('');
    return `${opts}<a class="ros-primary" href="${sessionLink(r.sid)}">Reply ${icon('forward')}</a>`;
  }
  if (w.on === 'you' && w.kind === 'review') {
    return `<a class="ros-primary" href="${sessionLink(r.sid)}">Review ${icon('forward')}</a><button type="button" data-mark="${esc(r.sid)}">Mark reviewed</button>`;
  }
  return `${open}${r.cwd ? `<button type="button" data-focus-sid="${esc(r.sid)}">Open in Devin</button>` : ''}`;
}
function subRow(a) {
  const col = STATE_COL[a.state] || 'stuck';
  const live = ['working', 'waiting', 'quiet'].includes(a.state);
  const what = live ? (a.doing ? `${a.doing}${a.since ? ` · ${span(a.since)}` : ''}` : '') : (a.result || a.said || '');
  return `<li class="ros-sub">
    <i class="dot st-${col}${a.state === 'working' ? ' pulse' : ''}" aria-hidden="true"></i>
    <div class="ros-sub__body"><b>${esc(a.name)}</b>${what ? `<small>${esc(what)}</small>` : ''}
      ${a.waiting ? `<small class="ros-sub__wait">Waiting on ${esc(a.waiting.text)}</small>` : ''}</div>
    <span class="ros-sub__state">${esc(AGENT_STATE[a.state] || a.state)}${a.background ? ' · bg' : ''}</span>
  </li>`;
}
function rosterCard(it, r) {
  if (!r) {  // not in the roster yet (older than 72 h or still loading): the summary is enough
    return `<article class="ros-card"><header class="ros-head"><i class="dot st-${it.col}"></i>
      <a class="ros-title" href="${sessionLink(it.s.id)}">${esc(task(it))}</a><span class="tag st-${it.col}">${LABEL[it.col]}</span></header>
      <div class="ros-meta">${esc(project(it.s))}${it.t ? ' · ' + ago(it.t) : ''}</div></article>`;
  }
  const col = STATE_COL[r.state] || it.col;
  const name = it.b.task || r.name || task(it);
  const meta = [project(it.s), r.updatedAt ? ago(r.updatedAt) : '', r.cost ? money(r.cost) : '', r.ctx ? `context ${r.ctx}%` : ''].filter(Boolean).join(' · ');
  const deps = (r.deps || []).filter((d) => !(r.waiting?.on === 'you' && d.on === 'you'));
  const fallback = !r.doing && !r.waiting ? (it.b.headline || r.headline || r.said) : '';
  const team = r.agents || [];
  const expanded = roster.opened.has(r.sid) || (r.team.running > 0 && !roster.closed.has(r.sid));
  const teamBits = [`${r.team.total} helper${r.team.total === 1 ? '' : 's'}`, r.team.running && `${r.team.running} running`].filter(Boolean).join(' · ');
  return `<article class="ros-card ros-card--${esc(r.state)}">
    <header class="ros-head"><i class="dot st-${col}${r.state === 'working' ? ' pulse' : ''}" aria-hidden="true"></i>
      <a class="ros-title" href="${sessionLink(r.sid)}">${esc(name)}</a>
      <span class="tag st-${col}">${esc(AGENT_STATE[r.state] || r.state)}</span></header>
    <div class="ros-meta">${esc(meta)}</div>
    <div class="ros-lines">${nowLine(r.doing, r.since)}${waitLine(r.waiting)}
      ${fallback ? `<div class="ros-line"><span class="ros-k">Last</span><span class="ros-v">${esc(clip(fallback, 160))}</span></div>` : ''}
      ${deps.length ? `<div class="ros-line"><span class="ros-k">Depends on</span><span class="ros-v ros-deps">${deps.map((d) =>
        `<span class="ros-dep is-${esc(d.state || 'waiting')}">${esc(clip(d.what || '', 60))}${d.on ? ` <i>· ${esc(OWNERS[d.on] || d.on)}</i>` : ''}</span>`).join('')}</span></div>` : ''}
    </div>
    <div class="ros-actions">${rosterActions(r)}</div>
    ${team.length ? `<button type="button" class="ros-team" data-team="${esc(r.sid)}" aria-expanded="${expanded}">${icon('group')}${esc(teamBits)}${icon('down')}</button>
      ${expanded ? `<ul class="ros-subs">${team.map(subRow).join('')}${r.team.hidden ? `<li class="ros-more">${r.team.hidden} earlier helpers finished</li>` : ''}</ul>` : ''}` : ''}
  </article>`;
}
function renderAgents(all) {
  const list = state.filter === 'all' ? all : all.filter((it) => it.col === state.filter);
  const filters = Object.entries({ all: 'All', ...LABEL }).map(([k, name]) =>
    `<a href="#/agents${k === 'all' ? '' : '?' + k}" ${current(state.filter === k)}>${name}</a>`).join('');
  const recs = new Map((roster.data?.items || []).map((r) => [r.sid, r]));
  const runs = roster.data?.runs || [];
  // One line that answers "where do things stand" across every agent, helpers included.
  let live = 0, you = 0, onAgents = 0, quiet = 0;
  for (const it of all) {
    const r = recs.get(it.s.id);
    if (!r) continue;
    if (['working', 'waiting', 'quiet'].includes(r.state)) live++;
    if (r.state === 'needs') you++;
    if (r.waiting?.on === 'agents') onAgents++;
    if (r.state === 'quiet') quiet++;
    for (const a of r.agents || []) if (['working', 'waiting', 'quiet'].includes(a.state)) live++;
  }
  live += runs.length;
  const sum = [`<b>${live}</b> ${live === 1 ? 'agent' : 'agents'} running`, you && `<b>${you}</b> waiting on you`,
    onAgents && `<b>${onAgents}</b> waiting on other agents`, quiet && `<b>${quiet}</b> gone quiet`].filter(Boolean).join(' · ');
  const showRuns = runs.length && (state.filter === 'all' || state.filter === 'working');
  paint($('#view-agents'), `
    <nav class="filters" aria-label="Filter agents">${filters}</nav>
    ${roster.data ? `<p class="ros-sum">${sum}</p>` : ''}
    <div class="ros">${list.map((it) => rosterCard(it, recs.get(it.s.id))).join('') || '<p class="empty">No agents in this view.</p>'}</div>
    ${showRuns ? `<section class="ros-card ros-runs"><h2 class="ros-runs__h">Started from Vesper <b>${runs.length}</b></h2><ul class="ros-subs">${runs.map((x) => `
      <li class="ros-sub"><i class="dot st-working pulse" aria-hidden="true"></i>
        <div class="ros-sub__body">${x.sid ? `<a href="${sessionLink(x.sid)}"><b>${esc(x.name)}</b></a>` : `<b>${esc(x.name)}</b>`}
          <small>${esc([RUN_KIND[x.kind] || x.kind, x.project, x.doing].filter(Boolean).join(' · '))} · ${span(x.since || x.startedAt)}</small></div>
        <button type="button" class="ros-stop" data-stop="${esc(x.runId)}">Stop</button></li>`).join('')}</ul></section>` : ''}`);
}

// Daily brief and chat
const BRIEF = "Give me my brief: what's done, what needs me, what's next.";
const TTL = 10 * 60 * 1000;
const CHIPS = ['What needs me?', 'What’s running right now?', 'Summarize today', 'Which agent is low on context?', 'What is blocked on me?'];
const greeting = () => {
  const h = new Date().getHours();
  return h < 5 ? 'Hello' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
};
function makeDaily(answer) {
  const all = items();
  const working = all.filter((it) => it.col === 'working').length;
  const done = all.filter((it) => it.col === 'done');
  const needs = all.filter((it) => it.col === 'needs').slice(0, 3);
  const count = working === 1 ? '1 agent is working.' : working ? `${working} agents are working.` : 'No agents are working right now.';
  const body = answer?.answer?.trim() || '';
  const lines = [];
  if (!/^(good (morning|afternoon|evening)|hello|hi\b)/i.test(body)) lines.push(greeting() + '.');
  if (!state.offline && !/\b(\d+|no|one|two|three|four|five|six|seven|eight|nine|ten) (active |working |running )?agents?\b/i.test(body)) {
    lines.push(count);
  }
  if (body) {
    lines.push(body);
  } else if (state.offline) {
    lines.push('I can’t reach your agents right now. Try again in a moment.');
  } else {
    if (done.length) lines.push(`Ready for review — ${done.slice(0, 2).map(task).join(' and ')}.`);
    if (needs.length) {
      lines.push(needs.map((it) => `- ${project(it.s)} — ${askLine(it)}`).join('\n'));
      lines.push(`I’d start with ${project(needs[0].s)}.`);
    } else if (!done.length) {
      lines.push(working ? 'Nothing needs a decision from you right now.' : all.length ? 'Check the stopped tasks before starting more work.' : 'You can start a new task whenever you’re ready.');
    }
  }
  const refs = answer?.session_ids || [];
  const first = needs.find((it) => refs.includes(it.s.id)) || needs[0] || done[0];
  return {
    at: Date.now(), text: lines.join('\n\n'), role: 'vesper', daily: true, fallback: !body,
    refs: refs.length ? refs.slice(0, 3) : first ? [first.s.id] : [],
  };
}

async function dailyBrief(force = false) {
  if (state.briefing || state.thinking) return;
  const cached = stored('vesper.brief') || state.daily;
  const age = Date.now() - cached?.at;
  if (!force && cached?.text && !cached.fallback && age >= 0 && age < TTL) {
    state.daily = cached;
    renderChat(true);
    return;
  }
  state.briefing = true;
  state.daily = null;
  renderChat(true);
  try {
    const answer = await post('/api/vesper/ask', { q: BRIEF, history: [] });
    state.daily = makeDaily(answer);
    if (!state.daily.fallback) save('vesper.brief', state.daily);
  } catch {
    state.daily = makeDaily();
  } finally {
    state.briefing = false;
    renderChat(true);
    respond();
  }
}

// Older conversations remain scrollable. The private brief prompt never appears as a user message.
function messages() {
  if (!state.daily) return state.chat;
  const split = state.chat.findIndex((m) => m.at >= state.daily.at);
  const list = state.chat.slice();
  list.splice(split < 0 ? list.length : split, 0, state.daily);
  return list;
}
function fmtAnswer(text) {
  const lines = esc(text).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').split('\n');
  const blocks = [];
  let list = [];
  function flush() {
    if (list.length) blocks.push('<ul>' + list.join('') + '</ul>');
    list = [];
  }
  for (const line of lines) {
    const bullet = line.match(/^\s*(?:[-•*]|\d+[.)])\s+(.*)/);
    if (bullet) list.push(`<li>${bullet[1]}</li>`);
    else if (line.trim()) { flush(); blocks.push(`<p>${line}</p>`); }
  }
  flush();
  return blocks.join('');
}
function references(m) {
  const links = [];
  const sessions = (m.refs || []).map((sid) => state.sessions.get(sid)).filter(Boolean);
  for (const s of sessions) {
    const repeated = sessions.some((other) => other !== s && project(other) === project(s));
    const label = repeated ? s.brief?.task || s.title || project(s) : project(s);
    links.push(`<a href="${sessionLink(s.id)}">${esc(clip(label, 40))}${icon('forward')}</a>`);
  }
  if (m.fallback) links.push('<button data-refresh>Retry brief</button>');
  if (m.err) links.push('<button data-retry>Try again</button>');
  return links.length ? `<div class="links">${links.join('')}</div>` : '';
}
function bubble(html, first = true, daily = false) {
  return `<div class="msg"${daily ? ' id="daily"' : ''}>${first ? portrait : ''}<div class="bubble">
    <span class="sr-only">Vesper${daily ? ' · Daily brief' : ''}</span>${html}</div></div>`;
}
const userBubble = (text) => `<div class="msg msg--me"><div class="bubble"><span class="sr-only">You</span>${esc(text)}</div></div>`;
function renderChat(jump = false) {
  updateControls();
  if (state.view !== 'ask') return;
  const chat = $('#chat');
  const list = messages();
  const content = list.map((m) => {
    if (m.role === 'me') return userBubble(m.text);
    const body = fmtAnswer(m.text);
    return bubble((m.daily ? body.replace('<p>', '<p class="greeting">') : body) + references(m), true, m.daily);
  });
  if (state.thinking || state.briefing) {
    const lead = state.briefing ? `<p>${greeting()}. I’m putting your brief together.</p>` : '<span class="sr-only">Thinking</span>';
    content.push(bubble(lead + '<span class="typing" aria-hidden="true"><i></i><i></i><i></i></span>'));
  }
  if (!content.length) content.push(`<div class="chat__empty">${aura}<h1>How can I <em>help you</em><br>today?</h1><p>Ask about any agent in Hindi, Hinglish or English.</p></div>`);
  paint(chat, content.join(''));
  if (jump) jumpTo(chat.lastElementChild);
}
function jumpTo(el) {
  if (!el) return;
  const height = scrollArea.clientHeight;
  if (el.offsetHeight + 40 < height && el === $('#chat').lastElementChild) scrollArea.scrollTop = scrollArea.scrollHeight;
  else scrollArea.scrollTop += el.getBoundingClientRect().top - scrollArea.getBoundingClientRect().top - 12;
}
async function askVesper(q) {
  q = q.trim();
  if (!q || state.thinking || state.briefing) return;
  const history = messages().filter((m) => !m.err).slice(-6).map((m) => ({ role: m.role === 'me' ? 'user' : 'vesper', text: m.text }));
  state.chat.push({ role: 'me', text: q, at: Date.now() });
  state.thinking = true;
  renderChat(true);
  try {
    const a = await post('/api/vesper/ask', { q, history });
    state.chat.push({ role: 'vesper', text: a.answer, refs: a.session_ids, at: Date.now() });
    const sid = a.session_ids?.[0];
    if (a.action === 'back') goBack();
    else if (a.action === 'focus' && sid) focusEditor(sid);
    else if (a.action === 'open' && sid && state.view === 'ask') location.hash = sessionLink(sid);
    respond();
  } catch {
    state.chat.push({ role: 'vesper', text: 'I couldn’t get an answer just now.', err: true, at: Date.now() });
  } finally {
    state.thinking = false;
    state.chat = state.chat.slice(-40);
    save('vesper.chat', state.chat);
    renderChat(true);
  }
}

// Session story. Move labels can also be shell commands or generated file summaries.
// Accept prose from narrated moves only and fall back to results from the brief.
function prose(value) {
  const text = String(value || '').trim().replace(/\*\*/g, '');
  if (!text || /[`{}<>]|(?:^|\s)(?:~?\/|\$ |--\w)|\b[\w.-]+\.(?:js|jsx|ts|tsx|py|go|rs|json|css|md|sh|html|yml|swift)\b/i.test(text)) return '';
  if (/\b(?:Claude Code|Codex|Bash|Grep|Glob|TodoWrite|WebFetch|ToolUse|mcp__\w+|ran \d+ commands?)\b/i.test(text)) return '';
  if (/^(?:read|edit|write|ls|cat|git|npm|npx|node|sed|rg|python3?|curl|cd|apply_patch|exec_command|search|agent|task)(?:\s|[:(])/i.test(text)) return '';
  return clip(text, 150);
}
// The task page answers four questions at a glance: what is this, what does it need
// from me, what's happening, and what is on me (dependencies, review).
function recentRows(detail, b, max = 5) {
  const rows = [], seen = new Set([b.headline, b.task, b.goal]);
  function add(text, t) {
    text = prose(String(text || '').replace(/^#+\s*/, '')).replace(/:\s*$/, '…');
    if (!text || seen.has(text)) return;
    seen.add(text);
    rows.unshift({ text, t });
  }
  const steps = detail?.stepList || [];
  const moves = detail?.moves || [];
  for (let i = moves.length - 1; i >= 0 && rows.length < max; i--) {
    const m = moves[i];
    if (m.command || (m.kind && m.kind !== 'move')) continue;
    const step = steps[m.start - (detail.stepsFrom || 0)];
    if (step && step.kind !== 'say') continue;
    add(m.intent, m.t0);
  }
  if (!rows.length) {
    for (let i = steps.length - 1; i >= 0 && rows.length < max; i--) {
      if (steps[i].kind === 'say') add(steps[i].label, steps[i].t);
    }
  }
  if (!rows.length) add(detail?.narration);
  if (!rows.length) {
    for (const ask of (b.asks || []).slice().reverse()) {
      if (['done', 'failed'].includes(ask.status)) add(ask.result);
      if (rows.length === max) break;
    }
  }
  return rows;
}

const forks = (s) => Date.now() - (s.updatedAt || 0) < 60 * 60 * 1000;
const TASK_TAG = { needs: 'Needs you', working: 'Working', done: 'To review', stuck: 'Stopped' };
const OWNERS = { you: 'You', agent: 'Agent', other_session: 'Another session', outside: 'External' };
const DEP_STATES = { waiting: 'Waiting', met: 'Done', blocked: 'Blocked' };
const short = (n) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '')}k` : String(n || 0);
const money = (n) => n < 0.01 ? '<$0.01' : `$${n < 100 ? n.toFixed(2) : Math.round(n)}`;
// Split only where a sentence really ends, so URLs and versions like 127.0.0.1 stay whole.
const sentences = (text) => String(text || '').split(/(?<=[.!?])\s+(?=[A-Z0-9"'“(])/).map((x) => x.trim()).filter(Boolean);
const optionHtml = (o) => {
  const text = String(o), colon = text.indexOf(':');
  if (colon > 0 && colon <= 24) return `<b>${esc(text.slice(0, colon))}</b><span>${esc(clip(text.slice(colon + 1).trim(), 90))}</span>`;
  return `<span>${esc(clip(text, 110))}</span>`;
};

function needPanel(s, b, col) {
  if (s.attention?.kind === 'permission') {
    return `<section class="tneed" aria-label="Permission needed">
      <div class="tneed__k"><i class="dot"></i>Permission needed</div>
      <p class="tneed__ask" data-say>${esc(prose(s.attention.text) || 'The agent is waiting for your permission to continue.')}</p>
      <div class="tneed__foot"><button type="button" class="tneed__reply" data-focus>Review in Devin ${icon('forward')}</button></div>
    </section>`;
  }
  const n = b.needs_you;
  if (col !== 'needs' && (!n?.ask || b.stale)) return '';
  const ask = n?.ask || b.asks?.findLast((a) => a.status === 'needs_you')?.result || 'The agent is waiting for your reply.';
  const options = (n?.options || []).slice(0, 4);
  return `<section class="tneed" aria-label="Over to you">
    <div class="tneed__k"><i class="dot"></i>Over to you</div>
    <p class="tneed__ask" data-say>${esc(ask)}</p>
    ${n?.why ? `<p class="tneed__why">${esc(n.why)}</p>` : ''}
    ${options.length ? `<div class="tneed__opts">${options.map((o) =>
      `<button type="button" class="tneed__opt" data-opt="${esc(o)}" title="Draft this reply: ${esc(o)}">${optionHtml(o)}</button>`).join('')}</div>` : ''}
    <div class="tneed__foot"><span>${options.length ? 'Pick one to draft it. Nothing is sent until you press Enter.' : ''}</span>
      <button type="button" class="tneed__reply" data-reply>Reply ${icon('forward')}</button></div>
  </section>`;
}

function depPanel(deps) {
  if (!deps?.length) return '';
  const rank = (d) => (d.state === 'met' ? 10 : 0) + (d.on === 'you' ? 0 : 2) + (d.state === 'blocked' ? 0 : 1);
  const open = deps.filter((d) => d.state !== 'met').length;
  const yours = deps.filter((d) => d.on === 'you' && d.state !== 'met').length;
  const count = open ? `${open} open${yours ? ` · ${yours} on you` : ''}` : 'all met';
  return `<section class="tpanel"><h2 class="tpanel__h">Your dependencies <b>${count}</b></h2>
    <ul class="tdeps">${[...deps].sort((x, y) => rank(x) - rank(y)).map((d) => `
      <li class="tdep is-${esc(d.state || 'waiting')}${d.on === 'you' ? ' tdep--you' : ''}">
        <span class="tdep__state">${esc(DEP_STATES[d.state] || d.state || 'Waiting')}</span>
        <span class="tdep__what">${esc(d.what)}${d.detail ? `<small>${esc(d.detail)}</small>` : ''}</span>
        <span class="tdep__on">${esc(OWNERS[d.on] || d.on || '')}</span>
      </li>`).join('')}</ul></section>`;
}

function statsRow(s, context) {
  const used = s.ctx ?? context?.used, limit = s.ctxWindow || context?.window;
  const items = [];
  if (used != null && limit) {
    const pct = Math.max(0, Math.min(100, Math.round(100 * used / limit)));
    items.push(`<span class="tstat tstat--ctx" title="Context used">Context <span class="meter"><i style="width:${Math.max(pct, 2)}%"></i></span><b>${pct}%</b></span>`);
  }
  if (s.steps) items.push(`<span class="tstat"><b>${short(s.steps)}</b> steps</span>`);
  if (s.cost != null) items.push(`<span class="tstat"><b>${money(s.cost)}</b> spent</span>`);
  if (s.lines?.added || s.lines?.removed) items.push(`<span class="tstat"><b class="plus">+${short(s.lines.added)}</b> <b class="minus">−${short(s.lines.removed)}</b> lines</span>`);
  return items.length ? `<div class="tstats">${items.join('')}</div>` : '';
}

function renderSession() {
  if (state.view !== 'session') return;
  const { detail, record, context, loading, sid } = state.session;
  const s = state.sessions.get(sid) || detail;
  const target = $('#view-session');
  paint($('#heading'), `<a href="${esc(state.previous)}" aria-label="Back">${icon('forward')}</a><span class="project-title">${s ? esc(project(s)) : 'Session'}</span>`);
  $('#composer').hidden = !s;
  updateControls();
  if (!s) {
    paint(target, `<p class="empty">${loading ? 'Finding this session…' : 'I couldn’t find this session. <button data-refresh>Try again</button>'}</p>`);
    return;
  }
  const summary = s.brief || {};
  const full = record?.brief && !(record.t < summary.t) ? record.brief : {};
  const b = { ...summary, ...full };
  const col = status(s, b);
  const heading = b.task || prose(s.title) || project(s);
  const goal = detail?.goal?.text || b.goal;
  const headline = b.headline || prose(detail?.narration) || {
    working: 'Work is underway.', done: 'The work is ready to review.',
    needs: 'The agent paused for your input.', stuck: 'Work has paused.',
  }[col] || (loading ? 'Reading this session…' : 'No update yet.');
  const rows = recentRows(detail, b, 5);
  const clock = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const tag = s.attention?.kind === 'permission' ? 'Permission' : TASK_TAG[col];
  const words = (x) => /[\p{L}\p{N}]/u.test(x || '');
  const next = words(b.next) && b.next !== b.after_goal && b.next !== b.needs_you?.ask ? b.next : '';
  const after = words(b.after_goal) ? `<p class="tpanel__next"><b>${b.after_agreed === false ? 'Maybe after' : 'After that'}</b>${esc(b.after_goal)}</p>` : '';
  const review = sentences(b.review).slice(0, 5);
  const sent = (state.replies.get(sid) || []).map(userBubble).join('');
  paint(target, `<div class="task">
    <header class="thero">
      <div class="thero__meta">${avatar(s.projectName)}<span class="thero__where">${esc(project(s))}${s.updatedAt ? ' · ' + ago(s.updatedAt) : ''}</span>
        <span class="tag st-${col}"><i class="dot${col === 'working' ? ' pulse' : ''}"></i>${tag}</span></div>
      <h1 data-say>${esc(heading)}</h1>
      ${goal && goal !== heading ? `<p class="thero__goal">${esc(goal)}</p>` : ''}
    </header>
    ${needPanel(s, b, col)}
    <section class="tpanel">
      <h2 class="tpanel__h">${b.stale ? 'Last update' : 'What’s happening'}</h2>
      <p class="tpanel__lead" data-say>${esc(headline)}</p>
      ${rows.length ? `<ol class="tline">${rows.map(({ text, t }) =>
        `<li><time>${t ? clock.format(t) : ''}</time><span>${esc(text)}</span></li>`).join('')}</ol>` : ''}
      ${next ? `<p class="tpanel__next"><b>Next</b>${esc(next)}</p>` : ''}${after}
    </section>
    ${depPanel(b.dependencies)}
    ${review.length ? `<section class="tpanel"><h2 class="tpanel__h">${col === 'done' ? 'Before you sign off' : 'To review'}</h2>
      <ul class="tcheck">${review.map((x) => `<li data-say>${esc(x)}</li>`).join('')}</ul></section>` : ''}
    <footer class="tfoot">${statsRow(s, context)}
      <div class="links">${col === 'done' && !summary.reviewed ? '<button data-reviewed>Mark reviewed</button>' : ''}
        ${s.cwd && s.attention?.kind !== 'permission' ? '<button data-focus>Open in Devin</button>' : ''}
        <button data-refresh>Refresh</button>
      </div>
    </footer>
    ${sent ? `<div class="story">${sent}</div>` : ''}
  </div>`);
  if (state.glowSid === sid && !loading) {
    state.glowSid = null;
    const el = $('.tneed', target) || $('.thero', target);
    el?.classList.remove('is-glow');
    void el?.offsetWidth;
    el?.classList.add('is-glow');
  }
  const note = forks(s) ? 'Replies continue in a copy of this session.' : '';
  $('#composerNote').textContent = note;
  input.placeholder = 'Reply to ' + project(s) + '…';
  input.setAttribute('aria-label', 'Reply to ' + project(s) + (note ? '. ' + note : ''));
}

// A direct Mac deep link can arrive before its session appears in the summary list.
// Keep only the open session's detail, and ignore late responses after navigation.
async function loadSession(force = false) {
  const page = state.session;
  if (!page || page.loading) return;
  const { sid } = page;
  const s = state.sessions.get(sid);
  const path = sessionPath(sid);
  page.loading = true;
  page.loadedAt = Date.now();
  renderSession();
  const requests = [
    api(path),
    force ? post(path + '/brief') : api(path + '/brief'),
    s?.ctx != null && s.ctxWindow ? null : api(path + '/context'),
  ];
  const [detail, record, context] = await Promise.allSettled(requests);
  if (page !== state.session) return;
  page.loading = false;
  if (detail.value) {
    page.detail = detail.value;
    if (!s && detail.value.id && !state.sessions.has(sid)) state.sessions.set(sid, detail.value);
  }
  if (record.value) page.record = record.value;
  if (context.value) page.context = context.value;
  if (force && !record.value) toast('I couldn’t refresh this session. Please try again.');
  if (detail.value || record.value?.brief) respond();
  renderSession();
}

async function replyTo(sid, text) {
  const s = state.sessions.get(sid);
  if (!text.trim() || !s || state.sending.has(sid)) return;
  const fork = forks(s);
  state.sending.add(sid);
  updateControls();
  try {
    await post(sessionPath(sid) + '/command', { prompt: text, mode: 'build', fork });
    state.replies.set(sid, [...(state.replies.get(sid) || []), text].slice(-20));
    if (state.drafts.get(sid) === text) {
      state.drafts.delete(sid);
      if (state.sid === sid) fillInput('');
    }
    if (state.sid === sid) {
      renderSession();
      scrollArea.scrollTop = scrollArea.scrollHeight;
    }
    toast(fork ? 'Sent. Work continues in a copy of the session.' : 'Reply sent.');
  } catch {
    toast('I couldn’t send your reply. Your draft is still here.');
  } finally {
    state.sending.delete(sid);
    updateControls();
  }
}
async function markReviewed() {
  const sid = state.sid;
  try {
    await post(sessionPath(sid) + '/reviewed');
    const s = state.sessions.get(sid);
    if (s?.brief) s.brief.reviewed = true;
    if (sid === state.sid) location.hash = state.previous;
    toast('Marked as reviewed.');
  } catch { toast('I couldn’t mark this session as reviewed.'); }
}
async function focusEditor(sid) {
  const s = state.sessions.get(sid);
  if (!s?.cwd) return toast('I couldn’t find this project.');
  try {
    const r = await post('/api/focus', { cwd: s.cwd });
    toast(r.cameFrom ? `Say “take me back” to return to ${r.cameFrom}.` : `Opening ${project(s)} in Devin.`);
  } catch { toast('I couldn’t open this project in Devin.'); }
}
async function goBack() {
  try { const r = await post('/api/back'); toast(`Returning you to ${r.name}.`); }
  catch { toast('I couldn’t return to the previous app.'); }
}
function toast(text, sid) {
  const el = document.createElement('div');
  const content = esc(clip(text, 200));
  el.className = 'toast';
  el.innerHTML = `${portrait}${sid ? `<a href="${sessionLink(sid)}">${content}</a>` : `<span>${content}</span>`}
    <button aria-label="Dismiss">×</button>`;
  el.addEventListener('click', () => el.remove());
  $('#toasts').prepend(el);
  while ($('#toasts').children.length > 3) $('#toasts').lastChild.remove();
  setTimeout(() => el.remove(), sid ? 12000 : 5000);
}

// The phone keeps its overview and separate Ask tab.
const ARROW = '<svg viewBox="0 0 24 24"><path d="M7 17L17 7M9 7h8v8"/></svg>';
const AV = ['#6657bc', '#287a8a', '#995514', '#227858', '#b53d50', '#345eae', '#9345a1', '#a24e2b'];
const avColor = (name) => AV[[...String(name)].reduce((a, c) => a + c.charCodeAt(0), 0) % AV.length];
const initials = (name) => String(name || '?').split(/[-_\s.]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
const avatar = (name) => `<span class="avatar" style="--av:${avColor(name)}">${esc(initials(name))}</span>`;
function renderHome(all) {
  const by = (c) => all.filter((x) => x.col === c);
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
      <a href="#/ask" class="aura" aria-label="Ask Vesper"><img src="/static/brand/presence.svg" alt=""></a>
    </div>
    <div class="home-grid">
      <div class="card overview">
        <div class="overview__head"><div class="h2">Today’s progress</div><a class="go" href="#/agents" aria-label="All agents">${ARROW}</a></div>
        <div class="gauge"><svg viewBox="0 0 300 165"><defs><linearGradient id="gg" x1="0" x2="1"><stop offset="0" stop-color="#a6e9cd"/><stop offset="1" stop-color="#6657bc"/></linearGradient></defs>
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
          <button class="qrow" data-open="${esc(it.s.id)}">${avatar(it.s.projectName)}<div style="min-width:0"><div class="qrow__p">${esc(it.s.projectName)} · ${ago(it.t)}</div><div class="qrow__t">${esc(clip(askLine(it), 120))}</div></div><span class="go go--sm">${ARROW}</span></button>`).join('')
          : `<div class="empty">Nothing needs you right now.</div>`}</div>
      </div>
    </div>
    ${working.length || done.length ? `<div class="flight"><div class="h2">In flight <small>${working.length + done.length}</small></div><div class="flight__row">${[...working, ...done].slice(0, 8).map((it) => `
      <button class="card mini" data-open="${esc(it.s.id)}">${avatar(it.s.projectName)}<div style="min-width:0"><div class="mini__t">${esc(task(it))}</div><div class="mini__s">${esc(it.s.projectName)} · ${LABEL[it.col]} · ${ago(it.t)}</div></div></button>`).join('')}</div></div>` : ''}`;
}

// Desktop home: every task as a card, what needs you first. No paid brief runs here.
const optionLabel = (o) => {
  const text = String(o), colon = text.indexOf(':');
  return clip(colon > 0 && colon <= 24 ? text.slice(0, colon) : text, 26);
};
const contextUsed = (s) => s.ctx && s.ctxWindow ? Math.min(100, Math.max(1, Math.round((s.ctx / s.ctxWindow) * 100))) : null;
function renderBoard(all) {
  const by = (c) => all.filter((x) => x.col === c);
  const needs = by('needs'), working = by('working'), done = by('done'), stuck = by('stuck');
  const head = needs.length ? `<em>${needs.length} ${needs.length === 1 ? 'task needs' : 'tasks need'}</em> you`
    : working.length ? `All good. <em>${working.length} ${working.length === 1 ? 'agent is' : 'agents are'}</em> on it`
    : 'All quiet. <em>Nothing</em> needs you';
  const sub = [working.length && `${working.length} working`, done.length && `${done.length} to review`,
    stuck.length && `${stuck.length} stopped`].filter(Boolean).join(' · ') || 'Start a new task whenever you’re ready.';
  const meta = (it, label, live = false) => `
      <div class="tcard__meta">${avatar(it.s.projectName)}<span class="tcard__where">${esc(project(it.s))}${it.t ? ' · ' + ago(it.t) : ''}</span>
        <span class="tag st-${it.col}"><i class="dot${live ? ' pulse' : ''}"></i>${label}</span></div>`;
  const cover = (it, verb) => `<a class="tcard__link" href="${sessionLink(it.s.id)}" aria-label="${esc(verb + ': ' + task(it))}"></a>`;
  const go = (verb) => `<span class="tcard__go" aria-hidden="true" title="${verb}">${icon('forward')}</span>`;
  const needCard = (it) => {
    const all = (it.b.needs_you?.options || []).filter(Boolean);
    const options = [];
    let room = 28; // characters of chip text that fit in one row, even on a 1280px screen
    for (const o of all.slice(0, 2)) {
      const length = optionLabel(o).length;
      if (options.length && length > room) break;
      options.push(o);
      room -= length + 4;
    }
    const more = all.length - options.length;
    return `
    <article class="tcard tcard--needs">${cover(it, 'Open')}${meta(it, it.s.attention?.kind === 'permission' ? 'Permission' : 'Needs you')}
      <h3 class="tcard__title">${esc(task(it))}</h3>
      <p class="tcard__text">${esc(clip(askLine(it), 200))}</p>
      <div class="tcard__foot">
        ${options.length ? `<div class="tcard__opts">${options.map((o) =>
          `<button type="button" data-draft="${esc(o)}" data-sid="${esc(it.s.id)}" title="Draft this reply: ${esc(o)}">${esc(optionLabel(o))}</button>`).join('')}${
          more ? `<span class="tcard__more" title="${more} more ${more === 1 ? 'option' : 'options'}">+${more}</span>` : ''}</div>` : ''}
        ${go('Open')}
      </div>
    </article>`;
  };
  const workCard = (it) => {
    const used = contextUsed(it.s);
    return `
    <article class="tcard tcard--working">${cover(it, 'Open')}${meta(it, 'Working', true)}
      <h3 class="tcard__title">${esc(task(it))}</h3>
      <p class="tcard__text">${esc(clip(it.b.headline || it.s.title || 'On it.', 200))}</p>
      <div class="tcard__foot">
        <span class="tcard__step">${icon('activity')}<span>${esc(clip(it.s.lastStep?.label || 'Working', 60))}</span></span>
        ${used === null ? '' : `<span class="meter" title="Context used: ${used}%"><i style="width:${used}%"></i></span><small class="pct">${used}%</small>`}
      </div>
    </article>`;
  };
  const doneCard = (it) => `
    <article class="tcard tcard--done">${cover(it, 'Review')}${meta(it, 'To review')}
      <h3 class="tcard__title">${esc(task(it))}</h3>
      <p class="tcard__text">${esc(clip(it.b.review || it.b.headline || 'Ready for you to check.', 200))}</p>
      <div class="tcard__foot">${go('Review')}</div>
    </article>`;
  const section = (title, list, card) => list.length ? `
    <section class="bsec" aria-label="${title}">
      <h2 class="bsec__h">${title}<b>${list.length}</b></h2>
      <div class="bgrid">${list.map(card).join('')}</div>
    </section>` : '';
  const stopped = stuck.length ? `
    <details class="stopped">
      <summary>Stopped<b>${stuck.length}</b>${icon('down')}</summary>
      <div class="stopped__list">${stuck.map((it) => `
        <a class="agent" href="${sessionLink(it.s.id)}"><i class="dot st-stuck"></i>
          <div><b>${esc(task(it))}</b><small>${esc(project(it.s))}${it.t ? ' · ' + ago(it.t) : ''}</small></div>
          <span class="status">Open</span>${icon('forward')}</a>`).join('')}</div>
    </details>` : '';
  const empty = all.length ? '' : `
    <div class="tcard board__empty"><h3 class="tcard__title">Nothing on the board yet</h3>
      <p class="tcard__text">Start a task and it will show up here.</p>
      <button type="button" class="btn" data-new>New task</button></div>`;
  paint($('#view-board'), `
    <header class="board__head">
      <span class="kicker">✦ <b>Vesper</b><span aria-hidden="true">·</span><span>${esc(greeting())}</span></span>
      <h1>${head}</h1>
      <p>${esc(sub)}</p>
    </header>
    ${section('Needs you', needs, needCard)}
    ${section('Working', working, workCard)}
    ${section('Ready to review', done, doneCard)}
    ${stopped}${empty}`);
}

// Voice is opt-in. Dictation only edits the current draft and never submits it.
let recognition = null, utterance = null, pulse = 0;
function respond() {
  clearTimeout(pulse);
  pulse = setTimeout(() => { pulse = 0; updateControls(); }, 2700);
  updateControls();
}
function updateControls() {
  const inChat = state.view === 'ask';
  const busy = inChat ? state.thinking || state.briefing : state.sending.has(state.sid);
  const loading = state.session?.loading || busy;
  document.body.dataset.mood = live.phase !== 'idle' ? live.phase : utterance ? 'speaking' : loading ? 'thinking' : pulse ? 'speaking' : 'idle';
  $('.send').disabled = busy || !!recognition;
  $('#refreshView').disabled = !!loading;
  $('#speak').disabled = !utterance && (loading || (inChat && !messages().length));
  for (const [id, active, label] of [
    ['#mic', !!recognition, recognition ? 'Stop dictation' : 'Dictate message'],
    ['#speak', !!utterance, utterance ? 'Stop reading' : 'Read aloud'],
    ['#refreshView', null, inChat ? 'Refresh daily brief' : state.sid ? 'Refresh session brief' : 'Refresh agents'],
  ]) {
    const control = $(id);
    if (active !== null) control.setAttribute('aria-pressed', String(active));
    control.setAttribute('aria-label', label);
    control.title = label;
  }
}
function stopReading() {
  if (!utterance) return;
  utterance = null;
  window.speechSynthesis.cancel();
  updateControls();
}
$('#speak').addEventListener('click', () => {
  if (utterance) return stopReading();
  if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return toast('Reading aloud isn’t available in this browser.');
  let text;
  if (state.view === 'ask') text = messages().findLast((m) => m.role === 'vesper')?.text;
  else if (state.view === 'agents') text = $('.agents').innerText;
  else if (state.view === 'board') text = [...document.querySelectorAll('#view-board h1, #view-board .tcard--needs')]
    .map((el) => el.querySelector('.tcard__title') ? `${el.querySelector('.tcard__title').textContent}. ${el.querySelector('.tcard__text').textContent}` : el.textContent).join('\n');
  else text = [...document.querySelectorAll('#view-session [data-say]')].map((el) => el.textContent).join('\n');
  if (!text) return toast('There’s nothing to read yet.');
  const voice = new SpeechSynthesisUtterance(text.replace(/\*\*/g, ''));
  voice.lang = 'en-US';
  voice.onend = voice.onerror = (event) => {
    if (utterance !== voice) return;
    utterance = null;
    updateControls();
    if (event.error) toast('I couldn’t read this aloud.');
  };
  utterance = voice;
  updateControls();
  window.speechSynthesis.speak(voice);
});
function stopDictation() {
  if (!recognition) return;
  const r = recognition;
  recognition = null;
  r.abort();
  updateControls();
}
$('#mic').addEventListener('click', () => {
  if (recognition) return recognition.stop();
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) {
    toast('This browser doesn’t support dictation. You can use your keyboard’s microphone.');
    input.focus();
    return;
  }
  stopReading();
  const r = new Recognition();
  recognition = r;
  r.lang = navigator.language || 'en-US';
  r.onresult = (ev) => {
    if (recognition !== r) return;
    const text = ev.results[0][0].transcript;
    fillInput([input.value.trimEnd(), text].filter(Boolean).join(' ').slice(0, input.maxLength));
    input.focus();
  };
  r.onerror = (ev) => {
    if (recognition === r) toast(ev.error === 'not-allowed' ? 'Allow microphone access to use dictation.' : 'I couldn’t hear you. Please try again.');
  };
  r.onend = () => { if (recognition === r) recognition = null; updateControls(); };
  try { r.start(); } catch { recognition = null; toast('The microphone isn’t available.'); }
  updateControls();
});

// Composer, menus and shortcuts
function inputChanged() {
  if (input.value) state.drafts.set(state.sid, input.value);
  else state.drafts.delete(state.sid);
  input.style.height = 'auto';
  if (input.value) input.style.height = input.scrollHeight + 'px';
}
function fillInput(text) {
  input.value = text;
  inputChanged();
}
input.addEventListener('input', inputChanged);
input.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    $('#composer').requestSubmit();
  }
});
$('#composer').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const text = input.value;
  if (!text.trim() || $('.send').disabled || $('#composer').hidden) return;
  stopReading();
  if (state.sid) replyTo(state.sid, text);
  else {
    fillInput('');
    askVesper(text);
  }
});
function closeMenus(restore = false) {
  // Only menu triggers (they name their menu in aria-controls); the agents view's helper toggles also use aria-expanded.
  for (const trigger of document.querySelectorAll('[aria-controls][aria-expanded="true"]')) {
    trigger.setAttribute('aria-expanded', 'false');
    $('#' + trigger.getAttribute('aria-controls')).hidden = true;
    if (restore) trigger.focus();
  }
}
function askShortcut() {
  if (state.view === 'ask') input.focus();
  else location.hash = '#/ask';
}
$('#askShortcut').addEventListener('click', askShortcut);
$('#help').addEventListener('click', () => $('#helpDlg').showModal());
$('#refreshView').addEventListener('click', refresh);
async function refresh() {
  stopReading();
  if (state.sid) return loadSession(true);
  if (state.offline || state.view === 'agents' || state.view === 'board') await loadSummaries();
  if (state.view === 'agents') await loadRoster();
  if (state.view === 'ask') dailyBrief(true);
}

document.addEventListener('click', (ev) => {
  const on = (selector) => ev.target.closest(selector);
  const trigger = on('[aria-controls]');
  const expanded = trigger?.getAttribute('aria-expanded') === 'true';
  closeMenus();
  if (trigger && !expanded) {
    const menu = $('#' + trigger.getAttribute('aria-controls'));
    trigger.setAttribute('aria-expanded', 'true');
    menu.hidden = false;
    menu.firstElementChild?.focus();
    return;
  }
  if (on('[data-open]')) location.hash = sessionLink(on('[data-open]').dataset.open);
  if (on('[data-draft]')) {
    // Prefills the reply in that session; nothing is sent until you press Enter there.
    const pick = on('[data-draft]');
    state.drafts.set(pick.dataset.sid, pick.dataset.draft);
    location.hash = sessionLink(pick.dataset.sid);
  }
  if (on('[data-focus]')) focusEditor(state.sid);
  if (on('[data-focus-sid]')) focusEditor(on('[data-focus-sid]').dataset.focusSid);
  if (on('[data-team]')) {
    const sid = on('[data-team]').dataset.team;
    const open = on('[data-team]').getAttribute('aria-expanded') === 'true';
    (open ? roster.closed : roster.opened).add(sid);
    (open ? roster.opened : roster.closed).delete(sid);
    schedule();
  }
  if (on('[data-mark]')) {
    const sid = on('[data-mark]').dataset.mark;
    post(sessionPath(sid) + '/reviewed').then(() => {
      const s = state.sessions.get(sid);
      if (s?.brief) s.brief.reviewed = true;
      toast('Marked as reviewed.');
      loadRoster();
    }).catch(() => toast('I couldn’t mark this session as reviewed.'));
  }
  if (on('[data-stop]')) {
    const button = on('[data-stop]');
    button.disabled = true;
    post('/api/runs/' + encodeURIComponent(button.dataset.stop) + '/stop').then((r) => {
      toast(r.stopped ? 'Stopped.' : 'It had already finished.');
      loadRoster();
    }).catch(() => { button.disabled = false; toast('I couldn’t stop that agent.'); });
  }
  if (on('[data-reviewed]')) markReviewed();
  if (on('[data-new]')) newTask();
  if (on('[data-refresh]')) refresh();
  if (on('[data-chip]')) askVesper(on('[data-chip]').dataset.chip);
  if (on('[data-retry]')) {
    const i = [...$('#chat').children].indexOf(on('.msg'));
    const question = messages()[i - 1];
    if (question?.role === 'me') askVesper(question.text);
  }
  if (on('[data-reply], [data-opt]')) {
    if (on('[data-opt]')) fillInput(on('[data-opt]').dataset.opt);
    input.focus();
  }
  if (on('[data-jump]')) {
    const brief = on('[data-jump]').dataset.jump === 'brief';
    jumpTo(brief ? $('#daily') : $('#chat').lastElementChild);
    input.focus({ preventScroll: true });
  }
});
document.addEventListener('keydown', (ev) => {
  if ($('dialog[open]')) return;
  if (ev.key === 'Escape') {
    if ($('[aria-controls][aria-expanded="true"]')) closeMenus(true);
    else if (recognition) stopDictation();
    else if (utterance) stopReading();
    else if (state.sid) location.hash = state.previous;
  }
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
    ev.preventDefault();
    closeMenus();
    askShortcut();
  }
});
document.addEventListener('focusin', (ev) => {
  if (!ev.target.closest('.menu, [aria-controls]')) closeMenus();
});

function newTask() {
  const eligible = [...state.sessions.values()].filter((s) => s.cwd && !s.headless).sort((a, b) => b.updatedAt - a.updatedAt);
  const projects = new Map(eligible.map((s) => [s.cwd, project(s)]));
  $('#newCwd').innerHTML = [...projects].map(([cwd, name]) =>
    `<option value="${esc(cwd)}">${esc(name)} · ${esc(cwd.replace(/^\/Users\/[^/]+/, '~'))}</option>`).join('');
  const current = state.sessions.get(state.sid);
  if (projects.has(current?.cwd)) $('#newCwd').value = current.cwd;
  $('#newPrompt').value = '';
  $('#newError').hidden = projects.size > 0;
  $('#newError').textContent = 'Open a project in Devin first so I know where to start.';
  $('#newGo').disabled = !projects.size;
  $('#newDlg').showModal();
}
$('#newTask').addEventListener('click', newTask);
$('#newForm').addEventListener('submit', async (ev) => {
  if (ev.submitter?.value !== 'go') return;
  ev.preventDefault();
  const prompt = $('#newPrompt').value.trim();
  if (!prompt) return $('#newPrompt').focus();
  $('#newGo').disabled = true;
  try {
    await post('/api/projects/command', { cwd: $('#newCwd').value, prompt, mode: 'build' });
    $('#newDlg').close();
    toast('Agent started. ' + clip(prompt, 100));
  } catch {
    $('#newError').hidden = false;
    $('#newError').textContent = 'I couldn’t start this task. Check the project and try again.';
  } finally {
    $('#newGo').disabled = false;
  }
});

// "Over to you": the newest open question of each project, beside Vesper (same rule as the Mac app).
function renderOtu(all) {
  if (mobile.matches) return;
  const seen = new Set(), rows = [];
  for (const it of all) {
    if (it.col !== 'needs' || Date.now() - it.t > 3 * 864e5) continue;
    const key = it.s.projectName || it.s.cwd || it.s.id;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(it);
    if (rows.length === 5) break;
  }
  paint($('#otu'), `
    <h2 class="otu__h"><i class="dot" aria-hidden="true"></i>Over to you${rows.length ? `<b>${rows.length}</b>` : ''}</h2>
    ${rows.length ? `<div class="otu__list">${rows.map((it) => `
      <a class="otu__row" href="${sessionLink(it.s.id)}" ${current(it.s.id === state.sid)} title="${esc(project(it.s))}: ${esc(clip(askLine(it), 300))}">
        ${avatar(it.s.projectName)}
        <span class="otu__txt"><small>${esc(project(it.s))}${it.t ? ' · ' + ago(it.t) : ''}</small><span>${esc(clip(askLine(it), 140))}</span></span>
      </a>`).join('')}</div>` : '<p class="otu__empty">Nothing needs you right now.</p>'}`);
}

// Vesper on the Mac drives this page: what you said, what it is doing, and where to go.
const live = { phase: 'idle', heard: '', doing: '', answer: '', shown: false, timer: 0 };
const PHASES = new Set(['idle', 'listening', 'thinking', 'working', 'speaking']);
const PHASE_TEXT = { listening: 'Listening…', thinking: 'Thinking…', working: 'On it…', speaking: 'Speaking…' };
let booted = false;
function renderLive() {
  const cap = $('#cap');
  cap.classList.toggle('is-live', live.shown);
  cap.dataset.phase = live.phase;
  const heard = live.heard.replace(/\s+/g, ' ').trim();
  $('#liveHeard').textContent = heard ? `“${clip(heard, 180)}”` : '';
  $('#liveHeard').hidden = !heard;
  $('#liveDoing span').textContent = live.doing || PHASE_TEXT[live.phase] || '';
  $('#liveDoing').hidden = !(live.doing || PHASE_TEXT[live.phase]);
  $('#liveAnswer').textContent = clip(live.answer.trim(), 280);
  $('#liveAnswer').hidden = !live.answer.trim();
}
function vesperLive(update) {
  try {
    const u = update && typeof update === 'object' ? update : {};
    const phase = PHASES.has(u.phase) ? u.phase : live.phase;
    if (phase === 'listening' && live.phase !== 'listening') Object.assign(live, { heard: '', doing: '', answer: '' });
    for (const key of ['heard', 'doing', 'answer']) if (typeof u[key] === 'string') live[key] = u[key].slice(0, 2000);
    live.phase = phase;
    clearTimeout(live.timer);
    live.shown = phase !== 'idle' || !!(live.heard || live.doing || live.answer);
    if (phase === 'idle') live.timer = setTimeout(() => { live.shown = false; renderLive(); }, 20000);
    renderLive();
    updateControls();
    return true;
  } catch { return false; }
}
function vesperGo(target) {
  try {
    const r = String(target ?? '');
    if (!/^#\/(s\/[\w-]+|ask|agents(\?\w+)?)?$/.test(r)) return false;
    state.glowSid = r.match(/^#\/s\/([\w-]+)/)?.[1] || null;
    if ((location.hash || '#/') === r) { if (booted) route(); }
    else location.hash = r;
    return true;
  } catch { return false; }
}

// Routes and live summaries
const shortcuts = CHIPS.map((c) => `<button type="button" data-chip="${esc(c)}">${esc(c)}</button>`).join('');
$('#askChips').innerHTML = shortcuts;
function renderView() {
  const all = items();
  renderSide(all);
  renderOtu(all);
  if (state.view === 'home') renderHome(all);
  else if (state.view === 'board') renderBoard(all);
  else if (state.view === 'agents') renderAgents(all);
  else if (state.view === 'session') renderSession();
  else if (state.view === 'ask') renderChat();
}
let refreshTimer;
function route() {
  closeMenus();
  stopDictation();
  stopReading();
  clearTimeout(refreshTimer);
  const hash = location.hash || '#/';
  const sid = hash.match(/^#\/s\/([\w-]+)/)?.[1] || null;
  const [, path, filter] = hash.match(/^#\/(\w*)\??(\w*)/) || [];
  const view = sid ? 'session' : path === 'agents' || (path === 'needs' && !mobile.matches) ? 'agents' :
    path === 'ask' ? 'ask' : mobile.matches ? 'home' : 'board';
  const tab = path === 'needs' ? 'needs' : view;
  state.filter = path === 'needs' ? 'needs' : Object.hasOwn(LABEL, filter) ? filter : 'all';
  if (!sid) state.previous = hash;
  state.sid = sid;
  state.view = view;
  state.session = sid ? { sid } : null;
  document.body.dataset.view = view;
  for (const section of document.querySelectorAll('.view')) section.hidden = section.id !== 'view-' + view;
  for (const link of document.querySelectorAll('[data-v]')) {
    const active = link.dataset.v === tab;
    link.classList.toggle('is-on', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  scrollArea.scrollTop = 0;
  $('#composer').hidden = view !== 'ask' && !sid;
  $('#composerNote').textContent = '';
  input.maxLength = sid ? 20000 : 2000;
  input.placeholder = mobile.matches ? 'Ask anything…' : 'Message Vesper…';
  input.setAttribute('aria-label', 'Message Vesper');
  fillInput(state.drafts.get(sid) || '');
  $('#moreMenu').innerHTML = (sid ? '<button type="button" data-focus>Open in Devin</button>' : shortcuts) +
    '<button type="button" data-new>New task</button>';
  if (view === 'ask') {
    paint($('#heading'), `<nav class="seg" aria-label="Views"><a href="#/">Tasks</a><button aria-expanded="false" aria-controls="chatMenu" aria-current="page">Chat ${icon('down')}</button></nav>`);
    if (!mobile.matches) dailyBrief();
    renderChat(true);
    if (path === 'ask') input.focus({ preventScroll: true });
  } else if (sid) {
    loadSession();
  } else {
    paint($('#heading'), view === 'agents' ? 'All agents' : view === 'board'
      ? '<nav class="seg" aria-label="Views"><a href="#/" aria-current="page">Tasks</a><a href="#/ask">Chat</a></nav>' : '');
  }
  if (view === 'agents') loadRoster();
  renderView();
  updateControls();
  if (tab === 'needs' && mobile.matches) $('#queue')?.scrollIntoView();
}

let frame = 0;
function schedule() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    renderView();
  });
}
function updateSessions(data) {
  if (data.full) state.sessions.clear();
  for (const s of data.items) {
    const prev = state.sessions.get(s.id);
    state.sessions.set(s.id, s);
    if (s.id !== state.sid || (prev && s.steps === prev.steps && s.brief?.t === prev.brief?.t)) continue;
    clearTimeout(refreshTimer);
    const delay = Math.max(0, state.session.loadedAt + 4000 - Date.now());
    refreshTimer = setTimeout(() => loadSession(), delay);
  }
  state.offline = false;
  wantRoster();
  schedule();
}
async function loadSummaries() {
  try {
    const data = await api('/api/sessions');
    updateSessions({ items: data.items, full: true });
  } catch {
    state.offline = true;
    toast('I couldn’t reach your agents. Use refresh to try again.');
  }
}
async function boot() {
  await loadSummaries();
  route();
  booted = true;
  window.addEventListener('hashchange', route);
  mobile.addEventListener('change', route);
  const es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'sessions') updateSessions(msg);
    else if (msg.type === 'attention') {
      const note = msg.kind === 'permission' ? 'Review a permission request' : prose(msg.text) || msg.title;
      toast(`${msg.project || 'Vesper'} · ${note}`, msg.sessionId);
    } else if (msg.type === 'hook' || msg.type === 'run') wantRoster();
  };
  setInterval(schedule, 30000);
  // The agents view shows live timers ("· 2m") and states that change with time (gone quiet).
  setInterval(() => { if (state.view === 'agents' && !document.hidden) { wantRoster(); schedule(); } }, 5000);
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
{
  const queued = Array.isArray(window.__vesperQueue) ? window.__vesperQueue.splice(0) : [];
  window.vesperLive = vesperLive;
  window.vesperGo = vesperGo;
  for (const [kind, arg] of queued) (kind === 'go' ? vesperGo : vesperLive)(arg);
}
boot();
