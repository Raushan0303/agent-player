// Files: a project's folder as a tree, in the Work tree's look (shapes.js branches).
//   #/files/<project>
// The project is the root, its main folders the branches. Files changed and not committed yet are
// teal squares, files changed in the last three days white ones, the biggest of the rest faint
// squares, and everything else faint dots. The panel on the right is the real folder tree: open a
// folder there or click its branch; a file shows its size, when it changed, a peek (text files) and
// Show in Finder. Read only: nothing here changes a file.

const RECENT_MS = 3 * 864e5;
const PER_AREA = 16;   // squares a branch carries before the rest become dust
const QUIET_PER_AREA = 5;
// Never shown, whatever the extension: files that hold keys or passwords.
const SECRET = /(^|\/)(\.env(\.(?!example$)[^/]*)?|\.npmrc|\.netrc|credentials?[^/]*|secrets?[^/]*|service[-_]?account[^/]*|[^/]*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|ed25519|ecdsa)[^/]*)$/i;
const PEEK_EXT = /\.(md|txt|json|ya?ml|toml|ini|cfg|csv|py|js|mjs|ts|tsx|jsx|swift|kt|java|go|rs|rb|php|css|scss|html|sh|sql|env\.example)$/i;

export function createFiles(ctx) {
  const { $, esc, cut, api, post, toast, plural, ago, S, TINT, splitAreas, show, panel, showNotes, say, setView, go,
    shiftFor, halfFor, unitPx, SCENE, COUNT, lightArea } = ctx;
  const ui = { name: null, project: null, data: null, at: 0, open: new Set(), peek: null, loading: null, failed: null };
  const byPath = new Map();

  async function projectFor(name) {
    const list = await api('/api/channels/list');
    return (list.projects || []).find((p) => p.name === name) || null;
  }

  async function load(force) {
    const p = ui.project;
    if (!p) return null;
    if (!force && ui.data && ui.data.root === p.id && Date.now() - ui.at < 60000) return ui.data;
    ui.loading = api(`/api/files?project=${encodeURIComponent(p.id)}${force ? '&fresh=true' : ''}`);
    try {
      ui.data = await ui.loading;
      ui.at = Date.now();
      ui.failed = null;
      byPath.clear();
      for (const f of ui.data.files) byPath.set(f[0], f);
    } catch (e) {
      ui.failed = String(e?.message || e);
    } finally { ui.loading = null; }
    return ui.data;
  }

  /** Open the Files view of a project, by its name as the Projects page shows it. */
  async function view(name, mode) {
    setView('files', name, null);
    // Core redraws the current view now and then: the same project only draws again from what it has.
    if (ui.name === name && ui.data && ui.project) { draw('quiet'); load(false).then(() => { if (ui.name === name) draw('quiet'); }); return; }
    if (ui.name === name && ui.opening) return; // still reading it: the first call draws when it lands
    if (ui.name !== name) { ui.name = name; ui.project = null; ui.data = null; ui.open = new Set(); ui.peek = null; }
    ui.opening = true;
    try { await open(name, mode); } finally { if (ui.name === name) ui.opening = false; }
  }

  async function open(name, mode) {
    showNotes([{ corner: 'tl', big: `Reading ${name}…`, small: 'Its folders and files appear in a moment.' }], mode);
    panel(shellHtml(), true);
    try { ui.project = ui.project || await projectFor(name); } catch { ui.project = null; }
    if (!ui.project) { notFound(name); return; }
    if (ui.project.id === 'personal' || !ui.project.id.startsWith('/')) {
      showNotes([{ corner: 'tl', big: 'No folder for personal work', small: 'Work run from your home folder has no project folder to show.' }], mode);
      panel(shellHtml('Personal work runs from your home folder, so there is no project folder to show.'), true);
      return;
    }
    await load(false);
    if (ui.name !== name || ui.project?.name !== name || !location.hash.startsWith('#/files/')) return; // moved on meanwhile
    draw(mode);
  }

  function notFound(name) {
    showNotes([{ corner: 'tl', big: 'No such project this week', small: `“${name}” has no session this week, so Agent Player doesn’t know its folder.` }], 'quiet');
    panel(shellHtml(`“${esc(name)}” isn’t one of this week’s projects.`), true);
  }

  // ---- the drawing ---------------------------------------------------------------------------------
  function model(d) {
    const now = Date.now();
    const pending = new Set(d.pending || []);
    const paths = d.files.map((f) => f[0]);
    const recent = new Set(paths.filter((p) => now - (byPath.get(p)?.[3] || 0) < RECENT_MS));
    const lit = new Set([...pending, ...recent]);
    const areas = splitAreas(paths, lit, 9);
    const groups = areas.map((g) => {
      const files = [...g.files];
      const score = (p) => (pending.has(p) ? 3e15 : recent.has(p) ? 2e15 : 0) + (byPath.get(p)?.[3] || 0) / (pending.has(p) || recent.has(p) ? 1 : 1e9) + (byPath.get(p)?.[1] || 0);
      files.sort((a, b) => score(b) - score(a));
      const lively = files.filter((p) => lit.has(p)).slice(0, PER_AREA);
      const quiet = lively.length < PER_AREA ? files.filter((p) => !lit.has(p)).sort((a, b) => (byPath.get(b)?.[1] || 0) - (byPath.get(a)?.[1] || 0))
        .slice(0, Math.min(QUIET_PER_AREA, PER_AREA - lively.length)) : [];
      const items = [...lively, ...quiet].map((p) => {
        const on = pending.has(p) ? 'working' : recent.has(p) ? 'review' : 'idle';
        return { id: 'f:' + p, kind: 'file', path: p, name: p.split('/').pop(), mark: 'square', state: on,
          tint: on === 'working' ? TINT.TEAL : on === 'review' ? TINT.WHITE : TINT.SLATE, dim: on === 'idle' };
      });
      const changed = g.files.filter((p) => lit.has(p)).length;
      const name = g.key === '' ? 'top level' : g.key === '…' ? 'other folders' : g.key;
      return { id: 'a:' + g.key, kind: 'area', key: g.key, name, sub: plural(g.files.length, 'file') + (changed ? ` · ${changed} changed` : ''),
        items, dust: g.files.length - items.length, tint: changed ? TINT.WHITE : TINT.SLATE };
    });
    // Files that share a name (four index.js) are told apart by their folder.
    const seen = new Map();
    for (const g of groups) for (const it of g.items) seen.set(it.name, (seen.get(it.name) || 0) + 1);
    for (const g of groups) for (const it of g.items) if (seen.get(it.name) > 1 && it.path.includes('/')) it.name = it.path.split('/').slice(-2).join('/');
    const notes = [{ corner: 'tl', big: `${plural(paths.length, 'file')} in ${plural(groups.length, 'part')}${d.truncated ? ' (the first 8000)' : ''}`,
      small: `${pending.size ? `Teal squares: ${plural(pending.size, 'file')} changed and not committed yet. ` : ''}${recent.size ? 'White: changed in the last 3 days. ' : ''}Faint squares are the biggest of the rest, dots everything else. Click a part to open it on the right.` }];
    return {
      cap: COUNT, root: { title: d.name, state: pending.size ? 'working' : 'idle', hit: 'files:root' }, groups, callouts: [], notes,
      leaders: [{ target: 'root', el: '#panel .fl-head h2', tint: TINT.WHITE, alpha: 0.42 }],
      shift: shiftFor(true), half: halfFor(true), px: 1 / unitPx(), titleMax: 40, ...SCENE,
      counts: { files: paths.length, parts: groups.length, pending: pending.size, recent: recent.size },
    };
  }

  let last = null;
  function draw(mode) {
    const d = ui.data;
    if (!d) {
      showNotes([{ corner: 'tl', big: 'Couldn’t read the folder', small: ui.failed ? `Agent Player said ${ui.failed}.` : 'Agent Player didn’t answer.' }], mode);
      panel(shellHtml('The folder couldn’t be read just now.'), true);
      return;
    }
    let m;
    try {
      m = model(d);
      last = m;
      panel(panelHtml(d, m), mode !== 'quiet');
      show(S.branches(m), mode);
      showNotes(m.notes, mode);
    } catch (e) {
      console.error('files: drawing failed', e);
      panel(shellHtml('The folder was read, but drawing it failed.'), true);
      return;
    }
    const text = `FILES // ${d.name} // ${plural(m.counts.files, 'FILE')} IN ${plural(m.counts.parts, 'PART')}${m.counts.pending ? ` // ${m.counts.pending} NOT COMMITTED` : ''}`;
    say(text, mode);
  }

  // ---- the panel: the real folder tree -------------------------------------------------------------
  function shellHtml(msg) {
    const name = ui.name || '';
    return `<section class="fl"><div class="fl-head"><p class="pn-kicker">Files</p><h2>#${esc(name)}</h2>
      <p class="fl-sub">${esc(msg || 'Reading the folder…')}</p></div>
      <a class="pn-back" href="#/c/${encodeURIComponent(name)}">← #${esc(name)} channel</a></section>`;
  }

  function tree(d) {
    const root = { dirs: new Map(), files: [], count: 0, changed: 0, at: 0 };
    const pending = new Set(d.pending || []), now = Date.now();
    for (const f of d.files) {
      const parts = f[0].split('/');
      let node = root;
      const hot = pending.has(f[0]) || now - (f[3] || 0) < RECENT_MS;
      node.count++; if (hot) node.changed++; node.at = Math.max(node.at, f[3] || 0);
      for (let i = 0; i < parts.length - 1; i++) {
        if (!node.dirs.has(parts[i])) node.dirs.set(parts[i], { dirs: new Map(), files: [], count: 0, changed: 0, at: 0, path: parts.slice(0, i + 1).join('/') });
        node = node.dirs.get(parts[i]);
        node.count++; if (hot) node.changed++; node.at = Math.max(node.at, f[3] || 0);
      }
      node.files.push(f);
    }
    return root;
  }

  const size = (f) => (f[1] ? plural(f[1], 'line') : f[2] >= 1048576 ? `${(f[2] / 1048576).toFixed(1)} MB` : f[2] >= 1024 ? `${Math.round(f[2] / 1024)} KB` : `${f[2]} bytes`);
  function fileRow(f, pending) {
    const now = Date.now();
    const st = pending.has(f[0]) ? 'is-pending' : now - (f[3] || 0) < RECENT_MS ? 'is-recent' : '';
    const peek = ui.peek?.path === f[0];
    return `<li class="fl-file ${st}${peek ? ' is-open' : ''}"><button type="button" data-file="${esc(f[0])}" title="${esc(f[0])}">
        <i class="fl-dot"></i><span>${esc(f[0].split('/').pop())}</span><em>${esc(size(f))} · ${esc(ago(f[3]) || '')}</em></button>
      ${peek ? peekHtml(f) : ''}</li>`;
  }
  function peekHtml(f) {
    const p = ui.peek;
    const body = p.text == null ? '<p class="fl-wait">Reading…</p>' : p.text === false ? '<p class="fl-wait">Not a text file, or too big to show.</p>'
      : `<pre>${esc(p.text)}</pre>`;
    return `<div class="fl-peek"><p class="fl-path">${esc(f[0])}</p>
      <p class="fl-meta">${esc(size(f))} · ${esc(f[2] >= 1024 ? Math.round(f[2] / 1024) + ' KB' : f[2] + ' bytes')} · changed ${esc(ago(f[3]) || 'just now')}${(ui.data.pending || []).includes(f[0]) ? ' · not committed yet' : ''}</p>
      ${body}<p class="pn-options"><button type="button" data-reveal="${esc(f[0])}">Show in Finder</button></p></div>`;
  }
  function dirHtml(node, pending, depth) {
    const dirs = [...node.dirs.entries()].sort((a, b) => (b[1].changed > 0) - (a[1].changed > 0) || a[0].localeCompare(b[0]));
    const files = [...node.files].sort((a, b) => (b[3] || 0) - (a[3] || 0));
    const d = dirs.map(([name, n]) => {
      const open = ui.open.has(n.path);
      return `<li class="fl-dir${n.changed ? ' is-changed' : ''}" data-dir="${esc(n.path)}"><button type="button" data-dir-toggle="${esc(n.path)}" aria-expanded="${open}">
          <i class="fl-caret"></i><span>${esc(name)}</span><em>${esc(plural(n.count, 'file'))}${n.changed ? ` · ${n.changed} changed` : ''}</em></button>
        ${open ? `<ul>${dirHtml(n, pending, depth + 1)}</ul>` : ''}</li>`;
    }).join('');
    return d + files.map((f) => fileRow(f, pending)).join('');
  }
  function panelHtml(d, m) {
    const pending = new Set(d.pending || []);
    const root = tree(d);
    const langs = Object.entries(d.langs || {}).slice(0, 3).map(([k, v]) => `${k} ${Math.round((v / Math.max(1, d.lines)) * 100)}%`).join(' · ');
    return `<section class="fl">
      <div class="fl-head"><p class="pn-kicker">Files${d.branch ? ` · ${esc(d.branch)}` : ''}</p><h2>#${esc(d.name)}</h2>
        <p class="fl-sub">${esc(d.path)}</p>
        <p class="fl-sub">${esc(plural(m.counts.files, 'file'))}${m.counts.pending ? ` · <b class="fl-t">${m.counts.pending} not committed</b>` : ''}${m.counts.recent ? ` · ${m.counts.recent} changed in 3 days` : ''}${langs ? ` · ${esc(langs)}` : ''}</p>
        <p class="pn-options"><button type="button" data-reveal="">Open the folder in Finder</button><button type="button" data-files-again>Read again</button></p></div>
      <ul class="fl-tree">${dirHtml(root, pending, 0)}</ul>
      <a class="pn-back" href="#/c/${encodeURIComponent(d.name)}">← #${esc(d.name)} channel</a></section>`;
  }
  function repaint() {
    if (!ui.data || !last) return;
    const el = $('#panel'), scroll = el.scrollTop;
    panel(panelHtml(ui.data, last), false);
    el.scrollTop = scroll;
  }

  async function peek(path) {
    if (ui.peek?.path === path) { ui.peek = null; repaint(); return; }
    const f = byPath.get(path);
    ui.peek = { path, text: null };
    // Its folder opens with it, so the file shows where it lives.
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) ui.open.add(parts.slice(0, i).join('/'));
    repaint();
    $(`#panel [data-file="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'nearest' });
    if (!f || SECRET.test(path) || !PEEK_EXT.test(path) || f[2] > 400_000) { ui.peek.text = false; repaint(); return; }
    try {
      const r = await api(`/api/repo/file?cwd=${encodeURIComponent(ui.project.id)}&path=${encodeURIComponent(path)}&line=1&around=40`);
      if (ui.peek?.path !== path) return;
      ui.peek.text = (r.lines || []).map((l) => (typeof l === 'string' ? l : l.text ?? l[1] ?? '')).join('\n') || '(empty)';
    } catch { if (ui.peek?.path === path) ui.peek.text = false; }
    repaint();
  }

  $('#panel').addEventListener('click', async (e) => {
    if (document.body.dataset.view !== 'files') return;
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.dirToggle != null) {
      const p = b.dataset.dirToggle;
      if (ui.open.has(p)) ui.open.delete(p); else ui.open.add(p);
      repaint();
      const g = last?.groups.find((x) => x.key === p);
      if (g) lightArea(ui.open.has(p) ? g : null);
    } else if (b.dataset.file != null) peek(b.dataset.file);
    else if (b.dataset.reveal != null) {
      try { await post('/api/files/reveal', { project: ui.project.id, path: b.dataset.reveal }); toast('Shown in Finder.'); }
      catch { toast('Finder couldn’t show it.'); }
    } else if (b.hasAttribute('data-files-again')) {
      b.disabled = true;
      await load(true);
      draw('quiet');
      toast('Read the folder again.');
    }
  });

  /** A click on the drawing while the Files view is up. True when it was ours. */
  function pick(h) {
    if (document.body.dataset.view !== 'files') return false;
    if (!h) return false;
    if (h.kind === 'root') { go('#/c/' + encodeURIComponent(ui.name)); return true; }
    if (h.kind === 'area') {
      const key = h.group.key;
      if (key && key !== '…') {
        const parts = key.split('/');
        for (let i = 1; i <= parts.length; i++) ui.open.add(parts.slice(0, i).join('/'));
        repaint();
        $(`#panel [data-dir="${CSS.escape(key)}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
      return false; // Core still lights the branch
    }
    if (h.kind === 'file' && h.item?.path) { peek(h.item.path); return true; }
    return false;
  }

  function here() {
    const m = last;
    if (!ui.name) return "Vesper Core's Files view";
    return `Vesper Core's Files view of the #${ui.name} project${m ? `: ${plural(m.counts.files, 'file')} in ${plural(m.counts.parts, 'part')}, ${m.counts.pending} not committed, ${m.counts.recent} changed in the last 3 days` : ''}${ui.peek ? `; showing ${ui.peek.path}` : ''}`;
  }

  return { view, pick, here, current: () => ui.name };
}
