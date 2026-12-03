"""Ask Vesper: answers questions about your agents in plain English.

It answers from the session briefs Agent Player already keeps, so it never reads
transcripts or runs tools. A small model (Haiku) writes the answer with no tools
and nothing saved, at about 0.3¢ per question. Hinglish in, English out.
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import time
from pathlib import Path

MODEL = os.environ.get("VESPER_MODEL", "haiku")
ACTIVE_MS = 72 * 3600_000

SCHEMA = {
    "type": "object",
    "properties": {
        "answer": {"type": "string", "description": "The reply, in English, 1-4 short sentences or a few '- ' bullets. Plain words."},
        "session_ids": {"type": "array", "items": {"type": "string"}, "description": "ids of the sessions the answer is about (max 4), most relevant first"},
        "action": {"type": "string", "enum": ["none", "open", "focus", "back"], "description": "open = show that session's details; focus = take the user there (bring its editor window to the front); back = return the user to the app they were in before"},
    },
    "required": ["answer", "session_ids", "action"],
}

PROMPT = """You are Vesper, the user's personal chief of staff. They run many Claude Code agents at once, and you brief them the way a great chief of staff briefs a CEO: warm, direct, calm, and always with the point first.
The user may write in Hindi, Hinglish or English. Always answer in English. Address them as "you".

How to brief:
- Lead with the headline in one sentence: the state of things and whether anything needs them.
- Then tell the story briefly: what the agent set out to do, what happened, where it stands. Name the problem plainly, with its cause, not jargon.
- End with the decision or action you need from them, if any, as one clear ask. Offer the obvious recommendation when there is one.
- Short: 2-5 sentences, or a few "- " bullets for several agents. No filler, no hedging, no "as an AI".
- Answer only from the SESSIONS below (live state of their agents). If something isn't there, say you don't see it.

Actions:
- "open X" / "show X" / "X dikhao": action=open with X's id first.
- "take me there" / "le chalo" / "open it in Devin" / "khol do": action=focus with that session's id first (use the conversation to know which one "there" is). Say in one line what they'll see when they get there.
- "take me back" / "back to where I was" / "wapas le chalo": action=back. Reply with one short line.
Never offer to read or control WhatsApp or Telegram; those are off-limits."""


def _line(sm: dict, now: float) -> str:
    b = sm.get("brief") or {}
    mins = int((now - (sm.get("updatedAt") or now)) / 60000)
    age = f"{mins}m ago" if mins < 90 else f"{mins // 60}h ago"
    deps = [d for d in b.get("dependencies") or [] if d.get("state") != "met"]
    parts = [
        f"- id={sm['id']} project={sm.get('projectName')} live={sm.get('status')} updated={age}",
        f"  task: {b.get('task') or sm.get('title')}",
        f"  status: {b.get('status')} — {b.get('headline') or ''}",
    ]
    if b.get("goal"):
        parts.append(f"  goal: {b['goal']}")
    if b.get("after_goal"):
        parts.append(f"  after goal: {b['after_goal']}")
    if b.get("needs_you"):
        parts.append(f"  NEEDS USER: {(b['needs_you'] or {}).get('ask')}")
    if sm.get("attention"):
        parts.append(f"  PERMISSION PROMPT: {sm['attention'].get('text')}")
    if deps:
        parts.append("  waiting on: " + "; ".join(f"{d.get('what')} ({d.get('on')})" for d in deps[:4]))
    if sm.get("ctx"):
        parts.append(f"  context: {round(100 * sm['ctx'] / (sm.get('ctxWindow') or 1))}% of window")
    return "\n".join(parts)


async def ask(question: str, history: list[dict], summaries: list[dict]) -> dict:
    claude = shutil.which("claude")
    if not claude:
        raise RuntimeError("claude CLI not found")
    now = time.time() * 1000
    live = [s for s in summaries if not s.get("headless") and not s.get("owner") and now - (s.get("updatedAt") or 0) < ACTIVE_MS]
    live.sort(key=lambda s: -(s.get("updatedAt") or 0))
    sessions = "\n".join(_line(s, now) for s in live[:30]) or "(no active sessions)"
    convo = "\n".join(f"{m.get('role', 'user').upper()}: {str(m.get('text', ''))[:600]}" for m in history[-6:])
    text = f"{PROMPT}\n\nSESSIONS (newest first):\n{sessions}\n\n" + (f"CONVERSATION SO FAR:\n{convo}\n\n" if convo else "") + f"USER NOW: {question}"
    env = {**os.environ, "AGENT_PLAYER_CHILD": "1"}
    proc = await asyncio.create_subprocess_exec(
        claude, "-p", "Answer the user's message on stdin.", "--model", MODEL, "--output-format", "json",
        "--tools", "", "--no-session-persistence", "--json-schema", json.dumps(SCHEMA),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=env, cwd=str(Path.home()))
    try:
        out, _ = await asyncio.wait_for(proc.communicate(text.encode()), timeout=90)
    except asyncio.TimeoutError:
        proc.kill()
        raise RuntimeError("Vesper took too long to answer")
    res = json.loads(out.decode() or "{}")
    ans = res.get("structured_output")
    if not isinstance(ans, dict) or not ans.get("answer"):
        raise RuntimeError("Vesper could not answer right now")
    known = {s["id"] for s in live}
    ans["session_ids"] = [i for i in ans.get("session_ids") or [] if i in known][:4]
    ans["cost"] = float(res.get("total_cost_usd") or 0)
    return ans
