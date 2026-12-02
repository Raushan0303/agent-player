// Vesper — the calm front door to every agent on this Mac.
// One question per screen: what needs me, what is moving, what is done.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clip = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
const fmtK = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n || 0)));
const ago = (t) => {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  return s < 60 ? 'now' : s < 3600 ? Math.round(s / 60) + 'm' : s < 86400 ? Math.round(s / 3600) + 'h' : Math.round(s / 86400) + 'd';
};
const api = async (path, opts = {}) => {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'X-Agent-Player': '1', ...(opts.headers || {}) } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
  return r.json();
};

const TONE = { needs: 'var(--needs)', working: 'var(--working)', done: 'var(--done)', stuck: 'var(--stuck)' };
const BSTATUS = { needs_you: 'needs', working: 'working', done: 'done', failed: 'stuck', idle: 'stuck' };
const ON = { you: 'on you', agent: 'on the agent', other_session: 'another session', outside: 'outside' };
const XCOL = { system: '#6f6890', you: '#ffb547', claude: '#b9a6ff', reads: '#5ee0ff', commands: '#ff8f5e', search: '#6dfbb6', edits: '#ff6fae', agents: '#9b84ff', summary: '#c9c5d8', images: '#ffd36b', listings: '#7d8cff', other: '#8d88a3' };

const state = { sessions: new Map(), missions: new Map(), open: null, deps: new Set(), showStuck: false, drafts: {}, detail: null, ctx: null };

// ---------------------------------------------------------------- what goes where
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
    out.push({ kind: 's', col, s, b, t: s.updatedAt || 0 });
  }
  for (const m of state.missions.values()) {
    const col = m.status === 'blocked' || m.status === 'review' ? 'needs' : m.status === 'running' || m.status === 'planning' ? 'working'
      : m.status === 'done' && now - (m.endedAt || 0) < 864e5 ? 'done' : null;
    if (col) out.push({ kind: 'm', col, m, t: m.endedAt || m.startedAt || m.createdAt || 0 });
  }
  return out.sort((a, b) => b.t - a.t);
}

// ---------------------------------------------------------------- pieces
function ring(used, window) {
  const f = window ? Math.min(1, used / window) : 0, r = 10, c = 2 * Math.PI * r;
  const col = f > 0.75 ? 'var(--stuck)' : f > 0.45 ? 'var(--needs)' : 'var(--done)';
  return `<span class="ring" style="--rc:${col}"><svg width="26" height="26" viewBox="0 0 26 26"><circle class="bg" cx="13" cy="13" r="${r}"/><circle class="fg" cx="13" cy="13" r="${r}" stroke-dasharray="${(f * c).toFixed(1)} ${c.toFixed(1)}"/></svg></span>`;
}
const ctxChip = (s) => (s.ctx ? `<span class="ctx" title="Context window: ${fmtK(s.ctx)} of ${fmtK(s.ctxWindow)} tokens">${ring(s.ctx, s.ctxWindow)}<b>${Math.round((100 * s.ctx) / (s.ctxWindow || 1))}%</b></span>` : '');

function depsBlock(id, deps) {
  if (!deps?.length) return { pill: '', body: '' };
  const waiting = deps.filter((d) => d.state !== 'met'), mine = waiting.filter((d) => d.on === 'you').length;
  const open = state.deps.has(id);
  const label = waiting.length ? `<b>${waiting.length}</b> ${waiting.length === 1 ? 'dependency' : 'dependencies'}${mine ? ` · ${mine} on you` : ''}` : `<b>${deps.length}</b> met`;
  const pill = `<button class="pill ${mine ? 'pill--warn' : ''} ${open ? 'is-open' : ''}" data-deps="${id}">⛓ ${label} <span class="chev">⌄</span></button>`;
  const body = `<div class="deps ${open ? 'is-open' : ''}" data-deps-body="${id}"><div><ul>${deps.map((d) => `
    <li class="dep dep--${esc(d.state)}"><span class="dep__ic"></span><span>${esc(d.what)}${d.detail ? `<small>${esc(d.detail)}</small>` : ''}</span><span class="dep__on">${esc(ON[d.on] || d.on || '')}</span></li>`).join('')}</ul></div></div>`;
  return { pill, body };
}

function needBox(s, b) {
  if (s.attention?.kind === 'permission')
    return `<div class="need"><div class="need__q">🔒 Waiting for your permission</div><div class="need__why">${esc(clip(s.attention.text || '', 180))}</div>
      <div class="opts"><button class="opt" data-focus="${s.id}">Open in Devin to approve</button></div></div>`;
  const n = b?.needs_you;
  if (!n) return '';
  const fork = Date.now() - (s.updatedAt || 0) < 60 * 60e3;
  return `<div class="need"><div class="need__q">${esc(n.ask)}</div>${n.why ? `<div class="need__why">${esc(n.why)}</div>` : ''}
    ${(n.options || []).length ? `<div class="opts">${n.options.slice(0, 4).map((o) => `<button class="opt" data-opt="${esc(o)}">${esc(clip(o, 60))}</button>`).join('')}</div>` : ''}
    <div class="reply"><textarea rows="1" data-reply="${s.id}" placeholder="${fork ? 'Answer… (goes to a copy; your Devin tab is untouched)' : 'Answer the agent…'}">${esc(state.drafts[s.id] || '')}</textarea><button class="btn" data-send="${s.id}">Send</button></div></div>`;
}

function card(it) {
  if (it.kind === 'm') return missionCard(it);
  const { s, b, col } = it;
  const task = b?.task || s.title || 'Untitled session';
  const now = b?.headline || (s.status === 'running' ? 'Working…' : 'Writing a summary…');
  const goal = b?.goal && b.goal !== task ? b.goal : '';
  const then = b?.after_goal || '';
  const d = depsBlock(s.id, b?.dependencies);
  const team = s.team?.n ? `<span class="pill">✦ <b>${s.team.n}</b> agents${s.team.running ? ` · ${s.team.running} working` : ''}</span>` : '';
  return `<article class="card card--${col}" data-open="${s.id}">
    <div class="card__top"><span class="proj"><i class="dot ${s.status === 'running' ? 'dot--pulse' : ''}" style="--c:${TONE[col]}"></i>${esc(s.projectName)}</span><span>${ago(s.updatedAt)}</span><span class="sp">${ctxChip(s)}</span></div>
    <div class="card__title">${esc(clip(task, 90))}</div>
    <div class="path">
      <div class="step step--now"><span>Now</span><div>${esc(clip(now, 160))}</div></div>
      ${goal ? `<div class="step"><span>Goal</span><div>${esc(clip(goal, 150))}</div></div>` : ''}
      ${then ? `<div class="step step--then"><span>Then</span><div>${esc(clip(then, 120))}${b.after_agreed === false ? '<i>likely</i>' : ''}</div></div>` : ''}
    </div>
    ${s.status === 'running' && s.lastStep ? `<div class="doing">${esc(clip(`${s.lastStep.tool} · ${s.lastStep.label}`, 80))}</div>` : ''}
    ${col === 'needs' ? needBox(s, b) : ''}
    ${d.pill || team ? `<div class="card__foot">${d.pill}${team}</div>` : ''}
    ${d.body}
  </article>`;
}

function missionCard(it) {
  const m = it.m, [done, total] = m.progress || [0, 0];
  const line = m.status === 'blocked' ? `Blocked: ${m.blocker?.reason || ''}` : m.status === 'review' ? `Plan ready: ${total} milestones. Approve it to start.` : m.live?.narration || `${done} of ${total} milestones`;
  return `<article class="card card--${it.col}" data-href="/classic#/m/${m.id}">
    <div class="card__top"><span class="proj"><i class="dot" style="--c:${TONE[it.col]}"></i>${esc(m.cwd.split('/').pop())}</span><span>mission</span></div>
    <div class="card__title">🏁 ${esc(clip(m.title, 90))}</div>
    <div class="path"><div class="step step--now"><span>Now</span><div>${esc(clip(line, 160))}</div></div><div class="step"><span>Goal</span><div>${esc(clip(m.goal, 150))}</div></div></div>
  </article>`;
}

function row(it) {
  const { s, b, col } = it;
  if (it.kind === 'm') return `<div class="row" data-href="/classic#/m/${it.m.id}"><i class="dot" style="--c:${TONE[col]}"></i><div><div class="row__t">🏁 ${esc(it.m.title)}</div><div class="row__s">${esc(it.m.cwd.split('/').pop())}</div></div><div class="row__r"></div></div>`;
  const sub = col === 'done' ? b?.review || b?.headline : b?.headline || s.title;
  return `<div class="row" data-open="${s.id}"><i class="dot" style="--c:${TONE[col]}"></i>
    <div style="min-width:0"><div class="row__t">${esc(b?.task || s.title)}</div><div class="row__s">${esc(s.projectName)} · ${esc(clip(sub || '', 140))}</div></div>
    <div class="row__r">${ctxChip(s)}<span>${ago(s.updatedAt)}</span>${col === 'done' ? `<button class="pill" data-reviewed="${s.id}">✓ Reviewed</button>` : ''}</div></div>`;
}

// ---------------------------------------------------------------- render
function render() {
  const act = document.activeElement;
  if (act && act.matches?.('#page textarea') ) { state.pending = true; return; }
  state.pending = false;
  const all = items(), by = (c) => all.filter((x) => x.col === c);
  const needs = by('needs'), working = by('working'), done = by('done'), stuck = by('stuck');

  const h = new Date().getHours();
  $('#hello').textContent = h < 5 ? 'Late night' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const n = needs.length, w = working.length, d = done.length;
  const parts = [];
  if (w) parts.push(`${w} ${w === 1 ? 'agent is' : 'agents are'} working`);
  if (d) parts.push(`${d} ${d === 1 ? 'is' : 'are'} ready for review`);
  $('#summary').innerHTML = n
    ? `<em>${n} ${n === 1 ? 'thing needs' : 'things need'} you.</em> ${parts.length ? esc(parts.join(' and ')) + '.' : ''}`
    : parts.length ? `Nothing needs you. ${esc(parts.join(' and '))}.` : 'All quiet. Nothing needs you.';
  const ctxHot = [...state.sessions.values()].filter((s) => s.status === 'running' && s.ctx / (s.ctxWindow || 1) > 0.6).length;
  $('#chips').innerHTML = [
    n && `<span class="chip"><i class="dot" style="--c:var(--needs)"></i><b>${n}</b> need you</span>`,
    w && `<span class="chip"><i class="dot dot--pulse" style="--c:var(--working)"></i><b>${w}</b> working</span>`,
    d && `<span class="chip"><i class="dot" style="--c:var(--done)"></i><b>${d}</b> to review</span>`,
    ctxHot && `<span class="chip"><i class="dot" style="--c:var(--stuck)"></i><b>${ctxHot}</b> running low on context</span>`,
  ].filter(Boolean).join('');

  const head = (t, k, extra = '') => `<div class="lane__head"><h2>${t}</h2><span>${k}</span>${extra}</div>`;
  $('#laneNeeds').innerHTML = needs.length ? head('Needs you', needs.length) + `<div class="grid grid--wide">${needs.map(card).join('')}</div>` : '';
  $('#laneWorking').innerHTML = working.length ? head('In flight', working.length) + `<div class="grid">${working.map(card).join('')}</div>` : '';
  $('#laneDone').innerHTML = done.length ? head('Ready for review', done.length) + `<div class="rows">${done.map(row).join('')}</div>` : '';
  $('#laneStuck').innerHTML = stuck.length ? head('Stopped or stuck', stuck.length, `<button data-stuck>${state.showStuck ? 'Hide' : 'Show'}</button>`) + (state.showStuck ? `<div class="rows">${stuck.map(row).join('')}</div>` : '') : '';
  if (!all.length) $('#laneWorking').innerHTML = `<div class="empty">No active sessions in the last two days.</div>`;
  orb.mood = n ? 'alert' : w ? 'busy' : 'idle';
  document.title = n ? `(${n}) Vesper` : 'Vesper';
}
let raf = 0;
const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); if (state.open) refreshDrawerLight(); }); };

// ---------------------------------------------------------------- drawer
async function openDrawer(sid) {
  state.open = sid; state.detail = null; state.ctx = null;
  $('#drawer').hidden = false;
  drawDrawer();
  const [brief, ctx] = await Promise.allSettled([api(`/api/sessions/${sid}/brief`), api(`/api/sessions/${sid}/context`)]);
  if (state.open !== sid) return;
  state.detail = brief.status === 'fulfilled' ? brief.value : {};
  state.ctx = ctx.status === 'fulfilled' ? ctx.value : null;
  drawDrawer();
}
function closeDrawer() { state.open = null; $('#drawer').hidden = true; if (location.hash.startsWith('#/s/')) history.replaceState(null, '', '#/'); }
let lastLight = 0;
function refreshDrawerLight() {
  const s = state.sessions.get(state.open);
  if (!s || Date.now() - lastLight < 4000) return;
  lastLight = Date.now();
  if (s.brief?.t && s.brief.t !== state.detail?.t) openDrawer(state.open);
}

function drawDrawer() {
  const s = state.sessions.get(state.open);
  const el = $('#drawerPanel');
  if (!s) { el.innerHTML = `<div class="d__top"><button class="d__close" data-close>✕</button></div><div class="empty">Session not found.</div>`; return; }
  const full = state.detail?.brief || {}, b = { ...s.brief, ...full };
  const col = items().find((x) => x.kind === 's' && x.s.id === s.id)?.col || 'stuck';
  const task = b.task || s.title;
  const journey = `<div class="journey">
    <div class="jstop" style="--jc:${TONE[col]}"><span class="jdot"></span><div><div class="jlab">Now</div><div class="jtxt">${esc(b.headline || (s.status === 'running' ? 'Working…' : 'No summary yet'))}</div></div></div>
    ${b.goal ? `<div class="jstop" style="--jc:var(--violet)"><span class="jdot"></span><div><div class="jlab">End goal</div><div class="jtxt">${esc(b.goal)}</div></div></div>` : ''}
    <div class="jstop jstop--then" style="--jc:var(--dim)"><span class="jdot"></span><div><div class="jlab">After that</div><div class="jtxt">${b.after_goal ? esc(b.after_goal) + (b.after_agreed === false ? ' <i>(Vesper’s guess; you didn’t say)</i>' : '') : b.next ? esc(b.next) : '<i>Nothing planned yet.</i>'}</div></div></div>
  </div>`;
  const deps = (b.dependencies || []).length ? `<div class="sec"><div class="sec__h">Depends on</div><ul style="list-style:none;margin:0;padding:12px;border-radius:14px;background:rgba(0,0,0,.22);border:1px solid var(--line);display:grid;gap:10px">${b.dependencies.map((d) => `
      <li class="dep dep--${esc(d.state)}"><span class="dep__ic"></span><span>${esc(d.what)}${d.detail ? `<small>${esc(d.detail)}</small>` : ''}</span><span class="dep__on">${esc(ON[d.on] || '')}</span></li>`).join('')}</ul></div>` : '';
  const need = col === 'needs' ? `<div class="sec"><div class="sec__h">Needs you</div>${needBox(s, b)}</div>` : '';
  const x = state.ctx;
  const xray = `<div class="sec"><div class="sec__h">Context window <small>${x ? `estimated split · ${x.turnsSinceCompact} turns since last compaction` : 'loading…'}</small></div>
    <div class="xbig">${fmtK(s.ctx)}<small>of ${fmtK(s.ctxWindow)} · ${Math.round((100 * s.ctx) / (s.ctxWindow || 1))}% used</small></div>
    ${x ? `<div class="xbar" style="margin-top:12px">${x.parts.map((p) => `<i style="width:${(100 * p.tokens) / (x.window || 1)}%;background:${XCOL[p.key] || '#888'}" title="${esc(p.label)} · ${fmtK(p.tokens)}"></i>`).join('')}</div>
      <div class="xlist">${x.parts.map((p) => `<div class="xrow"><i style="background:${XCOL[p.key] || '#888'}"></i><span>${esc(p.label)}</span><b>${fmtK(p.tokens)}</b><span>${x.used ? Math.round((100 * p.tokens) / x.used) : 0}%</span></div>`).join('')}</div>
      ${x.heavy.length ? `<div class="sec__h" style="margin-top:18px">Biggest single items</div><div class="heavy">${x.heavy.filter((h) => h.tokens > 200).slice(0, 6).map((h) => `<div><span title="${esc(h.label)}">${esc(clip(h.label, 70))}</span><b>${fmtK(h.tokens)}</b></div>`).join('')}</div>` : ''}
      <div class="note">The total is exact (from Claude's last reply). The split is estimated from the transcript; "System, tools &amp; memory" is what's left (system prompt, tool definitions, CLAUDE.md, memory).${x.lastCompact ? ` Last compaction (${esc(x.lastCompact.trigger)}): ${fmtK(x.lastCompact.pre)} → ${fmtK(x.lastCompact.post)}.` : ''}</div>` : ''}
  </div>`;
  const asks = (full.asks || []).length ? `<div class="sec"><div class="sec__h">What you asked</div><div class="asks">${full.asks.slice(-6).reverse().map((a) => `
      <div class="askr"><i class="dot" style="--c:${{ done: 'var(--done)', working: 'var(--working)', needs_you: 'var(--needs)', failed: 'var(--stuck)' }[a.status] || 'var(--faint)'}"></i><div>${esc(clip(a.ask, 160))}<small>${esc(a.status)}${a.result ? ' · ' + esc(clip(a.result, 160)) : ''}</small></div></div>`).join('')}</div></div>` : '';
  const probs = (full.failing || []).filter((f) => f.state !== 'fixed').length ? `<div class="sec"><div class="sec__h">Problems</div>${full.failing.filter((f) => f.state !== 'fixed').map((f) => `<div class="prob">${esc(f.what)}<small>${esc(f.why)} · ${esc(f.state)}</small></div>`).join('')}</div>` : '';
  const review = col === 'done' && b.review ? `<div class="sec"><div class="sec__h">Check before trusting it</div><div class="jtxt">${esc(b.review)}</div></div>` : '';
  el.innerHTML = `
    <div class="d__top"><span class="proj"><i class="dot ${s.status === 'running' ? 'dot--pulse' : ''}" style="--c:${TONE[col]}"></i>${esc(s.projectName)}</span><span>· ${ago(s.updatedAt)} ago</span>${s.team?.n ? `<span>· ${s.team.n} agents</span>` : ''}<button class="d__close" data-close aria-label="Close">✕</button></div>
    <div class="d__title">${esc(task)}</div>
    ${!state.detail ? '<div class="d__status" style="color:var(--dim)">Loading…</div>' : ''}
    ${need}
    <div class="sec"><div class="sec__h">The path</div>${journey}</div>
    ${deps}${review}${xray}${asks}${probs}
    <div class="actions">
      <button class="btn" data-focus="${s.id}">Open in Devin</button>
      <button class="btn btn--ghost" data-brief="${s.id}">Refresh summary</button>
      <a class="btn btn--ghost" href="/classic#/s/${s.id}/steps">Steps</a>
      ${s.team?.n ? `<a class="btn btn--ghost" href="/classic#/s/${s.id}/team">Team</a>` : ''}
      ${s.cwd ? `<a class="btn btn--ghost" href="/classic#/r/${encodeURIComponent(s.cwd)}">Repo map</a>` : ''}
    </div>`;
}

// ---------------------------------------------------------------- actions
async function replyTo(sid, text) {
  const s = state.sessions.get(sid);
  if (!text.trim() || !s) return;
  const fork = Date.now() - (s.updatedAt || 0) < 60 * 60e3; // probably open in your editor: answer in a copy
  try {
    await api(`/api/sessions/${sid}/command`, { method: 'POST', body: JSON.stringify({ prompt: text, mode: 'build', fork }) });
    delete state.drafts[sid];
    say({ kind: 'sent', title: 'Sent', text: fork ? 'It continues in a copy of the session. Your Devin tab keeps the original.' : 'Sent to the session.', tone: 'var(--done)' });
  } catch (e) { say({ kind: 'error', title: 'Could not send', text: e.message, tone: 'var(--stuck)' }); }
}
async function focusEditor(sid) {
  const s = state.sessions.get(sid);
  if (!s?.cwd) return;
  try { await api('/api/focus', { method: 'POST', body: JSON.stringify({ cwd: s.cwd }) }); }
  catch (e) { say({ title: 'Could not open Devin', text: e.message, tone: 'var(--stuck)' }); }
}

document.addEventListener('click', async (ev) => {
  const t = ev.target;
  const dep = t.closest('[data-deps]');
  if (dep) {
    ev.stopPropagation();
    const id = dep.dataset.deps, open = !state.deps.has(id);
    open ? state.deps.add(id) : state.deps.delete(id);
    dep.classList.toggle('is-open', open);
    $(`[data-deps-body="${id}"]`)?.classList.toggle('is-open', open);
    return;
  }
  const opt = t.closest('[data-opt]');
  if (opt) { ev.stopPropagation(); const ta = opt.closest('.need')?.querySelector('textarea'); if (ta) { ta.value = opt.dataset.opt; state.drafts[ta.dataset.reply] = ta.value; ta.focus(); } return; }
  const send = t.closest('[data-send]');
  if (send) { ev.stopPropagation(); const ta = send.parentElement.querySelector('textarea'); send.disabled = true; await replyTo(send.dataset.send, ta.value); send.disabled = false; ta.value = ''; ta.blur(); schedule(); return; }
  const fo = t.closest('[data-focus]');
  if (fo) { ev.stopPropagation(); focusEditor(fo.dataset.focus); return; }
  const rv = t.closest('[data-reviewed]');
  if (rv) { ev.stopPropagation(); await api(`/api/sessions/${rv.dataset.reviewed}/reviewed`, { method: 'POST' }).catch(() => {}); return; }
  const br = t.closest('[data-brief]');
  if (br) { br.disabled = true; br.textContent = 'Updating…'; try { await api(`/api/sessions/${br.dataset.brief}/brief`, { method: 'POST' }); } catch (e) { say({ title: 'Summary failed', text: e.message, tone: 'var(--stuck)' }); } openDrawer(br.dataset.brief); return; }
  if (t.closest('[data-stuck]')) { state.showStuck = !state.showStuck; render(); return; }
  if (t.closest('[data-close]')) { closeDrawer(); return; }
  const sx = t.closest('[data-say-x]');
  if (sx) { sx.closest('.say')?.remove(); return; }
  if (t.closest('textarea, input, a, button')) return;
  const href = t.closest('[data-href]');
  if (href) { location.href = href.dataset.href; return; }
  const op = t.closest('[data-open]');
  if (op) location.hash = '#/s/' + op.dataset.open;
});
document.addEventListener('input', (ev) => { const ta = ev.target.closest?.('[data-reply]'); if (ta) state.drafts[ta.dataset.reply] = ta.value; });
document.addEventListener('focusout', () => setTimeout(() => { if (state.pending) render(); }, 150));
document.addEventListener('keydown', (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') { ev.preventDefault(); $('#ask').focus(); $('#ask').select(); }
  if (ev.key === 'Escape') { if (document.activeElement === $('#ask')) closeAsk(); else if (state.open) closeDrawer(); }
});

// ---------------------------------------------------------------- route
function route() {
  const m = location.hash.match(/^#\/s\/([\w-]+)/);
  if (m) { if (state.open !== m[1]) openDrawer(m[1]); } else if (state.open) closeDrawer();
}
window.addEventListener('hashchange', route);

// ---------------------------------------------------------------- ask bar (typed commands now; voice later)
let askSel = 0, askOpts = [];
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function askMatches(q) {
  const verb = /^(open|show|focus|go to|khol|kholo|dikha)\s+/i.exec(q);
  const query = norm(verb ? q.slice(verb[0].length) : q).replace(/\b(wala|vala|one|ka|ki|session)\b/g, '').trim();
  const words = query.split(' ').filter(Boolean);
  const scored = [];
  for (const it of items()) {
    if (it.kind !== 's') continue;
    const { s, b } = it, hay = norm(`${s.projectName} ${s.projectName.replace(/-/g, '')} ${b?.task || ''} ${s.title || ''} ${b?.goal || ''}`);
    const proj = norm(s.projectName);
    let score = 0;
    for (const w of words) { if (proj.startsWith(w) || proj.replace(/ /g, '').startsWith(w)) score += 6; else if (proj.includes(w)) score += 4; else if (hay.includes(w)) score += 1; else score -= 2; }
    if (words.length && score > 0) scored.push({ score: score + (it.col === 'needs' ? 1 : it.col === 'working' ? 0.5 : 0), it, focus: !!verb && /open|focus|khol/i.test(verb[0]) });
  }
  scored.sort((a, b) => b.score - a.score || b.it.t - a.it.t);
  const out = scored.slice(0, 6).map((x) => ({ label: `<b>${esc(x.it.s.projectName)}</b> · ${esc(clip(x.it.b?.task || x.it.s.title, 60))}`, hint: x.focus ? 'open + focus Devin' : x.it.col, run: () => { location.hash = '#/s/' + x.it.s.id; if (x.focus) focusEditor(x.it.s.id); } }));
  if (/need|waiting|me$|mujhe|kya chahiye/i.test(q) || !q.trim()) {
    const n = items().filter((x) => x.col === 'needs');
    out.unshift({ label: `<b>What needs me</b> · ${n.length} ${n.length === 1 ? 'thing' : 'things'}`, hint: 'show', run: () => { document.getElementById('laneNeeds').scrollIntoView({ behavior: 'smooth' }); speakNeeds(); } });
  }
  return out;
}
function drawAsk() {
  const m = $('#askMenu');
  if (!askOpts.length) { m.hidden = true; return; }
  m.hidden = false;
  m.innerHTML = askOpts.map((o, i) => `<button class="ask__opt ${i === askSel ? 'is-on' : ''}" data-ask="${i}">${o.label}<small>${esc(o.hint || '')}</small></button>`).join('');
}
function closeAsk() { $('#askMenu').hidden = true; $('#ask').blur(); }
$('#ask').addEventListener('input', () => { askSel = 0; askOpts = askMatches($('#ask').value); drawAsk(); });
$('#ask').addEventListener('focus', () => { askOpts = askMatches($('#ask').value); drawAsk(); });
$('#ask').addEventListener('blur', () => setTimeout(() => { $('#askMenu').hidden = true; }, 160));
$('#ask').addEventListener('keydown', (ev) => {
  if (ev.key === 'ArrowDown') { askSel = Math.min(askOpts.length - 1, askSel + 1); drawAsk(); ev.preventDefault(); }
  else if (ev.key === 'ArrowUp') { askSel = Math.max(0, askSel - 1); drawAsk(); ev.preventDefault(); }
  else if (ev.key === 'Enter' && askOpts[askSel]) { askOpts[askSel].run(); $('#ask').value = ''; closeAsk(); }
});
$('#askMenu').addEventListener('mousedown', (ev) => { const b = ev.target.closest('[data-ask]'); if (b) { ev.preventDefault(); askOpts[+b.dataset.ask].run(); $('#ask').value = ''; closeAsk(); } });

function speakNeeds() {
  const n = items().filter((x) => x.col === 'needs' && x.kind === 's');
  if (!n.length) { say({ title: 'All clear', text: 'Nothing needs you right now.', tone: 'var(--done)' }); return; }
  for (const it of n.slice(0, 3)) say({ title: it.s.projectName, text: it.s.attention?.text || it.b?.needs_you?.ask || it.b?.headline || 'Waiting for you', sid: it.s.id, tone: 'var(--needs)' });
}

// ---------------------------------------------------------------- Vesper speaks
function say({ title, text, sid, tone = 'var(--violet)', sub = '' }) {
  const box = $('#says');
  const el = document.createElement('div');
  el.className = 'say';
  el.style.setProperty('--c', tone);
  el.innerHTML = `<img src="/static/brand/vesper.svg" alt="" /><div><div class="say__k">${esc(title)}</div><div class="say__t">${esc(clip(text, 220))}</div>${sub ? `<div class="say__s">${esc(sub)}</div>` : ''}${sid ? `<button class="pill say__go" data-open="${sid}">View →</button>` : ''}</div><button class="say__x" data-say-x aria-label="Dismiss">✕</button>`;
  box.appendChild(el);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => el.remove(), sid ? 14000 : 6000);
  glow(tone);
  orb.ping();
}
function glow(tone) {
  const e = $('#edge');
  e.style.setProperty('--tone', tone);
  e.classList.remove('is-on'); void e.offsetWidth; e.classList.add('is-on');
}
function onAttention(msg) {
  const tone = { needs_you: 'var(--needs)', permission: 'var(--needs)', done: 'var(--done)', failed: 'var(--stuck)', mission: 'var(--violet)' }[msg.kind] || 'var(--violet)';
  say({ title: `${msg.project || 'Vesper'} · ${msg.title}`, text: msg.text || '', sub: msg.sessionTitle || '', sid: msg.sessionId, tone });
}

// ---------------------------------------------------------------- the orb (liquid, alive)
const orb = (() => {
  const cv = $('#orb'), g = cv.getContext('2d'), W = cv.width, H = cv.height, R = W * 0.34;
  let t = 0, energy = 0, mood = 'idle';
  const pts = 72;
  const shape = (k) => {
    const amp = (mood === 'alert' ? 0.05 : mood === 'busy' ? 0.035 : 0.022) + energy * 0.08;
    const a = (k / pts) * Math.PI * 2;
    return R * (1 + amp * Math.sin(3 * a + t * 1.3) + amp * 0.7 * Math.sin(5 * a - t * 1.7) + amp * 0.4 * Math.sin(2 * a + t * 0.6));
  };
  function path() {
    g.beginPath();
    for (let k = 0; k <= pts; k++) {
      const a = (k / pts) * Math.PI * 2, r = shape(k), x = W / 2 + r * Math.cos(a), y = H / 2 + r * Math.sin(a);
      k ? g.lineTo(x, y) : g.moveTo(x, y);
    }
    g.closePath();
  }
  function blob(x, y, r, c) { const gr = g.createRadialGradient(x, y, 0, x, y, r); gr.addColorStop(0, c); gr.addColorStop(1, 'rgba(0,0,0,0)'); g.fillStyle = gr; g.fillRect(0, 0, W, H); }
  function frame() {
    t += mood === 'busy' ? 0.022 : 0.014;
    energy *= 0.96;
    g.clearRect(0, 0, W, H);
    // halo
    blob(W / 2, H / 2, R * 1.75, `rgba(155,132,255,${0.18 + energy * 0.3})`);
    blob(W / 2, H / 2, R * 1.3, `rgba(255,143,94,${0.1 + energy * 0.25})`);
    g.save(); path(); g.clip();
    const base = g.createRadialGradient(W * 0.38, H * 0.32, 4, W / 2, H / 2, R * 1.25);
    base.addColorStop(0, '#ffe2c2'); base.addColorStop(0.25, '#ff9a68'); base.addColorStop(0.52, '#d0487a'); base.addColorStop(0.8, '#5a33c9'); base.addColorStop(1, '#1a1240');
    g.fillStyle = base; g.fillRect(0, 0, W, H);
    g.globalCompositeOperation = 'lighter';
    blob(W / 2 + Math.cos(t * 0.7) * R * 0.45, H / 2 + Math.sin(t * 0.9) * R * 0.4 + R * 0.25, R * 0.75, 'rgba(94,224,255,0.55)');
    blob(W / 2 + Math.sin(t * 0.5) * R * 0.5, H / 2 + Math.cos(t * 0.6) * R * 0.3 - R * 0.2, R * 0.6, 'rgba(255,179,107,0.45)');
    blob(W / 2 + Math.cos(t * 1.1 + 2) * R * 0.3, H / 2 + Math.sin(t * 0.8 + 1) * R * 0.5, R * 0.5, 'rgba(255,111,174,0.35)');
    g.globalCompositeOperation = 'source-over';
    g.restore();
    // rim
    path();
    const rim = g.createLinearGradient(0, 0, W, H);
    rim.addColorStop(0, 'rgba(191,246,255,.9)'); rim.addColorStop(0.45, 'rgba(197,178,255,.8)'); rim.addColorStop(0.8, 'rgba(255,156,196,.8)'); rim.addColorStop(1, 'rgba(255,201,138,.9)');
    g.strokeStyle = rim; g.lineWidth = 2.2; g.stroke();
    // glass highlight
    g.beginPath(); g.ellipse(W * 0.4, H * 0.33, R * 0.32, R * 0.12, -0.6, 0, Math.PI * 2);
    g.fillStyle = 'rgba(255,255,255,.28)'; g.fill();
    // the star
    const tw = 0.75 + 0.25 * Math.sin(t * 2.3) + energy * 0.4, sx = W * 0.64, sy = H * 0.3, s = 11 * tw;
    g.save(); g.translate(sx, sy); g.shadowColor = '#fff'; g.shadowBlur = 14 * tw; g.fillStyle = '#fffaf0';
    g.beginPath(); g.moveTo(0, -s); g.quadraticCurveTo(1.5, -1.5, s, 0); g.quadraticCurveTo(1.5, 1.5, 0, s); g.quadraticCurveTo(-1.5, 1.5, -s, 0); g.quadraticCurveTo(-1.5, -1.5, 0, -s); g.fill(); g.restore();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  cv.addEventListener('click', () => { energy = 1; speakNeeds(); });
  return { ping() { energy = 1; }, set mood(m) { mood = m; }, get mood() { return mood; } };
})();

// ---------------------------------------------------------------- live data
async function boot() {
  const d = await api('/api/sessions');
  for (const s of d.items) state.sessions.set(s.id, s);
  for (const m of d.missions || []) state.missions.set(m.id, m);
  render();
  route();
  const es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'sessions') { for (const s of msg.items) state.sessions.set(s.id, s); schedule(); }
    else if (msg.type === 'mission') { if (msg.deleted) state.missions.delete(msg.deleted); else state.missions.set(msg.mission.id, msg.mission); schedule(); }
    else if (msg.type === 'attention') onAttention(msg);
    else if (msg.type === 'progress') $('#live').textContent = msg.done < msg.total ? `reading history ${Math.round((100 * msg.done) / msg.total)}%` : '';
  };
  es.onerror = () => { $('#live').textContent = 'reconnecting…'; };
  es.onopen = () => { $('#live').textContent = ''; };
}
setInterval(schedule, 30_000);
boot().catch((e) => { $('#summary').textContent = 'Could not reach Agent Player: ' + e.message; });
