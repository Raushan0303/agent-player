"""Install / remove the Claude Code hooks that tell Agent Player, the moment it happens,
that a session needs permission, is waiting for you, or finished its turn.

Each hook is one curl to 127.0.0.1:7777/api/hook. It always exits 0 and gives up
after 1s, so a session never waits on Agent Player and never errors if it's down.
Runs started by Agent Player itself set AGENT_PLAYER_CHILD=1 and skip the call.
"""

from __future__ import annotations

import json
import shutil
import time
from pathlib import Path

SETTINGS = Path.home() / ".claude" / "settings.json"
EVENTS = ("PermissionRequest", "Notification", "Stop", "UserPromptSubmit", "SessionEnd")
MARK = "127.0.0.1:7777/api/hook"
COMMAND = ('[ -n "$AGENT_PLAYER_CHILD" ] || curl -s -m 1 -o /dev/null -X POST -H "Content-Type: application/json" '
           '-H "X-Agent-Player: 1" --data-binary @- http://' + MARK + " || true")


def _ours(entry: dict) -> bool:
    return any(MARK in str(h.get("command") or h.get("url") or "") for h in entry.get("hooks") or [])


def _read() -> dict:
    try:
        return json.loads(SETTINGS.read_text())
    except FileNotFoundError:
        return {}


def status() -> dict:
    try:
        hooks = _read().get("hooks") or {}
    except ValueError:
        return dict(installed=False, error="settings.json is not valid JSON", events=[])
    have = [ev for ev in EVENTS if any(_ours(e) for e in hooks.get(ev) or [])]
    return dict(installed=len(have) == len(EVENTS), events=have, file=str(SETTINGS), command=COMMAND)


def install() -> dict:
    data = _read()
    if SETTINGS.exists():
        shutil.copy2(SETTINGS, SETTINGS.with_name(f"settings.json.bak-agent-player-{int(time.time())}"))
    hooks = data.setdefault("hooks", {})
    for ev in EVENTS:
        entries = [e for e in hooks.get(ev) or [] if not _ours(e)]  # keep the user's own hooks untouched
        entries.append({"hooks": [{"type": "command", "command": COMMAND, "timeout": 3}]})
        hooks[ev] = entries
    _write(data)
    return status()


def uninstall() -> dict:
    data = _read()
    hooks = data.get("hooks") or {}
    for ev in list(hooks):
        kept = [e for e in hooks[ev] if not _ours(e)]
        if kept:
            hooks[ev] = kept
        else:
            hooks.pop(ev)
    if not hooks:
        data.pop("hooks", None)
    _write(data)
    return status()


def _write(data: dict) -> None:
    SETTINGS.parent.mkdir(parents=True, exist_ok=True)
    tmp = SETTINGS.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    tmp.replace(SETTINGS)
