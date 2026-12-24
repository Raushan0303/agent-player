"""The project coordinator: you talk to the project, it decides which sessions do the work.

Each message you send to a project's channel goes to one Claude call (Opus, no tools) that sees
the project's sessions (from their briefs) and the channel so far, and answers with a plan:
  - what to tell you, in a sentence or two, or one question if the ask is unclear or risky;
  - a list of jobs. Each job either continues an existing session (the same work stays where it
    started) or starts a new one (different work gets its own session), with the model and the
    mode it needs. Jobs can wait on earlier jobs; they then get those jobs' results.
Agent Player then runs the jobs headless (runner.py) and keeps each job's state in the channel.
A job aimed at a session that is still working waits until that session stops.

When every job of a message has settled, the project tells you once. The sessions it ran don't
also announce themselves as done or failed (briefs.py asks `quiet()`); a session that ends up
needing you still says so, since only you can answer it.

The channel's thread is kept in data/coordinator.json. Runs don't survive a restart: jobs still
open then are marked stopped.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import time
import uuid
from pathlib import Path

from .sessions import clip

MODEL = "claude-opus-5-5"
MODELS = {"opus": "opus", "sonnet": "sonnet", "haiku": "haiku"}  # the latest of each, for the jobs
MAX_JOBS = 10
THINK_TIMEOUT = 180  # s
QUEUE_POLL = 5.0  # s: how often a job aimed at a busy session looks again
THREAD_KEEP = 200  # messages per project
OWN_MS = 6 * 3600_000  # a session the coordinator ran stays "its" own, for notifications, this long
now_ms = lambda: time.time() * 1000

SYSTEM = """You are the coordinator of one software project in Agent Player. The user talks only to you; you never write code yourself. Sessions (Claude Code agents running in the project folder) do the work, and you decide which session does what.

How to route:
- The same work stays in the same session: if the ask continues, fixes or extends what a session did, send it there (kind "send" with its id).
- Different work gets a new session (kind "new"). Split independent parts across several new sessions so they run side by side. If the user asks for a number of sessions, make that many, at most 10.
- A session marked working is busy: you may still send to it; Agent Player waits until it stops.
- When one job needs another's result, list the earlier job's number in "after". Agent Player runs it once those finish and passes their results in.
- Each job's prompt must stand on its own: what the user wants, what other sessions already did that matters (files, results), and what done means. Write it for an engineer who has not seen this conversation. Ask the session to end with a short report: what it did, what is left, and anything it needs from the user.
- mode "discuss" is read-only (questions, plans, reviews, finding things out). mode "build" may change files.
- model "opus" for hard design or debugging, "sonnet" for normal coding, "haiku" for quick lookups.

When not to start work:
- If you can answer from what you see here (what is going on, what is done, what waits), answer and start no jobs.
- If the ask is unclear, or could do damage (delete data, push, deploy, pay, publish, message people), start no jobs and ask one short question.
- Never touch WhatsApp or Telegram, and never read or print secrets or API keys.

"reply" is what the user reads in the channel: 1 to 3 plain sentences in English, no code, saying what you are doing and where (or the answer). "question" is empty unless you need the user to decide something."""

SCHEMA = {
    "type": "object",
    "properties": {
        "reply": {"type": "string"},
        "question": {"type": "string"},
        "jobs": {"type": "array", "maxItems": MAX_JOBS, "items": {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": ["send", "new"]},
                "session": {"type": "string", "description": "for send: the session id shown in brackets"},
                "title": {"type": "string", "description": "at most 8 words, what this job does"},
                "prompt": {"type": "string"},
                "mode": {"type": "string", "enum": ["discuss", "build"]},
                "model": {"type": "string", "enum": ["opus", "sonnet", "haiku"]},
                "after": {"type": "array", "items": {"type": "integer"}, "description": "numbers (1-based) of earlier jobs this one waits for"},
                "why": {"type": "string", "description": "one line: why this session, or why a new one"},
            },
            "required": ["kind", "title", "prompt", "mode", "model", "why"],
        }},
    },
    "required": ["reply", "jobs"],
}

JOB_HEAD = """[From the project coordinator in Agent Player. The user's words to the project: "{said}"]

"""
JOB_TAIL = """

When you finish, end with a short report: what you did, what is left, and anything you need from the user."""


def _ago(t: float | None, now: float) -> str:
    if not t:
        return "unknown"
    m = int((now - t) / 60_000)
    return "just now" if m < 1 else f"{m} min ago" if m < 60 else f"{m // 60} h ago" if m < 2880 else f"{m // 1440} days ago"


class Coordinator:
    def __init__(self, runner, store, briefs, broker, data: Path, notify, project_of, playbook=lambda: None):
        """project_of(pid) -> the project dict from channels.build (name, path, sessions, posts), or None."""
        self.runner, self.store, self.briefs, self.broker = runner, store, briefs, broker
        self.notify, self.project_of, self.playbook = notify, project_of, playbook
        self.path = data / "coordinator.json"
        self.home = data / "coordinator"  # an empty folder to think in: no project files, no CLAUDE.md
        self.claude = shutil.which("claude")
        self.locks: dict[str, asyncio.Lock] = {}
        self.runs: dict[tuple[str, int], object] = {}  # (message id, job n) -> Run
        self.tasks: set[asyncio.Task] = set()
        try:
            self.threads: dict[str, list[dict]] = json.loads(self.path.read_text()).get("threads", {})
        except (OSError, ValueError):
            self.threads = {}
        for msgs in self.threads.values():
            for m in msgs:
                if m.get("who") != "coordinator":
                    continue
                if m.get("status") == "thinking":
                    m.update(status="failed", error="Agent Player restarted while the coordinator was thinking.")
                for j in m.get("jobs") or []:
                    if j.get("status") in ("waiting", "queued", "running", "starting"):
                        j.update(status="stopped", result=j.get("result") or "Agent Player restarted before it finished.")
                self._settle(m, quiet=True)

    # ---- the thread --------------------------------------------------------------------------
    def _save(self) -> None:
        self.path.parent.mkdir(exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"threads": self.threads}))
        tmp.replace(self.path)

    def _changed(self, pid: str) -> None:
        self._save()
        self.broker.publish(dict(type="coordinator", project=pid))

    def thread(self, pid: str) -> list[dict]:
        return self.threads.get(pid, [])

    def owns(self, sid: str, now: float | None = None) -> bool:
        """True for a session one of its jobs ran recently: the project, not the session, tells you."""
        now = now or now_ms()
        for msgs in self.threads.values():
            for m in msgs[-40:]:
                for j in m.get("jobs") or []:
                    if j.get("sessionId") == sid and now - (j.get("startedAt") or 0) < OWN_MS:
                        return True
        return False

    def dispatched(self) -> dict[str, list[float]]:
        """{session id: [times a job was sent to it]}: the channel shows those asks under the job."""
        out: dict[str, list[float]] = {}
        for msgs in self.threads.values():
            for m in msgs:
                for j in m.get("jobs") or []:
                    if j.get("sessionId") and j.get("startedAt"):
                        out.setdefault(j["sessionId"], []).append(j["startedAt"])
        return out

    def _find(self, pid: str, mid: str) -> dict | None:
        return next((m for m in self.thread(pid) if m.get("id") == mid), None)

    # ---- asking ------------------------------------------------------------------------------
    async def ask(self, pid: str, text: str) -> dict:
        project = await asyncio.to_thread(self.project_of, pid)  # builds the channels: off the event loop
        if not project:
            raise LookupError("unknown project")
        t = now_ms()
        you = dict(id=uuid.uuid4().hex[:10], who="you", t=t, text=text)
        me = dict(id=uuid.uuid4().hex[:10], who="coordinator", t=t + 1, replyTo=you["id"], status="thinking",
                  reply="", question="", jobs=[], cost=None, error=None, model=MODEL, project=project["name"])
        msgs = self.threads.setdefault(pid, [])
        msgs += [you, me]
        del msgs[:-THREAD_KEEP]
        self._changed(pid)
        self._spawn(self._think(pid, project, you, me))
        return dict(you=you, coordinator=me)

    def _spawn(self, coro) -> None:
        task = asyncio.create_task(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    def context(self, project: dict, said: str, earlier: list[dict], now: float) -> tuple[str, dict[str, str]]:
        """The prompt the coordinator reads, and the short ids it may use for sessions."""
        ids: dict[str, str] = {}
        lines = [f"Project: {project['name']} ({project['path']})", f"Now: {time.strftime('%Y-%m-%d %H:%M')}", ""]
        rows = project.get("sessions") or []
        lines.append(f"Sessions in this project this week ({len(rows)}, most active first):" if rows else "No sessions in this project this week.")
        for r in rows[:20]:
            short = r["id"][:8]
            ids[short] = r["id"]
            rec = (self.briefs.get(r["id"]) if self.briefs is not None else None) or {}
            b = rec.get("brief") or {}
            lines.append(f"- [{short}] \"{r['task']}\": {r['state']}, last active {_ago(r.get('updatedAt'), now)}")
            if b.get("goal"):
                lines.append(f"    goal: {clip(b['goal'], 240)}")
            if r.get("headline"):
                lines.append(f"    now: {clip(r['headline'], 240)}")
            for a in [a for a in b.get("asks") or [] if a.get("status") not in ("dropped", "superseded")][-3:]:
                lines.append(f"    asked: {clip(a.get('ask'), 160)} -> {a.get('status')}: {clip(a.get('result'), 200)}")
            n = b.get("needs_you") or {}
            if r["state"] == "needs" and n.get("ask"):
                lines.append(f"    waiting on the user: {clip(n['ask'], 200)}")
            for d in [d for d in b.get("dependencies") or [] if d.get("state") in ("waiting", "blocked")][:4]:
                lines.append(f"    waits on {d.get('on')}: {clip(d.get('what'), 140)}")
        talk = [m for m in earlier if m.get("who") in ("you", "coordinator")][-12:]
        if talk:
            lines += ["", "Earlier in this channel:"]
            for m in talk:
                if m["who"] == "you":
                    lines.append(f"user: {clip(m.get('text'), 400)}")
                    continue
                lines.append(f"you (coordinator): {clip(m.get('reply') or m.get('error') or '', 300)}")
                for j in m.get("jobs") or []:
                    where = f"[{(j.get('sessionId') or j.get('session') or '')[:8]}]" if j.get("sessionId") or j.get("session") else "a new session"
                    lines.append(f"    job {j['n']} {j['title']!r} in {where}: {j.get('status')}"
                                 + (f": {clip(j.get('result'), 240)}" if j.get("result") else ""))
        lines += ["", f"The user now says: {said}"]
        return "\n".join(lines), ids

    async def _think(self, pid: str, project: dict, you: dict, me: dict) -> None:
        lock = self.locks.setdefault(pid, asyncio.Lock())
        async with lock:
            now = now_ms()
            earlier = [m for m in self.thread(pid) if m["id"] not in (you["id"], me["id"])]
            prompt, ids = self.context(project, you["text"], earlier, now)
            try:
                plan, cost = await self._call(prompt)
            except Exception as e:  # noqa: BLE001 — whatever went wrong, the channel says so
                me.update(status="failed", error=clip(f"The coordinator didn't answer: {e}", 400))
                self._changed(pid)
                return
            me["cost"] = cost
            me["reply"] = clip(plan.get("reply") or "", 1200)
            me["question"] = clip(plan.get("question") or "", 600)
            me["jobs"] = self._jobs(plan.get("jobs") or [], ids, project)
            me["status"] = "working" if me["jobs"] else "answered"
            self._changed(pid)
        if me["jobs"]:
            self._advance(pid, me, project, you["text"])

    async def _call(self, prompt: str) -> tuple[dict, float | None]:
        if not self.claude:
            raise RuntimeError("the claude CLI is not on PATH")
        self.home.mkdir(parents=True, exist_ok=True)
        args = [self.claude, "-p", prompt, "--model", MODEL, "--output-format", "json", "--json-schema", json.dumps(SCHEMA),
                "--system-prompt", SYSTEM, "--tools", "", "--no-session-persistence"]
        proc = await asyncio.create_subprocess_exec(
            *args, cwd=str(self.home), stdin=asyncio.subprocess.DEVNULL, env={**os.environ, "AGENT_PLAYER_CHILD": "1"},
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=16 * 1024 * 1024)
        try:
            out, err = await asyncio.wait_for(proc.communicate(), THINK_TIMEOUT)
        except asyncio.TimeoutError:
            proc.kill()
            raise RuntimeError(f"no answer in {THINK_TIMEOUT} s")
        o = None
        for line in reversed(out.decode(errors="replace").strip().splitlines()):
            try:
                o = json.loads(line)
                break
            except ValueError:
                continue
        if not isinstance(o, dict):
            raise RuntimeError(clip(err.decode(errors="replace").strip() or f"exit {proc.returncode}", 300))
        if o.get("is_error"):
            raise RuntimeError(clip(o.get("result") or "an error", 300))
        plan = o.get("structured_output")
        if not isinstance(plan, dict):
            from .missions import _extract_json
            plan = _extract_json(o.get("result") or "")
        if not isinstance(plan, dict):
            raise RuntimeError("its answer wasn't a plan")
        return plan, o.get("total_cost_usd")

    def _jobs(self, raw: list, ids: dict[str, str], project: dict) -> list[dict]:
        known = {r["id"]: r for r in project.get("sessions") or []}
        jobs = []
        for i, j in enumerate([j for j in raw if isinstance(j, dict)][:MAX_JOBS], start=1):
            kind = j.get("kind") if j.get("kind") in ("send", "new") else "new"
            sid = None
            if kind == "send":
                short = str(j.get("session") or "").strip("[] ")
                sid = ids.get(short[:8]) or next((x for x in known if short and x.startswith(short)), None)
            job = dict(n=i, kind=kind, session=sid, task=(known.get(sid) or {}).get("task") if sid else None,
                       title=clip(j.get("title") or "Job", 80), prompt=clip(j.get("prompt") or "", 12_000),
                       mode=j.get("mode") if j.get("mode") in ("discuss", "build") else "discuss",
                       model=MODELS.get(j.get("model"), "sonnet"), why=clip(j.get("why") or "", 240),
                       after=sorted({int(a) for a in j.get("after") or [] if isinstance(a, (int, float)) and 1 <= int(a) < i}),
                       status="waiting", runId=None, sessionId=None, result="", cost=None, startedAt=None, endedAt=None)
            if kind == "send" and not sid:
                job.update(status="failed", result="It named a session this project doesn't have.")
            if not job["prompt"].strip():
                job.update(status="failed", result="It gave this job nothing to do.")
            jobs.append(job)
        return jobs

    # ---- running the jobs ---------------------------------------------------------------------
    def _advance(self, pid: str, m: dict, project: dict, said: str) -> None:
        """Start every job whose wait is over; skip the ones whose earlier job didn't finish."""
        by = {j["n"]: j for j in m["jobs"]}
        for j in m["jobs"]:
            if j["status"] != "waiting":
                continue
            before = [by[a] for a in j["after"] if a in by]
            if any(b["status"] in ("failed", "stopped", "skipped") for b in before):
                j.update(status="skipped", result="Not started: a job it waits for didn't finish.", endedAt=now_ms())
                continue
            if all(b["status"] == "done" for b in before):
                j["status"] = "starting"
                self._spawn(self._run(pid, m, j, project, said, before))
        self._settle(m)  # jobs only wait on earlier ones, so one pass in order settles every skip
        self._changed(pid)

    def _busy(self, sid: str) -> bool:
        s = self.store.get(sid) if self.store is not None else None
        if s is None:
            return False
        if any(r.session_id == sid and r.status in ("starting", "running") for r in self.runner.runs.values()):
            return True
        return bool(self.briefs is not None and self.briefs.working(s, now_ms()))

    async def _run(self, pid: str, m: dict, j: dict, project: dict, said: str, before: list[dict]) -> None:
        prompt = JOB_HEAD.format(said=clip(said, 600)) + j["prompt"]
        if before:
            prompt += "\n\nResults from the jobs this one waited for:\n" + "\n".join(
                f"- {b['title']}: {clip(b.get('result'), 1500)}" for b in before)
        prompt += JOB_TAIL
        resume, fork, cwd = None, False, None
        if j["kind"] == "send":
            s = self.store.get(j["session"])
            if s is None or not s.cwd:
                j.update(status="failed", result="That session is gone.", endedAt=now_ms())
                return self._done(pid, m, project, said)
            while self._busy(j["session"]):
                if j["status"] != "queued":
                    j["status"] = "queued"
                    self._changed(pid)
                await asyncio.sleep(QUEUE_POLL)
                if j["status"] == "stopped":
                    return self._done(pid, m, project, said)
            resume, cwd = j["session"], s.cwd
            # A session started outside Agent Player and active this hour is likely still open in its own
            # window: work goes to a copy of it, as Core's own send does. Ours resume in place.
            fork = j["session"] not in self.runner.launched and now_ms() - s.updated_at < 3600_000
        else:
            cwd = project["id"] if project["id"].startswith("/") else os.path.expanduser("~")  # "personal" works from home
        if j["status"] == "stopped":
            return self._done(pid, m, project, said)
        try:
            run = await self.runner.start(cwd=cwd, prompt=prompt, mode=j["mode"], resume=resume, fork=fork,
                                          playbook=None if resume else self.playbook(), model=j["model"],
                                          tag=dict(project=pid, msg=m["id"], job=j["n"]))
        except (RuntimeError, OSError) as e:
            j.update(status="failed", result=clip(f"It couldn't start: {e}", 300), endedAt=now_ms())
            return self._done(pid, m, project, said)
        self.runs[(m["id"], j["n"])] = run
        j.update(status="running", runId=run.id, startedAt=now_ms(), forked=fork, sessionId=None if fork else resume)
        self._changed(pid)
        for _ in range(100):  # the session id arrives with the run's first event
            if run.session_id and (not fork or run.session_id != resume):
                break
            if run.done.is_set():
                break
            await asyncio.sleep(0.1)
        if run.session_id and (not fork or run.session_id != resume):
            j["sessionId"] = run.session_id
            self._changed(pid)
        await run.done.wait()
        self.runs.pop((m["id"], j["n"]), None)
        j["sessionId"] = run.session_id if run.session_id and (not fork or run.session_id != resume) else j["sessionId"]
        j["cost"] = run.cost
        j["endedAt"] = now_ms()
        if j["status"] != "stopped":
            j["status"] = "done" if run.status == "done" and run.result_ok else "stopped" if run.status == "stopped" else "failed"
        j["result"] = clip(run.result_text or ("" if j["status"] == "done" else "It ended without a report."), 2000)
        self._done(pid, m, project, said)

    def _done(self, pid: str, m: dict, project: dict, said: str) -> None:
        if m["status"] == "working":
            self._advance(pid, m, project, said)
        else:
            self._changed(pid)

    def _settle(self, m: dict, quiet: bool = False) -> None:
        jobs = m.get("jobs") or []
        if m.get("status") != "working" or not jobs:
            return
        if any(j["status"] in ("waiting", "queued", "starting", "running") for j in jobs):
            return
        done = sum(1 for j in jobs if j["status"] == "done")
        failed = any(j["status"] == "failed" for j in jobs)
        m["status"] = "done" if done == len(jobs) else "partly" if done else "failed" if failed else "stopped"
        m["endedAt"] = now_ms()
        if quiet or not self.notify:
            return
        name = m.get("project") or ""
        first = next((j for j in jobs if j["status"] == "done" and j.get("result")), None)
        line = f"{done} of {len(jobs)} job{'s' if len(jobs) != 1 else ''} finished."
        if first:
            line += f" {first['title']}: {clip(first['result'].strip().splitlines()[0] if first['result'].strip() else '', 160)}"
        self.notify(m, "Finished" if m["status"] == "done" else "Finished, with problems", line,
                    "done" if m["status"] == "done" else "failed")

    async def stop(self, pid: str, mid: str, n: int | None = None) -> int:
        m = self._find(pid, mid)
        if not m:
            return 0
        count = 0
        for j in m.get("jobs") or []:
            if n is not None and j["n"] != n:
                continue
            if j["status"] in ("waiting", "queued", "starting"):
                j.update(status="stopped", result="You stopped it before it started.", endedAt=now_ms())
                count += 1
            elif j["status"] == "running":
                run = self.runs.get((mid, j["n"]))
                if run is not None and await self.runner.stop(run.id):
                    j["status"] = "stopped"
                    count += 1
        if count:
            for j in m.get("jobs") or []:  # whatever waited on a stopped job won't start
                if j["status"] == "waiting" and any(o["n"] in j["after"] and o["status"] == "stopped" for o in m["jobs"]):
                    j.update(status="skipped", result="Not started: a job it waits for was stopped.", endedAt=now_ms())
            self._settle(m, quiet=True)
            self._changed(pid)
        return count
