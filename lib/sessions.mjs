// Reads Claude Code transcripts (~/.claude/projects/<project>/<session>.jsonl)
// incrementally and folds them into a small, UI-shaped model per session.
// Append-only logs => we keep a byte offset per file and only parse new lines.

import fs from 'node:fs';
import path from 'node:path';
import { coach } from './coach.mjs';

// $ per 1M tokens. cacheWrite is the 1h-TTL rate Claude Code uses (2x input).
const PRICES = {
  'fable-5-2': { in: 8, out: 40, read: 0.2, write: 16 },
  'fable-5-1': { in: 10, out: 50, read: 0.25, write: 20 },
  'fable-5': { in: 10, out: 50, read: 0.25, write: 20 },
  'opus-5-5': { in: 4, out: 20, read: 0.2, write: 8 },
  'opus-5': { in: 5, out: 25, read: 0.25, write: 10 },
  opus: { in: 5, out: 25, read: 0.25, write: 10 },
  'sonnet-5-5': { in: 2, out: 10, read: 0.1, write: 4 },
  sonnet: { in: 3, out: 15, read: 0.3, write: 6 },
  'haiku-5-5': { in: 0.1, out: 0.5, read: 0.01, write: 0.2 },
  haiku: { in: 1, out: 5, read: 0.1, write: 2 },
};
export function priceFor(model = '') {
  const m = model.replace(/^claude-/, '').replace(/\[.*\]$/, '');
  for (const k of Object.keys(PRICES)) if (m.startsWith(k)) return PRICES[k];
  for (const k of ['fable', 'opus', 'sonnet', 'haiku']) if (m.includes(k)) return PRICES[k] || PRICES.opus;
  return PRICES['opus-5-5'];
}
export function windowFor(model = '') {
  if (/haiku-4|sonnet-4-5|opus-4-5|3-/.test(model)) return 200_000;
  return 1_000_000;
}

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'NotebookRead', 'ToolSearch']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const AGENT_TOOLS = new Set(['Agent', 'Task', 'Workflow', 'SendMessage']);
export function kindOf(tool) {
  if (READ_TOOLS.has(tool)) return 'read';
  if (EDIT_TOOLS.has(tool)) return 'edit';
  if (tool === 'Bash' || tool === 'Monitor') return 'run';
  if (AGENT_TOOLS.has(tool)) return 'agent';
  return 'other';
}

const clip = (s, n) => (s == null ? '' : String(s).length > n ? String(s).slice(0, n) + '…' : String(s));
const base = (p) => (p ? path.basename(String(p)) : '');
const stripTags = (s) =>
  String(s || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/g, '')
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/g, '')
    .trim();

function toolLabel(name, input = {}) {
  switch (name) {
    case 'Bash': return input.description || clip(input.command, 70);
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit': return base(input.file_path || input.notebook_path);
    case 'Grep': return `/${clip(input.pattern, 40)}/`;
    case 'Glob': return clip(input.pattern, 50);
    case 'WebFetch': return clip(String(input.url || '').replace(/^https?:\/\//, ''), 50);
    case 'WebSearch': return clip(input.query, 50);
    case 'Agent': case 'Task': return input.description || clip(input.prompt, 50);
    case 'Skill': return input.skill;
    default: return name;
  }
}
function toolDetail(name, input = {}) {
  if (name === 'Bash') return clip(input.command, 1200);
  if (name === 'Edit') return clip(`${input.file_path}\n- ${clip(input.old_string, 300)}\n+ ${clip(input.new_string, 300)}`, 1200);
  if (name === 'Write') return clip(`${input.file_path}\n${clip(input.content, 600)}`, 1200);
  if (name === 'Agent' || name === 'Task') return clip(input.prompt, 1200);
  return clip(JSON.stringify(input, null, 1), 1200);
}
function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
  return '';
}

function newSession(id, file, projectDir) {
  return {
    id, file, projectDir,
    cwd: null, title: null, firstPrompt: null, lastPrompt: null,
    branch: null, entrypoint: null, model: null, version: null, permissionMode: null,
    startedAt: null, updatedAt: null,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 },
    cost: 0, costReported: 0, lines: { added: 0, removed: 0 },
    ctx: 0, ctxPeak: 0,
    steps: [], toolCounts: {}, files: {}, errors: 0, interrupts: 0, prompts: 0, compactions: 0,
    bigOutputs: 0, subagents: {}, seenMsg: new Set(), pending: new Map(),
    last: null, // 'prompt' | 'tool' | 'say'
    lastStop: null,
    _offset: 0, _partial: '', _mtime: 0,
  };
}

function addStep(s, step) {
  step.i = s.steps.length;
  s.steps.push(step);
  return step;
}

function applyUsage(s, msg, isSub) {
  const u = msg.usage;
  if (!u || s.seenMsg.has(msg.id)) return;
  s.seenMsg.add(msg.id);
  const t = s.tokens;
  const inp = u.input_tokens || 0, rd = u.cache_read_input_tokens || 0, wr = u.cache_creation_input_tokens || 0, out = u.output_tokens || 0;
  t.input += inp; t.cacheRead += rd; t.cacheWrite += wr; t.output += out;
  t.thinking += u.output_tokens_details?.thinking_tokens || 0;
  const p = priceFor(msg.model);
  s.cost += (inp * p.in + rd * p.read + wr * p.write + out * p.out) / 1e6;
  if (!isSub) {
    s.ctx = inp + rd + wr + out;
    s.ctxPeak = Math.max(s.ctxPeak, s.ctx);
  }
}

function applyRecord(s, o) {
  const ts = o.timestamp ? Date.parse(o.timestamp) : null;
  if (ts) { s.startedAt ??= ts; s.updatedAt = Math.max(s.updatedAt || 0, ts); }
  if (o.cwd) s.cwd = o.cwd;
  if (o.gitBranch) s.branch = o.gitBranch;
  if (o.entrypoint) s.entrypoint = o.entrypoint;
  if (o.version) s.version = o.version;
  if (o.permissionMode) s.permissionMode = o.permissionMode;

  switch (o.type) {
    case 'ai-title': s.title = o.aiTitle; return;
    case 'summary': s.title ??= o.summary; return;
    case 'last-prompt': return;
    case 'cost-state':
      s.costReported = Math.max(s.costReported, o.totalCostUSD || 0);
      s.lines.added = Math.max(s.lines.added, o.totalLinesAdded || 0);
      s.lines.removed = Math.max(s.lines.removed, o.totalLinesRemoved || 0);
      return;
    case 'assistant': {
      if (o.isSidechain) return;
      const m = o.message || {};
      if (m.model && m.model !== '<synthetic>') s.model = m.model;
      applyUsage(s, m, false);
      if (m.stop_reason) s.lastStop = m.stop_reason;
      for (const c of m.content || []) {
        if (c.type === 'tool_use') {
          const tool = c.name;
          s.toolCounts[tool] = (s.toolCounts[tool] || 0) + 1;
          const fp = c.input?.file_path;
          if (fp) {
            const f = (s.files[fp] ||= { r: 0, e: 0 });
            if (tool === 'Read') f.r++; else if (EDIT_TOOLS.has(tool)) f.e++;
          }
          const step = addStep(s, {
            t: ts, kind: kindOf(tool), tool, label: clip(toolLabel(tool, c.input), 80),
            detail: toolDetail(tool, c.input), ok: null, id: c.id, file: fp || null,
          });
          s.pending.set(c.id, step);
          s.last = 'tool';
        } else if (c.type === 'text' && c.text?.trim()) {
          addStep(s, { t: ts, kind: 'say', tool: null, label: clip(c.text.trim().split('\n')[0], 80), detail: clip(c.text, 1500), ok: true });
          s.last = 'say';
        }
      }
      return;
    }
    case 'user': {
      if (o.isSidechain) return;
      const m = o.message || {};
      if (o.isCompactSummary) {
        s.compactions++;
        addStep(s, { t: ts, kind: 'compact', label: 'context compacted', detail: clip(resultText(m.content), 800), ok: true });
        return;
      }
      const content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content || [];
      let promptText = '';
      for (const c of content) {
        if (c.type === 'tool_result') {
          const step = s.pending.get(c.tool_use_id);
          const txt = resultText(c.content);
          if (txt.length > 20000) s.bigOutputs++;
          if (step) {
            step.ok = !c.is_error;
            step.result = clip(txt, 1500);
            step.ms = ts && step.t ? ts - step.t : null;
            if (c.is_error) s.errors++;
            if (/interrupted by user|user (rejected|denied)|doesn't want to proceed/i.test(txt)) { step.ok = false; step.rejected = true; s.interrupts++; }
            s.pending.delete(c.tool_use_id);
          }
        } else if (c.type === 'text') {
          promptText += c.text + '\n';
        }
      }
      if (o.isMeta || o.origin?.kind === 'system') return;
      const clean = stripTags(promptText);
      if (!clean) return;
      if (/^\[Request interrupted/.test(clean)) {
        s.interrupts++;
        addStep(s, { t: ts, kind: 'interrupt', label: 'you interrupted', detail: clean, ok: false });
        s.last = 'say';
        return;
      }
      if (clean.startsWith('<local-command') || clean.startsWith('<command-')) {
        const cmd = (clean.match(/<command-name>(.*?)<\/command-name>/) || [])[1];
        if (cmd) addStep(s, { t: ts, kind: 'prompt', label: cmd, detail: clean, ok: true, command: true });
        return;
      }
      s.prompts++;
      s.firstPrompt ??= clip(clean, 200);
      s.lastPrompt = clip(clean, 200);
      addStep(s, { t: ts, kind: 'prompt', label: clip(clean.split('\n')[0], 80), detail: clip(clean, 2000), ok: true });
      s.last = 'prompt';
      return;
    }
  }
}

function applySubRecord(s, agentId, o) {
  const sub = (s.subagents[agentId] ||= { id: agentId, label: null, tools: 0, errors: 0, tokens: 0, startedAt: null, updatedAt: null });
  const ts = o.timestamp ? Date.parse(o.timestamp) : null;
  if (ts) { sub.startedAt ??= ts; sub.updatedAt = ts; s.updatedAt = Math.max(s.updatedAt || 0, ts); }
  if (o.type === 'assistant') {
    const m = o.message || {};
    const before = s.tokens.cacheRead + s.tokens.cacheWrite + s.tokens.input + s.tokens.output;
    applyUsage(s, m, true);
    sub.tokens += s.tokens.cacheRead + s.tokens.cacheWrite + s.tokens.input + s.tokens.output - before;
    for (const c of m.content || []) if (c.type === 'tool_use') sub.tools++;
  } else if (o.type === 'user') {
    const m = o.message || {};
    if (!sub.label && typeof m.content === 'string') sub.label = clip(stripTags(m.content).split('\n')[0], 60);
    if (!sub.label && Array.isArray(m.content)) {
      const t = m.content.find((c) => c.type === 'text');
      if (t) sub.label = clip(stripTags(t.text).split('\n')[0], 60);
    }
    for (const c of Array.isArray(m.content) ? m.content : []) if (c.type === 'tool_result' && c.is_error) sub.errors++;
  }
}

function readNew(fileState, file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (st.size < fileState._offset) { fileState._offset = 0; fileState._partial = ''; }
  if (st.size === fileState._offset) { fileState._mtime = st.mtimeMs; return []; }
  const fd = fs.openSync(file, 'r');
  const len = st.size - fileState._offset;
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, fileState._offset);
  fs.closeSync(fd);
  fileState._offset = st.size;
  fileState._mtime = st.mtimeMs;
  const text = fileState._partial + buf.toString('utf8');
  const lines = text.split('\n');
  fileState._partial = lines.pop();
  const out = [];
  for (const line of lines) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* torn line */ }
  }
  return out;
}

export class SessionStore {
  constructor(root) {
    this.root = root;
    this.sessions = new Map();
    this.subFiles = new Map(); // file -> {sessionId, agentId, _offset, _partial}
  }

  scan() {
    const changed = new Set();
    let dirs = [];
    try { dirs = fs.readdirSync(this.root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return changed; }
    for (const d of dirs) {
      const pdir = path.join(this.root, d.name);
      let entries = [];
      try { entries = fs.readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.isFile() && e.name.endsWith('.jsonl')) {
          const id = e.name.slice(0, -6);
          if (this.ingest(id, path.join(pdir, e.name), d.name)) changed.add(id);
        } else if (e.isDirectory()) {
          const subdir = path.join(pdir, e.name, 'subagents');
          let subs = [];
          try { subs = fs.readdirSync(subdir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
          for (const f of subs) if (this.ingestSub(e.name, path.join(subdir, f), f.replace(/^agent-|\.jsonl$/g, ''))) changed.add(e.name);
        }
      }
    }
    return changed;
  }

  ingest(id, file, projectDir) {
    let s = this.sessions.get(id);
    if (!s) { s = newSession(id, file, projectDir); this.sessions.set(id, s); }
    const recs = readNew(s, file);
    if (!recs || !recs.length) return false;
    for (const o of recs) applyRecord(s, o);
    return true;
  }

  ingestSub(sessionId, file, agentId) {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    let fsub = this.subFiles.get(file);
    if (!fsub) { fsub = { _offset: 0, _partial: '', _mtime: 0 }; this.subFiles.set(file, fsub); }
    const recs = readNew(fsub, file);
    if (!recs || !recs.length) return false;
    for (const o of recs) applySubRecord(s, agentId, o);
    return true;
  }

  status(s, now = Date.now()) {
    const age = now - Math.max(s.updatedAt || 0, s._mtime || 0);
    if (age < 5 * 60_000 && (s.pending.size > 0 || s.last === 'prompt' || s.last === 'tool')) return age < 90_000 ? 'running' : 'stalled';
    if (age < 20_000) return 'running';
    if (age < 60 * 60_000 && s.last === 'say') return 'waiting';
    return 'idle';
  }

  summary(s, now = Date.now()) {
    const status = this.status(s, now);
    const lastTool = [...s.steps].reverse().find((x) => x.tool);
    const t = s.tokens;
    return {
      id: s.id, cwd: s.cwd, project: s.cwd || s.projectDir, projectName: base(s.cwd) || s.projectDir,
      title: s.title || clip(s.firstPrompt, 60) || 'untitled', branch: s.branch, entrypoint: s.entrypoint,
      model: s.model, status, startedAt: s.startedAt, updatedAt: s.updatedAt,
      tokens: t, total: t.input + t.output + t.cacheRead + t.cacheWrite,
      cost: Math.max(s.cost, s.costReported), ctx: s.ctx, ctxWindow: windowFor(s.model || ''),
      steps: s.steps.length, prompts: s.prompts, errors: s.errors, interrupts: s.interrupts,
      subagents: Object.keys(s.subagents).length, lines: s.lines,
      lastStep: lastTool ? { tool: lastTool.tool, label: lastTool.label, ok: lastTool.ok } : null,
    };
  }

  detail(id, since = 0) {
    const s = this.sessions.get(id);
    if (!s) return null;
    const sum = this.summary(s);
    const files = Object.entries(s.files)
      .map(([p, f]) => ({ path: p, name: base(p), r: f.r, e: f.e }))
      .sort((a, b) => b.r + b.e * 2 - (a.r + a.e * 2))
      .slice(0, 12);
    return {
      ...sum,
      firstPrompt: s.firstPrompt, lastPrompt: s.lastPrompt, permissionMode: s.permissionMode,
      toolCounts: s.toolCounts, files, compactions: s.compactions, ctxPeak: s.ctxPeak,
      subagentList: Object.values(s.subagents),
      stepsFrom: since, stepList: s.steps.slice(since),
      coach: coach(s, sum),
    };
  }

  list() {
    const now = Date.now();
    return [...this.sessions.values()].filter((s) => s.steps.length > 0).map((s) => this.summary(s, now));
  }
}
