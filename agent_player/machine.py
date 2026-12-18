"""The machine: which agent is using how much of this Mac, and of your Claude and Codex quotas.

- Processes. Every Claude Code and Codex process, with what it runs underneath (builds, tests,
  browsers) summed into CPU and memory. A Claude process names its session in --resume=<id>; one
  that started a fresh session is matched by folder and start time. An agent started by another
  agent (Codex run from a Claude session) counts as its own agent, not as its parent's load.
- Burn. Tokens, and for Claude the API-list dollars, per session over the last 5 hours, read
  from the transcripts: only sessions active in that window, backwards from the end the first time
  and only new bytes after that, so a multi-GB transcript costs one short read.
- Quotas. Codex writes its 5-hour and weekly limits into its rollouts. Claude Code keeps its plan
  usage in ~/.claude.json and refreshes it on its own schedule: we say when it was read, and call a
  limit stale once the window it describes has reset. Only that one key of the file is read.
- On and Off. Which sessions the chip draws: used in the last 2 days, a project's latest session if
  the project was used in the last 7 days, or waiting on you. Your switch wins over that until the
  session does something new.
- Links. Who handed work to whom in the last LINK_WINDOW: a session's sub-agents (the instruction
  it gave, the report that came back, each step between), and the Codex runs a session started
  with `codex exec` (matched to the Bash step that launched them, by time). Only links whose lead
  is On are drawn.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import subprocess
import time
from collections import deque
from pathlib import Path

from .sessions import base, clip, loads, parse_ts, price_for, repo_root

HOME = Path.home()
WINDOW = 5 * 3600_000  # ms: the burn window, as long as both providers' short limits
RATE = 120_000  # ms: "tokens per minute now" looks back this far
DAY = 86_400_000
ON_RECENT = 2 * DAY
ON_PROJECT = 7 * DAY
CHUNK = 1 << 20
LINK_WINDOW = 12 * 3600_000  # ms: hand-offs this recent are drawn
LINKS_PER_LEAD, LINKS_MAX = 4, 16
_TS = re.compile(rb'"timestamp":"([^"]+)"')
_AGENT = re.compile(r"^(\S*/)?(claude|codex)(\s|$)")
_RESUME = re.compile(r"--(?:resume|session-id)[= ]([0-9a-f]{8}-[0-9a-f-]{27})")


def _now() -> float:
    return time.time() * 1000


# ---- processes ---------------------------------------------------------------------------------
def _etime(s: str) -> int:
    """ps etime, '[[dd-]hh:]mm:ss', in seconds."""
    d, _, rest = s.rpartition("-")
    parts = [int(x) for x in rest.split(":")]
    while len(parts) < 3:
        parts.insert(0, 0)
    h, m, sec = parts
    return (int(d) if d else 0) * 86400 + h * 3600 + m * 60 + sec


def _cwds(pids: list[int]) -> dict[int, str]:
    if not pids:
        return {}
    try:
        out = subprocess.run(["lsof", "-a", "-d", "cwd", "-Fpn", "-p", ",".join(map(str, pids))],
                             capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.TimeoutExpired):
        return {}
    cwds, pid = {}, None
    for line in out.splitlines():
        if line.startswith("p"):
            pid = int(line[1:])
        elif line.startswith("n") and pid is not None:
            cwds[pid] = line[1:]
    return cwds


def processes(now: float) -> list[dict]:
    """Agent processes, each with its own tree's CPU (% of one core) and memory."""
    try:
        out = subprocess.run(["ps", "-axo", "pid=,ppid=,pcpu=,rss=,etime=,command="],
                             capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.TimeoutExpired):
        return []
    rows, kids = {}, {}
    for line in out.splitlines():
        p = line.split(None, 5)
        if len(p) < 6:
            continue
        try:
            pid, ppid, cpu, rss, age = int(p[0]), int(p[1]), float(p[2]), int(p[3]), _etime(p[4])
        except ValueError:
            continue
        rows[pid] = (ppid, cpu, rss, age, p[5])
        kids.setdefault(ppid, []).append(pid)
    roots = {pid for pid, r in rows.items() if _AGENT.match(r[4])}
    agents = []
    for pid in roots:
        ppid, cpu, rss, age, cmd = rows[pid]
        n, stack = 0, [pid]
        tcpu, trss = 0.0, 0
        while stack:  # this process and everything under it, minus other agents' trees
            x = stack.pop()
            if x != pid and x in roots:
                continue
            r = rows.get(x)
            if not r:
                continue
            tcpu, trss, n = tcpu + r[1], trss + r[2], n + 1
            stack += kids.get(x, [])
        m = _RESUME.search(cmd)
        agents.append(dict(pid=pid, kind="codex" if re.match(r"^(\S*/)?codex(\s|$)", cmd) else "claude",
                           sid=m.group(1) if m else None, cpu=round(tcpu, 1), memMB=round(trss / 1024),
                           procs=n, startedAt=now - age * 1000, host=_host(cmd)))
    cwds = _cwds([a["pid"] for a in agents])
    for a in agents:
        a["cwd"] = cwds.get(a["pid"], "")
    return agents


def _host(cmd: str) -> str:
    if "codex" in cmd.split(None, 1)[0]:
        return "codex app" if " app-server" in cmd else "codex run"
    if "native-binary/claude" in cmd:
        return "editor"
    return "terminal" if " -p" not in cmd and "--print" not in cmd else "headless"


# ---- burn ----------------------------------------------------------------------------------------
class Burn:
    """API messages in the last WINDOW of one transcript: (time ms, tokens, dollars)."""

    def __init__(self, path: Path, codex: bool = False):
        self.path, self.codex = path, codex
        self.offset: int | None = None
        self.partial = b""
        self.items: deque = deque()
        self.seen: dict[str, float] = {}

    def _start(self, size: int, since: float) -> int:
        """Where the window begins: walk back from the end until a chunk starts before it."""
        pos = size
        with open(self.path, "rb") as f:
            while pos > 0:
                step = min(CHUNK, pos)
                pos -= step
                f.seek(pos)
                m = _TS.search(f.read(step))
                t = parse_ts(m.group(1).decode()) if m else None
                if t is not None and t < since:
                    return pos
        return 0

    def update(self, now: float) -> None:
        since = now - WINDOW
        try:
            size = self.path.stat().st_size
        except OSError:
            return
        if self.offset is None or size < self.offset:
            self.offset, self.partial = self._start(size, since), b""
            skip = self.offset > 0  # started mid-line: drop that first fragment
        else:
            skip = False
        if size > self.offset:
            with open(self.path, "rb") as f:
                f.seek(self.offset)
                data = self.partial + f.read(size - self.offset)
            self.offset = size
            lines = data.split(b"\n")
            self.partial = lines.pop()
            if skip and lines:
                lines.pop(0)
            for line in lines:
                self._line(line, since)
        while self.items and self.items[0][0] < since:
            self.items.popleft()
        if len(self.seen) > 5000:
            self.seen = {k: t for k, t in self.seen.items() if t >= since}

    def _line(self, line: bytes, since: float) -> None:
        if self.codex:
            if b'"token_count"' not in line:
                return
        elif b'"usage"' not in line:
            return
        try:
            o = loads(line)
        except ValueError:
            return
        t = parse_ts(o.get("timestamp"))
        if t is None or t < since:
            return
        if self.codex:
            p = o.get("payload") or {}
            u = ((p.get("info") or {}).get("last_token_usage")) if p.get("type") == "token_count" else None
            if u:
                self.items.append((t, int(u.get("total_tokens") or 0), 0.0))
            return
        m = o.get("message") or {}
        u, mid = m.get("usage"), m.get("id")
        if not u or not mid or mid in self.seen:  # one API message is logged once per content block
            return
        self.seen[mid] = t
        inp, out = u.get("input_tokens") or 0, u.get("output_tokens") or 0
        rd, wr = u.get("cache_read_input_tokens") or 0, u.get("cache_creation_input_tokens") or 0
        p = price_for(m.get("model"))
        self.items.append((t, inp + out + wr, (inp * p["inp"] + rd * p["read"] + wr * p["write"] + out * p["out"]) / 1e6))

    def sums(self, now: float) -> tuple[int, float, int]:
        """Tokens and dollars in the window, and tokens in the last RATE ms."""
        tok = sum(x[1] for x in self.items)
        usd = sum(x[2] for x in self.items)
        recent = sum(x[1] for x in self.items if x[0] >= now - RATE)
        return tok, usd, recent


# ---- quotas --------------------------------------------------------------------------------------
def _tail_line(path: Path, needle: bytes, span: int = 1 << 19) -> dict | None:
    try:
        size = path.stat().st_size
        with open(path, "rb") as f:
            f.seek(max(0, size - span))
            lines = f.read().split(b"\n")
    except OSError:
        return None
    for line in reversed(lines):
        if needle in line:
            try:
                return loads(line)
            except ValueError:
                continue
    return None


def _find(o, key: str):
    if isinstance(o, dict):
        if key in o:
            return o[key]
        for v in o.values():
            r = _find(v, key)
            if r is not None:
                return r
    elif isinstance(o, list):
        for v in o:
            r = _find(v, key)
            if r is not None:
                return r
    return None


def codex_quota(now: float, root: Path = HOME / ".codex" / "sessions") -> dict | None:
    files = []
    day = dt.date.fromtimestamp(now / 1000)
    for back in range(3):
        d = day - dt.timedelta(days=back)
        try:
            files += list((root / f"{d.year:04d}" / f"{d.month:02d}" / f"{d.day:02d}").glob("rollout-*.jsonl"))
        except OSError:
            continue
    files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    for p in files[:8]:
        rec = _tail_line(p, b'"rate_limits"')
        rl = _find(rec, "rate_limits") if rec else None
        if not isinstance(rl, dict):
            continue
        seen = parse_ts(rec.get("timestamp")) or p.stat().st_mtime * 1000
        limits = []
        for k in ("primary", "secondary"):
            v = rl.get(k)
            if isinstance(v, dict) and v.get("used_percent") is not None:
                mins = v.get("window_minutes") or 0
                resets = (v.get("resets_at") or 0) * 1000 or None
                limits.append(dict(name="5 h" if mins and mins <= 300 else "week" if mins >= 10000 else f"{mins} min",
                                   pct=float(v["used_percent"]), windowMin=mins, resetsAt=resets, stale=bool(resets and resets < now)))
        cr = rl.get("credits") or {}
        return dict(provider="codex", seenAt=seen, limits=limits,
                    credits=None if cr.get("unlimited") else cr.get("balance"))
    return None


_claude_cache: dict = {}


def claude_quota(now: float, path: Path = HOME / ".claude.json") -> dict | None:
    """Claude Code's own cached plan usage. Reads only cachedUsageUtilization; nothing else leaves."""
    try:
        mt = path.stat().st_mtime
    except OSError:
        return None
    if _claude_cache.get("mt") != mt:
        try:
            c = json.loads(path.read_bytes()).get("cachedUsageUtilization") or {}
        except (OSError, ValueError):
            c = {}
        _claude_cache.update(mt=mt, c=dict(seenAt=c.get("fetchedAtMs"), u=c.get("utilization") or {}))
    c = _claude_cache["c"]
    limits = []
    for key, name, mins in (("five_hour", "5 h", 300), ("seven_day", "week", 10080)):
        v = c["u"].get(key)
        if isinstance(v, dict) and v.get("utilization") is not None:
            resets = parse_ts(v.get("resets_at"))
            limits.append(dict(name=name, pct=float(v.get("utilization_precise") or v["utilization"]), windowMin=mins,
                               resetsAt=resets, stale=bool(resets and resets < now)))
    return dict(provider="claude", seenAt=c["seenAt"], limits=limits) if limits or c["seenAt"] else None


# ---- on and off ----------------------------------------------------------------------------------
class Shown:
    """Your On/Off switches: data/shown.json, {id: {"on": bool, "at": ms}}."""

    def __init__(self, path: Path):
        self.path = path
        try:
            self.sw = json.loads(path.read_text())
        except (OSError, ValueError):
            self.sw = {}

    def set(self, sid: str, on: bool | None) -> None:
        if on is None:
            self.sw.pop(sid, None)
        else:
            self.sw[sid] = dict(on=on, at=_now())
        self.path.parent.mkdir(exist_ok=True)
        tmp = self.path.with_name(".shown.json.tmp")
        tmp.write_text(json.dumps(self.sw, indent=1))
        tmp.replace(self.path)

    def decide(self, rows: list[dict], now: float) -> None:
        """Sets on and why on every row (rows need id, project, updatedAt, state)."""
        latest: dict[str, dict] = {}
        for r in rows:
            if r["updatedAt"] > latest.get(r["project"], {}).get("updatedAt", -1):
                latest[r["project"]] = r
        for r in rows:
            age = now - (r["updatedAt"] or 0)
            if r["state"] in ("needs", "stuck"):
                r["on"], r["why"] = True, "waiting on you"
            elif r["state"] == "working" or age < ON_RECENT:
                r["on"], r["why"] = True, "used in the last 2 days"
            elif latest.get(r["project"]) is r and age < ON_PROJECT:
                r["on"], r["why"] = True, "latest in its project"
            else:
                r["on"], r["why"] = False, "not used lately"
            sw = self.sw.get(r["id"])
            if sw and sw["at"] >= (r["updatedAt"] or 0):  # yours, until the session does something new
                r["on"], r["why"] = sw["on"], "you turned it " + ("on" if sw["on"] else "off")


# ---- the snapshot --------------------------------------------------------------------------------
class Machine:
    def __init__(self, shown: Shown):
        self.shown = shown
        self.burns: dict[Path, Burn] = {}
        self._snap: tuple[float, dict] | None = None
        self._quota: tuple[float, list] | None = None
        self._mem = 0
        try:
            self._mem = int(subprocess.run(["sysctl", "-n", "hw.memsize"], capture_output=True, text=True, timeout=3).stdout)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            pass

    def _burn(self, path: Path, codex: bool, now: float) -> tuple[int, float, int]:
        b = self.burns.get(path)
        if b is None:
            b = self.burns[path] = Burn(path, codex)
        b.update(now)
        return b.sums(now)

    def quotas(self, now: float) -> list:
        if not self._quota or now - self._quota[0] > 30_000:
            self._quota = (now, [q for q in (claude_quota(now), codex_quota(now)) if q])
        return self._quota[1]

    def snapshot(self, store, codex_store, tiles: list[dict]) -> dict:
        now = _now()
        if self._snap and now - self._snap[0] < 2000:
            return self._snap[1]
        state = {t["id"]: t for t in tiles}
        rows = []
        for _ in range(3):  # the watcher may add a session while we copy the list
            try:
                sessions = list(store.sessions.values())
                break
            except RuntimeError:
                sessions = []
        for s in sessions:
            if not s.steps or s.sidechain:
                continue
            sm = s.summary(now)
            if sm.get("owner"):  # a mission's milestone runs show up as their mission, not as sessions
                continue
            t = state.get(s.id) or {}
            rows.append(dict(id=s.id, kind="claude", project=sm["projectName"], cwd=sm["cwd"], title=sm["title"],
                             state=t.get("state") or ("working" if sm["status"] == "running" else "idle"),
                             updatedAt=sm["updatedAt"] or 0, startedAt=sm["startedAt"], model=sm["model"],
                             doing=t.get("doing"), waiting=t.get("waiting"), options=t.get("options") or [],
                             waitingSince=t.get("waitingSince"), ctx=sm["ctx"], ctxWindow=sm["ctxWindow"],
                             errors=sm["errors"], interrupts=sm["interrupts"], steps=sm["steps"], headless=bool(sm.get("headless")),
                             _path=s.tail.path, _subs=[x.tail.path for x in s.subagents.values()]))
        helpers = []
        for c in codex_store.list(now):
            t = state.get(c["id"]) or c
            row = dict(id=c["id"], kind="codex", project=base(repo_root(c["cwd"]) or c["cwd"]) or c["project"], cwd=c["cwd"],
                       title=c["name"], state=t.get("state"), updatedAt=c["updatedAt"] or 0, startedAt=c.get("startedAt"),
                       model=c.get("model"), doing=c.get("doing"), waiting=None, options=[], waitingSince=None, headless=False,
                       _path=getattr(codex_store.get(c["sid"]), "path", None), _subs=[])
            # `codex exec` runs are errands another agent started (a design brief, a second opinion): they burn the
            # Codex quota and show while they work, but they are not sessions of yours to keep on the chip.
            (helpers if c.get("source") == "exec" else rows).append(row)
        self.shown.decide(rows, now)
        for h in helpers:
            h["on"], h["why"] = h["state"] == "working", "a run another agent started"
        rows += helpers

        # burn, for whatever was active inside the window
        for r in rows:
            tok = usd = rate = 0
            if now - r["updatedAt"] < WINDOW and r["_path"]:
                for i, p in enumerate([r["_path"], *r["_subs"]]):
                    try:
                        if i and now - p.stat().st_mtime * 1000 > WINDOW:
                            continue
                    except OSError:
                        continue
                    a, b, c = self._burn(p, r["kind"] == "codex", now)
                    tok, usd, rate = tok + a, usd + b, rate + c
            r["burn"] = dict(tokens=tok, dollars=round(usd, 2), perMin=round(rate / (RATE / 60_000)))
        live = {p for r in rows if now - r["updatedAt"] < WINDOW for p in [r["_path"], *r["_subs"]] if p}
        for p in [p for p in self.burns if p not in live]:
            del self.burns[p]
        for kind, key in (("claude", "dollars"), ("codex", "tokens")):
            total = sum(r["burn"][key] for r in rows if r["kind"] == kind) or 0
            for r in rows:
                if r["kind"] == kind:
                    r["burn"]["share"] = round(r["burn"][key] / total, 3) if total else 0

        # processes onto sessions
        procs = processes(now)
        by_id = {r["id"]: r for r in rows}
        claimed = set()
        for pr in procs:
            r = by_id.get(pr["sid"]) if pr["sid"] else None
            if r is None and pr["host"] != "codex app":
                cands = [x for x in rows if x["cwd"] == pr["cwd"] and x["kind"] == pr["kind"] and x["id"] not in claimed
                         and (x["startedAt"] or 0) >= pr["startedAt"] - 120_000]
                r = max(cands, key=lambda x: x["updatedAt"], default=None)
            pr["session"] = r["id"] if r else None
            if r:
                claimed.add(r["id"])
                r.setdefault("procs", []).append(pr)
        for r in rows:
            ps = r.pop("procs", [])
            r["cpu"] = round(sum(p["cpu"] for p in ps), 1)
            r["memMB"] = sum(p["memMB"] for p in ps)
            r["processes"] = sum(p["procs"] for p in ps)
            r["open"] = bool(ps)
            r.pop("_path"), r.pop("_subs")
        idle = [p for p in procs if p["cpu"] < 1 and not (p["session"] and by_id[p["session"]]["state"] in ("working", "needs"))]
        cores = os.cpu_count() or 1
        on = sorted((r for r in rows if r["on"]), key=lambda r: (r["project"], -r["updatedAt"]))
        off = [r for r in rows if not r["on"]]
        snap = dict(
            at=now,
            machine=dict(cores=cores, memGB=round(self._mem / 2**30, 1), cpu=round(sum(p["cpu"] for p in procs) / cores, 1),
                         memMB=sum(p["memMB"] for p in procs), processes=len(procs), idle=len(idle),
                         idleMB=sum(p["memMB"] for p in idle),
                         unmatched=[dict(kind=p["kind"], host=p["host"], project=base(p["cwd"]) or "~", cpu=p["cpu"], memMB=p["memMB"])
                                    for p in procs if not p["session"]]),
            quotas=self.quotas(now),
            agents=on,
            links=links(store, codex_store, on, now),
            off=dict(count=len(off), projects=len({r["project"] for r in off}),
                     items=[dict(id=r["id"], project=r["project"], title=r["title"], updatedAt=r["updatedAt"], why=r["why"])
                            for r in sorted(off, key=lambda r: -r["updatedAt"])]),
        )
        self._snap = (now, snap)
        return snap

    def forget(self) -> None:
        self._snap = None


# ---- links ---------------------------------------------------------------------------------------
def _excerpt(text: str | None, n: int) -> dict | None:
    text = (text or "").strip()
    return dict(text=clip(text, n), chars=len(text)) if text else None


def _trace(steps: list[dict], n: int = 40) -> list[dict]:
    out = [dict(t=x.get("t"), kind=x.get("kind"), label=clip(x.get("label") or "", 70), ok=x.get("ok"))
           for x in steps if x.get("tool")]
    return out[-n:]


def links(store, codex_store, on: list[dict], now: float) -> list[dict]:
    """Hand-offs whose lead is On: sub-agents of a Claude session, and the Codex runs it started."""
    on_ids = {r["id"] for r in on}
    leads = [(r["id"], store.get(r["id"])) for r in on if r["kind"] == "claude"]
    leads = [(rid, s) for rid, s in leads if s is not None]
    per: dict[str, list[dict]] = {}

    # Sub-agents: the spawn event holds the instruction; the sub-agent's own transcript the rest.
    for rid, s in leads:
        stopped = {e["to"] for e in s.events if e["kind"] == "stop"}
        spawn = {e.get("ref"): e for e in s.events if e["kind"] == "spawn"}
        for aid, sub in list(s.subagents.items()):
            updated = max(sub.updated_at or 0, sub.tail.mtime or 0)
            if now - updated > LINK_WINDOW:
                continue
            card = sub.agent_card(now, stopped)
            ref = sub.meta.get("toolUseId") or next((k for k, v in s.tool_agent.items() if v == aid), None)
            ev = spawn.get(ref) or {}
            said = next((x for x in reversed(sub.steps) if x.get("kind") == "say"), None)
            status = card.get("status") or "done"
            state = "working" if status in ("running", "working") else "stopped" if status == "stopped" else "done"
            answer = None
            if state != "working":
                answer = _excerpt(sub.handback, 900) or (_excerpt(said.get("detail"), 900) if said else None)
                if answer:
                    answer["t"] = (said or {}).get("t") or card.get("updatedAt")
            ask = _excerpt(ev.get("text") or sub.first_prompt, 700)
            if ask:
                ask["t"] = ev.get("t") or card.get("startedAt")
            per.setdefault(rid, []).append(dict(
                id=f"{rid}>{aid}", kind="agent", lead=rid, child=None, name=clip(card.get("name") or "sub-agent", 60),
                provider="claude", model=card.get("model"), type=card.get("type"), state=state,
                startedAt=card.get("startedAt"), updatedAt=card.get("updatedAt"),
                steps=card.get("tools") or 0, errors=card.get("errors") or 0, stuck=card.get("stuck") or 0,
                cost=card.get("cost") or 0, tokens=None,
                now=clip((card.get("current") or {}).get("label") or card.get("narration") or "", 120) if state == "working" else None,
                ask=ask, answer=answer, trace=_trace(sub.steps),
            ))

    # Codex runs: `codex exec` launched from a Bash step of the lead (or of one of its sub-agents).
    for c in codex_store.list(now):
        if c.get("source") != "exec" or now - (c.get("updatedAt") or 0) > LINK_WINDOW:
            continue
        t0 = c.get("startedAt") or 0
        best = None
        for rid, s in leads:
            for who in [s, *list(s.subagents.values())]:
                for x in reversed(who.steps):
                    t = x.get("t") or 0
                    if t < t0 - 90_000:
                        break
                    if t <= t0 + 5_000 and x.get("tool") == "Bash" and "codex" in (x.get("detail") or x.get("label") or ""):
                        if best is None or abs(t0 - t) < abs(t0 - best[0]):
                            best = (t, rid, who)
                        break
        if not best:
            continue
        cs = codex_store.get(c["sid"])
        if cs is None:
            continue
        state = {"working": "working", "quiet": "stopped"}.get(c.get("state"), "done")
        ask = _excerpt(cs.asks[0]["text"] if cs.asks else "", 700)
        if ask:
            ask["t"] = cs.asks[0]["t"]
        answer = _excerpt(cs.last_final, 900) if state != "working" else None
        if answer:
            answer["t"] = cs.updated
        rid = best[1]
        per.setdefault(rid, []).append(dict(
            id=f"{rid}>{c['id']}", kind="codex", lead=rid, child=c["id"] if c["id"] in on_ids else None,
            name=clip(c.get("name") or "Codex run", 60), provider="codex",
            model=" ".join(x for x in (cs.model, cs.effort) if x) or None, type="codex exec", state=state,
            startedAt=t0, updatedAt=c.get("updatedAt"), steps=len(cs.tools), errors=0, stuck=0, cost=None,
            tokens=cs.tokens or None, now=clip(c.get("doing") or "", 120) if state == "working" else None,
            ask=ask, answer=answer, trace=[dict(t=x["t"], kind="tool", label=clip(x["label"], 70), ok=None) for x in cs.tools[-40:]],
            via=None if best[2] is store.get(rid) else clip(best[2].meta.get("description") or "a sub-agent", 60),
        ))

    out = []
    for rid, ls in per.items():
        ls.sort(key=lambda l: (l["state"] != "working", -(l["updatedAt"] or 0)))
        out += ls[:LINKS_PER_LEAD]
    out.sort(key=lambda l: (l["state"] != "working", -(l["updatedAt"] or 0)))
    return out[:LINKS_MAX]
