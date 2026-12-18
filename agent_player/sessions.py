"""Reads Claude Code transcripts (~/.claude/projects/<project>/<session>.jsonl)
incrementally and folds each into a small, UI-shaped model.

The logs are append-only, so we keep a byte offset per file and only parse
new lines. A torn last line is held back until its newline arrives.
"""

from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass, field
from pathlib import Path

import orjson

from .coach import coach

loads = orjson.loads
SUMMARY_HOOKS: list = []  # callables(summary) -> None, for facts the transcript cannot know

# $ per 1M tokens. `write` is the 1h-TTL cache write rate Claude Code uses (2x input).
PRICES = {
    "fable-5-2": dict(inp=8, out=40, read=0.2, write=16),
    "fable-5-1": dict(inp=10, out=50, read=0.25, write=20),
    "fable-5": dict(inp=10, out=50, read=0.25, write=20),
    "opus-5-5": dict(inp=4, out=20, read=0.2, write=8),
    "opus-5": dict(inp=5, out=25, read=0.25, write=10),
    "opus": dict(inp=5, out=25, read=0.25, write=10),
    "sonnet-5-5": dict(inp=2, out=10, read=0.1, write=4),
    "sonnet": dict(inp=3, out=15, read=0.3, write=6),
    "haiku-5-5": dict(inp=0.1, out=0.5, read=0.01, write=0.2),
    "haiku": dict(inp=1, out=5, read=0.1, write=2),
}


def price_for(model: str | None) -> dict:
    m = re.sub(r"\[.*\]$", "", (model or "").removeprefix("claude-"))
    for k, v in PRICES.items():
        if m.startswith(k):
            return v
    for k in ("fable", "opus", "sonnet", "haiku"):
        if k in m:
            return PRICES.get(k, PRICES["opus"])
    return PRICES["opus-5-5"]


def window_for(model: str | None) -> int:
    return 200_000 if re.search(r"haiku-4|sonnet-4-5|opus-4-5|3-", model or "") else 1_000_000


READ_TOOLS = {"Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "NotebookRead", "ToolSearch"}
EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
AGENT_TOOLS = {"Agent", "Task", "Workflow", "SendMessage"}


def kind_of(tool: str) -> str:
    if tool in READ_TOOLS:
        return "read"
    if tool in EDIT_TOOLS:
        return "edit"
    if tool in ("Bash", "Monitor"):
        return "run"
    if tool in AGENT_TOOLS:
        return "agent"
    return "other"


def clip(s, n: int) -> str:
    if s is None:
        return ""
    s = str(s)
    return s[:n] + "…" if len(s) > n else s


def patch_of(tool: str, inp: dict) -> str | None:
    """Unified diff of what one edit call changed (Edit/MultiEdit exact; Write shows the new content)."""
    import difflib
    def ud(old, new):
        return "\n".join(difflib.unified_diff(str(old or "").splitlines(), str(new or "").splitlines(), "before", "after", lineterm="", n=3))
    if tool == "Edit":
        return clip(ud(inp.get("old_string"), inp.get("new_string")), 30_000)
    if tool == "MultiEdit":
        return clip("\n".join(ud(e.get("old_string"), e.get("new_string")) for e in inp.get("edits") or []), 30_000)
    if tool == "Write":
        return clip("\n".join("+" + l for l in str(inp.get("content") or "").splitlines()), 30_000)
    return None


def base(p) -> str:
    return os.path.basename(str(p)) if p else ""


_TAGS = re.compile(r"<(system-reminder|ide_selection|ide_opened_file|task-notification)>[\s\S]*?</\1>")
AGENT_MSG = re.compile(r'<agent-message from="([\w-]+)">([\s\S]*?)</agent-message>')
TASK_NOTE = re.compile(r"<task-notification>([\s\S]*?)</task-notification>")
_tagval = lambda body, tag: (re.search(rf"<{tag}>([\s\S]*?)</{tag}>", body) or [None, None])[1]


def strip_tags(s: str) -> str:
    return _TAGS.sub("", s or "").strip()


def parse_ts(s) -> float | None:
    if not s:
        return None
    try:
        from datetime import datetime

        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000
    except ValueError:
        return None


def tool_label(name: str, inp: dict) -> str:
    inp = inp or {}
    match name:
        case "Bash":
            return inp.get("description") or clip(inp.get("command"), 70)
        case "Read" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit":
            return base(inp.get("file_path") or inp.get("notebook_path"))
        case "Grep":
            return f"/{clip(inp.get('pattern'), 40)}/"
        case "Glob":
            return clip(inp.get("pattern"), 50)
        case "WebFetch":
            return clip(re.sub(r"^https?://", "", str(inp.get("url", ""))), 50)
        case "WebSearch":
            return clip(inp.get("query"), 50)
        case "Agent" | "Task":
            return inp.get("description") or clip(inp.get("prompt"), 50)
        case "Skill":
            return inp.get("skill") or name
        case "AskUserQuestion":
            qs = inp.get("questions") or []
            q = qs[0].get("question") if qs and isinstance(qs[0], dict) else None
            return clip(q, 120) if q else name
    return name


ABS_PATH = re.compile(r"""(?:^|[\s=:'"(])((?:~|/(?:Users|home|srv|opt/app|workspace|var/www))/[^\s'"`;|&<>(){}$*?]+)""")


def abs_paths(tool: str, inp: dict) -> list[str]:
    """Absolute paths a Bash/Grep/Glob call reaches into (so `cd ../ai-agent && …` counts as touching that repo)."""
    if tool == "Bash":
        text = str(inp.get("command") or "")
    elif tool in ("Grep", "Glob", "LS"):
        text = " " + str(inp.get("path") or "")
    else:
        return []
    out = []
    for m in ABS_PATH.finditer(text):
        p = os.path.expanduser(m.group(1)).rstrip(".,:\\/")
        if not os.path.exists(p) and not os.path.exists(os.path.dirname(p)):
            continue  # prose, not a path
        if p not in out:
            out.append(p)
        if len(out) >= 4:
            break
    return out


# ---------------------------------------------------------------- cross-repo
HOME = str(Path.home())
NOT_A_REPO = tuple(os.path.join(HOME, d) for d in ("Library", "Downloads", "Desktop", "Documents", "Pictures", "Movies", "Music", "Public", "Applications"))
MARKERS = ("package.json", "pyproject.toml", "go.mod", "requirements.txt", "Cargo.toml", "pom.xml", "Gemfile", "composer.json", "CLAUDE.md", "README.md")
KNOWN_CWDS: set[str] = set()  # folders sessions ran in; filled by SessionStore
XR_GEN = [int(time.time())]  # per process, so caches pickled by an earlier run never match  # bumped when KNOWN_CWDS grows, so cached cross-repo views recompute
_root_cache: dict[str, str | None] = {}
_container_cache: dict[str, bool] = {}


def known_cwd(cwd: str | None) -> None:
    if cwd and cwd not in KNOWN_CWDS:
        KNOWN_CWDS.add(cwd)
        _root_cache.clear()
        _container_cache.clear()
        XR_GEN[0] += 1


def _container(d: str) -> bool:
    """A folder of repos (~/personal, ~/stellarframes), not a repo itself."""
    if d not in _container_cache:
        try:
            kids = sum(1 for e in os.scandir(d) if e.is_dir() and (e.path in KNOWN_CWDS or os.path.exists(os.path.join(e.path, ".git"))))
        except OSError:
            kids = 0
        _container_cache[d] = kids >= 2
    return _container_cache[d]


def repo_root(path: str) -> str | None:
    """The project a path belongs to: nearest .git; else the deepest folder a session ran in; else the
    shallowest folder with a README/CLAUDE.md/manifest; else the first folder under home. None for non-project paths."""
    path = path.rstrip("/")
    if not path.startswith(HOME + "/") or path.startswith(NOT_A_REPO) or path[len(HOME) + 1 :].startswith(".") \
            or "/site-packages/" in path or "/node_modules/" in path:
        return None
    d = path if os.path.isdir(path) or not os.path.splitext(path)[1] else os.path.dirname(path)
    if d in _root_cache:
        return _root_cache[d]
    chain, cur = [], d
    while cur.startswith(HOME + "/"):
        chain.append(cur)
        cur = os.path.dirname(cur)
    root = next((c for c in chain if os.path.exists(os.path.join(c, ".git"))), None)
    root = root or next((c for c in chain if c in KNOWN_CWDS and not _container(c)), None)
    if not root:
        top = [c for c in reversed(chain) if not _container(c)]
        root = next((c for c in top if any(os.path.exists(os.path.join(c, m)) for m in MARKERS)), None) or (top[0] if top else None)
    if root and (_container(root) or root == HOME or not os.path.isdir(root)):
        root = None
    _root_cache[d] = root
    return root


def inside(path: str, folder: str | None) -> bool:
    return bool(folder) and (path == folder or path.startswith(folder.rstrip("/") + "/"))


def tool_detail(name: str, inp: dict) -> str:
    inp = inp or {}
    if name == "Bash":
        return clip(inp.get("command"), 1200)
    if name == "Edit":
        return clip(f"{inp.get('file_path')}\n- {clip(inp.get('old_string'), 300)}\n+ {clip(inp.get('new_string'), 300)}", 1200)
    if name == "Write":
        return clip(f"{inp.get('file_path')}\n{clip(inp.get('content'), 600)}", 1200)
    if name in ("Agent", "Task"):
        return clip(inp.get("prompt"), 1200)
    return clip(json.dumps(inp, indent=1), 1200)


def result_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(c.get("text", "") if c.get("type") == "text" else f"[{c.get('type')}]" for c in content)
    return ""


REJECTED = re.compile(r"interrupted by user|user (rejected|denied)|doesn't want to proceed", re.I)


# Record types we never need. They make up ~1 GB of a typical ~/.claude, so we
# drop them on a byte-prefix check instead of paying for a JSON parse.
_SKIP_PREFIX = (b'{"type":"api-request', b'{"type":"file-history', b'{"type":"data-flow', b'{"type":"queue-op', b'{"type":"atis')
CHUNK = 8 * 1024 * 1024  # cap per read so a multi-GB first scan streams instead of loading at once


def _wanted(line: bytes) -> bool:
    if line.startswith(_SKIP_PREFIX):
        return False
    head = line[:300]
    if b'"attachment":{' not in head:
        return True
    return b'"type":"queued_command"' in head or b'"type":"task_status"' in head


@dataclass
class Tail:
    """Byte-offset reader for an append-only JSONL file. Yields (line_offset, record)."""

    path: Path
    offset: int = 0
    partial: bytes = b""
    mtime: float = 0

    def read_new(self):
        """Generator: records stream out as they're parsed, so a multi-GB file never sits in memory."""
        try:
            st = self.path.stat()
        except OSError:
            return
        self.mtime = st.st_mtime * 1000
        if st.st_size < self.offset:  # truncated / rewritten
            self.offset, self.partial = 0, b""
        with open(self.path, "rb") as f:
            while self.offset < st.st_size:
                f.seek(self.offset)
                buf = f.read(min(CHUNK, st.st_size - self.offset))
                pos = self.offset - len(self.partial)  # file offset of the first byte in data
                data = self.partial + buf
                self.offset += len(buf)
                lines = data.split(b"\n")
                self.partial = lines.pop()
                for line in lines:
                    if line and _wanted(line):
                        try:
                            rec = loads(line)
                        except ValueError:
                            rec = None
                        if rec is not None:
                            yield pos, rec
                    pos += len(line) + 1

    def line_at(self, offset: int) -> dict | None:
        try:
            with open(self.path, "rb") as f:
                f.seek(offset)
                return loads(f.readline())
        except (OSError, ValueError):
            return None


@dataclass
class Session:
    id: str
    tail: Tail
    project_dir: str
    cwd: str | None = None
    title: str | None = None
    first_prompt: str | None = None
    last_prompt: str | None = None
    branch: str | None = None
    entrypoint: str | None = None
    model: str | None = None
    permission_mode: str | None = None
    started_at: float | None = None
    updated_at: float = 0
    tokens: dict = field(default_factory=lambda: dict(input=0, output=0, cacheRead=0, cacheWrite=0, thinking=0))
    cost: float = 0
    cost_reported: float = 0
    lines: dict = field(default_factory=lambda: dict(added=0, removed=0))
    ctx: int = 0
    ctx_peak: int = 0
    steps: list = field(default_factory=list)
    tool_counts: dict = field(default_factory=dict)
    files: dict = field(default_factory=dict)
    errors: int = 0
    interrupts: int = 0
    prompts: int = 0
    compactions: int = 0
    big_outputs: int = 0
    subagents: dict = field(default_factory=dict)
    seen_msg: set = field(default_factory=set)
    pending: dict = field(default_factory=dict)
    last: str | None = None  # 'prompt' | 'tool' | 'say'
    # team: a subagent is a Session too (sidechain=True), owned by its parent
    sidechain: bool = False
    agent_id: str | None = None
    parent_id: str | None = None
    meta: dict = field(default_factory=dict)
    meta_mtime: float = 0
    handback: str | None = None
    events: list = field(default_factory=list)  # spawn / message / handback / notify / stop / user / status
    tool_agent: dict = field(default_factory=dict)  # Agent tool_use id -> agentId
    task_status: dict = field(default_factory=dict)

    # ---- folding ---------------------------------------------------------
    def add_step(self, **step) -> dict:
        step["i"] = len(self.steps)
        step["c"] = round(self.cost, 4)
        self.steps.append(step)
        return step

    def apply_usage(self, msg: dict, is_sub: bool) -> int:
        u, mid = msg.get("usage"), msg.get("id")
        if not u or mid in self.seen_msg:  # one API message is logged once per content block
            return 0
        self.seen_msg.add(mid)
        inp = u.get("input_tokens") or 0
        rd = u.get("cache_read_input_tokens") or 0
        wr = u.get("cache_creation_input_tokens") or 0
        out = u.get("output_tokens") or 0
        t = self.tokens
        t["input"] += inp
        t["cacheRead"] += rd
        t["cacheWrite"] += wr
        t["output"] += out
        t["thinking"] += (u.get("output_tokens_details") or {}).get("thinking_tokens") or 0
        p = price_for(msg.get("model"))
        self.cost += (inp * p["inp"] + rd * p["read"] + wr * p["write"] + out * p["out"]) / 1e6
        if not is_sub:
            self.ctx = inp + rd + wr  # what Claude was just shown; output is not in the window until the next turn
            self.ctx_peak = max(self.ctx_peak, self.ctx)
        return inp + rd + wr + out

    def apply(self, o: dict, off: int = 0) -> None:
        ts = parse_ts(o.get("timestamp"))
        if ts:
            self.started_at = self.started_at or ts
            self.updated_at = max(self.updated_at, ts)
        if o.get("cwd") and not self.cwd:  # a session belongs to where it started, not where its shell wandered
            self.cwd = o["cwd"]
        for k, attr in (("gitBranch", "branch"), ("entrypoint", "entrypoint"), ("permissionMode", "permission_mode")):
            if o.get(k):
                setattr(self, attr, o[k])

        typ = o.get("type")
        if typ == "ai-title":
            self.title = o.get("aiTitle")
        elif typ == "summary":
            self.title = self.title or o.get("summary")
        elif typ == "cost-state":
            self.cost_reported = max(self.cost_reported, o.get("totalCostUSD") or 0)
            self.lines["added"] = max(self.lines["added"], o.get("totalLinesAdded") or 0)
            self.lines["removed"] = max(self.lines["removed"], o.get("totalLinesRemoved") or 0)
        elif typ == "assistant" and (self.sidechain or not o.get("isSidechain")):
            self._assistant(o, ts, off)
        elif typ == "user" and (self.sidechain or not o.get("isSidechain")):
            self._user(o, ts, off)
        elif typ == "attachment" and (self.sidechain or not o.get("isSidechain")):
            self._attachment(o.get("attachment") or {}, ts, off)

    def event(self, **e) -> None:
        self.events.append(e)
        if len(self.events) > 2000:
            del self.events[:500]

    def _attachment(self, a: dict, ts, off: int) -> None:
        if a.get("type") == "queued_command":  # you typed while the agent was working
            raw = a.get("prompt")
            txt = raw if isinstance(raw, str) else "\n".join(b.get("text", "") for b in raw or [] if isinstance(b, dict) and b.get("type") == "text")
            txt = strip_tags(txt)
            if txt:
                self.prompts += 1
                self.last_prompt = clip(txt, 200)
                self.add_step(t=ts, kind="prompt", tool=None, label=clip(txt.split("\n")[0], 80), detail=clip(txt, 600), ok=True, src=off, queued=True)
                self.event(t=ts, kind="user", frm="you", to="lead", summary=clip(txt.split("\n")[0], 90), text=clip(txt, 800))
        elif a.get("type") == "task_status":
            tid = a.get("taskId")
            if tid and self.task_status.get(tid) != a.get("status"):
                self.task_status[tid] = a.get("status")
                self.event(t=ts, kind="status", frm=tid, to="lead", summary=f"{a.get('status')}", text=a.get("description") or "")

    def _assistant(self, o: dict, ts, off: int) -> None:
        m = o.get("message") or {}
        if m.get("model") and m["model"] != "<synthetic>":
            self.model = m["model"]
        self.apply_usage(m, False)
        for c in m.get("content") or []:
            if c.get("type") == "tool_use":
                tool, inp = c.get("name"), c.get("input") or {}
                self.tool_counts[tool] = self.tool_counts.get(tool, 0) + 1
                fp = inp.get("file_path") or inp.get("notebook_path")
                if fp:
                    f = self.files.setdefault(fp, {"r": 0, "e": 0})
                    if tool == "Read":
                        f["r"] += 1
                    elif tool in EDIT_TOOLS:
                        f["e"] += 1
                        f["t"] = ts or f.get("t")  # when it was last edited: newest edits come first
                step = self.add_step(
                    t=ts, kind=kind_of(tool), tool=tool, label=clip(tool_label(tool, inp), 80),
                    detail=clip(tool_detail(tool, inp), 240), ok=None, id=c.get("id"), file=fp, src=off,
                    desc=bool(tool == "Bash" and inp.get("description")),  # the agent stated its intent for this call
                )
                if not fp:
                    ps = abs_paths(tool, inp)
                    if ps:
                        step["paths"] = ps
                self.pending[c.get("id")] = step
                self.last = "tool"
                if tool in ("Agent", "Task"):
                    self.event(t=ts, kind="spawn", frm="lead", to=None, ref=c.get("id"), summary=clip(inp.get("description") or "", 90),
                               text=clip(inp.get("prompt"), 800), agentType=inp.get("subagent_type"), background=bool(inp.get("run_in_background")))
                elif tool == "SendMessage":
                    self.event(t=ts, kind="message", frm="lead" if not self.sidechain else self.agent_id, to=str(inp.get("to") or ""),
                               summary=clip(inp.get("summary") or inp.get("message"), 90), text=clip(inp.get("message"), 800))
                elif tool == "TaskStop":
                    self.event(t=ts, kind="stop", frm="lead", to=str(inp.get("task_id") or inp.get("shell_id") or ""), summary="stopped", text="")
                elif tool == "SubagentHandback":
                    self.handback = clip(inp.get("message"), 3000)
            elif c.get("type") == "text" and (c.get("text") or "").strip():
                txt = c["text"].strip()
                self.add_step(t=ts, kind="say", tool=None, label=clip(txt.split("\n")[0], 80), detail=clip(txt, 400), ok=True, src=off)
                self.last = "say"

    def _user(self, o: dict, ts, off: int) -> None:
        m = o.get("message") or {}
        raw = m.get("content")
        if o.get("isCompactSummary"):
            self.compactions += 1
            self.add_step(t=ts, kind="compact", tool=None, label="context compacted", detail=clip(result_text(raw), 800), ok=True)
            return
        content = [{"type": "text", "text": raw}] if isinstance(raw, str) else (raw or [])
        tur = o.get("toolUseResult")
        if isinstance(tur, dict) and tur.get("agentId"):
            for c in content:
                if c.get("type") == "tool_result":
                    self.tool_agent[c.get("tool_use_id")] = tur["agentId"]
        prompt = ""
        for c in content:
            if c.get("type") == "text":
                txt = c.get("text") or ""
                if "<agent-message" in txt:
                    for aid, body in AGENT_MSG.findall(txt):
                        report = body.split("The report follows:", 1)[-1] if "The report follows:" in body else body
                        report = "\n".join(l.strip() for l in report.strip().splitlines())
                        self.event(t=ts, kind="handback" if "hand-back" in body[:200].lower() else "message", frm=aid, to="lead",
                                   summary=clip(report.strip().split("\n")[0], 90), text=clip(report.strip(), 1500))
                if "<task-notification>" in txt:
                    for body in TASK_NOTE.findall(txt):
                        tid, st = _tagval(body, "task-id"), _tagval(body, "status")
                        if tid:
                            self.event(t=ts, kind="notify", frm=tid.strip(), to="lead", summary=(st or "").strip(),
                                       text=clip((_tagval(body, "summary") or "").strip(), 400))
            if c.get("type") == "tool_result":
                step = self.pending.pop(c.get("tool_use_id"), None)
                txt = result_text(c.get("content"))
                if len(txt) > 20_000:
                    self.big_outputs += 1
                if step is not None:
                    err = bool(c.get("is_error"))
                    step["ok"] = not err
                    step["result"] = clip(txt, 240)
                    step["rsrc"] = off
                    step["ms"] = (ts - step["t"]) if ts and step.get("t") else None
                    if err:
                        self.errors += 1
                    if REJECTED.search(txt):
                        step["ok"], step["rejected"] = False, True
                        self.interrupts += 1
            elif c.get("type") == "text":
                prompt += (c.get("text") or "") + "\n"
        if o.get("isMeta") or (o.get("origin") or {}).get("kind") == "system":
            return
        clean = strip_tags(prompt)
        if not clean:
            return
        if clean.startswith("[Request interrupted"):
            self.interrupts += 1
            self.add_step(t=ts, kind="interrupt", tool=None, label="you interrupted", detail=clean, ok=False)
            self.last = "say"
            return
        if clean.startswith(("<local-command", "<command-")):
            cmd = re.search(r"<command-name>(.*?)</command-name>", clean)
            if cmd:
                self.add_step(t=ts, kind="prompt", tool=None, label=cmd.group(1), detail=clean, ok=True, command=True)
            return
        self.prompts += 1
        self.first_prompt = self.first_prompt or clip(clean, 200)
        self.last_prompt = clip(clean, 200)
        self.add_step(t=ts, kind="prompt", tool=None, label=clip(clean.split("\n")[0], 80), detail=clip(clean, 600), ok=True, src=off)
        self.last = "prompt"

    def full_step(self, i: int) -> dict | None:
        """Untrimmed input/output for one step, read back from the transcript."""
        if not 0 <= i < len(self.steps):
            return None
        st = dict(self.steps[i])
        rec = self.tail.line_at(st["src"]) if "src" in st else None
        if rec and st.get("id"):
            for c in (rec.get("message") or {}).get("content") or []:
                if c.get("type") == "tool_use" and c.get("id") == st["id"]:
                    inp = c.get("input") or {}
                    st["detail"] = clip(tool_detail(st["tool"], inp) if st["tool"] in ("Bash", "Edit", "Write", "Agent", "Task") else json.dumps(inp, indent=1), 20_000)
                    if st["tool"] == "Edit":
                        st["diff"] = dict(file=inp.get("file_path"), old=clip(inp.get("old_string"), 8000), new=clip(inp.get("new_string"), 8000))
                    st["patch"] = patch_of(st["tool"], inp)
        elif rec:
            m = (rec.get("message") or {}).get("content")
            txt = m if isinstance(m, str) else "\n".join(c.get("text", "") for c in m or [] if c.get("type") == "text")
            st["detail"] = clip(strip_tags(txt), 20_000)
        res = self.tail.line_at(st["rsrc"]) if "rsrc" in st else None
        if res:
            for c in (res.get("message") or {}).get("content") or []:
                if isinstance(c, dict) and c.get("type") == "tool_result" and c.get("tool_use_id") == st.get("id"):
                    st["result"] = clip(result_text(c.get("content")), 20_000)
        return st

    # ---- views -----------------------------------------------------------
    def status(self, now: float) -> str:
        age = now - max(self.updated_at, self.tail.mtime)
        if age < 5 * 60_000 and (self.pending or self.last in ("prompt", "tool")):
            return "running" if age < 90_000 else "stalled"
        if age < 20_000:
            return "running"
        if age < 60 * 60_000 and self.last == "say":
            return "waiting"
        return "idle"

    def agent_status(self, now: float, stopped: set) -> str:
        if self.meta.get("finished") or self.handback:
            return "done"
        if self.agent_id in stopped:
            return "stopped"
        age = now - max(self.updated_at, self.tail.mtime)
        if age < 120_000 or (self.pending and age < 15 * 60_000):
            return "running"
        return "stopped"

    def current(self) -> dict | None:
        """Where the agent is going right now: its open tool call."""
        st = next((x for x in reversed(self.steps) if x.get("tool") and x.get("ok") is None), None)
        return dict(tool=st["tool"], label=st["label"], kind=st["kind"], file=st.get("file"), t=st.get("t")) if st else None

    def agent_card(self, now: float, stopped: set = frozenset(), lead: bool = False) -> dict:
        last_tool = next((x for x in reversed(self.steps) if x.get("tool")), None)
        fails = failure_stories(self.steps[-400:])
        name = self.meta.get("description") or (self.title if lead else None) or clip((self.first_prompt or "agent").split("\n")[0], 50)
        return dict(
            id="lead" if lead else self.agent_id, name=name, type=self.meta.get("agentType") or ("lead" if lead else "agent"),
            model=self.model or self.meta.get("model"), status=self.status(now) if lead else self.agent_status(now, stopped),
            startedAt=self.started_at, updatedAt=max(self.updated_at, self.tail.mtime),
            narration=next((x["label"] for x in reversed(self.steps) if x["kind"] == "say"), None),
            current=self.current(), lastStep=dict(tool=last_tool["tool"], label=last_tool["label"], ok=last_tool["ok"], kind=last_tool["kind"]) if last_tool else None,
            steps=len(self.steps), tools=sum(self.tool_counts.values()), errors=self.errors,
            stuck=sum(1 for f in fails if not f["recovered"]), cost=round(max(self.cost, self.cost_reported), 4),
            ctx=self.ctx, ctxWindow=window_for(self.model), handback=self.handback,
            background=self.meta.get("requestShape") == "background", depth=self.meta.get("spawnDepth", 0 if lead else 1),
        )

    def team(self, now: float | None = None) -> dict:
        now = now or time.time() * 1000
        by_tool = {sub.meta.get("toolUseId"): aid for aid, sub in self.subagents.items() if sub.meta.get("toolUseId")}
        stopped = {e["to"] for e in self.events if e["kind"] == "stop"}
        events = []
        for e in self.events:
            e = dict(e)
            if e["kind"] == "spawn":
                e["to"] = self.tool_agent.get(e.get("ref")) or by_tool.get(e.get("ref"))
            events.append(e)
        for aid, sub in self.subagents.items():  # a subagent's own messages (e.g. to siblings)
            for e in sub.events:
                if e["kind"] == "message":
                    events.append(dict(e, frm=aid))
        events.sort(key=lambda e: e.get("t") or 0)
        agents = [sub.agent_card(now, stopped) for sub in self.subagents.values()]
        agents.sort(key=lambda a: a.get("startedAt") or 0)
        return dict(lead=self.agent_card(now, lead=True), agents=agents, events=events[-400:])

    def cross_repo(self) -> list[dict]:
        """Every path this session (and its subagents) touched outside its own folder, grouped by repo.
        Cached by step count: summary() is called for every session every few seconds."""
        key = (len(self.steps), sum(len(x.steps) for x in self.subagents.values()), XR_GEN[0])
        if getattr(self, "_xr_key", None) == key:
            return self._xr
        home = self.cwd
        repos: dict[str, dict] = {}
        for who, sess in [("lead", self)] + [(aid, x) for aid, x in self.subagents.items()]:
            for st in sess.steps:
                paths = [st["file"]] if st.get("file") else st.get("paths") or []
                for p in paths:
                    if not isinstance(p, str) or not p.startswith("/") or inside(p, home):
                        continue
                    if home and inside(home, p):
                        continue  # an ancestor of our own folder (`cd ..`, `git -C <root>`) isn't another place
                    root = repo_root(p)
                    if not root:
                        continue
                    r = repos.setdefault(root, dict(root=root, name=base(root), e=0, r=0, x=0, last=0, files={}, runs=[]))
                    kind = "e" if st["tool"] in EDIT_TOOLS else "r" if st["tool"] in ("Read", "Grep", "Glob", "LS") else "x"
                    r[kind] += 1
                    r["last"] = max(r["last"], st.get("t") or 0)
                    op = dict(i=st["i"], agent=who, tool=st["tool"], t=st.get("t"), ok=st.get("ok"), label=st.get("label"))
                    if st.get("file"):
                        f = r["files"].setdefault(p, dict(path=p, rel=os.path.relpath(p, root), e=0, r=0, ops=[]))
                        f["e" if kind == "e" else "r"] += 1
                        f["ops"].append(op)
                    elif len(r["runs"]) < 60:
                        r["runs"].append(op)
        out = sorted(repos.values(), key=lambda r: (-r["e"], -r["last"]))
        for r in out:
            r["sameRepo"] = bool(home and inside(home, r["root"]))
            r["files"] = sorted(r["files"].values(), key=lambda f: (-f["e"], -f["r"], f["rel"]))
        self._xr_key, self._xr = key, out
        return out

    def summary(self, now: float | None = None) -> dict:
        now = now or time.time() * 1000
        last_tool = next((s for s in reversed(self.steps) if s.get("tool")), None)
        t = self.tokens
        team_cost = sum(max(x.cost, x.cost_reported) for x in self.subagents.values())
        out = dict(
            id=self.id, cwd=self.cwd, project=self.cwd or self.project_dir,
            projectName=base(self.cwd) or self.project_dir,
            title=self.title or clip(self.first_prompt, 60) or "untitled",
            branch=self.branch, entrypoint=self.entrypoint, model=self.model,
            status=self.status(now), startedAt=self.started_at, updatedAt=max(self.updated_at, self.tail.mtime),
            tokens=t, total=t["input"] + t["output"] + t["cacheRead"] + t["cacheWrite"],
            cost=max(self.cost, self.cost_reported) + team_cost, ownCost=max(self.cost, self.cost_reported), ctx=self.ctx, ctxWindow=window_for(self.model),
            turnCost=self.ctx * price_for(self.model)["read"] / 1e6,
            steps=len(self.steps), prompts=self.prompts, errors=self.errors, interrupts=self.interrupts,
            subagents=len(self.subagents), lines=self.lines,
            team=dict(n=len(self.subagents), running=sum(1 for x in self.subagents.values() if x.agent_status(now, set()) == "running"),
                      cost=round(team_cost, 4)),
            lastStep=dict(tool=last_tool["tool"], label=last_tool["label"], ok=last_tool["ok"]) if last_tool else None,
            xrepo=[dict(root=r["root"], name=r["name"], e=r["e"], r=r["r"], x=r["x"], files=len(r["files"]), edited=sum(1 for f in r["files"] if f["e"]),
                        last=r["last"], sameRepo=r["sameRepo"]) for r in self.cross_repo()[:6]],
        )
        for hook in SUMMARY_HOOKS:
            hook(out)
        return out

    def detail(self, since: int = 0) -> dict:
        s = self.summary()
        files = sorted(
            (dict(path=p, name=base(p), r=f["r"], e=f["e"]) for p, f in self.files.items()),
            key=lambda x: -(x["r"] + x["e"] * 2),
        )[:12]
        return {
            **s,
            "firstPrompt": self.first_prompt, "lastPrompt": self.last_prompt, "permissionMode": self.permission_mode,
            "toolCounts": self.tool_counts, "files": files, "compactions": self.compactions, "ctxPeak": self.ctx_peak,
            "subagentList": [x.agent_card(time.time() * 1000) for x in self.subagents.values()],
            "stepsFrom": since, "stepList": self.steps[since:],
            "moves": moves(self.steps), "failures": failure_stories(self.steps),
            "narration": next((st["label"] for st in reversed(self.steps) if st["kind"] == "say"), None),
            "coach": coach(self, s),
        }


def moves(steps: list[dict]) -> list[dict]:
    """Group raw steps into moves: one narrated intent + the tool calls that follow it.
    This is the unit a person reasons about ("checking the ffmpeg path"), not individual greps."""
    out: list[dict] = []
    cur = None
    for st in steps:
        # agents (subagents especially) often work silently for 100+ calls; their Bash descriptions are
        # stated intents, so a long silent stretch splits there instead of becoming one giant move
        long_silent = cur is not None and st.get("tool") and ((cur["tools"] >= 5 and st.get("desc")) or cur["tools"] >= 14)
        starts = st["kind"] in ("prompt", "say", "compact", "interrupt") or cur is None or long_silent
        if starts:
            cur = dict(i=len(out), start=st["i"], end=st["i"], kind=st["kind"] if st["kind"] != "say" else "move",
                       intent=st["label"], tools=0, mix={}, fails=0, running=False, t0=st.get("t"), t1=st.get("t"),
                       c0=st.get("c", 0), c1=st.get("c", 0), command=bool(st.get("command")))
            if st.get("tool"):  # began with a tool, not a sentence
                cur["kind"] = "move"
                cur["auto"] = not st.get("desc")
            out.append(cur)
        cur["end"] = st["i"]
        cur["t1"] = st.get("t") or cur["t1"]
        if st.get("tool"):
            cur["tools"] += 1
            cur["mix"][st["kind"]] = cur["mix"].get(st["kind"], 0) + 1
            if st.get("ok") is False:
                cur["fails"] += 1
            if st.get("ok") is None:
                cur["running"] = True
    for m in out:  # silent stretch with no stated intent: name it by what it touched
        if m.pop("auto", False):
            m["intent"] = _describe(steps[m["start"] : m["end"] + 1]) or m["intent"]
    for a, b in zip(out, out[1:]):
        a["c1"] = b["c0"]
    if out:
        out[-1]["c1"] = steps[-1].get("c", out[-1]["c0"])
    for m in out:
        m["cost"] = round(max(0.0, m.pop("c1") - m.pop("c0")), 4)
        m["main"] = max(m["mix"], key=m["mix"].get) if m["mix"] else ("prompt" if m["kind"] == "prompt" else "say")
    return out


def _describe(chunk: list[dict]) -> str:
    def names(kind):
        seen = []
        for st in chunk:
            if st.get("kind") == kind and st.get("file"):
                n = base(st["file"])
                if n not in seen:
                    seen.append(n)
        return seen
    parts = []
    for kind, verb in (("edit", "edited"), ("read", "read")):
        ns = names(kind)
        if ns:
            parts.append(f"{verb} {', '.join(ns[:2])}" + (f" +{len(ns) - 2}" if len(ns) > 2 else ""))
    runs = [st for st in chunk if st.get("kind") == "run"]
    if runs:
        described = [st["label"] for st in runs if st.get("desc")]
        parts.append(described[0] if described else f"ran {len(runs)} command{'s' if len(runs) > 1 else ''}")
    agents = sum(1 for st in chunk if st.get("kind") == "agent")
    if agents:
        parts.append(f"started {agents} agent{'s' if agents > 1 else ''}")
    return " · ".join(parts)


def _first_lines(txt: str | None, n: int = 3, width: int = 240) -> str:
    lines = [l.strip() for l in (txt or "").splitlines() if l.strip() and not l.strip().startswith(("<", "Exit code 0"))]
    return clip("\n".join(lines[:n]), width)


def failure_stories(steps: list[dict], look: int = 14) -> list[dict]:
    """For every failed step: what it tried, what it got, what it did next, and what the detour cost."""
    out = []
    handled = set()
    for f in steps:
        if f.get("ok") is not False or f["i"] in handled:
            continue
        tries, fix, then = 1, None, None
        for st in steps[f["i"] + 1 : f["i"] + 1 + look]:
            if st["kind"] == "say" and then is None:
                then = st["label"]
            if st.get("tool") == f.get("tool"):
                if st.get("ok") is False:
                    tries += 1
                    handled.add(st["i"])
                elif st.get("ok"):
                    fix = st
                    break
            if st["kind"] == "prompt":
                break
        end = fix or f
        out.append(dict(
            i=f["i"], tool=f.get("tool"), kind=f["kind"], tried=f["label"], cmd=clip(f.get("detail"), 240),
            got=_first_lines(f.get("result")) or ("you rejected it" if f.get("rejected") else "error"),
            then=then, recovered=fix is not None, fixI=fix["i"] if fix else None, fix=fix["label"] if fix else None,
            tries=tries, cost=round(max(0.0, end.get("c", 0) - f.get("c", 0)), 4),
            ms=(end["t"] - f["t"]) if fix and fix.get("t") and f.get("t") else None,
            rejected=bool(f.get("rejected")),
        ))
    return out


CACHE_VERSION = 8


class SessionStore:
    def __init__(self, root: Path):
        self.root = root
        self.sessions: dict[str, Session] = {}
        self.sub_tails: dict[Path, tuple[str, str, Tail]] = {}
        self.ready = False  # first full pass finished

    # ---- discovery & ingest ------------------------------------------------
    def files(self) -> list[tuple[float, Path, str]]:
        """Every transcript, newest first: (mtime, path, kind) with kind 'main' | 'sub'."""
        out = []
        try:
            projects = [d for d in self.root.iterdir() if d.is_dir()]
        except OSError:
            return out
        for pdir in projects:
            try:
                entries = list(pdir.iterdir())
            except OSError:
                continue
            for e in entries:
                try:
                    if e.suffix == ".jsonl":
                        out.append((e.stat().st_mtime, e, "main"))
                    elif e.is_dir() and (e / "subagents").is_dir():
                        for f in (e / "subagents").glob("*.jsonl"):
                            out.append((f.stat().st_mtime, f, "sub"))
                except OSError:
                    continue
        out.sort(key=lambda x: (x[2] == "sub", -x[0]))  # parents before their subagents
        return out

    def ingest(self, path: Path, kind: str) -> str | None:
        """Read what's new in one file. Returns the changed session id, if any."""
        if kind == "main":
            sid = path.stem
            s = self.sessions.get(sid)
            if s is None:
                s = self.sessions[sid] = Session(id=sid, tail=Tail(path), project_dir=path.parent.name)
            if path.stat().st_size == s.tail.offset:
                return None
            n = 0
            for off, o in s.tail.read_new():
                s.apply(o, off)
                n += 1
            known_cwd(s.cwd)
            return sid if n else None
        sid = path.parent.parent.name
        s = self.sessions.get(sid)
        if s is None:
            return None
        aid = path.stem.removeprefix("agent-")
        sub = s.subagents.get(aid)
        if sub is None:
            sub = s.subagents[aid] = Session(id=aid, tail=Tail(path), project_dir=s.project_dir, sidechain=True, agent_id=aid, parent_id=sid)
        changed = False
        meta = path.with_name(path.stem + ".meta.json")
        try:
            mt = meta.stat().st_mtime
            if mt != sub.meta_mtime:
                sub.meta, sub.meta_mtime, changed = json.loads(meta.read_text()), mt, True
        except (OSError, ValueError):
            pass
        if path.stat().st_size != sub.tail.offset:
            for off, o in sub.tail.read_new():
                sub.apply(o, off)
                changed = True
        if changed:
            s.updated_at = max(s.updated_at, sub.updated_at)
        return sid if changed else None

    def scan(self) -> set[str]:
        changed = set()
        for _, path, kind in self.files():
            try:
                sid = self.ingest(path, kind)
            except OSError:
                continue
            if sid:
                changed.add(sid)
        self.ready = True
        return changed

    # ---- persistence: restart = parse only new bytes -------------------------
    def save(self, path: Path) -> None:
        import pickle

        path.parent.mkdir(exist_ok=True)
        tmp = path.with_suffix(".tmp")
        with open(tmp, "wb") as f:
            pickle.dump((CACHE_VERSION, str(self.root), self.sessions, self.sub_tails), f, protocol=pickle.HIGHEST_PROTOCOL)
        tmp.replace(path)

    def load(self, path: Path) -> bool:
        import pickle

        try:
            with open(path, "rb") as f:
                ver, root, sessions, subs = pickle.load(f)
        except Exception:
            return False
        if ver != CACHE_VERSION or root != str(self.root):
            return False
        self.sessions, self.sub_tails = sessions, subs
        for s in sessions.values():
            known_cwd(s.cwd)
        return True

    # ---- views ------------------------------------------------------------
    def list(self) -> list[dict]:
        now = time.time() * 1000
        return [s.summary(now) for s in self.sessions.values() if s.steps]

    def get(self, sid: str) -> Session | None:
        return self.sessions.get(sid)
