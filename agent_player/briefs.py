"""Briefs: what each session is *for*, where it stands, and what it needs from you.

A brief is written by a small, cheap model (Haiku, no tools, no saved session)
from a compact digest of the transcript: every user ask, the agent's final
answer to each, failures, the team, and the live state (including Claude Code
hook events such as "needs your permission"). It turns 272 steps into:

  goal · status (done / working / needs_you / failed / idle) · one-line headline
  · exactly what you must do (if anything) · each ask and its outcome · what's failing and why

Briefs refresh when a session settles (turn ended, waiting, permission prompt)
or gets a new ask, at most a few per minute, only for sessions active in the
last 48h. Each costs about a quarter of a cent.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import time
from pathlib import Path

from .sessions import clip, failure_stories

MODEL = os.environ.get("AGENT_PLAYER_BRIEF_MODEL", "haiku")
ACTIVE_MS = 48 * 3600_000
CONCURRENCY = 2
RUNNING_EVERY_MS = 3 * 60_000  # a running session is re-briefed at most this often (new asks only)
SCHEMA_V = 2  # v2 adds task / after_goal / dependencies; older briefs are rewritten once when their session is active

SCHEMA = {
    "type": "object",
    "properties": {
        "task": {"type": "string", "description": "The task as a 3-7 word title, like a ticket (\"Redesign Agent Player home\")"},
        "goal": {"type": "string", "description": "The end result the user wants from this whole conversation, one plain line"},
        "after_goal": {"type": "string", "description": "What happens once the goal is reached: the next stage the user mentioned (deploy, record the reel, hand to QA). Empty string if nothing was said."},
        "after_agreed": {"type": "boolean", "description": "true if the user actually said what comes after; false if after_goal is your inference"},
        "dependencies": {
            "type": "array",
            "description": "What finishing the goal still depends on, or depended on: decisions, keys, logins, another session or repo, a deploy, a review. At most 6, most important first.",
            "items": {
                "type": "object",
                "properties": {
                    "what": {"type": "string", "description": "Short noun phrase (\"Deepgram API key\", \"user-apis /me endpoint\")"},
                    "on": {"type": "string", "enum": ["you", "agent", "other_session", "outside"], "description": "who must deliver it"},
                    "state": {"type": "string", "enum": ["waiting", "met", "blocked"]},
                    "detail": {"type": "string", "description": "One line: why it is needed or what exactly is missing"},
                },
                "required": ["what", "on", "state"],
            },
        },
        "status": {"type": "string", "enum": ["done", "working", "needs_you", "failed", "idle"]},
        "headline": {"type": "string", "description": "One plain sentence: where it stands right now"},
        "needs_you": {
            "type": ["object", "null"],
            "properties": {
                "ask": {"type": "string", "description": "A direct instruction to the user: what to do or decide"},
                "why": {"type": "string"},
                "options": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["ask"],
        },
        "asks": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "turn": {"type": "integer"},
                    "ask": {"type": "string", "description": "What the user asked, short"},
                    "goal": {"type": "string", "description": "The end result that ask wants"},
                    "status": {"type": "string", "enum": ["done", "working", "needs_you", "failed", "dropped", "superseded"]},
                    "result": {"type": "string", "description": "What was delivered, or why not"},
                },
                "required": ["turn", "ask", "status"],
            },
        },
        "failing": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"what": {"type": "string"}, "why": {"type": "string"}, "state": {"type": "string", "enum": ["fixed", "still failing", "worked around"]}},
                "required": ["what", "why", "state"],
            },
        },
        "agents": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"name": {"type": "string"}, "task": {"type": "string"}, "status": {"type": "string"}, "note": {"type": "string"}},
                "required": ["name", "task", "status"],
            },
        },
        "review": {"type": "string", "description": "When done: what the user should check before trusting it"},
        "next": {"type": "string", "description": "What happens next (agent's next step, or what the user should do next)"},
    },
    "required": ["task", "goal", "status", "headline", "asks", "after_goal", "dependencies"],
}

INSTRUCTIONS = """You write the status brief for one Claude Code session so a busy engineer understands it in 5 seconds.
The digest below is the evidence. Use plain words, no jargon, no filler. Keep each field short.

status (overall, about the LATEST ask and the conversation's goal):
- working: the agent is still running on it.
- needs_you: the agent stopped and is waiting on the user (asked a question, wants approval/a choice/info/credentials, proposed a plan, a permission prompt is pending, or it is blocked on something only the user can do).
- done: the latest ask was delivered and nothing is asked of the user.
- failed: the agent gave up or ended with the ask not achieved (unfixed errors, can't do it).
- idle: it stopped mid-way without asking anything and without finishing (abandoned or interrupted).

needs_you (only when status is needs_you, else null): write `ask` as a direct instruction to the user ("Approve the 3-step plan to migrate payments", "Choose voice A (warm) or B (crisp)", "Paste the Stripe test key"), with `options` when there are choices. Say *why* in a few words.
asks: one entry per user turn that asked for something (skip "ok", "continue", thanks); later asks can supersede earlier ones.
failing: real problems only (repeated or unfixed errors, wrong approach), each with *why* in plain words. Empty if none.
agents: only if the session ran subagents: what each was for and how it ended.
task: a short ticket-style title. after_goal: only what the conversation says comes next after the goal (set after_agreed=false if you are inferring it).
dependencies: concrete things the goal hinges on (e.g. "Play Store keystore secrets" on you, waiting). Mark met ones as met. Empty if none.
review: when done, the 1-2 things worth checking (e.g. "Open /settings and confirm the dark theme; tests were not run").
Never claim something was verified unless the digest shows it."""


def _turns(s) -> list[dict]:
    """Group steps into user turns: the ask, the agent's final words, failures, tool count."""
    turns, cur = [], None
    for st in s.steps:
        if st["kind"] == "prompt" and not st.get("command"):
            cur = dict(i=st["i"], t=st.get("t"), ask=st.get("detail") or st.get("label") or "", queued=bool(st.get("queued")),
                       say=None, say_i=None, tools=0, fails=[], interrupted=False)
            turns.append(cur)
        elif cur is None:
            continue
        elif st["kind"] == "say":
            cur["say"], cur["say_i"] = st.get("detail") or st.get("label"), st["i"]
        elif st.get("tool"):
            cur["tools"] += 1
        elif st["kind"] == "interrupt":
            cur["interrupted"] = True
    stories = failure_stories(s.steps)
    for f in stories:
        t = next((t for t in reversed(turns) if t["i"] <= f["i"]), None)
        if t is not None:
            t["fails"].append(f)
    return turns


def digest(s, hook: dict | None, status: str, prev: dict | None, now: float) -> str:
    turns = _turns(s)
    out = [f"PROJECT: {os.path.basename(s.cwd or '') or s.project_dir}  ({s.cwd})"]
    mins = int((now - max(s.updated_at, s.tail.mtime)) / 60000)
    live = {"running": "agent is working right now", "stalled": "agent was mid-task but has gone quiet", "waiting": "agent finished its turn and is waiting",
            "idle": "nothing happening"}.get(status, status)
    if hook and hook.get("perm") and hook.get("t", 0) > (s.updated_at - 5000):
        live = f"BLOCKED waiting for the user's permission: {hook.get('message')}"
    elif hook and hook.get("event") == "Notification" and hook.get("t", 0) > (s.updated_at - 5000):
        live += f"; Claude Code says: \"{hook.get('message')}\""
    out.append(f"STATE NOW: {live}; last activity {mins} min ago")
    if s.subagents:
        out.append(f"TEAM: {len(s.subagents)} subagents")
        for aid, x in list(s.subagents.items())[-14:]:
            st = x.agent_status(now, set())
            name = x.meta.get("description") or x.meta.get("agentType") or aid[:7]
            out.append(f"  - [{st}] {clip(name, 60)}" + (f" → handed back: {clip(x.handback, 220)}" if x.handback else ""))
    out.append("CONVERSATION (oldest first):")
    n = len(turns)
    for k, t in enumerate(turns):
        recent = k >= n - 3
        full = k < 2 or k >= n - 10
        ask = clip(t["ask"], 700 if recent else 380 if full else 120)
        out.append(f"#{k + 1} USER{' (typed while agent worked)' if t['queued'] else ''}: {ask}")
        if not full:
            continue
        say = t["say"]
        if recent and t["say_i"] is not None:
            fs = s.full_step(t["say_i"])
            say = (fs or {}).get("detail") or say
        if say:
            out.append(f"   AGENT (last words this turn): {clip(say, 1600 if recent else 300)}")
        if t["fails"]:
            for f in t["fails"][-3:]:
                out.append(f"   FAILED: {f.get('tool')} '{clip(f.get('tried'), 60)}' → {clip((f.get('got') or '').strip(), 120)} ({'fixed' if f.get('recovered') else 'NOT fixed'})")
        out.append(f"   ({t['tools']} tool calls{', user interrupted' if t['interrupted'] else ''})")
    if hook and hook.get("last") and hook.get("t", 0) >= s.updated_at - 10_000:
        out.append(f"AGENT'S FINAL MESSAGE (from Claude Code, newest): {clip(hook['last'], 2500)}")
    if prev:
        out.append("PREVIOUS BRIEF (keep goals stable unless the user changed direction): " + clip(json.dumps({k: prev.get(k) for k in ("goal", "status", "headline")}), 600))
    text = "\n".join(out)
    return text[-30_000:]


class Briefs:
    def __init__(self, store, broker, data: Path, notify, owned):
        self.store, self.broker, self.notify, self.owned = store, broker, notify, owned
        self.quiet = lambda sid: False  # set by the coordinator (coordinator.py)
        self.path = data / "briefs.json"
        self.claude = shutil.which("claude")
        try:
            self.cache: dict[str, dict] = json.loads(self.path.read_text())
        except (OSError, ValueError):
            self.cache = {}
        self.hooks: dict[str, dict] = {}
        self.queue: asyncio.Queue | None = None
        self.queued: set[str] = set()
        self.last_try: dict[str, float] = {}
        self.spent = 0.0
        self.boot = time.time() * 1000

    # ---- public --------------------------------------------------------------
    def get(self, sid: str) -> dict | None:
        return self.cache.get(sid)

    def overlay(self, sm: dict) -> None:
        """SUMMARY_HOOK: put the short brief on every session summary (the board needs nothing else)."""
        b = self.cache.get(sm["id"])
        h = self.hooks.get(sm["id"])
        if h and h.get("perm") and h["t"] > (sm.get("updatedAt") or 0) - 2000:
            sm["attention"] = dict(kind="permission", text=h.get("message"), t=h["t"])
        if not b:
            return
        sb = b.get("brief") or {}
        sm["brief"] = dict(goal=sb.get("goal"), status=sb.get("status"), headline=sb.get("headline"), needs_you=sb.get("needs_you"),
                           review=sb.get("review"), task=sb.get("task"), after_goal=sb.get("after_goal"), after_agreed=sb.get("after_agreed"),
                           dependencies=sb.get("dependencies") or [], next=sb.get("next"), cost=b.get("cost"),
                           asks_done=sum(1 for x in sb.get("asks") or [] if x.get("status") == "done"),
                           asks_total=sum(1 for x in sb.get("asks") or [] if x.get("status") not in ("dropped", "superseded")), t=b.get("t"), stale=b.get("key") != self.key(sm["id"]), reviewed=b.get("reviewed") == b.get("key"))

    def working(self, s, now: float) -> bool:
        """Still mid-turn: a tool call or a new ask is open, or output came in the last 20 s and Claude
        Code hasn't said the turn ended (Stop, a permission prompt, an idle notice)."""
        age = now - max(s.updated_at, s.tail.mtime)
        if s.pending or s.last in ("prompt", "tool"):
            return age < 5 * 60_000
        h = self.hooks.get(s.id) or {}
        stopped = h.get("event") in ("Stop", "Notification", "PermissionRequest") and h.get("t", 0) >= s.updated_at - 5000
        return not stopped and age < 20_000

    def key(self, sid: str):
        s = self.store.get(sid)
        if not s:
            return None
        return [len(s.steps), sum(len(x.steps) for x in s.subagents.values())]

    def on_hook(self, payload: dict) -> None:
        """Claude Code hook events (exact, live): PermissionRequest / Notification / Stop / UserPromptSubmit / SessionEnd."""
        sid = payload.get("session_id")
        ev = payload.get("hook_event_name")
        if not sid or not ev:
            return
        ntype = str(payload.get("notification_type") or "")
        msg = str(payload.get("message") or "")
        if ev == "PermissionRequest":
            inp = payload.get("tool_input") or {}
            what = inp.get("command") or inp.get("file_path") or inp.get("url") or inp.get("description") or ""
            msg = f"{payload.get('tool_name')}: {clip(str(what), 140)}" if what else f"wants to use {payload.get('tool_name')}"
        perm = ev == "PermissionRequest" or ntype == "permission_prompt"
        prev = self.hooks.get(sid) or {}
        h = dict(event=ev, message=msg, perm=perm, type=ntype, t=time.time() * 1000)
        if ev == "Stop":
            h["last"] = clip(str(payload.get("last_assistant_message") or ""), 4000)
        if ev == "Notification" and ntype == "idle_prompt" and prev.get("event") == "Stop":
            h["last"] = prev.get("last")  # keep the final words around
        self.hooks[sid] = h
        if self.owned(sid):
            return
        if perm and not (prev.get("perm") and h["t"] - prev.get("t", 0) < 30_000):
            self.notify(sid, "Needs your permission", msg or "Claude is waiting for approval", kind="permission")
        if ev in ("Stop", "PermissionRequest") or (ev == "Notification" and ntype in ("permission_prompt", "idle_prompt", "agent_needs_input", "elicitation_dialog")):
            self.request(sid, delay=2.5)  # the transcript flushes a moment after the hook
        self.broker.publish(dict(type="hook", sessionId=sid, event=ev, perm=perm))

    def request(self, sid: str, delay: float = 0.0, force: bool = False) -> None:
        if self.queue is None or sid in self.queued:
            return
        self.queued.add(sid)
        loop = asyncio.get_event_loop()
        loop.call_later(delay, lambda: self.queue.put_nowait((sid, force)))

    def mark_reviewed(self, sid: str) -> None:
        b = self.cache.get(sid)
        if b:
            b["reviewed"] = b.get("key")
            self._save()

    # ---- scheduling -------------------------------------------------------------
    def due(self, now: float) -> list[str]:
        """Sessions whose brief is missing or stale and that are settled enough to brief."""
        out = []
        for sid, s in self.store.sessions.items():
            if not s.steps or s.sidechain or self.owned(sid) or not s.prompts:
                continue
            upd = max(s.updated_at, s.tail.mtime)
            if now - upd > ACTIVE_MS:
                continue
            b = self.cache.get(sid)
            k = self.key(sid)
            if b and b.get("key") == k and b.get("v") == SCHEMA_V:
                continue
            st = s.status(now)
            if st == "running":
                prompts_then = (b or {}).get("prompts", -1)
                if b and prompts_then == s.prompts:
                    continue  # nothing new asked; brief it when it settles
                if now - self.last_try.get(sid, 0) < RUNNING_EVERY_MS:
                    continue
            out.append((upd, sid))
        return [sid for _, sid in sorted(out, reverse=True)]

    async def run(self) -> None:
        self.queue = asyncio.Queue()
        sem = asyncio.Semaphore(CONCURRENCY)

        async def one(sid, force):
            async with sem:
                try:
                    await self.brief(sid, force)
                finally:
                    self.queued.discard(sid)

        async def pump():
            while True:
                sid, force = await self.queue.get()
                asyncio.create_task(one(sid, force))

        asyncio.create_task(pump())
        while True:
            try:
                if self.store.ready and self.claude:
                    for sid in self.due(time.time() * 1000)[:6]:
                        self.request(sid)
            except Exception as e:  # never kill the loop
                self.broker.publish(dict(type="error", message=f"brief scheduler: {e}"))
            await asyncio.sleep(5)

    # ---- the brief itself ------------------------------------------------------
    async def brief(self, sid: str, force: bool = False) -> dict | None:
        s = self.store.get(sid)
        if not s or not self.claude:
            return None
        now = time.time() * 1000
        k = self.key(sid)
        old = self.cache.get(sid)
        if old and old.get("key") == k and old.get("v") == SCHEMA_V and not force:
            if old.get("working") and not self.working(s, now):
                old["working"] = False  # the turn has ended since: what the brief says is news now
                self._save()
                self._announce(s, None, old, now)
            return old
        self.last_try[sid] = now
        status = s.status(now)
        text = digest(s, self.hooks.get(sid), status, (old or {}).get("brief"), now)
        prompt = INSTRUCTIONS + "\n\n=== DIGEST ===\n" + text
        env = {**os.environ, "AGENT_PLAYER_CHILD": "1"}
        try:
            proc = await asyncio.create_subprocess_exec(
                self.claude, "-p", "Write the brief for the session digest on stdin.", "--model", MODEL, "--output-format", "json",
                "--tools", "", "--no-session-persistence", "--json-schema", json.dumps(SCHEMA),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=env, cwd=str(Path.home()))
            out, err = await asyncio.wait_for(proc.communicate(prompt.encode()), timeout=120)
            res = json.loads(out.decode() or "{}")
            brief = res.get("structured_output")
            cost = float(res.get("total_cost_usd") or 0)
        except (OSError, ValueError, asyncio.TimeoutError) as e:
            self.broker.publish(dict(type="error", message=f"brief failed for {sid[:8]}: {e}"))
            return None
        if not isinstance(brief, dict) or not brief.get("goal"):
            return None
        self.spent += cost
        rec = dict(key=k, v=SCHEMA_V, brief=brief, t=now, cost=cost, prompts=s.prompts, status=status,
                   reviewed=(old or {}).get("reviewed"), announced=(old or {}).get("announced"), working=self.working(s, now))
        self.cache[sid] = rec
        self._save()
        self._announce(s, old, rec, now)
        self.broker.publish(dict(type="sessions", items=[s.summary()]))
        return rec

    def _announce(self, s, old: dict | None, rec: dict, now: float) -> None:
        """Notify once when a session *settles* into needs_you / done / failed, for sessions active
        right now (not backlog). Never while it is still working: a brief written mid-run (a running
        session is re-briefed every few minutes) is not news yet. What was announced is remembered
        apart from the brief, so a mid-run "needs you" is still told once the session really stops."""
        b = rec["brief"]
        if now - max(s.updated_at, s.tail.mtime) > 15 * 60_000:
            return
        if rec.get("working"):
            return
        st = b.get("status")
        mark = f"{st}:{rec['prompts']}"
        if st not in ("needs_you", "done", "failed") or rec.get("announced") == mark:
            return
        if old and old.get("announced") is None and not old.get("working") and old.get("status") not in ("running", "stalled") \
                and (old.get("brief") or {}).get("status") == st and old.get("prompts") == rec["prompts"]:
            rec["announced"] = mark  # told under the old rule, before "announced" was kept
            self._save()
            return
        rec["announced"] = mark
        self._save()
        if st in ("done", "failed") and self.quiet(s.id):
            return  # the project coordinator ran it, and tells you once for the whole ask
        if st == "needs_you":
            ask = (b.get("needs_you") or {}).get("ask") or b.get("headline")
            self.notify(s.id, "Needs you", ask, kind="needs_you")
        elif st == "done":
            self.notify(s.id, "Done, review it", b.get("headline") or b.get("goal"), kind="done")
        elif st == "failed":
            self.notify(s.id, "Failed", b.get("headline"), kind="failed")

    def _save(self) -> None:
        self.path.parent.mkdir(exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.cache))
        tmp.replace(self.path)
