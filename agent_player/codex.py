"""Codex sessions, read the same way as Claude's: from the rollout files Codex writes.

~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl holds one JSON record per line:
session_meta (id, cwd, source), turn_context (model, effort), response_item messages
(user asks, the agent's words), tool calls, and event_msg task_started / task_complete
(which say whether a turn is running). Only the last few days are read, each file from
where it was left, so a scan costs a few stat() calls.

Codex never hooks into Agent Player, so state comes from the file alone: a turn that
started and hasn't completed is working while the file keeps changing, then "quiet".
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import time
from pathlib import Path

from .sessions import base, clip

ROOT = Path(os.environ.get("CODEX_SESSIONS_DIR", Path.home() / ".codex" / "sessions"))
ACTIVE_MS = 72 * 3600_000
QUIET_MS = 10 * 60_000  # a turn that hasn't written for this long is "quiet", not working
DAYS = 4
MAX_LINE = 4_000_000  # pasted screenshots are base64 inside the line; skip giants


def _ms(ts) -> float | None:
    if not ts:
        return None
    try:
        return dt.datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp() * 1000
    except ValueError:
        return None


def _texts(content) -> str:
    if not isinstance(content, list):
        return ""
    return "\n".join(x.get("text", "") for x in content
                     if isinstance(x, dict) and x.get("type") in ("input_text", "output_text") and x.get("text"))


def _asked(content) -> str:
    """The user's own words in a turn, without what Codex adds: environment, skills, AGENTS.md, image tags."""
    if not isinstance(content, list):
        return ""
    keep = []
    for x in content:
        t = (x.get("text") or "").strip() if isinstance(x, dict) and x.get("type") == "input_text" else ""
        if t and not t.startswith("<") and not t.startswith("# AGENTS.md"):
            keep.append(t)
    return "\n".join(keep)


def _tool_label(p: dict) -> str:
    name = p.get("name") or "tool"
    raw = p.get("input") if p.get("type") == "custom_tool_call" else p.get("arguments")
    if isinstance(raw, str):
        try:
            args = json.loads(raw)
        except ValueError:
            args = None
        if isinstance(args, dict):
            cmd = args.get("cmd") or args.get("command")
            if isinstance(cmd, list):
                cmd = " ".join(map(str, cmd))
            if cmd:
                return clip(f"Running {cmd}", 120)
            return clip(f"{name} {json.dumps(args)[:100]}", 120)
        # exec takes a JS program; its first meaningful line says the most
        first = next((ln.strip() for ln in raw.splitlines() if ln.strip() and not ln.strip().startswith("//")), "")
        return clip(f"{name}: {first}", 120)
    return name


class CodexSession:
    def __init__(self, path: Path):
        self.path = path
        self.offset = 0
        self.partial = b""
        self.id = path.stem.split("-", 6)[-1] if path.stem.count("-") >= 6 else path.stem
        self.cwd = ""
        self.source = ""
        self.model = ""
        self.effort = ""
        self.started = 0.0
        self.updated = 0.0
        self.mtime = 0.0
        self.asks: list[dict] = []   # dict(t, text)
        self.says: list[dict] = []   # dict(t, text, final)
        self.tools: list[dict] = []  # dict(t, label)
        self.turn_open = False
        self.turn_t = 0.0
        self.last_final = ""
        self.tokens = 0

    def read(self) -> bool:
        try:
            st = self.path.stat()
        except OSError:
            return False
        if st.st_size == self.offset and st.st_mtime == self.mtime:
            return False
        if st.st_size < self.offset:  # rewritten: start over
            self.__init__(self.path)
        self.mtime = st.st_mtime
        with self.path.open("rb") as f:
            f.seek(self.offset)
            data = self.partial + f.read()
            self.offset = f.tell()
        lines = data.split(b"\n")
        self.partial = lines.pop()
        for line in lines:
            if not line or len(line) > MAX_LINE:
                continue
            try:
                self._apply(json.loads(line))
            except (ValueError, TypeError, AttributeError):
                continue
        self.updated = max(self.updated, st.st_mtime * 1000)
        return True

    def _apply(self, o: dict) -> None:
        t = _ms(o.get("timestamp")) or self.updated
        kind, p = o.get("type"), o.get("payload") or {}
        if kind == "session_meta":
            self.id = p.get("id") or p.get("session_id") or self.id
            self.cwd = p.get("cwd") or self.cwd
            self.source = p.get("source") or p.get("originator") or ""
            self.started = _ms(p.get("timestamp")) or t
        elif kind == "turn_context":
            self.model = p.get("model") or self.model
            self.effort = p.get("effort") or self.effort
            self.cwd = p.get("cwd") or self.cwd
        elif kind == "response_item":
            pt = p.get("type")
            if pt == "message" and p.get("role") == "user":
                text = _asked(p.get("content"))
                if text:
                    self.asks.append(dict(t=t, text=clip(text, 4000)))
            elif pt == "message" and p.get("role") == "assistant":
                text = _texts(p.get("content"))
                if text:
                    self.says.append(dict(t=t, text=clip(text, 6000), final=p.get("phase") != "commentary"))
                    del self.says[:-40]
            elif pt in ("function_call", "custom_tool_call", "local_shell_call"):
                self.tools.append(dict(t=t, label=_tool_label(p)))
                del self.tools[:-60]
        elif kind == "event_msg":
            et = p.get("type")
            if et == "task_started":
                self.turn_open, self.turn_t = True, t
            elif et in ("task_complete", "turn_aborted", "task_aborted"):
                self.turn_open = False
                if p.get("last_agent_message"):
                    self.last_final = clip(p["last_agent_message"], 6000)
            elif et == "token_count":
                info = p.get("info") or {}
                self.tokens = (info.get("total_token_usage") or {}).get("total_tokens") or self.tokens
        if t:
            self.updated = max(self.updated, t)

    def status(self, now: float) -> str:
        if self.turn_open:
            return "working" if now - self.updated < QUIET_MS else "quiet"
        return "done" if self.last_final or self.says else "idle"

    def tile(self, now: float) -> dict:
        status = self.status(now)
        ask = self.asks[-1]["text"] if self.asks else ""
        first = self.asks[0]["text"] if self.asks else ""
        doing = None
        if status == "working":
            recent = [x for x in self.tools if x["t"] >= self.turn_t]
            talk = [x for x in self.says if x["t"] >= self.turn_t and not x["final"]]
            last = max(recent[-1:] + talk[-1:], key=lambda x: x["t"], default=None)
            doing = clip(last.get("label") or last.get("text"), 140) if last else "Thinking"
        said = self.last_final or (self.says[-1]["text"] if self.says else "")
        return dict(
            id=f"codex:{self.id}", sid=self.id, kind="codex", project=base(self.cwd) or "codex", cwd=self.cwd,
            name=clip(re.sub(r"^[#\s]*(task:\s*)?", "", first.splitlines()[0], flags=re.I) if first else "Codex session", 80),
            ask=clip(ask, 400),
            state={"working": "working", "quiet": "quiet", "done": "done", "idle": "idle"}[status],
            doing=doing, said=clip(said, 400), updatedAt=self.updated, startedAt=self.started,
            model=self.model, effort=self.effort, source=self.source, turns=len(self.asks), tokens=self.tokens,
        )

    def digest(self, now: float) -> str:
        out = [f"PROJECT: {base(self.cwd)}  ({self.cwd})",
               f"AGENT: Codex ({self.model or 'unknown model'}{', ' + self.effort if self.effort else ''}), started from {self.source or 'unknown'}",
               f"STATE NOW: {self.status(now)}; last activity {int((now - self.updated) / 60000)} min ago",
               "CONVERSATION (oldest first):"]
        events = sorted([("USER", x["t"], x["text"]) for x in self.asks] +
                        [("AGENT" if x["final"] else "AGENT (progress note)", x["t"], x["text"]) for x in self.says],
                        key=lambda e: e[1])
        n = len(events)
        for k, (who, _, text) in enumerate(events):
            recent = k >= n - 8
            out.append(f"{who}: {clip(text, 2500 if recent else 400)}")
        if self.tools:
            out.append("LAST TOOL CALLS:")
            out += [f"  - {x['label']}" for x in self.tools[-15:]]
        if self.last_final:
            out.append(f"AGENT'S FINAL MESSAGE: {clip(self.last_final, 4000)}")
        return "\n".join(out)[-30_000:]


class CodexStore:
    def __init__(self, root: Path = ROOT):
        self.root = root
        self.sessions: dict[str, CodexSession] = {}
        self.by_path: dict[Path, CodexSession] = {}

    def _files(self, now: float) -> list[Path]:
        out = []
        day = dt.date.fromtimestamp(now / 1000)
        for back in range(DAYS):
            d = day - dt.timedelta(days=back)
            folder = self.root / f"{d.year:04d}" / f"{d.month:02d}" / f"{d.day:02d}"
            try:
                out += [p for p in folder.iterdir() if p.name.startswith("rollout-") and p.suffix == ".jsonl"]
            except OSError:
                continue
        return out

    def scan(self) -> set[str]:
        now = time.time() * 1000
        changed = set()
        for path in self._files(now):
            try:
                if now - path.stat().st_mtime * 1000 > ACTIVE_MS:
                    continue
            except OSError:
                continue
            s = self.by_path.get(path)
            if s is None:
                s = self.by_path[path] = CodexSession(path)
            if s.read():
                self.sessions[s.id] = s
                changed.add(s.id)
        return changed

    def list(self, now: float | None = None) -> list[dict]:
        now = now or time.time() * 1000
        rows = [s.tile(now) for s in self.sessions.values() if s.cwd and now - s.updated < ACTIVE_MS]
        return sorted(rows, key=lambda r: -r["updatedAt"])

    def get(self, sid: str) -> CodexSession | None:
        return self.sessions.get(sid.removeprefix("codex:"))
