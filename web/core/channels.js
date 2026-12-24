// Projects: one channel per project, and one list of what waits on you.
//   #/c            the channel that needs you most (or the latest)
//   #/c/<project>  that project's channel
// Each channel reads like a chat: what you asked in the project, newest last, and what came of it.
// Sessions post nothing while they work; they come back when they finish, fail or need you.
// The needs-you list is ranked by what an answer unblocks (agent_player/channels.py).
// The box under the feed talks to the project itself: its coordinator (agent_player/coordinator.py)
// decides which sessions do the work, and its card shows each job as it runs.

const MARK = { needs: 'mk-needs', working: 'mk-working', review: 'mk-review', failed: 'mk-failed', quiet: 'mk-idle' };
const STATE_WORD = { needs: 'needs you', working: 'working', review: 'done, to review', failed: 'failed', quiet: 'quiet' };
const ASK_WORD = { done: 'Done', working: 'Working', needs_you: 'Waiting on you', failed: 'Failed', stopped: 'Stopped before it finished', unknown: '' };
const ASK_CLASS = { done: 'is-done', working: 'is-working', needs_you: 'is-needs', failed: 'is-failed', stopped: 'is-stopped' };
const JOB_WORD = { waiting: 'Waiting', queued: 'Waits for the session to stop', starting: 'Starting', running: 'Working', done: 'Done', failed: 'Failed', stopped: 'Stopped', skipped: 'Skipped' };
const JOB_MARK = { waiting: 'mk-idle', queued: 'mk-idle', starting: 'mk-working', running: 'mk-working', done: 'mk-review', failed: 'mk-failed', stopped: 'mk-idle', skipped: 'mk-idle' };
const OPEN = new Set(['waiting', 'queued', 'starting', 'running']);
const SEND_SECONDS = 4;

export function createChannels(ctx) {
  const { $, esc, cut, api, post, age, ago, plural, queueSend, cancelSend, pending, go, toast, known, host } = ctx;
  const el = $('#chan');
  const ui = { data: null, name: null, loading: null, timer: 0, focusSid: null, drafts: new Map(), ticking: 0, failed: false, allFresh: false, older: false, ask: null };

  async function load() {
    if (ui.loading) return ui.loading;
    ui.loading = api('/api/channels').then((d) => { ui.data = d; ui.failed = false; return true; })
      .catch(() => { ui.failed = true; return false; })
      .finally(() => { ui.loading = null; });
    return ui.loading;
  }

  /** Show the channel for this project name (null: the one that needs you most, else the latest). */
  async function show(name) {
    // Core redraws its view now and then: the same channel only fetches again, keeping the scroll.
    const again = !el.hidden && ui.data && ui.name === name;
    ui.name = name;
    el.hidden = false;
    if (again) { refreshSoon(300); return; }
    if (!ui.data) { paintShell(); await load(); }
    if (ui.focusSid && !findNeed(ui.focusSid)) ui.focusSid = null; // a project picked from the list, not an answer
    paint(true);
  }
  function hide() { el.hidden = true; }

  /** New data from Agent Player: fetch again, a moment later, at most every 1.5 s. */
  function refreshSoon(ms = 1500) {
    clearTimeout(ui.timer);
    ui.timer = setTimeout(async () => { if (el.hidden) return; if (await load()) paint(false); }, ms);
  }

  const projects = () => ui.data?.projects || [];
  const current = () => {
    const P = projects();
    return (ui.name && P.find((p) => p.name === ui.name)) || P[0] || null;
  };

  function paintShell() {
    el.innerHTML = `<nav class="ch-side" aria-label="Projects"><p class="ch-wait">Reading your projects…</p></nav><main class="ch-main"></main><aside class="ch-right"></aside>`;
  }

  // ---- left: what waits on you, then every project ------------------------------------------------
  function sideHtml(cur) {
    const inbox = ui.data.inbox || [];
    const fresh = inbox.filter((x) => x.fresh), older = inbox.filter((x) => !x.fresh);
    const item = (x, i) => `<li><a href="#/c/${encodeURIComponent(x.project)}" data-focus-sid="${esc(x.sid)}" class="${cur && x.project === cur.name && x.sid === ui.focusSid ? 'is-on' : ''}">
        <span class="ch-in-top"><i class="mk mk-needs"></i><b>${esc(x.project)}</b><em>${esc(age(x.since) || 'now')}</em></span>
        <span class="ch-in-ask">${esc(cut(x.ask, 90))}</span>
        <span class="ch-in-why">${esc(holdWords(x, i))}</span></a></li>`;
    const shown = ui.allFresh ? fresh : fresh.slice(0, 4);
    let needs = fresh.length ? `<ol class="ch-inbox">${shown.map(item).join('')}</ol>` : '<p class="ch-none">Nothing new is waiting on you.</p>';
    if (fresh.length > shown.length) needs += `<button type="button" class="ch-more" data-all-fresh>Show ${fresh.length - shown.length} more</button>`;
    if (older.length) {
      needs += `<button type="button" class="ch-more" data-older aria-expanded="${ui.older ? 'true' : 'false'}">${ui.older ? 'Hide' : 'Show'} ${plural(older.length, 'ask')} waiting longer than 2 days</button>`;
      if (ui.older) needs += `<ol class="ch-inbox is-older">${older.map(item).join('')}</ol>`;
    }
    const list = projects().map((p) => {
      const marks = p.sessions.slice(0, 6).map((s) => `<i class="mk ${MARK[s.state]}"></i>`).join('') + (p.sessions.length > 6 ? `<i class="mk-more">+${p.sessions.length - 6}</i>` : '');
      const on = cur && p.id === cur.id;
      return `<li><a href="#/c/${encodeURIComponent(p.name)}" class="${on ? 'is-on' : ''}"${on ? ' aria-current="page"' : ''}>
        <span class="ch-p-name"><i class="ch-hash">#</i>${esc(p.name)}</span><span class="ch-p-marks">${marks}</span>
        <span class="ch-p-line">${esc(projectWords(p))}</span></a></li>`;
    }).join('');
    return `<h2>Needs you${inbox.length ? ` <b>${inbox.length}</b>` : ''}</h2>
      <p class="ch-note">${fresh.length > 1 ? 'The answer that unblocks the most comes first.' : ''}</p>${needs}
      <h2 class="ch-h-projects">Projects <b>${projects().length}</b></h2><ol class="ch-projects">${list}</ol>`;
  }
  function holdWords(x, i) {
    const parts = [];
    if (x.holds > 1) parts.push(`Holds up ${plural(x.holds, 'session')}`);
    if (x.owedCount > 1) parts.push(`${plural(x.owedCount, 'thing')} wait on you`);
    else if (x.owedCount === 1) parts.push('1 thing waits on you');
    if (!parts.length) parts.push(i === 0 ? 'Waiting on your answer' : x.task);
    return parts.join(' · ');
  }
  function projectWords(p) {
    const c = p.counts, out = [];
    if (c.needs) out.push(`${c.needs} need${c.needs === 1 ? 's' : ''} you`);
    if (c.working) out.push(`${c.working} working`);
    if (c.failed) out.push(`${c.failed} failed`);
    if (c.review) out.push(`${c.review} to review`);
    if (!out.length) out.push(`quiet · ${ago(p.lastAt) || 'now'}`);
    return out.join(' · ');
  }

  // ---- middle: the channel ---------------------------------------------------------------------
  function mainHtml(p) {
    if (!p) return `<div class="ch-empty"><h1>No projects this week</h1><p>A project appears here as soon as a session runs in its folder.</p></div>`;
    const working = p.sessions.filter((s) => s.state === 'working');
    const posts = p.posts.map((x) => postHtml(x)).join('');
    const live = working.length && !(p.agents?.running)
      ? `<p class="ch-live"><i class="mk mk-working"></i>${working.length === 1 ? `“${esc(cut(working[0].task, 60))}” is working` : `${working.length} sessions are working: ${esc(working.map((s) => `“${cut(s.task, 34)}”`).join(', '))}`}. You’ll hear when ${working.length === 1 ? 'it finishes or needs' : 'they finish or need'} you.</p>`
      : '';
    const filesLink = p.id.startsWith('/') ? `<a class="ch-files" href="#/files/${encodeURIComponent(p.name)}" title="The project's folders and files, as a tree">Files</a>` : '';
    return `<header class="ch-head">${filesLink}<h1><i class="ch-hash">#</i>${esc(p.name)}</h1>
        <p>${esc(p.path)} · ${esc(plural(p.sessions.length, 'session'))} this week · ${esc(projectWords(p))}</p></header>
      <div class="ch-feed" id="chFeed">${posts || '<p class="ch-none ch-first">Nothing here yet. Tell the project what you want below; its sessions report here when they finish, fail or need you.</p>'}${live}</div>
      <div class="ch-compose" data-compose>${composeHtml(p)}</div>`;
  }

  // ---- the box that talks to the project ---------------------------------------------------------
  const composeKey = (p) => '@' + p.id;
  /** "2 jobs running, 1 waiting", or '' when the coordinator has nothing open. */
  const jobWords = (a = {}) => [a.running ? `${plural(a.running, 'job')} running` : '', a.queued ? `${a.queued} waiting` : ''].filter(Boolean).join(', ');
  function composeHtml(p) {
    const job = ui.ask && ui.ask.pid === p.id ? ui.ask : null;
    if (job) {
      return `<p class="ch-sending">Sending to #${esc(p.name)} in ${job.left}s: “${esc(cut(job.text, 80))}”</p>
        <p class="ch-acts"><button type="button" data-cancel-ask>Cancel</button></p>`;
    }
    const thinking = p.agents?.thinking;
    return `<form class="ch-form ch-ask-form" data-ask-form="${esc(p.id)}">
        <textarea rows="1" placeholder="Tell #${esc(p.name)} what you want…" data-reply-box="${esc(composeKey(p))}" aria-label="Message to #${esc(p.name)}">${esc(ui.drafts.get(composeKey(p)) || '')}</textarea>
        <button type="submit" class="is-first">Send</button></form>
      <p class="ch-hint">${thinking ? 'The coordinator is reading your last message. ' : ''}The project’s coordinator (Opus) picks which sessions do it. Enter sends after ${SEND_SECONDS} seconds, so you can cancel · Shift+Enter for a new line.</p>`;
  }
  function paintCompose() {
    const box = $('[data-compose]', el), p = current();
    if (!box || !p) return;
    const t = $('textarea', box);
    if (t) ui.drafts.set(t.dataset.replyBox, t.value);
    const had = document.activeElement === t;
    box.innerHTML = composeHtml(p);
    const nt = $('textarea', box);
    if (nt && had) nt.focus();
    grow();
  }
  function queueAsk(p, text) {
    text = String(text || '').trim();
    if (!text || ui.ask) return;
    ui.drafts.delete(composeKey(p));
    const box = $('[data-compose] textarea', el);
    if (box) box.value = ''; // sent words leave the box (Cancel puts them back)
    const job = { pid: p.id, name: p.name, text, left: SEND_SECONDS, timer: 0 };
    ui.ask = job;
    const tick = () => {
      if (ui.ask !== job) return;
      if (job.left <= 0) { ui.ask = null; paintCompose(); $('[data-compose] textarea', el)?.focus(); askNow(job); return; }
      paintCompose();
      job.left -= 1;
      job.timer = setTimeout(tick, 1000);
    };
    tick();
  }
  async function askNow(job) {
    try {
      await post('/api/channels/ask', { project: job.pid, text: job.text });
      refreshSoon(0);
    } catch {
      ui.drafts.set('@' + job.pid, job.text);
      paintCompose();
      toast('I couldn’t reach the project. Your words are still in the box.');
    }
  }
  function cancelAsk() {
    const job = ui.ask;
    if (!job) return;
    clearTimeout(job.timer);
    ui.ask = null;
    ui.drafts.set('@' + job.pid, job.text);
    paintCompose();
    const t = $('[data-compose] textarea', el);
    if (t) t.focus();
    toast('Cancelled. Nothing was sent.');
  }

  function postHtml(x) {
    const when = x.t ? `<time title="${esc(new Date(x.t).toLocaleString())}">${esc(ago(x.t) || 'now')}</time>` : '';
    const task = `<a class="ch-task" href="#/s/${encodeURIComponent(x.sid)}" title="Open this session in the Work view">${esc(cut(x.task, 48))}</a>`;
    if (x.type === 'ask') {
      const word = ASK_WORD[x.status] || '';
      return `<article class="ch-post ch-ask" data-sid="${esc(x.sid)}">
        <p class="ch-meta"><b>You</b>${when}${task}</p>
        <p class="ch-said">${esc(x.text)}</p>
        ${word || x.result ? `<p class="ch-result ${ASK_CLASS[x.status] || ''}"><em>${esc(word)}</em>${x.result ? ` ${esc(x.result)}` : ''}</p>` : ''}
      </article>`;
    }
    if (x.type === 'said') {
      return `<article class="ch-post ch-ask ch-to-project"><p class="ch-meta"><b>You</b>${when}<span class="ch-to">to the project</span></p>
        <p class="ch-said">${esc(x.text)}</p></article>`;
    }
    if (x.type === 'coord') return coordHtml(x, when);
    if (x.type === 'needs') return needsHtml(x, when, task);
    if (x.type === 'failed') {
      return `<article class="ch-post ch-state is-failed" data-sid="${esc(x.sid)}"><p class="ch-meta"><i class="mk mk-failed"></i><b>Failed</b>${when}${task}</p><p class="ch-said">${esc(x.text)}</p>
        <p class="ch-acts"><a href="#/s/${encodeURIComponent(x.sid)}">See where it went wrong</a></p></article>`;
    }
    if (x.type === 'review') {
      return `<article class="ch-post ch-state is-review" data-sid="${esc(x.sid)}"><p class="ch-meta"><i class="mk mk-review"></i><b>Done, review it</b>${when}${task}</p><p class="ch-said">${esc(x.text)}</p>
        ${x.check ? `<p class="ch-check"><em>Check</em> ${esc(x.check)}</p>` : ''}</article>`;
    }
    return '';
  }

  function coordHtml(x, when) {
    const jobs = x.jobs || [];
    const open = jobs.filter((j) => OPEN.has(j.status));
    let body = '';
    if (x.status === 'thinking') body = `<p class="ch-said ch-thinking">Reading the project and its sessions…</p>`;
    else if (x.error) body = `<p class="ch-said ch-err">${esc(x.error)}</p>`;
    if (x.reply) body += `<p class="ch-said">${esc(x.reply)}</p>`;
    if (x.question) body += `<p class="ch-ask-big ch-q">${esc(x.question)}</p><p class="ch-hint">Answer in the box below.</p>`;
    if (jobs.length) body += `<ol class="ch-jobs">${jobs.map((j) => jobHtml(x, j)).join('')}</ol>`;
    const counts = ['running', 'starting', 'queued', 'waiting', 'done', 'failed', 'stopped', 'skipped']
      .map((k) => [k, jobs.filter((j) => j.status === k).length]).filter(([, n]) => n);
    const tally = jobs.length > 1 ? `<span class="ch-hint">${esc(plural(jobs.length, 'job'))}: ${esc(counts.map(([k, n]) => `${n} ${JOB_WORD[k].toLowerCase()}`).join(', '))}</span>` : '';
    const stopAll = open.length > 1 ? `<button type="button" data-stop-msg="${esc(x.id)}">Stop all</button>` : '';
    const foot = tally || stopAll ? `<p class="ch-acts">${tally}${stopAll}</p>` : '';
    const head = x.status === 'thinking' ? '<i class="mk mk-working"></i>' : open.length ? '<i class="mk mk-working"></i>' : '';
    return `<article class="ch-post ch-coord is-${esc(x.status || '')}" data-msg="${esc(x.id)}">
      <p class="ch-meta">${head}<b>Coordinator</b>${when}${jobs.length ? `<span class="ch-to">${esc(open.length ? `${plural(open.length, 'session')} on it` : `used ${plural(jobs.filter((j) => j.sessionId).length, 'session')}`)}</span>` : ''}</p>
      ${body}${foot}</article>`;
  }

  function jobHtml(x, j) {
    const where = j.kind === 'send'
      ? `in ${j.sessionId ? `<a href="#/s/${encodeURIComponent(j.sessionId)}">“${esc(cut(j.task || 'its session', 40))}”</a>` : `“${esc(cut(j.task || 'its session', 40))}”`}${j.forked ? ' (a copy)' : ''}`
      : j.sessionId ? `in a <a href="#/s/${encodeURIComponent(j.sessionId)}">new session</a>` : 'in a new session';
    const wait = j.status === 'waiting' && j.after.length ? `Waits for job ${j.after.join(' and ')}` : JOB_WORD[j.status] || j.status;
    const res = j.result ? (j.result.length > 280
      ? `<details class="ch-job-res"><summary>${esc(cut(j.result, 240))}</summary><p>${esc(j.result)}</p></details>`
      : `<p class="ch-job-res">${esc(j.result)}</p>`) : '';
    const stop = OPEN.has(j.status) ? `<button type="button" class="ch-job-stop" data-stop-msg="${esc(x.id)}" data-stop-job="${j.n}" title="Stop this job">Stop</button>` : '';
    return `<li class="ch-job is-${esc(j.status)}"><i class="mk ${JOB_MARK[j.status] || 'mk-idle'}"></i>
      <div><p class="ch-job-top"><b>${esc(j.title)}</b> <span>${where}</span>${stop}</p>
      <p class="ch-job-meta"><em>${esc(wait)}</em> · ${esc(j.model)} · ${j.mode === 'build' ? 'may change files' : 'read only'}${j.why ? ` · ${esc(j.why)}` : ''}</p>${res}</div></li>`;
  }

  function needsHtml(x, when, task) {
    const sendable = known(x.sid) && !x.permission;
    const owed = (x.owed || []).length > 1 ? `<ul class="ch-owed">${x.owed.map((o) => `<li>${esc(o)}</li>`).join('')}</ul>` : '';
    const acts = x.permission
      ? `<p class="ch-acts"><span class="ch-hint">Allow or deny it where it runs.</span><button type="button" data-open-run="${esc(x.sid)}">Open where it runs</button></p>`
      : sendable ? replyHtml(x) : `<p class="ch-acts"><a href="#/s/${encodeURIComponent(x.sid)}">Open the session to answer</a></p>`;
    return `<article class="ch-post ch-needs${x.sid === ui.focusSid ? ' is-focus' : ''}" data-sid="${esc(x.sid)}" id="need-${esc(x.sid)}">
      <p class="ch-meta"><i class="mk mk-needs"></i><b>${x.permission ? 'Needs your permission' : 'Needs you'}</b>${when}${task}</p>
      <p class="ch-ask-big">${esc(x.ask)}</p>
      ${x.why ? `<p class="ch-why">${esc(x.why)}</p>` : ''}${owed}${acts}</article>`;
  }

  function replyHtml(x) {
    const job = pending(x.sid);
    if (job) {
      return `<div class="ch-reply" data-reply="${esc(x.sid)}"><p class="ch-sending">Sending “${esc(cut(job.text, 60))}” in ${job.left}s</p>
        <p class="ch-acts"><button type="button" data-cancel-send="${esc(x.sid)}">Cancel</button></p></div>`;
    }
    const opts = (x.options || []).map((o) => `<button type="button" class="ch-opt" data-say="${esc(o)}" data-sid="${esc(x.sid)}" title="Send “${esc(o)}”">${esc(cut(o, 60))}</button>`).join('');
    return `<div class="ch-reply" data-reply="${esc(x.sid)}">${opts ? `<p class="ch-opts">${opts}</p>` : ''}
      <form class="ch-form" data-reply-form="${esc(x.sid)}"><textarea rows="1" placeholder="Answer ${esc(cut(x.task, 40))}…" data-reply-box="${esc(x.sid)}">${esc(ui.drafts.get(x.sid) || '')}</textarea>
      <button type="submit" class="is-first">Send</button></form>
      <p class="ch-hint">Sends after 4 seconds, so you can cancel. ⌘↩ sends.</p></div>`;
  }

  // ---- right: the sessions inside -------------------------------------------------------------
  function rightHtml(p) {
    if (!p) return '';
    const helpers = p.sessions.reduce((n, s) => n + (s.helpers || 0), 0);
    const rows = p.sessions.map((s) => `<li><a href="#/s/${encodeURIComponent(s.id)}" class="is-${s.state}" title="${esc(s.headline || s.task)}">
        <i class="mk ${MARK[s.state]}"></i><span><b>${esc(cut(s.task, 44))}</b><small>${esc(STATE_WORD[s.state])} · ${esc(ago(s.updatedAt) || 'now')} · ${esc(host(s.host))}</small></span></a></li>`).join('');
    const working = p.counts.working, a = p.agents || {};
    const coord = jobWords(a) ? ` The coordinator has ${jobWords(a)}.` : '';
    return `<h2>Sessions <b>${p.sessions.length}</b></h2>
      <p class="ch-note">${working ? `${plural(working, 'session')} working${helpers ? `, with ${plural(helpers, 'helper agent')}` : ''}.` : 'None working right now.'}${coord} Open one to see what it did.</p>
      <ol class="ch-sessions">${rows}</ol>`;
  }

  // ---- painting ---------------------------------------------------------------------------------
  function paint(fresh) {
    if (el.hidden) return;
    if (!ui.data) {
      el.innerHTML = `<div class="ch-empty"><h1>Projects</h1><p>${ui.failed ? 'Agent Player didn’t answer with the projects. It may still be starting, or need a restart to pick up this page.' : 'Reading your projects…'}</p></div>`;
      return;
    }
    const p = current();
    // Keep what is being typed, and where the feed was scrolled, across a redraw.
    const box = document.activeElement?.matches?.('[data-reply-box]') ? document.activeElement : null;
    const typing = box ? { sid: box.dataset.replyBox, start: box.selectionStart, end: box.selectionEnd } : null;
    el.querySelectorAll('[data-reply-box]').forEach((t) => ui.drafts.set(t.dataset.replyBox, t.value));
    const feed = $('#chFeed', el);
    const sameChannel = !fresh && el.dataset.channel === (p?.id || '');
    const atEnd = !feed || feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
    const scroll = feed ? feed.scrollTop : 0;
    if (!el.querySelector('.ch-side')) paintShell();
    $('.ch-side', el).innerHTML = sideHtml(p);
    $('.ch-main', el).innerHTML = mainHtml(p);
    $('.ch-right', el).innerHTML = rightHtml(p);
    el.dataset.channel = p?.id || '';
    const nf = $('#chFeed', el);
    if (nf) {
      const target = ui.focusSid && fresh ? $(`#need-${CSS.escape(ui.focusSid)}`, el) : null;
      if (target) target.scrollIntoView({ block: 'center' });
      else if (sameChannel && !atEnd) nf.scrollTop = scroll;
      else nf.scrollTop = nf.scrollHeight;
    }
    if (typing) {
      const t = $(`[data-reply-box="${CSS.escape(typing.sid)}"]`, el);
      if (t) { t.focus(); t.setSelectionRange(typing.start, typing.end); }
    }
    grow();
  }
  function paintSide() { const side = $('.ch-side', el); if (side && ui.data) side.innerHTML = sideHtml(current()); }
  function grow() { el.querySelectorAll('[data-reply-box]').forEach((t) => { t.style.height = 'auto'; t.style.height = Math.min(160, t.scrollHeight) + 'px'; }); }

  /** A send counts down 4 s: repaint its card each second, nothing else. */
  function tickSends() {
    if (ui.ticking) return;
    ui.ticking = setInterval(() => {
      let any = false;
      el.querySelectorAll('[data-reply]').forEach((r) => {
        const sid = r.dataset.reply, job = pending(sid);
        const showing = !!r.querySelector('.ch-sending');
        if (job) any = true;
        if (job || showing) {
          const x = findNeed(sid);
          if (x) r.outerHTML = replyHtml(x);
        }
      });
      if (!any) { clearInterval(ui.ticking); ui.ticking = 0; grow(); }
    }, 250);
  }
  const findNeed = (sid) => current()?.posts.find((x) => x.type === 'needs' && x.sid === sid) || null;

  function sendFrom(sid, text) {
    text = String(text || '').trim();
    if (!text) return;
    if (!known(sid)) { toast('That session is older than a week: open it to answer.'); return; }
    ui.drafts.delete(sid);
    queueSend(sid, text);
    tickSends();
  }

  el.addEventListener('click', (e) => {
    const b = e.target.closest('button, a[data-focus-sid]');
    if (!b) return;
    if (b.dataset.focusSid) {
      ui.focusSid = b.dataset.focusSid; // the link moves to its channel, which scrolls to this answer
      if (location.hash === b.getAttribute('href')) { e.preventDefault(); paint(true); }
      return;
    }
    if (b.hasAttribute('data-all-fresh')) { ui.allFresh = true; paintSide(); return; }
    if (b.hasAttribute('data-cancel-ask')) { cancelAsk(); return; }
    if (b.dataset.stopMsg) {
      const p = current();
      if (!p) return;
      b.disabled = true;
      post('/api/channels/stop', { project: p.id, msg: b.dataset.stopMsg, job: b.dataset.stopJob ? Number(b.dataset.stopJob) : null })
        .then((r) => { toast(r?.stopped ? (r.stopped === 1 ? 'Stopped.' : `Stopped ${r.stopped} jobs.`) : 'Nothing left to stop.'); refreshSoon(0); })
        .catch(() => { b.disabled = false; toast('I couldn’t stop it.'); });
      return;
    }
    if (b.hasAttribute('data-older')) { ui.older = !ui.older; paintSide(); return; }
    if (b.dataset.say != null && b.dataset.sid) sendFrom(b.dataset.sid, b.dataset.say);
    else if (b.dataset.cancelSend) {
      const job = pending(b.dataset.cancelSend);
      if (job) ui.drafts.set(b.dataset.cancelSend, job.text); // cancelled words go back in the box
      cancelSend(b.dataset.cancelSend);
      tickSends();
    }
    else if (b.dataset.openRun) go('#/s/' + encodeURIComponent(b.dataset.openRun));
  });
  el.addEventListener('submit', (e) => {
    const af = e.target.closest('[data-ask-form]');
    if (af) {
      e.preventDefault();
      const p = current();
      if (p && p.id === af.dataset.askForm) queueAsk(p, af.querySelector('textarea')?.value || '');
      return;
    }
    const f = e.target.closest('[data-reply-form]');
    if (!f) return;
    e.preventDefault();
    const sid = f.dataset.replyForm;
    sendFrom(sid, f.querySelector('textarea')?.value || '');
  });
  el.addEventListener('keydown', (e) => {
    if (e.target.matches('[data-reply-box]') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.target.form.requestSubmit(); }
    else if (e.target.closest('[data-ask-form]') && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.target.form.requestSubmit(); }
  });
  // Esc cancels a message still counting down, wherever the focus is.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ui.ask && !el.hidden) { e.preventDefault(); e.stopPropagation(); cancelAsk(); }
  }, true);
  el.addEventListener('input', (e) => {
    if (!e.target.matches('[data-reply-box]')) return;
    ui.drafts.set(e.target.dataset.replyBox, e.target.value);
    grow();
  });

  /** For Vesper: what this page shows, in plain words. */
  function here() {
    const p = current(), n = ui.data?.inbox?.length || 0;
    if (!p) return "Vesper Core's Projects page";
    const a = p.agents || {};
    const jobs = jobWords(a) ? `; its coordinator has ${jobWords(a)}` : '';
    return `Vesper Core's Projects page, the #${p.name} channel (${plural(p.sessions.length, 'session')}: ${projectWords(p)}${jobs}); ${n ? `${plural(n, 'answer')} waiting on the user in all, the first for ${ui.data.inbox[0].project}` : 'nothing waiting on the user'}`;
  }

  return { show, hide, refreshSoon, here, current: () => current()?.name || null };
}
