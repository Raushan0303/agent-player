"""What Vesper knows about the user's agents.

Agent Player (http://127.0.0.1:7777) watches every Claude Code session on this Mac
and keeps a short brief for each: the task, where it stands, what it needs from
the user. For a deeper answer Vesper also reads the agent's own last messages from
its log in ~/.claude/projects and the project's README.
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from pathlib import Path
from urllib.parse import urlsplit

import aiohttp

BACKEND = "http://127.0.0.1:7777"
URL = re.compile(r"https?://[^\s)\]>\"'`,]+")
# Vesper never opens or touches these, whatever an agent wrote.
BLOCKED = ("whatsapp.com", "whatsapp.net", "wa.me", "telegram.org", "telegram.me", "t.me", "telegram.dog", "wa.link")

NEEDS = {"permission", "needs_you"}
STUCK = {"stalled", "blocked", "stuck", "failed"}


def blocked(url: str) -> bool:
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").rstrip(".").lower()
        return (parts.scheme not in ("http", "https") or not host or "%" in host
                or any(host == name or host.endswith("." + name) for name in BLOCKED))
    except ValueError:
        return True


def state(s: dict) -> str:
    """The same reading as the Mac app: needs you, done, stuck, working or idle."""
    kind = (s.get("attention") or {}).get("kind")
    if kind in NEEDS:
        return "needs you"
    live = (s.get("status") or "").lower().replace("-", "_")
    if live in NEEDS:
        return "needs you"
    if live == "done":
        return "done"
    if live in STUCK:
        return "stuck"
    brief = current(s)
    summary = (brief.get("status") or "").lower().replace("-", "_") if brief else ""
    if summary in NEEDS:
        return "needs you"
    if summary in STUCK:
        return "stuck"
    if summary == "done":
        return "done"
    return "working" if live in ("running", "working") else "idle"


def current(s: dict) -> dict:
    brief = s.get("brief") or {}
    return {} if brief.get("stale") else brief


def project(s: dict) -> str:
    return s.get("projectName") or Path(s.get("cwd") or "").name or "a project"


def ask(s: dict) -> tuple[str, list[str]]:
    brief = current(s)
    need = brief.get("needs_you") or {}
    if not need.get("ask"):
        asks = [a for a in brief.get("asks") or [] if (a.get("status") or "") in NEEDS]
        need = asks[-1] if asks else {}
    attention = s.get("attention") or {}
    text = need.get("ask") or attention.get("text") or ""
    return text, [o for o in need.get("options") or [] if o]


def age(s: dict, now: float) -> str:
    minutes = max(0, int((now - (s.get("updatedAt") or 0) / 1000) / 60))
    if minutes < 1:
        return "just now"
    if minutes < 60:
        return f"{minutes} min ago"
    if minutes < 48 * 60:
        return f"{minutes // 60} h ago"
    return f"{minutes // 1440} days ago"


async def all_sessions(http: aiohttp.ClientSession) -> list[dict]:
    async with http.get(f"{BACKEND}/api/sessions", allow_redirects=False, timeout=aiohttp.ClientTimeout(total=5)) as response:
        data = await response.json()
    return data.get("items", []) if isinstance(data, dict) else data


async def fetch(http: aiohttp.ClientSession) -> list[dict]:
    items = await all_sessions(http)
    cutoff = (time.time() - 72 * 3600) * 1000
    live = [s for s in items if (s.get("updatedAt") or 0) > cutoff]
    return sorted(live, key=lambda s: s.get("updatedAt") or 0, reverse=True)[:24]


def snapshot(sessions: list[dict]) -> str:
    """One short block per session, newest first, for the system prompt."""
    if not sessions:
        return "(no agents active in the last three days)"
    now = time.time()
    rows = []
    for s in sessions:
        brief = current(s)
        rows.append(f"- id={s['id']} | {project(s)} | {state(s)} | updated {age(s, now)}")
        if brief.get("task") or s.get("title"):
            rows.append(f"  task: {(brief.get('task') or s.get('title') or '')[:160]}")
        if brief.get("headline"):
            rows.append(f"  now: {brief['headline'][:240]}")
        text, options = ask(s)
        if state(s) == "needs you" and text:
            rows.append(f"  NEEDS THE USER: {text[:240]}")
            if options:
                rows.append("  options: " + " | ".join(o[:100] for o in options))
    return "\n".join(rows)


def pending(sessions: list[dict]) -> list[dict]:
    """The newest open question of each project, as the Mac card lists them."""
    cutoff = (time.time() - 3 * 86400) * 1000
    seen: set[str] = set()
    out = []
    for s in sessions:
        if state(s) != "needs you" or (s.get("updatedAt") or 0) < cutoff or project(s) in seen:
            continue
        seen.add(project(s))
        text, options = ask(s)
        out.append({"session_id": s["id"], "project": project(s), "needs": text[:300], "options": options[:4],
                    "updated": age(s, time.time())})
    return out[:5]


def _transcript_tail(session_id: str, count: int = 3) -> list[str]:
    """The agent's last few messages to the user, read from its own log."""
    matches = list((Path.home() / ".claude" / "projects").glob(f"*/{session_id}.jsonl"))
    if not matches:
        return []
    path = matches[0]
    size = path.stat().st_size
    with path.open("rb") as file:
        file.seek(max(0, size - 600_000))
        lines = file.read().decode("utf-8", "ignore").splitlines()
    texts: list[str] = []
    for line in reversed(lines):
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if entry.get("type") != "assistant" or entry.get("isSidechain"):
            continue
        blocks = (entry.get("message") or {}).get("content") or []
        text = " ".join(b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text").strip()
        if len(text) > 40:
            texts.append(text)
        if len(texts) >= count:
            break
    return list(reversed(texts))


def _about(cwd: str | None) -> str:
    if not cwd:
        return ""
    for name in ("README.md", "CLAUDE.md", "readme.md"):
        path = Path(cwd) / name
        if path.is_file():
            with path.open(encoding="utf-8", errors="ignore") as file:
                return file.read(1200)
    return ""


async def details(http: aiohttp.ClientSession, session_id: str) -> dict:
    """Everything worth knowing to tell the story of one task."""
    async with http.get(f"{BACKEND}/api/sessions/{session_id}", allow_redirects=False, timeout=aiohttp.ClientTimeout(total=5)) as response:
        if response.status != 200:
            return {"error": "No such session."}
        s = await response.json()
    brief = current(s)
    try:
        messages = await asyncio.to_thread(_transcript_tail, session_id)
    except OSError:
        messages = []
    try:
        about = await asyncio.to_thread(_about, s.get("cwd"))
    except OSError:
        about = ""
    text, options = ask(s)
    last_request_at = next((step.get("t") for step in reversed(s.get("stepList") or [])
                            if step.get("kind") == "prompt"), None)
    found = []
    for source in messages[::-1] + [brief.get("review") or "", brief.get("headline") or ""]:
        for url in URL.findall(source):
            url = url.rstrip(".;:")
            if url not in found and not blocked(url):
                found.append(url)
    return {
        "project": project(s),
        "state": state(s),
        "updated": age(s, time.time()),
        "task": brief.get("task") or s.get("title"),
        "goal": brief.get("goal") or s.get("goal"),
        "now": brief.get("headline"),
        "needs_the_user": text or None,
        "options": options,
        "review": brief.get("review"),
        "next": brief.get("next"),
        "after_goal": brief.get("after_goal"),
        "dependencies": brief.get("dependencies") or [],
        "first_request": (s.get("firstPrompt") or "")[:400],
        "last_request": (s.get("lastPrompt") or "")[:400],
        "agent_last_messages": [m[:900] for m in messages],
        "links": found[:6],
        "about_the_project": about,
        "last_request_at": last_request_at,
    }
