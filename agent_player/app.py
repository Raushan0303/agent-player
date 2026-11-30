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
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .broker import Broker
from .runner import MODES, Runner
from .sessions import SessionStore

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
runner = Runner(broker)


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
    return dict(items=store.list(), goals=goals, runs=[r.view() for r in runner.runs.values()])


@app.get("/api/sessions/{sid}")
def get_session(sid: str, since: int = 0):
    s = store.get(sid)
    if not s:
        raise HTTPException(404, "unknown session")
    d = s.detail(max(0, since))
    d["goal"] = _load("goals.json", {}).get(sid)
    return d


@app.get("/api/sessions/{sid}/steps/{i}")
def get_step(sid: str, i: int):
    s = store.get(sid)
    st = s.full_step(i) if s else None
    if not st:
        raise HTTPException(404, "unknown step")
    return st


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
    budget: int = Field(default=0, ge=0)  # tokens; 0 = none


@app.put("/api/goals/{sid}")
def put_goal(sid: str, goal: Goal):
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


# ---- static UI -----------------------------------------------------------
app.mount("/static", StaticFiles(directory=WEB), name="static")


@app.get("/")
def index():
    return FileResponse(WEB / "index.html")
