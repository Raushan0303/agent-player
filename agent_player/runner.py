"""Drives Claude Code headlessly: `claude -p --output-format stream-json`.

Each run is one subprocess. Its stream-json events are reduced to a few UI
events (init/text/tool/tool_result/result/exit) and fanned out on the broker.
The run's own transcript also lands in ~/.claude/projects, so the session
view picks it up through the normal file tail.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from .broker import Broker
from .sessions import clip, kind_of, tool_label

MODES = {"discuss": "plan", "build": "acceptEdits", "auto": "auto"}  # auto: classifier-approved tools, for unattended runs


@dataclass
class Run:
    id: str
    cwd: str
    prompt: str
    mode: str
    session_id: str | None
    forked: bool
    started: float = field(default_factory=lambda: time.time() * 1000)
    proc: asyncio.subprocess.Process | None = None
    status: str = "starting"  # starting|running|done|failed|stopped
    events: list = field(default_factory=list)
    cost: float | None = None
    result_text: str = ""
    result_ok: bool = False
    done: asyncio.Event = field(default_factory=asyncio.Event)
    tag: dict | None = None  # e.g. {"mission": id, "milestone": id}
    resume: str | None = None

    def view(self) -> dict:
        return dict(id=self.id, cwd=self.cwd, prompt=clip(self.prompt, 400), mode=self.mode, sessionId=self.session_id,
                    forked=self.forked, tag=self.tag, started=self.started, status=self.status, cost=self.cost, events=self.events[-200:])


class Runner:
    def __init__(self, broker: Broker, data: Path | None = None):
        self.broker = broker
        self.runs: dict[str, Run] = {}
        self.claude = shutil.which("claude")
        # sessions this app created (new or forked): {sid: {"tag":…, "active": bool}}
        self.ledger = (data / "launched.json") if data else None
        try:
            self.launched: dict[str, dict] = json.loads(self.ledger.read_text()) if self.ledger else {}
        except (OSError, ValueError):
            self.launched = {}
        for v in self.launched.values():
            v["active"] = False  # nothing survives a restart

    def _remember(self, run: "Run", active: bool) -> None:
        if not run.session_id or (run.session_id == run.resume and not run.forked):
            return  # resuming someone else's session doesn't make it ours
        self.launched[run.session_id] = dict(tag=run.tag, active=active, runId=run.id)
        if self.ledger:
            self.ledger.parent.mkdir(exist_ok=True)
            self.ledger.write_text(json.dumps(self.launched))

    async def start(self, *, cwd: str, prompt: str, mode: str, resume: str | None, fork: bool, playbook: str | None, tag: dict | None = None,
                    model: str | None = None) -> Run:
        if not self.claude:
            raise RuntimeError("claude CLI not found on PATH")
        run = Run(id=uuid.uuid4().hex[:10], cwd=cwd, prompt=prompt, mode=mode, session_id=resume, forked=bool(resume and fork), tag=tag, resume=resume)
        self.runs[run.id] = run
        args = [self.claude, "-p", prompt, "--output-format", "stream-json", "--verbose",
                "--permission-mode", MODES.get(mode, "plan")]
        if model:
            args += ["--model", model]
        if resume:
            args += ["--resume", resume]
            if fork:
                args.append("--fork-session")
        elif playbook:
            # recorded with the new session; later resumes reuse the recorded text
            args += ["--append-system-prompt", playbook]
        run.proc = await asyncio.create_subprocess_exec(
            *args, cwd=cwd, stdin=asyncio.subprocess.DEVNULL, env={**os.environ, "AGENT_PLAYER_CHILD": "1"},
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=16 * 1024 * 1024,
        )
        run.status = "running"
        self._emit(run, dict(kind="start"))
        asyncio.create_task(self._pump(run))
        return run

    async def stop(self, run_id: str) -> bool:
        run = self.runs.get(run_id)
        if not run or not run.proc or run.proc.returncode is not None:
            return False
        run.proc.terminate()
        run.status = "stopped"
        return True

    def _emit(self, run: Run, ev: dict) -> None:
        ev["t"] = time.time() * 1000
        run.events.append(ev)
        self.broker.publish(dict(type="run", runId=run.id, sessionId=run.session_id, status=run.status, event=ev))

    async def _pump(self, run: Run) -> None:
        assert run.proc and run.proc.stdout and run.proc.stderr

        async def errs():
            async for line in run.proc.stderr:
                txt = line.decode(errors="replace").strip()
                if txt:
                    self._emit(run, dict(kind="stderr", text=clip(txt, 400)))

        err_task = asyncio.create_task(errs())
        async for line in run.proc.stdout:
            try:
                o = json.loads(line)
            except ValueError:
                continue
            self._reduce(run, o)
        code = await run.proc.wait()
        await err_task
        if run.status == "running":
            run.status = "done" if code == 0 else "failed"
        self._emit(run, dict(kind="exit", code=code))
        self._remember(run, False)
        run.done.set()

    def _reduce(self, run: Run, o: dict) -> None:
        typ = o.get("type")
        if typ == "system" and o.get("subtype") == "init":
            run.session_id = o.get("session_id") or run.session_id
            self._remember(run, True)
            self._emit(run, dict(kind="init", sessionId=run.session_id, model=o.get("model")))
        elif typ == "assistant":
            for c in (o.get("message") or {}).get("content") or []:
                if c.get("type") == "text" and c.get("text", "").strip():
                    self._emit(run, dict(kind="text", text=clip(c["text"], 2000)))
                elif c.get("type") == "tool_use":
                    self._emit(run, dict(kind="tool", tool=c.get("name"), toolKind=kind_of(c.get("name")),
                                         label=clip(tool_label(c.get("name"), c.get("input") or {}), 80), id=c.get("id")))
        elif typ == "user":
            for c in (o.get("message") or {}).get("content") or []:
                if isinstance(c, dict) and c.get("type") == "tool_result":
                    self._emit(run, dict(kind="tool_result", id=c.get("tool_use_id"), ok=not c.get("is_error")))
        elif typ == "result":
            run.cost = o.get("total_cost_usd")
            run.result_text = o.get("result") or ""
            run.result_ok = not o.get("is_error")
            self._emit(run, dict(kind="result", ok=not o.get("is_error"), cost=run.cost,
                                 text=clip(o.get("result"), 2000), turns=o.get("num_turns")))
