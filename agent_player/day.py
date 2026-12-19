"""Day: today's goals, and where the time went.

Vesper (the Mac app) looks at the front app and page every 15 s while you are at the Mac, and at the
open browser tabs every 90 s, and writes the day to ~/Library/Application Support/Vesper/day/<date>.json
(see DayTracker.swift). The day's goals live here, in data/day/goals.json. A small model (Haiku, no
tools, no saved session) sorts each place you spent time in, and each open tab, under the goal it
serves; or as elsewhere (on none of them) or other (tools, system windows, too vague to say).

Sorting runs only while someone looks at the day (the Day view, or Vesper asking), at most once a
minute, only for places it has not sorted for the same goals, and remembers every answer. A run
costs about half a cent. A day starts at 4 in the morning, as in Vesper.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shutil
import time
import uuid
from datetime import datetime, timedelta
from pathlib import Path

VESPER_DAY = Path(os.environ.get("VESPER_DAY_DIR", Path.home() / "Library" / "Application Support" / "Vesper" / "day"))
MODEL = os.environ.get("AGENT_PLAYER_DAY_MODEL", "haiku")
DAY_START_HOUR = 4
MAX_GOALS = 8
SORT_EVERY = 60.0  # s between runs while someone looks
SORT_BACKOFF = 300.0  # s after a run that failed
LOOKED_FOR = 180.0  # s: the day counts as looked at this long after it was asked for
MAX_SORT = 70  # places per run
MIN_SECS = 30  # time a place needs before it is worth sorting (open tabs always are)
STALE = 120.0  # s: no look from Vesper for this long means it isn't tracking now
JOIN_GAP_MS = 180_000  # a short break doesn't cut a stretch of work in two
LANES = ("elsewhere", "other", "unsorted")


def day_key(t: float | None = None) -> str:
    return (datetime.fromtimestamp(t if t is not None else time.time()) - timedelta(hours=DAY_START_HOUR)).strftime("%Y-%m-%d")


def day_start(date: str) -> float:
    """The moment the day began (4 in the morning), in seconds."""
    return datetime.strptime(date, "%Y-%m-%d").replace(hour=DAY_START_HOUR).timestamp()


def key_of(bundle: str, site: str, title: str) -> str:
    return f"{bundle}|{site}|{title}"


def read_activity(date: str) -> dict | None:
    try:
        day = json.loads((VESPER_DAY / f"{date}.json").read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(day, dict) or day.get("date") != date or day.get("v") != 1:
        return None
    return day


def _write(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(value, indent=1))
    tmp.replace(path)


class Goals:
    """The goals of each day: {date: [{id, text, done, created, doneAt}]}."""

    def __init__(self, path: Path):
        self.path = path
        try:
            self.days: dict[str, list[dict]] = json.loads(path.read_text())
        except (OSError, ValueError):
            self.days = {}

    def list(self, date: str) -> list[dict]:
        return self.days.get(date, [])

    def add(self, date: str, text: str) -> dict:
        text = " ".join(str(text).split())[:140]
        if not text:
            raise ValueError("a goal needs words")
        goals = self.days.setdefault(date, [])
        if len(goals) >= MAX_GOALS:
            raise ValueError(f"a day holds at most {MAX_GOALS} goals")
        same = next((g for g in goals if g["text"].lower() == text.lower()), None)
        if same:
            return same
        g = dict(id=uuid.uuid4().hex[:8], text=text, done=False, created=time.time() * 1000, doneAt=None)
        goals.append(g)
        self._save()
        return g

    def update(self, date: str, gid: str, text: str | None = None, done: bool | None = None) -> dict | None:
        g = next((g for g in self.list(date) if g["id"] == gid), None)
        if not g:
            return None
        if text is not None:
            t = " ".join(str(text).split())[:140]
            if not t:
                raise ValueError("a goal needs words")
            g["text"] = t
        if done is not None and bool(done) != g["done"]:
            g["done"] = bool(done)
            g["doneAt"] = time.time() * 1000 if done else None
        self._save()
        return g

    def remove(self, date: str, gid: str) -> bool:
        goals = self.list(date)
        kept = [g for g in goals if g["id"] != gid]
        if len(kept) == len(goals):
            return False
        self.days[date] = kept
        self._save()
        return True

    def carry(self, date: str) -> list[dict]:
        """Yesterday's unfinished goals (the last day that had any), added to this one."""
        earlier = sorted(d for d in self.days if d < date and self.days[d])
        if not earlier:
            return []
        added = []
        for g in self.days[earlier[-1]]:
            if not g.get("done") and len(self.list(date)) < MAX_GOALS:
                added.append(self.add(date, g["text"]))
        return added

    def _save(self) -> None:
        cutoff = day_key(time.time() - 90 * 86400)
        self.days = {d: v for d, v in self.days.items() if d >= cutoff and v}
        _write(self.path, self.days)


def sig_of(goals: list[dict]) -> str:
    return hashlib.sha1(json.dumps(sorted((g["id"], g["text"]) for g in goals)).encode()).hexdigest()[:12]


INSTRUCTIONS = """You sort how someone spent their day at the Mac against their goals for today.

For each place answer one of:
- a goal id (g1, g2, ...) when the place serves that goal: working on it, reading or looking things up for it, a tool,
  page, console or dashboard used for it, its project's code or repository.
- "elsewhere" when it serves none of the goals: entertainment, social media, news, shopping, unrelated work.
- "other" for tools and system windows that serve no goal in particular (Finder, settings, the lock screen, a password
  prompt, a new tab), a private window, or a title too vague to judge.
A project or app named in a goal also matches its folder, repository, console and dashboards; the coding projects
below say what each folder is about. Vesper and Agent Player are the person's own dashboards of their coding agents:
match them to the goal of the project they show when the title says, else "other". Judge by what the place is, not by
how long it took."""


class Sorter:
    """Each place's goal for the day's goals, asked of a small model and remembered: {sig: {key: verdict}}."""

    def __init__(self, path: Path, publish=None):
        self.path = path
        self.publish = publish or (lambda msg: None)
        try:
            self.cache: dict[str, dict[str, str]] = json.loads(path.read_text())
        except (OSError, ValueError):
            self.cache = {}
        self.claude = shutil.which("claude")
        self.task: asyncio.Task | None = None
        self.last_run = 0.0
        self.failed_at = 0.0
        self.error: str | None = None
        self.spent = 0.0

    def verdicts(self, goals: list[dict]) -> dict[str, str]:
        return self.cache.get(sig_of(goals), {}) if goals else {}

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def want(self, goals: list[dict], places: list[dict], projects: list[str]) -> bool:
        """Start a run for the places not sorted yet, if one may run now. Places: {key, app, site, title, secs, tab}."""
        if not goals or not places or self.running or not self.claude:
            return False
        now = time.time()
        if now - self.last_run < SORT_EVERY or now - self.failed_at < SORT_BACKOFF:
            return False
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return False
        self.last_run = now
        self.task = loop.create_task(self._run(list(goals), places[:MAX_SORT], projects))
        return True

    def prompt(self, goals: list[dict], places: list[dict], projects: list[str]) -> tuple[str, dict, dict]:
        alias = {f"g{i + 1}": g["id"] for i, g in enumerate(goals)}
        lines = [INSTRUCTIONS, "", "GOALS (id: goal):"]
        lines += [f"g{i + 1}: {g['text']}" for i, g in enumerate(goals)]
        if projects:
            lines += ["", "THEIR CODING PROJECTS (folder: what their agents are on, newest first):", *projects[:14]]
        lines += ["", "PLACES (id · app · site · window or tab title · time):"]
        ids = {}
        for k, p in enumerate(places):
            pid = f"p{k + 1}"
            ids[pid] = p["key"]
            spent = f"{round(p['secs'] / 60)} min" if p.get("secs", 0) >= 60 else ("open tab" if p.get("tab") else "under a minute")
            title = p.get("title") or ("(private window)" if p.get("hidden") else "(no title)")
            lines.append(f"{pid} · {p.get('app') or '?'} · {p.get('site') or '-'} · \"{title[:140]}\" · {spent}")
        schema = {
            "type": "object",
            "properties": {"places": {"type": "array", "items": {
                "type": "object",
                "properties": {"id": {"type": "string"}, "to": {"type": "string", "enum": [*alias, "elsewhere", "other"]}},
                "required": ["id", "to"]}}},
            "required": ["places"],
        }
        return "\n".join(lines), schema, {"alias": alias, "ids": ids}

    async def _run(self, goals: list[dict], places: list[dict], projects: list[str]) -> None:
        sig = sig_of(goals)
        text, schema, maps = self.prompt(goals, places, projects)
        env = {**os.environ, "AGENT_PLAYER_CHILD": "1"}
        try:
            proc = await asyncio.create_subprocess_exec(
                self.claude, "-p", "Sort the places on stdin.", "--model", MODEL, "--output-format", "json",
                "--tools", "", "--no-session-persistence", "--json-schema", json.dumps(schema),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=env, cwd=str(Path.home()))
            try:
                out, _ = await asyncio.wait_for(proc.communicate(text.encode()), timeout=120)
            except asyncio.TimeoutError:
                proc.kill()
                raise
            res = json.loads(out.decode() or "{}")
            got = (res.get("structured_output") or {}).get("places")
            if not isinstance(got, list):
                raise ValueError("no answer")
            self.spent += float(res.get("total_cost_usd") or 0)
        except (OSError, ValueError, asyncio.TimeoutError) as e:
            self.failed_at = time.time()
            self.error = f"couldn't sort the day: {type(e).__name__}"
            self.publish(dict(type="day", sorting=False))
            return
        verdicts = self.cache.setdefault(sig, {})
        for row in got:
            key = maps["ids"].get(str(row.get("id")))
            to = str(row.get("to"))
            if not key:
                continue
            if to in maps["alias"]:
                verdicts[key] = "g:" + maps["alias"][to]
            elif to in ("elsewhere", "other"):
                verdicts[key] = to
        # A place it skipped counts as other, so it isn't asked about again and again.
        for key in maps["ids"].values():
            verdicts.setdefault(key, "other")
        self.error = None
        # Keep the last few goal lists (switching back to one keeps its answers), each capped.
        if len(self.cache) > 4:
            for old in list(self.cache)[:-4]:
                if old != sig:
                    del self.cache[old]
        if len(verdicts) > 4000:
            self.cache[sig] = dict(list(verdicts.items())[-4000:])
        try:
            _write(self.path, self.cache)
        except OSError:
            pass
        self.publish(dict(type="day", sorting=False))


class Day:
    def __init__(self, data: Path, publish=None, projects=None):
        self.goals = Goals(data / "day" / "goals.json")
        self.sorter = Sorter(data / "day" / "sorted.json", publish)
        self.publish = publish or (lambda msg: None)
        self.projects = projects or (lambda: [])
        self.looked_at = 0.0

    def build(self, date: str | None = None, sort: bool = True) -> dict:
        now = time.time()
        date = date or day_key(now)
        act = read_activity(date) or {}
        goals = self.goals.list(date)
        verdicts = self.sorter.verdicts(goals)
        items = [i for i in act.get("items") or [] if isinstance(i, dict)]
        tabs_in = act.get("tabs") or {}
        tabs = [t for t in tabs_in.get("list") or [] if isinstance(t, dict)]
        gids = {g["id"] for g in goals}

        def lane(key: str, hidden: bool) -> str:
            if hidden or not goals:
                return "other"
            v = verdicts.get(key)
            if v is None:
                return "unsorted"
            if v.startswith("g:"):
                return v[2:] if v[2:] in gids else "unsorted"
            return v

        lanes: dict[str, dict] = {g["id"]: dict(secs=0.0, places=[], tabs=[], last=0.0) for g in goals}
        for name in LANES:
            lanes[name] = dict(secs=0.0, places=[], tabs=[], last=0.0)
        apps: dict[str, dict] = {}
        item_lane = []
        for it in items:
            key = key_of(it.get("bundle", ""), it.get("site", ""), it.get("title", ""))
            ln = lane(key, bool(it.get("hidden")))
            item_lane.append(ln)
            L = lanes[ln]
            secs = float(it.get("secs") or 0)
            L["secs"] += secs
            L["last"] = max(L["last"], float(it.get("last") or 0) * 1000)
            if secs >= 1:
                L["places"].append(dict(app=it.get("app", ""), site=it.get("site", ""), title=it.get("title", ""),
                                        secs=round(secs), hidden=bool(it.get("hidden"))))
            a = apps.setdefault(it.get("bundle") or it.get("app", ""), dict(app=it.get("app", ""), bundle=it.get("bundle", ""), secs=0.0, sites={}))
            a["secs"] += secs
            if it.get("site"):
                a["sites"][it["site"]] = a["sites"].get(it["site"], 0) + secs
        for t in tabs:
            key = key_of(t.get("bundle", ""), t.get("site", ""), t.get("title", ""))
            lanes[lane(key, False)]["tabs"].append(dict(title=t.get("title", ""), site=t.get("site", ""), url=t.get("url", ""),
                                                       browser=t.get("browser", ""), active=bool(t.get("active"))))
        for L in lanes.values():
            L["places"].sort(key=lambda p: -p["secs"])
            L["count"] = len(L["places"])
            L["places"] = L["places"][:12]
            L["secs"] = round(L["secs"])

        # What was in front, when, by lane: neighbouring spans of a lane join across gaps under 3 minutes.
        spans: list[list] = []
        for sp in act.get("spans") or []:
            if not (isinstance(sp, list) and len(sp) == 3):
                continue
            i = int(sp[2])
            if not 0 <= i < len(item_lane):
                continue
            ln, a, b = item_lane[i], sp[0] * 1000, sp[1] * 1000
            prev = next((s for s in reversed(spans) if s[2] == ln), None)
            if prev and a - prev[1] < JOIN_GAP_MS and spans[-1] is prev:
                prev[1] = max(prev[1], b)
            else:
                spans.append([a, b, ln])
        by_app = sorted(apps.values(), key=lambda a: -a["secs"])
        for a in by_app:
            a["secs"] = round(a["secs"])
            a["sites"] = [dict(site=s, secs=round(v)) for s, v in sorted(a["sites"].items(), key=lambda kv: -kv[1])[:5]]
        # With no goals yet, the lanes are the apps used most.
        app_spans = []
        if not goals and by_app:
            top = [a["bundle"] or a["app"] for a in by_app[:5]]
            for sp in act.get("spans") or []:
                i = int(sp[2]) if isinstance(sp, list) and len(sp) == 3 else -1
                if not 0 <= i < len(items):
                    continue
                b = items[i].get("bundle") or items[i].get("app", "")
                if b in top:
                    prev = next((s for s in reversed(app_spans) if s[2] == b), None)
                    if prev and sp[0] * 1000 - prev[1] < JOIN_GAP_MS and app_spans[-1] is prev:
                        prev[1] = max(prev[1], sp[1] * 1000)
                    else:
                        app_spans.append([sp[0] * 1000, sp[1] * 1000, b])

        cur = act.get("now") or {}
        seen_at = float(cur.get("at") or 0)
        live = seen_at and now - seen_at < STALE
        now_info = None
        if live and not cur.get("away") and 0 <= int(cur.get("item", -1)) < len(items):
            it = items[int(cur["item"])]
            now_info = dict(lane=item_lane[int(cur["item"])], app=it.get("app", ""), site=it.get("site", ""),
                            title="" if it.get("hidden") else it.get("title", ""), bundle=it.get("bundle", ""))

        sorting = False
        if sort and goals:
            self.looked_at = now
            want = []
            seen = set()
            for t in tabs:
                key = key_of(t.get("bundle", ""), t.get("site", ""), t.get("title", ""))
                if key not in verdicts and key not in seen:
                    seen.add(key)
                    want.append(dict(key=key, app=t.get("browser", ""), site=t.get("site", ""), title=t.get("title", ""), secs=0, tab=True))
            for it in sorted(items, key=lambda x: -float(x.get("secs") or 0)):
                key = key_of(it.get("bundle", ""), it.get("site", ""), it.get("title", ""))
                if it.get("hidden") or key in verdicts or key in seen or float(it.get("secs") or 0) < MIN_SECS:
                    continue
                seen.add(key)
                want.append(dict(key=key, app=it.get("app", ""), site=it.get("site", ""), title=it.get("title", ""), secs=float(it.get("secs") or 0)))
            # Time spent first, then the open tabs: what took the day matters most.
            want.sort(key=lambda p: (p.get("tab", False), -p["secs"]))
            if want:
                self.sorter.want(goals, want, self.projects())
        sorting = self.sorter.running

        gout = []
        for g in goals:
            L = lanes[g["id"]]
            gout.append(dict(id=g["id"], text=g["text"], done=g["done"], doneAt=g.get("doneAt"), created=g.get("created"),
                             secs=L["secs"], last=L["last"] or None, places=L["places"], count=L["count"], tabs=L["tabs"]))
        return dict(
            date=date, today=date == day_key(now), now=now * 1000, start=day_start(date) * 1000,
            tracking=dict(on=bool(live), at=seen_at * 1000 or None, away=bool(cur.get("away")) if live else None,
                          since=float((items[0].get("first") if items else 0) or 0) * 1000 or None),
            goals=gout,
            elsewhere={k: lanes["elsewhere"][k] for k in ("secs", "places", "tabs", "count", "last")},
            other={k: lanes["other"][k] for k in ("secs", "places", "tabs", "count", "last")},
            unsorted={k: lanes["unsorted"][k] for k in ("secs", "places", "tabs", "count", "last")},
            active=round(float(act.get("active") or 0)),
            apps=by_app[:10],
            spans=spans, appSpans=app_spans,
            current=now_info,
            tabs=dict(at=float(tabs_in.get("at") or 0) * 1000 or None, count=len(tabs)),
            sorting=sorting, sortError=self.sorter.error,
        )

    def summary(self, date: str | None = None) -> str:
        """The day in a few plain lines, for Vesper."""
        d = self.build(date, sort=True)
        mins = lambda s: f"{s // 3600} h {s % 3600 // 60} min" if s >= 3600 else f"{max(0, s) // 60} min"
        out = [f"Today ({d['date']}): {mins(d['active'])} at the Mac" + ("" if d["tracking"]["on"] else " (Vesper isn't tracking right now)") + "."]
        if not d["goals"]:
            out.append("No goals set for today.")
        for k, g in enumerate(d["goals"], 1):
            top = ", ".join(f"{p['title'] or p['site'] or p['app']} ({mins(p['secs'])})" for p in g["places"][:3])
            out.append(f"Goal {k}{' (done)' if g['done'] else ''}: {g['text']} [id {g['id']}] — {mins(g['secs'])}"
                       + (f"; mostly {top}" if top else "; nothing yet") + (f"; {len(g['tabs'])} open tabs for it" if g["tabs"] else "") + ".")
        if d["goals"]:
            e = d["elsewhere"]
            top = ", ".join(f"{p['site'] or p['app']} {mins(p['secs'])}" for p in e["places"][:4])
            out.append(f"On none of the goals: {mins(e['secs'])}" + (f" ({top})" if top else "") + (f"; {len(e['tabs'])} open tabs on none of them" if e["tabs"] else "") + ".")
            if d["unsorted"]["secs"] > 60:
                out.append(f"Not sorted yet: {mins(d['unsorted']['secs'])}.")
        apps = ", ".join(f"{a['app']} {mins(a['secs'])}" for a in d["apps"][:6] if a["secs"] >= 60)
        if apps:
            out.append(f"By app: {apps}.")
        if d["current"]:
            c = d["current"]
            out.append(f"In front now: {c['app']}" + (f" · {c['site']}" if c["site"] else "") + (f" · “{c['title'][:80]}”" if c["title"] else "") + ".")
        return "\n".join(out)
