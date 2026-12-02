"""Missions: a goal broken into verifiable milestones, each run in a fresh session.

Why fresh sessions: a 4–5 hour goal does not fit one context window, and
auto-compaction decides on its own what to forget. Here the handoff note
written at the end of each milestone *is* the compaction, written on purpose,
and the next milestone starts small and cheap.

Lifecycle:
  planning → review (you edit/approve) → running → done
                                      ↘ blocked (needs you) → running …
Per milestone: run → verify (shell check, exit 0) → done | retry with the
failure (max MAX_ATTEMPTS) → blocked.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
import uuid
from pathlib import Path

from .broker import Broker
from .runner import Runner
from .sessions import SessionStore, clip

MAX_ATTEMPTS = 3  # first try + 2 retries, then it's yours
CHECK_TIMEOUT = 600  # s
POLL = 3.0  # s — budget/time watchdog cadence
now_ms = lambda: time.time() * 1000

PLAN_PROMPT = """Plan this mission. You are in plan mode: read only what you need from the repo to plan well, change nothing.

GOAL:
{goal}

DONE MEANS:
{done}

Reply with ONLY a JSON object (no prose, no code fence) shaped like:
{{"title": "short mission name", "milestones": [{{"title": "imperative, at most 8 words", "why": "one line", "check": "shell command run from the repo root that exits 0 only when this milestone is done, or empty string", "minutes": 20, "budget_usd": 2}}]}}

Rules: 3-7 milestones. Each must be finishable in one focused session (under 30 minutes). Order them so each builds on the last. Prefer checks that run tests or a build, or verify that an output exists."""

STEP_PROMPT = """You are executing ONE milestone of a longer mission, in a fresh session. Agent Player runs the mission; you only do this milestone.

MISSION GOAL: {goal}
DONE MEANS:
{done}

MILESTONES:
{plan}

THIS MILESTONE: {title}
Why: {why}
{check_line}
{handoffs}{retry}{hint}
Rules:
- Work only on this milestone. Do not start the next one.
- Before finishing, run the done check yourself and fix until it passes.
- Keep context lean: targeted reads, summarize long outputs, delegate broad searches to a subagent.
- End your final message with a section that starts with the line "HANDOFF:" (3-8 lines): what changed (files), current state, and anything the next milestone must know."""


def _extract_json(text: str) -> dict | None:
    text = re.sub(r"^```(?:json)?|```$", "", (text or "").strip(), flags=re.M)
    a, b = text.find("{"), text.rfind("}")
    if a < 0 or b <= a:
        return None
    try:
        return json.loads(text[a : b + 1])
    except ValueError:
        return None


def _handoff(text: str) -> str:
    m = re.search(r"HANDOFF:?\s*(.*)$", text or "", flags=re.S | re.I)
    return clip((m.group(1) if m else (text or "")[-1200:]).strip(), 1500)


class MissionManager:
    def __init__(self, broker: Broker, runner: Runner, store: SessionStore, data: Path, playbook):
        self.broker, self.runner, self.store = broker, runner, store
        self.path = data / "missions.json"
        self.playbook = playbook  # () -> str
        self.missions: dict[str, dict] = {}
        self.tasks: dict[str, asyncio.Task] = {}
        self.stop_flags: dict[str, str] = {}  # id -> 'pause' | 'stop'
        self._load()

    # ---- persistence -------------------------------------------------------
    def _load(self) -> None:
        try:
            self.missions = json.loads(self.path.read_text())
        except (OSError, ValueError):
            self.missions = {}
        for m in self.missions.values():  # a restart interrupts whatever was running
            if m["status"] in ("running", "planning"):
                m["status"] = "paused" if m["status"] == "running" else "review"
                self._log(m, "Agent Player restarted; mission paused.", "warn", save=False)
            for ms in m["milestones"]:
                if ms["status"] in ("running", "verifying"):
                    ms["status"] = "pending"

    def _save(self) -> None:
        self.path.parent.mkdir(exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.missions, indent=1))
        tmp.replace(self.path)

    def _log(self, m: dict, text: str, level: str = "info", save: bool = True) -> None:
        m["log"].append(dict(t=now_ms(), text=text, level=level))
        m["log"] = m["log"][-200:]
        if save:
            self._changed(m)

    def _changed(self, m: dict) -> None:
        self._save()
        self._write_mission_file(m)
        self.broker.publish(dict(type="mission", mission=self.view(m)))

    # ---- views -------------------------------------------------------------
    def view(self, m: dict) -> dict:
        mss = m["milestones"]
        done = [x for x in mss if x["status"] == "done"]
        cost = sum(a.get("cost") or 0 for x in mss for a in x["attempts"]) + (m.get("planCost") or 0)
        durs = [x["endedAt"] - x["startedAt"] for x in done if x.get("endedAt") and x.get("startedAt")]
        left = [x for x in mss if x["status"] not in ("done", "skipped")]
        if durs:
            eta = sum(durs) / len(durs) * len(left)
        else:
            eta = sum((x.get("minutes") or 20) * 60_000 for x in left)
        live = None
        cur = next((x for x in mss if x["status"] in ("running", "verifying")), None)
        if cur and cur["attempts"]:
            sid = cur["attempts"][-1].get("sessionId")
            s = self.store.get(sid) if sid else None
            if s:
                sm = s.summary()
                live = dict(sessionId=sid, narration=next((st["label"] for st in reversed(s.steps) if st["kind"] == "say"), None),
                            ctx=sm["ctx"], ctxWindow=sm["ctxWindow"], steps=sm["steps"], cost=sm["cost"],
                            lastStep=sm["lastStep"], errors=sm["errors"])
        return {**m, "progress": [len(done), len(mss)], "cost": round(cost, 4), "eta": eta if left else 0, "live": live}

    def list(self) -> list[dict]:
        return [self.view(m) for m in self.missions.values()]

    def _write_mission_file(self, m: dict) -> None:
        """Mirror the mission into the repo so the agent (and you) can read it."""
        try:
            d = Path(m["cwd"]) / ".agent-player"
            d.mkdir(exist_ok=True)
            marks = {"done": "x", "running": ">", "verifying": ">", "blocked": "!", "skipped": "-"}
            lines = [f"# Mission: {m['title']}", "", f"Goal: {m['goal']}", "", "Done means:"]
            lines += [f"- {x}" for x in m["done"]] or ["- (not specified)"]
            lines += ["", "Milestones:"]
            for i, x in enumerate(m["milestones"], 1):
                lines.append(f"{i}. [{marks.get(x['status'], ' ')}] {x['title']}" + (f"  — check: `{x['check']}`" if x.get("check") else ""))
                if x.get("handoff"):
                    lines += ["   " + l for l in x["handoff"].splitlines()]
            lines += ["", f"Status: {m['status']}", "_Managed by Agent Player. Edit the mission there, not here._", ""]
            (d / f"MISSION-{m['id']}.md").write_text("\n".join(lines))
        except OSError:
            pass

    # ---- lifecycle -----------------------------------------------------------
    async def create(self, *, goal: str, done: list[str], cwd: str, mode: str, budget: float) -> dict:
        m = dict(id=uuid.uuid4().hex[:8], title=clip(goal.split("\n")[0], 48), goal=goal, done=done, cwd=cwd, mode=mode,
                 budget=budget, status="planning", milestones=[], createdAt=now_ms(), startedAt=None, endedAt=None,
                 blocker=None, hint=None, log=[], planCost=0, planError=None)
        self.missions[m["id"]] = m
        self._log(m, "Planning the milestones…")
        self.tasks[m["id"]] = asyncio.create_task(self._plan(m))
        return self.view(m)

    async def _plan(self, m: dict) -> None:
        prompt = PLAN_PROMPT.format(goal=m["goal"], done="\n".join(f"- {d}" for d in m["done"]) or "- (decide sensible checks)")
        try:
            run = await self.runner.start(cwd=m["cwd"], prompt=prompt, mode="discuss", resume=None, fork=False, playbook=None,
                                          tag=dict(mission=m["id"], role="plan"))
            await run.done.wait()
            m["planCost"] = run.cost or 0
            m["planSession"] = run.session_id
            plan = _extract_json(run.result_text)
        except Exception as e:  # surface, don't crash the manager
            plan, m["planError"] = None, str(e)
        if plan and plan.get("milestones"):
            m["title"] = clip(plan.get("title") or m["title"], 48)
            m["milestones"] = [self._milestone(x) for x in plan["milestones"][:9]]
            self._log(m, f"Plan ready: {len(m['milestones'])} milestones. Review, then start.")
        else:
            m["planError"] = m.get("planError") or "Planner did not return a usable plan; add milestones by hand."
            self._log(m, m["planError"], "warn", save=False)
        m["status"] = "review"
        self._notify(m, "Plan ready, approve it", f"{m['title']}: {len(m['milestones'])} milestones")
        self._changed(m)

    @staticmethod
    def _milestone(x: dict) -> dict:
        return dict(id=uuid.uuid4().hex[:6], title=clip(x.get("title") or "milestone", 80), why=clip(x.get("why") or "", 200),
                    check=(x.get("check") or "").strip(), minutes=int(x.get("minutes") or 20),
                    budget=float(x.get("budget_usd") or x.get("budget") or 2), status="pending", attempts=[], handoff=None,
                    startedAt=None, endedAt=None)

    def update(self, mid: str, patch: dict) -> dict:
        m = self.missions[mid]
        if m["status"] in ("running", "planning"):
            raise ValueError("pause the mission before editing it")
        for k in ("goal", "title", "budget", "mode"):
            if k in patch:
                m[k] = patch[k]
        if "done" in patch:
            m["done"] = [d for d in patch["done"] if d.strip()]
        if "milestones" in patch:
            old = {x["id"]: x for x in m["milestones"]}
            new = []
            for x in patch["milestones"]:
                base = old.get(x.get("id")) or self._milestone(x)
                base.update(title=clip(x.get("title") or base["title"], 80), why=x.get("why", base["why"]), check=(x.get("check") or "").strip(),
                            minutes=int(x.get("minutes") or base["minutes"]), budget=float(x.get("budget") or base["budget"]))
                new.append(base)
            m["milestones"] = new
        self._changed(m)
        return self.view(m)

    def start(self, mid: str, hint: str | None = None) -> dict:
        m = self.missions[mid]
        if m["status"] in ("running", "planning"):
            return self.view(m)
        if not m["milestones"]:
            raise ValueError("add at least one milestone")
        if hint:
            m["hint"] = hint
        for x in m["milestones"]:
            if x["status"] == "blocked":
                x["status"] = "pending"
                x["attempts"] = x["attempts"][-1:]  # keep the last failure as context, reset the retry budget
        m["status"], m["blocker"] = "running", None
        m["startedAt"] = m["startedAt"] or now_ms()
        self.stop_flags.pop(mid, None)
        self._log(m, "Mission running." + (f" Your hint: {hint}" if hint else ""))
        self.tasks[mid] = asyncio.create_task(self._drive(m))
        return self.view(m)

    def pause(self, mid: str, hard: bool = False) -> dict:
        m = self.missions[mid]
        if m["status"] == "running":
            self.stop_flags[mid] = "stop" if hard else "pause"
            self._log(m, "Stopping now…" if hard else "Will pause after the current milestone.")
        return self.view(m)

    def delete(self, mid: str) -> None:
        self.stop_flags[mid] = "stop"
        self.missions.pop(mid, None)
        self._save()
        self.broker.publish(dict(type="mission", deleted=mid))

    notify = None  # set by the app: fn(title, text, url, project)

    def _notify(self, m: dict, title: str, text: str) -> None:
        if self.notify:
            self.notify(title, text, f"#/m/{m['id']}", os.path.basename(m.get("cwd") or ""))

    # ---- the harness -----------------------------------------------------------
    def _spent(self, m: dict) -> float:
        return sum(a.get("cost") or 0 for x in m["milestones"] for a in x["attempts"]) + (m.get("planCost") or 0)

    async def _drive(self, m: dict) -> None:
        try:
            while True:
                if self.stop_flags.get(m["id"]):
                    m["status"] = "paused"
                    self._log(m, "Paused.")
                    return
                ms = next((x for x in m["milestones"] if x["status"] == "pending"), None)
                if ms is None:
                    m["status"], m["endedAt"] = "done", now_ms()
                    self._log(m, "All milestones verified. Mission done. 🏁")
                    self._notify(m, "Mission done, review it", f"{m['title']}: all {len(m['milestones'])} milestones verified")
                    return
                if m["budget"] and self._spent(m) >= m["budget"]:
                    return self._block(m, ms, f"Mission budget of ${m['budget']:.2f} reached.", "Raise the budget or trim milestones.")
                if not await self._run_milestone(m, ms):
                    return
        except Exception as e:
            m["status"] = "blocked"
            m["blocker"] = dict(milestone=None, reason=f"Harness error: {e}", needs="Check the log, then resume.")
            self._log(m, f"Harness error: {e}", "bad")

    def _block(self, m: dict, ms: dict, reason: str, needs: str) -> None:
        ms["status"] = "blocked"
        m["status"] = "blocked"
        m["blocker"] = dict(milestone=ms["id"], reason=reason, needs=needs)
        self._log(m, f"Blocked on “{ms['title']}”: {reason}", "bad")
        self._notify(m, "Mission needs you", f"{m['title']}: {clip(reason, 120)}")

    async def _run_milestone(self, m: dict, ms: dict) -> bool:
        """Returns True to continue with the next milestone, False to stop the drive."""
        ms["startedAt"] = ms["startedAt"] or now_ms()
        while True:
            n = len(ms["attempts"]) + 1
            prev = ms["attempts"][-1] if ms["attempts"] and not ms["attempts"][-1].get("ok") else None
            if n > MAX_ATTEMPTS and prev:
                self._block(m, ms, f"Failed verification {MAX_ATTEMPTS}×. Last: {clip(prev.get('reason'), 300)}",
                            "Read the failure, give a hint, and resume — or edit the milestone.")
                return False
            ms["status"] = "running"
            att = dict(n=n, sessionId=None, runId=None, startedAt=now_ms(), endedAt=None, cost=0, ok=None, reason=None, verify=None)
            ms["attempts"].append(att)
            self._log(m, f"▶ {ms['title']} — attempt {n}")
            run = await self.runner.start(cwd=m["cwd"], prompt=self._prompt(m, ms, prev), mode=m["mode"], resume=None, fork=False,
                                          playbook=self.playbook(), tag=dict(mission=m["id"], milestone=ms["id"]))
            att["runId"] = run.id
            stopped = await self._watch(m, ms, att, run)
            att["endedAt"] = now_ms()
            att["cost"] = round(max(att["cost"], run.cost or 0), 4)
            m["hint"] = None
            if stopped == "user":
                att["ok"], att["reason"] = False, "stopped by you"
                ms["status"] = "pending"
                m["status"] = "paused"
                self._log(m, "Stopped. Resume when ready.")
                return False
            if stopped:  # over budget / timeout: counts as a failed attempt
                att["ok"], att["reason"] = False, stopped
            else:
                ms["status"] = "verifying"
                self._changed(m)
                ok, reason, verify = await self._verify(m, ms, run)
                att["ok"], att["reason"], att["verify"] = ok, reason, verify
                if ok:
                    ms["status"], ms["endedAt"], ms["handoff"] = "done", now_ms(), _handoff(run.result_text)
                    self._log(m, f"✓ {ms['title']} verified (${att['cost']:.2f})", "good")
                    return True
            self._log(m, f"✗ {ms['title']}: {clip(att['reason'], 200)}", "warn")

    async def _watch(self, m: dict, ms: dict, att: dict, run) -> str | None:
        """Wait for the run; enforce budget and time. Returns a stop reason or None."""
        deadline = time.time() + ms["minutes"] * 60 * 1.5  # estimates are estimates; 50% slack
        while not run.done.is_set():
            try:
                await asyncio.wait_for(run.done.wait(), POLL)
            except asyncio.TimeoutError:
                pass
            if run.session_id and att["sessionId"] != run.session_id:
                att["sessionId"] = run.session_id
                self._changed(m)
            s = self.store.get(run.session_id) if run.session_id else None
            if s:
                att["cost"] = round(max(s.cost, s.cost_reported), 4)
            flag = self.stop_flags.get(m["id"])
            reason = None
            if flag == "stop":
                reason = "user"
            elif ms["budget"] and att["cost"] > ms["budget"]:
                reason = f"over milestone budget (${att['cost']:.2f} > ${ms['budget']:.2f})"
            elif time.time() > deadline:
                reason = f"took longer than {int(ms['minutes'] * 1.5)} min"
            if reason:
                await self.runner.stop(run.id)
                await run.done.wait()
                return reason
            self.broker.publish(dict(type="mission", mission=self.view(m)))
        return None

    async def _verify(self, m: dict, ms: dict, run) -> tuple[bool, str | None, dict | None]:
        if not run.result_ok:
            return False, "the agent ended with an error: " + clip(run.result_text, 300), None
        if not ms.get("check"):
            ok = "HANDOFF" in (run.result_text or "").upper()
            return ok, None if ok else "no done check and no HANDOFF section in the final message", None
        proc = await asyncio.create_subprocess_exec("bash", "-lc", ms["check"], cwd=m["cwd"],
                                                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), CHECK_TIMEOUT)
        except asyncio.TimeoutError:
            proc.kill()
            return False, f"done check timed out after {CHECK_TIMEOUT}s", dict(code=None, out="")
        tail = clip(out.decode(errors="replace")[-1500:], 1500)
        if proc.returncode == 0:
            return True, None, dict(code=0, out=tail)
        return False, f"done check `{ms['check']}` exited {proc.returncode}: {clip(tail[-400:], 400)}", dict(code=proc.returncode, out=tail)

    def _prompt(self, m: dict, ms: dict, prev: dict | None) -> str:
        marks = {"done": "x", "running": ">", "verifying": ">", "blocked": "!", "skipped": "-"}
        plan = "\n".join(f"{i}. [{marks.get(x['status'], ' ')}] {x['title']}" + ("   <- this one" if x is ms else "")
                         for i, x in enumerate(m["milestones"], 1))
        hand = [f"- {x['title']}:\n{x['handoff']}" for x in m["milestones"] if x.get("handoff")][-3:]
        return STEP_PROMPT.format(
            goal=m["goal"], done="\n".join(f"- {d}" for d in m["done"]) or "- (see milestones)", plan=plan,
            title=ms["title"], why=ms["why"] or "-",
            check_line=f"Done check (must exit 0, run from the repo root): `{ms['check']}`" if ms.get("check") else "Done check: none. Decide how to verify, and say how you did.",
            handoffs=("\nHANDOFF NOTES FROM EARLIER MILESTONES:\n" + "\n".join(hand) + "\n") if hand else "",
            retry=(f"\nPREVIOUS ATTEMPT FAILED: {prev.get('reason')}\nFix that first.\n") if prev else "",
            hint=(f"\nHINT FROM YOUR MANAGER: {m['hint']}\n") if m.get("hint") else "",
        )
