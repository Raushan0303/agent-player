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

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .broker import Broker
from .missions import MissionManager
from .repomap import RepoMaps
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
    yield
    task.cancel()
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


@app.get("/")
def index():
    return FileResponse(WEB / "index.html")
