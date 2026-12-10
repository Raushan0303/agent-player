"""Agent roster: every agent in one list — what it is doing now, its state, and what it is waiting on.

One record per recent session (the lead agent) with its subagents nested, plus the
headless runs Agent Player started itself (the only ones it can stop).

"Waiting on" comes from exact signals first:
  - a permission prompt (Claude Code hook)              -> you
  - an open AskUserQuestion / ExitPlanMode tool call    -> you
  - an open Agent/Task call, or background subagents    -> those agents, by name
  - a tool call that has been open for over a minute    -> that command
then from the session brief (needs_you ask, done -> your review, open dependencies).
Everything is read from the transcripts already in memory; nothing here calls a model.
"""
from __future__ import annotations

import time

from .sessions import base, clip, window_for

ACTIVE_MS = 72 * 3600_000  # sessions older than this are left out
SUB_KEEP_MS = 30 * 60_000  # finished subagents stay listed this long
LONG_MS = 60_000  # an open tool call older than this is "waiting on a command"

VERBS = {
    "Read": "Reading", "Edit": "Editing", "MultiEdit": "Editing", "Write": "Writing", "NotebookEdit": "Editing",
    "Grep": "Searching for", "Glob": "Finding files", "LS": "Listing", "WebFetch": "Reading", "WebSearch": "Searching the web for",
    "Monitor": "Watching", "Agent": "Delegating", "Task": "Delegating", "Skill": "Using skill", "SendMessage": "Messaging",
    "TodoWrite": "Updating its plan", "TaskOutput": "Checking a background task", "TaskStop": "Stopping a task",
    "AskUserQuestion": "Asking you", "ExitPlanMode": "Presenting its plan", "ToolSearch": "Loading tools",
}
ASKS_YOU = {"AskUserQuestion": "question", "ExitPlanMode": "plan"}


def doing_of(st: dict) -> str:
    tool, label = st.get("tool") or "", st.get("label") or ""
    if tool == "Bash":
        return label if st.get("desc") else f"Running {label}"
    if tool.startswith("mcp__"):
        parts = tool.split("__")
        return f"Using {parts[1]} · {parts[-1]}" if len(parts) > 2 else f"Using {tool}"
    verb = VERBS.get(tool)
    if not verb:
        return f"Using {tool}" + (f" · {label}" if label and label != tool else "")
    return f"{verb} {label}".strip() if label and label != tool else verb


def _ago(ms: float) -> str:
    m = int(ms / 60000)
    return f"{m}m" if m < 90 else f"{m // 60}h"


def _open_step(sess) -> dict | None:
    return next((x for x in reversed(sess.steps) if x.get("tool") and x.get("ok") is None), None)


def _idle_doing(sess, live: bool) -> str | None:
    """What a live agent is doing when no tool call is open: the model is thinking or writing."""
    if not live:
        return None
    if sess.last == "prompt":
        return "Reading the request"
    if sess.last == "tool":
        return "Thinking about the result"
    return "Writing a reply"


def _said(sess) -> str | None:
    return next((clip(x["label"], 140) for x in reversed(sess.steps) if x["kind"] == "say"), None)


def _ctx(sess) -> int | None:
    w = window_for(sess.model)
    return min(100, max(1, round(100 * sess.ctx / w))) if sess.ctx and w else None


def _sub_names(lead, aids) -> list[str]:
    out = []
    for aid in aids:
        sub = lead.subagents.get(aid)
        if sub:
            out.append(clip(sub.meta.get("description") or sub.meta.get("agentType") or "agent", 40))
    return out


def sub_row(lead, aid: str, sub, now: float, stopped: set) -> dict:
    st = sub.agent_status(now, stopped)  # running | done | stopped
    upd = max(sub.updated_at, sub.tail.mtime)
    cur = _open_step(sub) if st == "running" else None
    state, waiting = {"running": "working", "done": "done", "stopped": "stopped"}[st], None
    if st == "running":
        if cur and cur["tool"] in ("Agent", "Task"):
            state, waiting = "waiting", dict(on="agents", text=f"its helper “{clip(cur.get('label'), 50)}” to finish")
        elif cur and now - (cur.get("t") or now) > LONG_MS:
            waiting = dict(on="command", text=f"{doing_of(cur)} to finish", since=cur.get("t"))
        elif now - upd > 90_000:
            state = "quiet"
            waiting = dict(on="unknown", text=f"no progress for {_ago(now - upd)}", since=upd)
    return dict(
        aid=aid, name=clip(sub.meta.get("description") or sub.first_prompt or "agent", 60), type=sub.meta.get("agentType") or "agent",
        state=state, doing=doing_of(cur) if cur else _idle_doing(sub, st == "running"), since=(cur or {}).get("t"),
        waiting=waiting, said=_said(sub), result=clip((sub.handback or "").strip().split("\n")[0], 160) or None,
        background=sub.meta.get("requestShape") == "background", startedAt=sub.started_at, updatedAt=upd,
        cost=round(max(sub.cost, sub.cost_reported), 4), ctx=_ctx(sub), model=sub.model or sub.meta.get("model"),
        errors=sub.errors, steps=len(sub.steps),
    )


def lead_row(s, sm: dict, now: float) -> dict:
    """sm is s.summary(now): it already carries the brief and the permission overlay."""
    stopped = {e["to"] for e in s.events if e["kind"] == "stop"}
    live = sm["status"] in ("running", "stalled")
    upd = sm.get("updatedAt") or 0
    cur = _open_step(s)
    b = sm.get("brief") or {}
    att = sm.get("attention")
    by_tool = {sub.meta.get("toolUseId"): aid for aid, sub in s.subagents.items() if sub.meta.get("toolUseId")}
    subs = [sub_row(s, aid, sub, now, stopped) for aid, sub in s.subagents.items()]
    running = [x for x in subs if x["state"] in ("working", "waiting", "quiet")]

    state, waiting = "idle", None
    if att and att.get("kind") == "permission":
        state, waiting = "needs", dict(on="you", kind="permission", text=f"your OK to use {att.get('text') or 'a tool'}", since=att.get("t"))
    elif cur and cur["tool"] in ASKS_YOU and now - upd < 6 * 3600_000:
        kind = ASKS_YOU[cur["tool"]]
        text = "your answer to its question" if kind == "question" else "your approval of its plan"
        if kind == "question" and cur.get("label") and cur["label"] != cur["tool"]:
            text = f"your answer: {cur['label']}"
        state, waiting = "needs", dict(on="you", kind=kind, text=text, since=cur.get("t"))
    elif live:
        state = "working"
        if cur and cur["tool"] in ("Agent", "Task"):
            aid = s.tool_agent.get(cur.get("id")) or by_tool.get(cur.get("id"))
            names = _sub_names(s, [aid]) if aid else [clip(cur.get("label"), 40)]
            state, waiting = "waiting", dict(on="agents", text=f"{', '.join(names)} to finish", since=cur.get("t"), agents=[aid] if aid else [])
        elif cur and now - (cur.get("t") or now) > LONG_MS:
            waiting = dict(on="command", text=f"{doing_of(cur)} to finish", since=cur.get("t"))
        if sm["status"] == "stalled":
            state = "quiet"
            what = f"no progress for {_ago(now - upd)}" + (f" while {doing_of(cur)[0].lower() + doing_of(cur)[1:]}" if cur else "")
            waiting = dict(on="unknown", text=what, since=upd)
    elif running:
        state = "waiting"
        waiting = dict(on="agents", text=f"{len(running)} background agent{'s' if len(running) > 1 else ''} to report back",
                       agents=[x["aid"] for x in running], names=[x["name"] for x in running[:4]])
    else:
        bs = b.get("status")
        n = b.get("needs_you") or {}
        if bs == "needs_you" or (sm["status"] == "waiting" and not b):
            ask = n.get("ask") or (f"your reply to: {_said(s)}" if _said(s) else "your reply")
            state, waiting = "needs", dict(on="you", kind="reply", text=ask, options=(n.get("options") or [])[:4], why=n.get("why"))
        elif bs == "done":
            state = "idle" if b.get("reviewed") else "done"
            if state == "done":
                review = (b.get("review") or "").strip()
                waiting = dict(on="you", kind="review", text="your review" + (f": {clip(review, 140)}" if review else ""))
        elif bs == "failed":
            state = "stuck"
            waiting = dict(on="you", kind="reply", text=n.get("ask") or b.get("next") or "a decision on how to continue")
        elif bs == "working" and sm["status"] == "idle":
            state = "stuck"
            waiting = dict(on="unknown", text=f"it stopped mid-task {_ago(now - upd)} ago")

    deps = [dict(what=d.get("what"), on=d.get("on"), state=d.get("state")) for d in b.get("dependencies") or [] if d.get("state") != "met"]
    keep = [x for x in subs if x["state"] in ("working", "waiting", "quiet") or now - (x["updatedAt"] or 0) < SUB_KEEP_MS]
    keep.sort(key=lambda x: ({"waiting": 0, "quiet": 0, "working": 1}.get(x["state"], 2), -(x["updatedAt"] or 0)))
    return dict(
        sid=s.id, name=b.get("task") or sm.get("title"), project=sm.get("projectName"), cwd=s.cwd, state=state,
        doing=doing_of(cur) if cur and live else _idle_doing(s, live and sm["status"] == "running"), since=(cur or {}).get("t") if live else None,
        waiting=waiting, deps=deps[:4], said=_said(s), headline=b.get("headline"), updatedAt=upd, startedAt=sm.get("startedAt"),
        cost=round(sm.get("cost") or 0, 2), ctx=_ctx(s), model=s.model, entrypoint=s.entrypoint,
        headless=bool(sm.get("headless")), agents=keep, team=dict(total=len(subs), running=len(running), hidden=len(subs) - len(keep)),
    )


def build(store, runner, missions, now: float | None = None) -> dict:
    now = now or time.time() * 1000
    items = []
    for s in list(store.sessions.values()):
        if s.sidechain or not s.steps:
            continue
        if now - max(s.updated_at, s.tail.mtime) > ACTIVE_MS:
            continue
        items.append(lead_row(s, s.summary(now), now))
    runs = []
    for r in list(runner.runs.values()):
        if r.status not in ("starting", "running"):
            continue
        tag = r.tag or {}
        kind, label = "task", clip(r.prompt.split("\n")[0], 90)
        if tag.get("mission"):
            m = missions.missions.get(tag["mission"]) or {}
            kind, label = "mission", clip(m.get("goal") or label, 90)
        elif tag.get("repomap"):
            kind, label = "repomap", f"Mapping {base(r.cwd)}"
        elif r.resume:
            kind = "reply"
        s = store.get(r.session_id) if r.session_id else None
        cur = _open_step(s) if s else None
        runs.append(dict(runId=r.id, sid=r.session_id, kind=kind, name=label, project=base(r.cwd), cwd=r.cwd, mode=r.mode,
                         startedAt=r.started, doing=doing_of(cur) if cur else ("Starting" if r.status == "starting" else _idle_doing(s, True) if s else "Working"),
                         since=(cur or {}).get("t"), cost=r.cost))
    return dict(t=now, items=items, runs=runs)
