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

SCHEMA = {
    "type": "object",
    "properties": {
        "goal": {"type": "string", "description": "The end result the user wants from this whole conversation, one plain line"},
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
    "required": ["goal", "status", "headline", "asks"],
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
    if hook and hook.get("event") == "Notification" and hook.get("t", 0) > (s.updated_at - 5000):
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
    if prev:
        out.append("PREVIOUS BRIEF (keep goals stable unless the user changed direction): " + clip(json.dumps({k: prev.get(k) for k in ("goal", "status", "headline")}), 600))
    text = "\n".join(out)
    return text[-30_000:]


class Briefs:
    def __init__(self, store, broker, data: Path, notify, owned):
        self.store, self.broker, self.notify, self.owned = store, broker, notify, owned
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
        if h and h.get("event") == "Notification" and h.get("perm") and h["t"] > (sm.get("updatedAt") or 0) - 2000:
            sm["attention"] = dict(kind="permission", text=h.get("message"), t=h["t"])
        if not b:
            return
        sb = b.get("brief") or {}
        sm["brief"] = dict(goal=sb.get("goal"), status=sb.get("status"), headline=sb.get("headline"), needs_you=sb.get("needs_you"),
                           review=sb.get("review"), t=b.get("t"), stale=b.get("key") != self.key(sm["id"]), reviewed=b.get("reviewed") == b.get("key"))

    def key(self, sid: str):
        s = self.store.get(sid)
        if not s:
            return None
        return [len(s.steps), sum(len(x.steps) for x in s.subagents.values())]

    def on_hook(self, payload: dict) -> None:
        sid = payload.get("session_id")
        ev = payload.get("hook_event_name")
        if not sid or not ev:
            return
        msg = str(payload.get("message") or "")
        ntype = str(payload.get("notification_type") or "")
        perm = ev == "PermissionRequest" or "permission" in (msg + ntype).lower()
        self.hooks[sid] = dict(event="Notification" if ev == "PermissionRequest" else ev, message=msg or (f"wants to use {payload.get('tool_name')}" if payload.get("tool_name") else ""),
                               perm=perm, t=time.time() * 1000, type=ntype)
        if self.owned(sid):
            return
        if perm:  # blocking: say so now, don't wait for the brief
            s = self.store.get(sid)
            self.notify(sid, "Needs your permission", f"{msg or 'Claude is waiting for approval'}", kind="permission")
        if ev in ("Stop", "Notification", "PermissionRequest"):
            self.request(sid, delay=2.5)  # transcript flushes a moment after the hook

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
            if b and b.get("key") == k:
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
        if old and old.get("key") == k and not force:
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
        rec = dict(key=k, brief=brief, t=now, cost=cost, prompts=s.prompts, status=status,
                   reviewed=(old or {}).get("reviewed"))
        self.cache[sid] = rec
        self._save()
        self._announce(s, old, rec, now)
        self.broker.publish(dict(type="sessions", items=[s.summary()]))
        return rec

    def _announce(self, s, old: dict | None, rec: dict, now: float) -> None:
        """Notify on a *change* into needs_you / done / failed, for sessions active right now (not backlog)."""
        b, ob = rec["brief"], (old or {}).get("brief") or {}
        if now - max(s.updated_at, s.tail.mtime) > 15 * 60_000:
            return
        st = b.get("status")
        changed = st != ob.get("status") or (old or {}).get("prompts") != rec["prompts"]
        if not changed:
            return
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
