"""Agent Player — one control room for every Claude Code session on this machine.

REST for commands, Server-Sent Events for everything live. Binds to
127.0.0.1 only; mutating routes also require a custom header so a random web
page can't drive your agents (cross-origin custom headers force a CORS
preflight, which this server never approves).
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .broker import Broker
from .missions import MissionManager
from .repomap import RepoMaps
from .briefs import Briefs
from . import hooks as cc_hooks
from .runner import MODES, Runner
from .sessions import SUMMARY_HOOKS, SessionStore

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
DATA = ROOT / "data"
PROJECTS = Path(os.environ.get("CLAUDE_PROJECTS_DIR", Path.home() / ".claude" / "projects"))
SCAN_EVERY = 1.0  # s — stat()ing ~100 files is microseconds
STATUS_EVERY = 5.0  # s — statuses drift with time even when files don't change

DEFAULT_PLAYBOOK = """You are working as a single principal engineer who owns this codebase end to end.
- Before building, restate the goal in one line and list the smallest set of steps that reaches it.
- Prefer the smallest correct change. Read only what you need (targeted reads, not whole trees).
- Verify every change by running it (tests, build, or the app) and report the actual output.
- Keep context lean: summarize large outputs, delegate broad searches to a subagent.
- End with: what changed, how it was verified, what is left."""

store = SessionStore(PROJECTS)
broker = Broker()
runner = Runner(broker, DATA)
repomaps = RepoMaps(runner, broker, DATA)


def _load(name: str, default):
    try:
        return json.loads((DATA / name).read_text())
    except (OSError, ValueError):
        return default


def _save(name: str, value) -> None:
    DATA.mkdir(exist_ok=True)
    tmp = DATA / f".{name}.tmp"
    tmp.write_text(json.dumps(value, indent=2))
    tmp.replace(DATA / name)


CACHE = DATA / "cache.pkl"
CACHE_EVERY = 60.0  # s


def _publish(ids) -> None:
    items = [store.sessions[i].summary() for i in ids if i in store.sessions and store.sessions[i].steps]
    if items:
        broker.publish(dict(type="sessions", items=items))


async def _first_pass() -> None:
    """Newest files first, one at a time, so live sessions appear in seconds
    even when ~/.claude holds gigabytes of history."""
    files = await asyncio.to_thread(store.files)
    for n, (_, path, kind) in enumerate(files):
        try:
            sid = await asyncio.to_thread(store.ingest, path, kind)
        except OSError:
            continue
        if sid:
            _publish([sid])
        broker.publish(dict(type="progress", done=n + 1, total=len(files)))
    store.ready = True
    await asyncio.to_thread(store.save, CACHE)


async def _watch() -> None:
    await asyncio.to_thread(store.load, CACHE)
    await _first_pass()
    since_status = since_cache = 0.0
    while True:
        try:
            changed = await asyncio.to_thread(store.scan)
            _publish(changed)
            since_status += SCAN_EVERY
            since_cache += SCAN_EVERY
            if since_status >= STATUS_EVERY:
                since_status = 0
                broker.publish(dict(type="sessions", items=store.list(), full=True))
            if since_cache >= CACHE_EVERY and changed:
                since_cache = 0
                await asyncio.to_thread(store.save, CACHE)
        except Exception as e:  # keep watching; surface the error to the UI
            broker.publish(dict(type="error", message=f"scan failed: {e}"))
        await asyncio.sleep(SCAN_EVERY)


@asynccontextmanager
async def lifespan(_: FastAPI):
    task = asyncio.create_task(_watch())
    btask = asyncio.create_task(briefs.run())
    stask = asyncio.create_task(stage.watch())
    yield
    task.cancel()
    btask.cancel()
    stask.cancel()
    if store.ready:
        store.save(CACHE)


app = FastAPI(title="Agent Player", lifespan=lifespan)


@app.middleware("http")
async def guard(request: Request, call_next):
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        origin = request.headers.get("origin")
        host = request.headers.get("host", "")
        if request.headers.get("x-agent-player") != "1" or (origin and origin.split("//", 1)[-1] != host):
            from fastapi.responses import JSONResponse

            return JSONResponse({"detail": "forbidden"}, status_code=403)
    return await call_next(request)


# ---- read --------------------------------------------------------------
@app.get("/api/sessions")
def list_sessions():
    goals = _load("goals.json", {})
    return dict(items=store.list(), goals=goals, runs=[r.view() for r in runner.runs.values()], missions=missions.list())


def _channels() -> dict:
    from . import channels

    return channels.build(store, store.list(), time.time() * 1000, briefs=briefs, coordinator=coordinator)


@app.get("/api/channels")
def list_channels():
    """One channel per project and the ranked list of what waits on you (channels.py)."""
    return _channels()


class ChannelAsk(BaseModel):
    project: str = Field(min_length=1, max_length=1000)
    text: str = Field(min_length=1, max_length=8000)


@app.post("/api/channels/ask")
async def channel_ask(body: ChannelAsk):
    """Talk to the project: its coordinator decides which sessions do the work (coordinator.py)."""
    try:
        return await coordinator.ask(body.project, body.text.strip())
    except LookupError:
        raise HTTPException(404, "unknown project")


@app.get("/api/channels/list")
def channel_list():
    """The projects you can talk to, without their feeds (for Vesper)."""
    from . import channels

    return dict(projects=channels.list_projects(store, store.list(), time.time() * 1000))


@app.get("/api/channels/message")
def channel_message(project: str, id: str):
    """One coordinator message, to follow its answer and its jobs."""
    m = coordinator._find(project, id)
    if not m:
        raise HTTPException(404, "unknown message")
    return m


class ChannelStop(BaseModel):
    project: str
    msg: str
    job: int | None = None


@app.post("/api/channels/stop")
async def channel_stop(body: ChannelStop):
    return dict(stopped=await coordinator.stop(body.project, body.msg, body.job))


@app.get("/api/sessions/{sid}")
def get_session(sid: str, since: int = 0):
    s = store.get(sid)
    if not s:
        raise HTTPException(404, "unknown session")
    d = s.detail(max(0, since))
    d["goal"] = _load("goals.json", {}).get(sid)
    return d


@app.get("/api/sessions/{sid}/team")
def get_team(sid: str):
    s = store.get(sid)
    if not s:
        raise HTTPException(404, "unknown session")
    return s.team()


def _agent(sid: str, aid: str):
    s = store.get(sid)
    sub = s.subagents.get(aid) if s else None
    if not sub:
        raise HTTPException(404, "unknown agent")
    return s, sub


@app.get("/api/sessions/{sid}/agents/{aid}")
def get_agent(sid: str, aid: str):
    s, sub = _agent(sid, aid)
    d = sub.detail()
    d.update(card=sub.agent_card(time.time() * 1000), parent=dict(id=sid, title=s.title, projectName=s.summary()["projectName"]))
    d["title"] = sub.meta.get("description") or d["title"]
    return d


@app.get("/api/sessions/{sid}/agents/{aid}/steps/{i}")
def get_agent_step(sid: str, aid: str, i: int):
    _, sub = _agent(sid, aid)
    st = sub.full_step(i)
    if not st:
        raise HTTPException(404, "unknown step")
    return st


@app.get("/api/sessions/{sid}/steps/{i}")
def get_step(sid: str, i: int):
    s = store.get(sid)
    st = s.full_step(i) if s else None
    if not st:
        raise HTTPException(404, "unknown step")
    return st


@app.get("/api/sessions/{sid}/xrepo")
def get_xrepo(sid: str):
    """Everything this session (and its subagents) touched outside its own folder, grouped by repo."""
    s = store.get(sid)
    if not s:
        raise HTTPException(404, "unknown session")
    known = _known_cwds()
    repos = s.cross_repo()
    for r in repos:
        r["known"] = r["root"] in known
    names = {aid: (x.meta.get("description") or x.meta.get("agentType") or aid[:7]) for aid, x in s.subagents.items()}
    return dict(id=sid, home=s.cwd, homeName=os.path.basename(s.cwd or ""), repos=repos, agents=names)


@app.get("/api/sessions/{sid}/xrepo/diff")
def get_xrepo_diff(sid: str, path: str):
    """The file's net change right now in its own repo (git diff vs HEAD), whatever made it.
    Only for files this session touched, so this can't be used to read arbitrary files."""
    import subprocess

    s = store.get(sid)
    if not s:
        raise HTTPException(404, "unknown session")
    repo = next((r for r in s.cross_repo() if any(f["path"] == path for f in r["files"])), None)
    if not repo:
        raise HTTPException(404, "this session did not touch that file")
    root, rel = repo["root"], os.path.relpath(path, repo["root"])

    def git(*a):
        try:
            return subprocess.run(["git", "-C", root, *a], capture_output=True, text=True, timeout=8).stdout
        except (OSError, subprocess.SubprocessError):
            return ""

    exists = os.path.exists(path)
    if not os.path.exists(os.path.join(root, ".git")):
        return dict(path=path, rel=rel, root=root, git=False, state="no git", patch=None, exists=exists)
    st = git("status", "--porcelain", "--", rel).strip()
    state = "untracked" if st.startswith("??") else "deleted" if not exists else "modified" if st else "clean"
    if state == "untracked":
        try:
            patch = "\n".join("+" + l for l in Path(path).read_text(errors="replace").splitlines()[:2000])
        except OSError:
            patch = ""
    else:
        patch = git("diff", "HEAD", "--", rel)[:60_000]
    last = git("log", "-1", "--format=%h %ar %s", "--", rel).strip()
    return dict(path=path, rel=rel, root=root, git=True, state=state, patch=patch, lastCommit=last, exists=exists,
                branch=git("rev-parse", "--abbrev-ref", "HEAD").strip())


@app.get("/api/events")
async def events(request: Request):
    q = broker.subscribe()

    async def stream():
        try:
            yield "retry: 2000\n\n"
            while not await request.is_disconnected():
                try:
                    data = await asyncio.wait_for(q.get(), timeout=15)
                    yield f"data: {data}\n\n"
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
        finally:
            broker.unsubscribe(q)

    return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---- command -----------------------------------------------------------
class Command(BaseModel):
    prompt: str = Field(min_length=1, max_length=20_000)
    mode: str = "discuss"
    fork: bool = False


class NewSession(Command):
    cwd: str


def _known_cwds() -> set[str]:
    return {s.cwd for s in store.sessions.values() if s.cwd}


@app.post("/api/sessions/{sid}/command")
async def command(sid: str, body: Command):
    s = store.get(sid)
    if not s or not s.cwd:
        raise HTTPException(404, "unknown session")
    if body.mode not in MODES:
        raise HTTPException(400, "bad mode")
    try:
        run = await runner.start(cwd=s.cwd, prompt=body.prompt, mode=body.mode, resume=sid, fork=body.fork, playbook=None)
    except (RuntimeError, OSError) as e:
        raise HTTPException(500, str(e))
    return run.view()


@app.post("/api/projects/command")
async def new_session(body: NewSession):
    if body.cwd not in _known_cwds() or not Path(body.cwd).is_dir():
        raise HTTPException(400, "unknown project")
    if body.mode not in MODES:
        raise HTTPException(400, "bad mode")
    playbook = _load("settings.json", {}).get("playbook", DEFAULT_PLAYBOOK)
    try:
        run = await runner.start(cwd=body.cwd, prompt=body.prompt, mode=body.mode, resume=None, fork=False, playbook=playbook)
    except (RuntimeError, OSError) as e:
        raise HTTPException(500, str(e))
    return run.view()


@app.post("/api/runs/{rid}/stop")
async def stop(rid: str):
    return dict(stopped=await runner.stop(rid))


# ---- goals & playbook ----------------------------------------------------
class Goal(BaseModel):
    text: str = Field(default="", max_length=2000)
    budget: float = Field(default=0, ge=0)  # USD; 0 = none


@app.put("/api/goals/{sid}")
async def put_goal(sid: str, goal: Goal):
    goals = _load("goals.json", {})
    goals[sid] = goal.model_dump()
    _save("goals.json", goals)
    broker.publish(dict(type="goal", sessionId=sid, goal=goals[sid]))
    return goals[sid]


class Settings(BaseModel):
    playbook: str = Field(max_length=10_000)


@app.get("/api/settings")
def get_settings():
    return dict(playbook=_load("settings.json", {}).get("playbook", DEFAULT_PLAYBOOK))


@app.put("/api/settings")
def put_settings(body: Settings):
    _save("settings.json", body.model_dump())
    return body.model_dump()


# ---- missions ------------------------------------------------------------
missions = MissionManager(broker, runner, store, DATA, lambda: _load("settings.json", {}).get("playbook", DEFAULT_PLAYBOOK))


def _overlay(sm: dict) -> None:
    """Sessions this app launched headlessly never wait on you: when their run ends, they're done.
    Mission-owned sessions are marked so the floor can fold them into their mission."""
    info = runner.launched.get(sm["id"])
    owner = info.get("tag") if info else None
    if not info:  # launched before the ledger existed: recognise our own prompts
        s = store.get(sm["id"])
        fp = (s.first_prompt or "") if s else ""
        if fp.startswith(("Plan this mission.", "You are executing ONE milestone", "Map how this codebase serves requests.")):
            info = dict(active=False)
    if not owner:
        for m in missions.missions.values():
            if any(a.get("sessionId") == sm["id"] for x in m["milestones"] for a in x["attempts"]) or m.get("planSession") == sm["id"]:
                owner, info = dict(mission=m["id"]), info or dict(active=False)
                break
    if info:
        sm["headless"] = True
        sm["owner"] = owner
        if not info.get("active") and sm["status"] in ("waiting", "stalled", "running"):
            sm["status"] = "idle"


SUMMARY_HOOKS.append(_overlay)


class NewMission(BaseModel):
    goal: str = Field(min_length=3, max_length=5000)
    done: list[str] = []
    cwd: str
    mode: str = "auto"
    budget: float = Field(default=0, ge=0)


@app.get("/api/missions")
def list_missions():
    return dict(items=missions.list())


@app.post("/api/missions")
async def create_mission(body: NewMission):
    if body.cwd not in _known_cwds() or not Path(body.cwd).is_dir():
        raise HTTPException(400, "unknown project")
    if body.mode not in ("auto", "build"):
        raise HTTPException(400, "bad mode")
    return await missions.create(goal=body.goal, done=body.done, cwd=body.cwd, mode=body.mode, budget=body.budget)


def _mission(mid: str):
    if mid not in missions.missions:
        raise HTTPException(404, "unknown mission")


@app.put("/api/missions/{mid}")
async def update_mission(mid: str, patch: dict):
    _mission(mid)
    try:
        return missions.update(mid, patch)
    except ValueError as e:
        raise HTTPException(409, str(e))


class Resume(BaseModel):
    hint: str | None = Field(default=None, max_length=4000)


@app.post("/api/missions/{mid}/start")
async def start_mission(mid: str, body: Resume):
    _mission(mid)
    try:
        return missions.start(mid, body.hint)
    except ValueError as e:
        raise HTTPException(409, str(e))


class Pause(BaseModel):
    hard: bool = False


@app.post("/api/missions/{mid}/pause")
async def pause_mission(mid: str, body: Pause):
    _mission(mid)
    return missions.pause(mid, body.hard)


@app.delete("/api/missions/{mid}")
async def delete_mission(mid: str):
    _mission(mid)
    missions.delete(mid)
    return dict(deleted=mid)


# ---- lessons: "teach it" writes to the project's CLAUDE.md, which every session loads
class Lesson(BaseModel):
    cwd: str
    text: str = Field(min_length=3, max_length=1000)


@app.post("/api/lessons")
def add_lesson(body: Lesson):
    if body.cwd not in _known_cwds():
        raise HTTPException(400, "unknown project")
    f = Path(body.cwd) / "CLAUDE.md"
    head = "## Lessons (from Agent Player)"
    text = f.read_text() if f.exists() else ""
    line = "- " + " ".join(body.text.split())
    if head not in text:
        text = text.rstrip() + ("\n\n" if text.strip() else "") + head + "\n"
    text = text.rstrip() + "\n" + line + "\n"
    f.write_text(text)
    return dict(file=str(f), line=line)


# ---- static UI -----------------------------------------------------------
app.mount("/static", StaticFiles(directory=WEB), name="static")


# ---- repo map --------------------------------------------------------------
class RepoReq(BaseModel):
    cwd: str


def _repo_cwd(cwd: str) -> str:
    if cwd not in _known_cwds() or not Path(cwd).is_dir():
        raise HTTPException(404, "unknown project")
    return cwd


@app.get("/api/repo")
async def get_repo(cwd: str, fresh: bool = False):
    return await asyncio.to_thread(repomaps.view, _repo_cwd(cwd), fresh)


@app.get("/api/files")
async def project_files(project: str, fresh: bool = False):
    """A project's folder for Core's Files view: every file with its size and when it last changed,
    and which ones aren't committed yet."""
    from .repomap import MAX_FILES, changed_since

    root = _repo_cwd(project)
    sc = await asyncio.to_thread(repomaps.files, root, fresh)
    pending = await asyncio.to_thread(changed_since, root, "HEAD") if sc.get("git") else []
    home = str(Path.home())
    return dict(root=root, name=sc["name"], path=root.replace(home, "~", 1), files=sc["tree"], pending=pending[:3000],
                git=bool(sc.get("git")), branch=sc.get("branch"), lines=sc.get("lines"), langs=sc.get("langs"),
                truncated=len(sc["tree"]) >= MAX_FILES)


class Reveal(BaseModel):
    project: str
    path: str = ""


@app.post("/api/files/reveal")
def reveal_file(body: Reveal):
    """Show a project's file (or the folder itself) in Finder. Only inside the project."""
    import subprocess

    root = Path(_repo_cwd(body.project)).resolve()
    p = (root / body.path).resolve() if body.path else root
    try:
        p.relative_to(root)
    except ValueError:
        raise HTTPException(404, "not in this project")
    if not p.exists():
        raise HTTPException(404, "no such file")
    subprocess.run(["open", "-R", str(p)] if body.path else ["open", str(p)], timeout=5, check=False)
    return dict(ok=True)


@app.get("/api/repo/file")
def get_repo_file(cwd: str, path: str, line: int = 1, around: int = 40):
    """A window of a source file, for the endpoint inspector (read-only, inside the repo only)."""
    root = Path(_repo_cwd(cwd)).resolve()
    p = (root / path).resolve()
    try:
        p.relative_to(root)
        lines = p.read_text(errors="replace").splitlines()
    except (ValueError, OSError):
        raise HTTPException(404, "no such file")
    a = max(1, line - around // 4)
    b = min(len(lines), a + around)
    return dict(path=path, start=a, lines=lines[a - 1 : b], total=len(lines), abs=str(p))


@app.post("/api/repo/trace")
async def trace_repo(body: RepoReq):
    try:
        return await repomaps.start(_repo_cwd(body.cwd))
    except RuntimeError as e:
        raise HTTPException(409, str(e))


@app.post("/api/repo/trace/stop")
async def stop_trace(body: RepoReq):
    return dict(stopped=await repomaps.stop(_repo_cwd(body.cwd)))


# ---- attention: notifications, briefs, hooks --------------------------------
_recent_notes: dict[tuple, float] = {}


def _osascript(title: str, subtitle: str, text: str) -> None:
    import subprocess

    q = lambda x: str(x).replace("\\", "").replace('"', "'")[:220]
    script = f'display notification "{q(text)}" with title "{q(title)}" subtitle "{q(subtitle)}" sound name "Glass"'
    try:
        subprocess.Popen(["osascript", "-e", script], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        pass


_vesper_seen: list[float] = [0.0, 0.0]  # [checked at, running (1/0)]


def _vesper_running() -> bool:
    """Vesper shows its own glass card for every session event; then a second macOS banner is a duplicate."""
    import subprocess

    now = time.time()
    if now - _vesper_seen[0] > 15:
        try:
            found = subprocess.run(["pgrep", "-f", "Vesper.app/Contents/MacOS/Vesper$"], capture_output=True, timeout=2).returncode == 0
        except (OSError, subprocess.SubprocessError):
            found = False
        _vesper_seen[:] = [now, 1.0 if found else 0.0]
    return _vesper_seen[1] == 1.0


def notify_raw(title: str, text: str, url: str, project: str, kind: str = "info", sid: str | None = None, session_title: str = "") -> None:
    key = (sid or url, kind, (text or "")[:80])
    now = time.time()
    if now - _recent_notes.get(key, 0) < 90:
        return
    _recent_notes[key] = now
    broker.publish(dict(type="attention", kind=kind, title=title, text=text, url=url, project=project, sessionTitle=session_title, sessionId=sid, t=now * 1000))
    if (sid or kind in ("done", "failed")) and _vesper_running():
        return  # one notification: Vesper's card or voice (a project's "finished" has no session id)
    if _load("notify.json", {}).get("desktop", True):
        _osascript(f"Agent Player · {title}", f"{project} · {session_title}"[:120] if session_title else project, text or "")


def notify_session(sid: str, title: str, text: str, kind: str = "info") -> None:
    s = store.get(sid)
    if s and s.sidechain:
        return
    sm = s.summary() if s else {}
    notify_raw(title, text, f"#/s/{sid}", sm.get("projectName") or "", kind, sid, (sm.get("title") or "")[:60])


briefs = Briefs(store, broker, DATA, notify_session, owned=lambda sid: sid in runner.launched)
SUMMARY_HOOKS.append(briefs.overlay)

# The stage: Claude and Codex agents together, with Vesper's verdicts (see stage.py).
from . import stage  # noqa: E402

stage.attach(store, briefs, runner, broker, DATA, missions)
app.include_router(stage.router)

# The machine: which agent uses how much of this Mac and of the Claude and Codex quotas, and which
# sessions the chip draws (On) or leaves to Vesper (Off). See machine.py.
from . import machine as machine_mod  # noqa: E402

machine = machine_mod.Machine(machine_mod.Shown(DATA / "shown.json"))


@app.get("/api/machine")
def get_machine():
    return machine.snapshot(store, stage.codex, stage.tiles())


# The day: today's goals and where the time went, from what Vesper saw in front (see day.py).
from . import day as day_mod  # noqa: E402


def _day_projects() -> list[str]:
    """Each coding project and what its agents are on, newest first: helps sort a window to a goal."""
    seen: dict[str, str] = {}
    for sm in sorted(store.list(), key=lambda x: -(x.get("updatedAt") or 0)):
        name, cwd = sm.get("projectName") or "", str(sm.get("cwd") or "")
        if not name or name in seen or cwd.startswith(("/tmp/", "/private/tmp/", "/private/var/folders/", "/var/folders/")):
            continue
        b = sm.get("brief") or {}
        seen[name] = " ".join(str(b.get("task") or b.get("goal") or sm.get("title") or "").split())[:90]
        if len(seen) >= 14:
            break
    return [f"- {k}: {v}" for k, v in seen.items()]


day = day_mod.Day(DATA, publish=broker.publish, projects=_day_projects)
DATE_RE = r"^\d{4}-\d{2}-\d{2}$"


@app.get("/api/day")
def get_day(date: str | None = Query(default=None, pattern=DATE_RE), sort: bool = True):
    return day.build(date, sort=sort)


@app.get("/api/day/summary")
def get_day_summary():
    return dict(text=day.summary())


class GoalNew(BaseModel):
    text: str = Field(min_length=1, max_length=200)
    date: str | None = Field(default=None, pattern=DATE_RE)


class GoalEdit(BaseModel):
    text: str | None = Field(default=None, min_length=1, max_length=200)
    done: bool | None = None
    date: str | None = Field(default=None, pattern=DATE_RE)


@app.post("/api/day/goals")
def add_goal(body: GoalNew):
    try:
        g = day.goals.add(body.date or day_mod.day_key(), body.text)
    except ValueError as e:
        raise HTTPException(400, str(e))
    broker.publish(dict(type="day"))
    return g


@app.put("/api/day/goals/{gid}")
def edit_goal(gid: str, body: GoalEdit):
    try:
        g = day.goals.update(body.date or day_mod.day_key(), gid, text=body.text, done=body.done)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not g:
        raise HTTPException(404, "no such goal today")
    broker.publish(dict(type="day"))
    return g


@app.delete("/api/day/goals/{gid}")
def remove_goal(gid: str, date: str | None = Query(default=None, pattern=DATE_RE)):
    if not day.goals.remove(date or day_mod.day_key(), gid):
        raise HTTPException(404, "no such goal today")
    broker.publish(dict(type="day"))
    return dict(ok=True)


@app.post("/api/day/carry")
def carry_goals():
    added = day.goals.carry(day_mod.day_key())
    broker.publish(dict(type="day"))
    return dict(added=added)


class ShownReq(BaseModel):
    on: bool | None = None  # null: back to the rule (recent, latest in its project, or waiting on you)


@app.post("/api/sessions/{sid}/shown")
def set_shown(sid: str, body: ShownReq):
    if not store.get(sid) and not stage.codex.get(sid):
        raise HTTPException(404, "unknown session")
    key = sid if store.get(sid) else f"codex:{sid.removeprefix('codex:')}"
    machine.shown.set(key, body.on)
    machine.forget()
    broker.publish(dict(type="shown", sessionId=key, on=body.on))
    return dict(id=key, on=body.on)
missions.notify = lambda title, text, url, project: notify_raw(title, text, url, project, "mission")

# The project coordinator: you talk to the project, it routes the work to sessions (coordinator.py).
from .coordinator import Coordinator  # noqa: E402


def _project(pid: str) -> dict | None:
    return next((p for p in _channels()["projects"] if p["id"] == pid), None)


def _coordinator_note(m: dict, title: str, text: str, kind: str) -> None:
    from urllib.parse import quote

    notify_raw(f"{m.get('project') or 'Project'}: {title.lower()}", text, f"#/c/{quote(m.get('project') or '')}", m.get("project") or "", kind)


coordinator = Coordinator(runner, store, briefs, broker, DATA, _coordinator_note, _project,
                          playbook=lambda: _load("settings.json", {}).get("playbook", DEFAULT_PLAYBOOK))
briefs.quiet = coordinator.owns


@app.post("/api/hook")
async def hook(request: Request):
    try:
        payload = await request.json()
    except ValueError:
        return dict(ok=False)
    if isinstance(payload, dict):
        briefs.on_hook(payload)
    return dict(ok=True)


@app.get("/api/sessions/{sid}/context")
async def context_xray(sid: str):
    s = store.get(sid)
    if not s:
        raise HTTPException(404, "unknown session")
    from .context import xray
    from .sessions import window_for
    try:
        return await asyncio.to_thread(xray, s.tail.path, s.ctx, window_for(s.model), bool(s.sidechain))
    except OSError as e:
        raise HTTPException(500, str(e))


@app.get("/api/sessions/{sid}/brief")
def get_brief(sid: str):
    if not store.get(sid):
        raise HTTPException(404, "unknown session")
    rec = briefs.get(sid)
    return dict(rec or {}, stale=not rec or rec.get("key") != briefs.key(sid))


@app.post("/api/sessions/{sid}/brief")
async def refresh_brief(sid: str):
    if not store.get(sid):
        raise HTTPException(404, "unknown session")
    rec = await briefs.brief(sid, force=True)
    if not rec:
        raise HTTPException(502, "could not write a brief right now")
    return rec


@app.post("/api/sessions/{sid}/reviewed")
async def reviewed(sid: str):
    briefs.mark_reviewed(sid)
    s = store.get(sid)
    if s:
        broker.publish(dict(type="sessions", items=[s.summary()]))
    return dict(ok=True)


@app.get("/api/attention/settings")
def attention_settings():
    return dict(desktop=_load("notify.json", {}).get("desktop", True), hooks=cc_hooks.status(), briefSpend=round(briefs.spent, 4))


class AttentionSettings(BaseModel):
    desktop: bool


@app.put("/api/attention/settings")
def put_attention_settings(body: AttentionSettings):
    _save("notify.json", dict(desktop=body.desktop))
    return attention_settings()


@app.post("/api/hooks/install")
def install_hooks():
    return cc_hooks.install()


@app.post("/api/hooks/uninstall")
def uninstall_hooks():
    return cc_hooks.uninstall()


@app.post("/api/attention/test")
def test_notification():
    notify_raw("Test", "Notifications work. You'll see these when an agent needs you or finishes.", "#/", "Agent Player", "test")
    return dict(ok=True)


@app.get("/api/agents")
def agent_roster():
    """Every agent in one list: what it's doing now, its state, and what it's waiting on (see roster.py)."""
    from . import roster
    return roster.build(store, runner, missions)


@app.get("/")
def index():
    """Vesper Core: the live particle view of every agent (web/core)."""
    return FileResponse(WEB / "core" / "index.html")


@app.get("/tasks")
def tasks():
    """The plain task list and chat (also what phones get)."""
    return FileResponse(WEB / "vesper" / "index.html")


class VesperAsk(BaseModel):
    q: str = Field(min_length=1, max_length=2000)
    history: list[dict] = Field(default_factory=list, max_length=12)


@app.post("/api/vesper/ask")
async def vesper_ask(body: VesperAsk):
    from . import vesper
    try:
        return await vesper.ask(body.q, body.history, store.list())
    except (RuntimeError, OSError, ValueError) as e:
        raise HTTPException(502, str(e))


@app.get("/sw.js")
def service_worker():
    return FileResponse(WEB / "vesper" / "sw.js", media_type="text/javascript", headers={"Service-Worker-Allowed": "/"})


@app.get("/classic")
def classic():
    return FileResponse(WEB / "index.html")


# ---- Vesper: bring a project's editor window to the front ----------------------
EDITOR_BUNDLE = os.environ.get("AGENT_PLAYER_EDITOR", "com.exafunction.windsurf")  # Devin
BLOCKED_BUNDLES = {"net.whatsapp.WhatsApp", "ru.keepcoder.Telegram", "org.telegram.desktop"}  # never driven, ever


class Focus(BaseModel):
    cwd: str


_came_from: dict = {}  # the app you were in before Vesper took you somewhere ("take me back")


def _front_app() -> dict | None:
    """The frontmost app, via lsappinfo (needs no macOS permission)."""
    import subprocess
    try:
        asn = subprocess.run(["lsappinfo", "front"], capture_output=True, text=True, timeout=2).stdout.strip()
        out = subprocess.run(["lsappinfo", "info", "-only", "bundleid", "-only", "name", asn], capture_output=True, text=True, timeout=2).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    import re
    b = re.search(r'"CFBundleIdentifier"="([^"]+)"', out)
    n = re.search(r'"LSDisplayName"="([^"]+)"', out)
    return dict(bundle=b.group(1), name=n.group(1) if n else b.group(1)) if b else None


@app.post("/api/focus")
def focus(body: Focus):
    if body.cwd not in _known_cwds() or not Path(body.cwd).is_dir():
        raise HTTPException(400, "unknown project")
    if EDITOR_BUNDLE in BLOCKED_BUNDLES:
        raise HTTPException(403, "that app is off-limits")
    import subprocess
    front = _front_app()
    if front and front["bundle"] != EDITOR_BUNDLE:
        _came_from.clear()
        _came_from.update(front, t=time.time())
    subprocess.Popen(["open", "-b", EDITOR_BUNDLE, body.cwd], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return dict(ok=True, cameFrom=_came_from.get("name"))


@app.post("/api/back")
def back():
    """Return to the app you were using before Vesper took you somewhere."""
    if not _came_from:
        raise HTTPException(404, "I haven't taken you anywhere yet")
    if _came_from["bundle"] in BLOCKED_BUNDLES:
        raise HTTPException(403, f"You were in {_came_from['name']}; Vesper never opens it. Switch back yourself.")
    import subprocess
    subprocess.Popen(["open", "-b", _came_from["bundle"]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return dict(ok=True, name=_came_from["name"])
