# Agent Player

One control room for every Claude Code session on this machine: see what each agent is doing, what it costs, where it went wrong, and talk to it from one place.

```
./run.sh            # → http://127.0.0.1:7777
```

## What you see

- **Floor**: each project is a slab and each session is a block on it. Block height shows tokens spent; colour shows state (green working, yellow needs you, orange stalled, blue idle). Live sessions carry a bot that hops whenever the agent takes a step.
- **Session**: the session's steps form a climbing staircase. The bot hops tile to tile as the agent works. Yellow tiles are your prompts, red tiles are failed steps. Click a tile to see the full command, its output, or the diff.
- **Panel**: goal and $ budget, context fill and what each new turn costs to re-read, a token breakdown, coach tips (each one backed by a number), tool mix, and files touched.
- **Dock**: *Discuss* (plan mode, read-only) or *Build* (accepts edits). Sessions that are open in your editor get forked, so the original stays untouched.
- **Playbook**: a system prompt added to every new session started from here.

## How it works

| Piece | Choice | Why |
|---|---|---|
| Data | Tails `~/.claude/projects/**/*.jsonl` | Zero setup; includes all history and subagents |
| Backend | Python, FastAPI | REST for commands, SSE for live updates |
| Commands | `claude -p --output-format stream-json` | Same transcript format, streamed live |
| UI | Vanilla JS + SVG iso engine | Motion copied from the reference: 680ms back-eased drop, 820ms moves |

- Parsing is incremental (a byte offset per file). Noise records are skipped without being parsed. Full step input and output is read back from disk on demand, using offsets.
- `data/cache.pkl` makes restarts instant. Delete it to force a full re-read.
- Security: binds to 127.0.0.1 only. Mutating routes require an `X-Agent-Player` header and a same-origin request.

## Tuning the bot

`web/bot.js` → `HOP`: crouch, air and land times, arc height, squash and stretch. Set `fps: 24` for frame-by-frame motion.
