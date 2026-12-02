"""Context X-ray: what is filling one session's context window right now.

The exact total comes from the API usage on the session's latest main-thread reply:
input + cache_read + cache_creation. That is the prompt Claude just saw.

The split is an estimate. It reads the transcript from the last compaction onward and
sizes each piece at about 3.6 characters per token. It groups them as your messages,
Claude's replies, file reads, command output, searches, edits, subagent reports and
images. Whatever the transcript cannot show (system prompt, tool definitions,
CLAUDE.md, memory, skills, MCP) is the remainder, labelled "System, tools & memory".
"""
from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path

CHARS_PER_TOKEN = 3.6
IMAGE_TOKENS = 1600

CATS = {
    "you": "Your messages",
    "claude": "Claude's replies",
    "reads": "File reads",
    "commands": "Command output",
    "search": "Searches & web",
    "edits": "Edits & writes",
    "agents": "Subagent reports",
    "summary": "Compaction summary",
    "images": "Images",
    "other": "Other tools",
    "listings": "Skills, tool lists & reminders",
}
# attachment records that are bookkeeping (rewind snapshots, tool-search records), not text the model reads
SKIP_ATTACH = ("prompt_snapshot",)
TOOL_CAT = {
    "Read": "reads", "NotebookRead": "reads",
    "Bash": "commands", "Monitor": "commands", "BashOutput": "commands",
    "Grep": "search", "Glob": "search", "LS": "search", "WebFetch": "search", "WebSearch": "search", "ToolSearch": "search",
    "Edit": "edits", "Write": "edits", "MultiEdit": "edits", "NotebookEdit": "edits",
    "Agent": "agents", "Task": "agents", "Workflow": "agents", "SendMessage": "agents",
}

_cache: dict[str, tuple] = {}


def _tok(chars: int) -> int:
    return int(chars / CHARS_PER_TOKEN)


def _text_len(content) -> tuple[int, int]:
    """(characters, images) in a message content value."""
    if isinstance(content, str):
        return len(content), 0
    chars = imgs = 0
    for c in content or []:
        if not isinstance(c, dict):
            continue
        t = c.get("type")
        if t == "text":
            chars += len(c.get("text") or "")
        elif t == "image":
            imgs += 1
        elif t == "tool_result":
            a, b = _text_len(c.get("content"))
            chars += a
            imgs += b
    return chars, imgs


def _last_boundary(path: Path) -> tuple[int, dict | None]:
    """Byte offset just after the last compact_boundary line (0 if none), and its metadata."""
    off, meta, pos = 0, None, 0
    with open(path, "rb") as f:
        for line in f:
            pos += len(line)
            if b'"compact_boundary"' in line:
                try:
                    o = json.loads(line)
                except ValueError:
                    continue
                if o.get("subtype") == "compact_boundary":
                    off, meta = pos, o.get("compactMetadata") or {}
    return off, meta


def xray(path: Path, ctx: int, window: int, sidechain: bool = False) -> dict:
    st = path.stat()
    key = (st.st_size, st.st_mtime, ctx)
    hit = _cache.get(str(path))
    if hit and hit[0] == key:
        return hit[1]

    off, meta = _last_boundary(path)
    tokens: dict[str, int] = defaultdict(int)
    tool_of: dict[str, tuple[str, str]] = {}  # tool_use_id -> (tool, label)
    items: dict[tuple[str, str], int] = defaultdict(int)  # (cat, label) -> tokens; e.g. a file read 3 times
    turns = 0
    with open(path, "rb") as f:
        f.seek(off)
        for line in f:
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if bool(o.get("isSidechain")) != sidechain:  # a subagent file is all sidechain
                continue
            typ = o.get("type")
            m = o.get("message") or {}
            if typ == "assistant":
                for c in m.get("content") or []:
                    t = c.get("type")
                    if t == "text":
                        tokens["claude"] += _tok(len(c.get("text") or ""))
                    elif t == "tool_use":
                        name = c.get("name") or "?"
                        inp = c.get("input") or {}
                        label = str(inp.get("file_path") or inp.get("path") or inp.get("command") or inp.get("pattern")
                                    or inp.get("url") or inp.get("query") or inp.get("description") or name)
                        tool_of[c.get("id")] = (name, label)
                        n = _tok(len(json.dumps(inp)))
                        cat = "edits" if TOOL_CAT.get(name) == "edits" else "claude"
                        tokens[cat] += n
                        if cat == "edits":
                            items[("edits", label)] += n
            elif typ == "user":
                content = m.get("content")
                if o.get("isCompactSummary"):
                    tokens["summary"] += _tok(_text_len(content)[0])
                    continue
                if isinstance(content, str):
                    if not o.get("isMeta"):
                        turns += 1
                    tokens["you"] += _tok(len(content))
                    continue
                if not o.get("isMeta") and not any(isinstance(c, dict) and c.get("type") == "tool_result" for c in content or []):
                    turns += 1
                for c in content or []:
                    if not isinstance(c, dict):
                        continue
                    if c.get("type") == "tool_result":
                        name, label = tool_of.get(c.get("tool_use_id"), ("?", "?"))
                        chars, imgs = _text_len(c.get("content"))
                        cat = TOOL_CAT.get(name, "other")
                        n = _tok(chars)
                        tokens[cat] += n
                        tokens["images"] += imgs * IMAGE_TOKENS
                        items[(cat, label)] += n + imgs * IMAGE_TOKENS
                    elif c.get("type") == "text":
                        tokens["you"] += _tok(len(c.get("text") or ""))
                    elif c.get("type") == "image":
                        tokens["images"] += IMAGE_TOKENS
            elif typ == "attachment":
                a = o.get("attachment") or {}
                at = str(a.get("type") or "")
                if at in SKIP_ATTACH or at.endswith("_record"):
                    continue
                tokens["listings"] += _tok(len(json.dumps(a)))

    est = sum(tokens.values())
    scale = 1.0
    if ctx and est > ctx:  # estimate overshoots the real total (cached thinking, rounding): shrink to fit
        scale = ctx / est
    parts = [dict(key=k, label=CATS[k], tokens=int(v * scale)) for k, v in tokens.items() if v * scale >= 1]
    system = max(0, ctx - sum(p["tokens"] for p in parts)) if ctx else 0
    parts.append(dict(key="system", label="System, tools & memory", tokens=system))
    parts.sort(key=lambda p: -p["tokens"])
    heavy = sorted(({"cat": c, "label": lab, "tokens": int(n * scale)} for (c, lab), n in items.items()), key=lambda x: -x["tokens"])[:8]
    out = dict(
        used=ctx, window=window, pct=round(100 * ctx / window, 1) if window else 0, free=max(0, window - ctx),
        parts=parts, heavy=heavy, turnsSinceCompact=turns,
        lastCompact=dict(trigger=meta.get("trigger"), pre=meta.get("preTokens"), post=meta.get("postTokens")) if meta else None,
        estimated=True,
    )
    _cache[str(path)] = (key, out)
    return out
