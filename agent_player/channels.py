"""Channels: one per project, and the one list of what waits on you.

A project is the outermost folder any session runs in (work in a sub-folder counts toward it),
the same rule Vesper Core uses. Work run from a shallow folder (the home folder, a top-level
folder) lands in "personal".

Each channel reads like a chat: what you asked in that project, newest last, with what came of
it, written from the session briefs (briefs.py). Nothing is posted while a session is still
working: a session shows up again when it has finished, failed, or needs you.

The needs-you list is ranked by what each answer would unblock:
  1. the sessions it holds up: itself, plus sessions whose brief names its project as something
     they are waiting on, plus (when it is the only one waiting in its project) the sessions there
     that wait on another session;
  2. then how many things that session itself is waiting on you for;
  3. then the newest first.
Asks from the last two days come before older ones, which are kept apart as "waiting longer".

What you tell the project itself, and its coordinator's plan with each job's state, come from
coordinator.py and sit in the same feed. A session's ask that a coordinator job sent is shown
under that job, not again as yours.
"""

from __future__ import annotations

import os
import re

from .briefs import _turns
from .sessions import clip

WEEK_MS = 7 * 86_400_000
PERMISSION_FRESH_MS = 2000
TEMP = re.compile(r"^/(?:private/)?(?:tmp|var/folders)/")
PERSONAL = "personal"
POSTS = 80
FRESH_MS = 2 * 86_400_000


def _deep(cwd: str) -> bool:
    return len(cwd.rstrip("/").split("/")) >= 5  # /Users/<you>/<area>/<project>


def roots(cwds) -> list[str]:
    """The outermost deep folder of each group: /…/video-studio/backend belongs to /…/video-studio."""
    out: list[str] = []
    for c in sorted({c.rstrip("/") for c in cwds if c and _deep(c)}, key=len):
        if not any(c == r or c.startswith(r + "/") for r in out):
            out.append(c)
    return out


def root_of(cwd: str, rs: list[str]) -> str | None:
    cwd = (cwd or "").rstrip("/")
    return next((r for r in rs if cwd == r or cwd.startswith(r + "/")), None)


def state_of(sm: dict, now: float) -> str:
    """needs · working · failed · review · quiet. A session still working is only ever "working"."""
    att = sm.get("attention") or {}
    if att.get("kind") == "permission" and (att.get("t") or 0) > (sm.get("updatedAt") or 0) - PERMISSION_FRESH_MS:
        return "needs"  # a permission prompt is up: it is stopped until you answer
    if sm.get("status") in ("running", "stalled"):
        return "working"
    b = sm.get("brief") or {}
    st = b.get("status")
    if st == "needs_you":
        return "needs"
    if st == "failed":
        return "failed"
    if st == "done" and not b.get("reviewed"):
        return "review"
    return "quiet"


def _words(name: str) -> list[str]:
    n = name.lower()
    return list({n, n.replace("-", " "), n.replace("-", ""), n.replace("_", " ")})


def _mentions(text: str, name: str) -> bool:
    t = " " + re.sub(r"[^a-z0-9]+", " ", text.lower()) + " "
    return any(" " + re.sub(r"[^a-z0-9]+", " ", w).strip() + " " in t for w in _words(name) if len(w) >= 3)


def _open(deps: list[dict], on: str) -> list[dict]:
    return [d for d in deps or [] if d.get("on") == on and d.get("state") in ("waiting", "blocked")]


def _session_row(sm: dict, state: str) -> dict:
    b = sm.get("brief") or {}
    return dict(
        id=sm["id"], task=clip(b.get("task") or sm.get("title") or "Untitled session", 80), state=state,
        headline=clip(b.get("headline") or "", 240), host=sm.get("entrypoint") or "", updatedAt=sm.get("updatedAt"),
        startedAt=sm.get("startedAt"), cost=round(sm.get("cost") or 0, 3),
        helpers=((sm.get("team") or {}).get("running") or 0) if state == "working" else 0,
    )


def _posts(s, sm: dict, state: str, full: dict | None = None) -> list[dict]:
    """What you asked in this session and what came of it, then where it stands if it needs you,
    failed or waits for your review. Nothing for a session that is still working."""
    b = full or sm.get("brief") or {}  # the full brief has each ask; the summary only counts them
    task = clip(b.get("task") or sm.get("title") or "Untitled session", 80)
    base = dict(sid=sm["id"], task=task)
    turns = _turns(s) if s is not None else []
    out = []
    for a in b.get("asks") or []:
        if a.get("status") in ("dropped", "superseded"):
            continue
        k = (a.get("turn") or 0) - 1
        t = turns[k].get("t") if 0 <= k < len(turns) else None
        status = a.get("status")
        if status in ("working", "needs_you") and state != "working":
            status = "needs_you" if state == "needs" else "stopped"
        out.append(dict(base, type="ask", t=t or sm.get("startedAt"), text=clip(a.get("ask") or "", 600),
                        status=status, result=clip(a.get("result") or "", 900)))
    if not out and not b:
        out.append(dict(base, type="ask", t=sm.get("startedAt"), text=clip(sm.get("title") or "", 600), status="working" if state == "working" else "unknown", result=""))
    t = sm.get("updatedAt")
    if state == "needs":
        att = sm.get("attention") or {}
        if att.get("kind") == "permission" and (att.get("t") or 0) > (sm.get("updatedAt") or 0) - PERMISSION_FRESH_MS:
            out.append(dict(base, type="needs", t=att.get("t") or t, permission=True, ask=clip(att.get("text") or "a tool", 300),
                            why="It is stopped until you allow or deny it.", options=[]))
        else:
            n = b.get("needs_you") or {}
            out.append(dict(base, type="needs", t=t, permission=False, ask=clip(n.get("ask") or b.get("headline") or "", 500),
                            why=clip(n.get("why") or "", 300), options=[clip(o, 120) for o in (n.get("options") or [])[:4]],
                            owed=[clip(d.get("what") or "", 120) for d in _open(b.get("dependencies"), "you")][:6]))
    elif state == "failed":
        out.append(dict(base, type="failed", t=t, text=clip(b.get("headline") or "", 400)))
    elif state == "review":
        out.append(dict(base, type="review", t=t, text=clip(b.get("headline") or "", 400), check=clip(b.get("review") or "", 400)))
    return out


SENT_MATCH_MS = 120_000  # an ask this close to when a job was sent to that session is the job's own


def _thread_posts(msgs: list[dict]) -> list[dict]:
    out = []
    for m in msgs:
        if m.get("who") == "you":
            out.append(dict(type="said", id=m["id"], t=m.get("t"), text=m.get("text") or ""))
        elif m.get("who") == "coordinator":
            out.append(dict(type="coord", id=m["id"], t=m.get("t"), status=m.get("status"), reply=m.get("reply") or "",
                            question=m.get("question") or "", error=m.get("error") or "", cost=m.get("cost"),
                            jobs=[dict(n=j["n"], kind=j["kind"], title=j["title"], task=j.get("task"), why=j.get("why") or "",
                                       mode=j["mode"], model=j["model"], after=j.get("after") or [], status=j["status"],
                                       sessionId=j.get("sessionId") or j.get("session"), forked=bool(j.get("forked")),
                                       result=clip(j.get("result") or "", 1200), cost=j.get("cost"),
                                       startedAt=j.get("startedAt"), endedAt=j.get("endedAt")) for j in m.get("jobs") or []]))
    return out


def _groups(store, summaries: list[dict], now: float, home: str) -> dict[str, dict]:
    """This week's sessions, grouped by project: {project id: {id, name, path, items: [(summary, session, state)]}}."""
    recent = []
    for sm in summaries:
        cwd = sm.get("cwd") or ""
        if TEMP.match(cwd):
            continue
        s = store.get(sm["id"]) if store is not None else None
        if s is not None and getattr(s, "sidechain", False):
            continue
        st = state_of(sm, now)
        if now - (sm.get("updatedAt") or 0) > WEEK_MS:
            continue  # the same week Vesper Core shows (and can send to)
        recent.append((sm, s, st))
    rs = roots(sm.get("cwd") for sm, _, _ in recent)
    groups: dict[str, dict] = {}
    for sm, s, st in recent:
        root = root_of(sm.get("cwd") or "", rs)
        key = root or PERSONAL
        g = groups.setdefault(key, dict(id=key, name=os.path.basename(root) if root else PERSONAL,
                                        path=(root or home).replace(home, "~", 1), items=[]))
        g["items"].append((sm, s, st))

    # Names must be unique to be spoken and linked: two "backend" folders get their parent's name.
    seen: dict[str, int] = {}
    for g in groups.values():
        seen[g["name"]] = seen.get(g["name"], 0) + 1
    for g in groups.values():
        if seen[g["name"]] > 1 and g["id"] != PERSONAL:
            g["name"] = "/".join(g["id"].split("/")[-2:])
    return groups


def list_projects(store, summaries: list[dict], now: float, home: str | None = None) -> list[dict]:
    """The projects only, without their feeds: what Vesper needs to address one, in milliseconds."""
    home = (home or os.path.expanduser("~")).rstrip("/")
    out = []
    for g in _groups(store, summaries, now, home).values():
        states = [st for _, _, st in g["items"]]
        out.append(dict(id=g["id"], name=g["name"], path=g["path"], sessions=len(states),
                        counts={k: states.count(k) for k in ("needs", "working", "failed", "review", "quiet")},
                        lastAt=max((sm.get("updatedAt") or 0) for sm, _, _ in g["items"])))
    out.sort(key=lambda p: (p["name"] == PERSONAL, -p["lastAt"]))
    return out


def build(store, summaries: list[dict], now: float, home: str | None = None, briefs=None, coordinator=None) -> dict:
    full = lambda sid: ((briefs.get(sid) if briefs is not None else None) or {}).get("brief")
    sent = coordinator.dispatched() if coordinator is not None else {}
    own = lambda p: p["type"] == "ask" and any(abs((p.get("t") or 0) - t) < SENT_MATCH_MS for t in sent.get(p["sid"], ()))
    home = (home or os.path.expanduser("~")).rstrip("/")
    groups = _groups(store, summaries, now, home)

    needs = [(g, sm, st) for g in groups.values() for sm, _, st in g["items"] if st == "needs"]
    inbox = []
    for g, sm, _ in needs:
        b = sm.get("brief") or {}
        held = {sm["id"]: _session_row(sm, "needs")["task"]}
        for g2 in groups.values():
            for sm2, _, st2 in g2["items"]:
                if sm2["id"] in held or st2 == "quiet":
                    continue
                deps = (sm2.get("brief") or {}).get("dependencies") or []
                waits = _open(deps, "other_session") + _open(deps, "outside")
                if g2 is not g and any(_mentions((d.get("what") or "") + " " + (d.get("detail") or ""), g["name"]) for d in waits):
                    held[sm2["id"]] = _session_row(sm2, st2)["task"]
        alone = sum(1 for _, _, x in g["items"] if x == "needs") == 1
        if alone:
            for sm2, _, st2 in g["items"]:
                if sm2["id"] not in held and st2 != "quiet" and _open((sm2.get("brief") or {}).get("dependencies"), "other_session"):
                    held[sm2["id"]] = _session_row(sm2, st2)["task"]
        post = next(p for p in _posts(None, sm, "needs") if p["type"] == "needs")
        owed = len(_open(b.get("dependencies"), "you"))
        since = sm.get("updatedAt") or 0
        inbox.append(dict(post, project=g["name"], channel=g["id"], since=since, fresh=now - since <= FRESH_MS,
                          holds=len(held), held=[t for i, t in held.items() if i != sm["id"]][:5], owedCount=owed))
    inbox.sort(key=lambda x: (not x["fresh"], -x["holds"], -x["owedCount"], -(x["since"] or 0)))
    rank = {x["sid"]: i for i, x in enumerate(inbox)}

    projects = []
    for g in groups.values():
        rows = sorted((_session_row(sm, st) for sm, _, st in g["items"]),
                      key=lambda r: (["needs", "working", "failed", "review", "quiet"].index(r["state"]), -(r["updatedAt"] or 0)))
        posts = [p for sm, s, st in g["items"] for p in _posts(s, sm, st, full(sm["id"])) if not own(p)]
        if coordinator is not None:
            posts += _thread_posts(coordinator.thread(g["id"]))
        posts.sort(key=lambda p: p.get("t") or 0)
        counts = {k: sum(1 for r in rows if r["state"] == k) for k in ("needs", "working", "failed", "review", "quiet")}
        top = min((rank[r["id"]] for r in rows if r["id"] in rank), default=None)
        jobs = [j for p in posts if p["type"] == "coord" for j in p["jobs"]]
        agents = dict(running=sum(1 for j in jobs if j["status"] in ("running", "starting")),
                      queued=sum(1 for j in jobs if j["status"] in ("waiting", "queued")),
                      thinking=any(p["type"] == "coord" and p["status"] == "thinking" for p in posts))
        projects.append(dict(id=g["id"], name=g["name"], path=g["path"], sessions=rows, counts=counts, agents=agents,
                             lastAt=max((r["updatedAt"] or 0) for r in rows), top=top, posts=posts[-POSTS:]))
    projects.sort(key=lambda p: (p["top"] is None, p["top"] if p["top"] is not None else 0, p["name"] == PERSONAL, -p["lastAt"]))
    return dict(projects=projects, inbox=inbox, t=now)
