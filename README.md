# Agent Player

One control room for every Claude Code session on this machine. You can see what each agent is doing, whether it's on track, what it costs, and what went wrong. You can also give it goals that take hours, and they get finished.

```
./run.sh            # → http://127.0.0.1:7777
```

## Three levels

**Floor**: all projects and sessions. Each block's colour is its state; its height is tokens spent. The right side shows:
- **Needs you**, ranked: blocked missions, then plans to approve, then sessions whose cache is running out.
- **Missions**: progress bar, ETA, and what the agent is saying right now.

**Mission** (`Mission` in the dock): a goal broken into milestones.
- **Map:** milestones are platforms on a path to a 🏁. The bot walks the path. Each failed attempt adds a red pebble beside its milestone. When blocked, the bot waits with a **?**.
- **Harness:** every milestone runs in a **fresh session**, starting from the mission plus the handoff notes written by earlier milestones.
  - It's verified by its shell done-check (`exit 0`).
  - On failure, it's retried with the error, up to 2 more times; after that it's blocked and lands in your inbox. Add a hint and resume.
  - Budgets ($ per milestone, $ per mission) and time limits are enforced while it runs.
- **Why this lasts 4–5 hours:** no single context window ever has to hold the whole job. The handoff note *is* the compaction, written on purpose. Each milestone starts small and cheap.
- The mission is mirrored to `<repo>/.agent-player/MISSION-<id>.md`, so you and the agent can read it.

**Team** (opens first for any session that spawned subagents): the lead is the orange block, wired to each subagent like servers behind a load balancer.
- **Working agents** sit in the front row, each with its own bot that hops on every tool call. A pill shows where it's going right now (`Edit · RahulRig.tsx`).
- **Finished agents** slide back to the shelf with a ✓.
- **Packets** on the wires are real messages: spawns and instructions out, hand-backs home, stops. Your own mid-turn messages fly in from **you**.
- **Panel:**
  - the selected agent's "going to" and "says", its last moves, and its hand-back report
  - team cost split per agent
  - a conversation feed (who told whom what)
  - the roster
- Drill into any agent (`#/s/<session>/a/<agent>`) for its own staircase, failures and coach.

**Repo map** (`▦ Repo map` under any project in the list, the **Repo map** tab in a session, or `#/r/<path>`): what the codebase is, what it serves, and how each request is served.
- **Stage:** clients → one platform per route module (admin, auth, …) with one block per endpoint → the stores (Redis, Postgres, Mongo, disk, outside APIs, queues).
  - A block's colour is how it's served: green = cache first, blue = DB on every request, orange = writes, violet = outside call or queue, yellow = disk. Tall blocks are writes.
  - Pick an endpoint and the bot carries a request along its real path. Packets ride each wire, and the bubble names the step (`DB read: User.findById(...)`).
- **Panel:**
  - **The endpoint:** verdict ("Cache first; the database only on a miss · key `user:{id}` · TTL 300s"), every step with `file:line` (click to see the code, or open it in your editor), and risks.
  - **Endpoints:** filter by strategy, store, module or text.
  - **Tree:** folders by size, files that hold endpoints are badged.
  - **Stack:** detected from manifests, compose files, env key *names* and imports.
- **Two layers:**
  - **Quick scan** (free, about 0.5s): routes for FastAPI, Flask, Django, Express, Nest, Next.js, Go, Spring and Rails, including mount prefixes split across files. It follows each handler 2 calls deep to the first cache, DB, outside or disk call.
  - **Trace with Claude** (read-only plan mode, about $0.50–3): follows every handler into the service and repo layers and returns keys, TTLs, tables and risks. Every `file:line` it cites is checked on disk, and a ✕ marks any that don't exist. After later commits, the map flags endpoints whose files changed.
- **Change it…:** the dock sends the endpoint's handler and current path along with your request, e.g. "cache this in Redis for 5 minutes and clear it on writes". The new session shows up live like any other.

**Other repos**: when a session reads or edits files outside its own folder, it shows.
- **Floor:** an orange arc flies from the session's block to the repo it changed ("✎ 36 files in another-file"). A dashed blue arc means it only read there. A repo with no sessions of its own appears as a ghost block. Each new edit out there sends a packet along the arc, live.
- **Lists:** the floor's **Changed other repos** card lists them all. A repo's map shows **Changed from other sessions**, so the receiving repo sees who touched it.
- **Session tab "Other repos":**
  - every file it touched, grouped on each repo's platform (orange = edited, taller = more edits; blue = read; green = commands ran there)
  - click a file to review the **net change in that repo now** (`git diff HEAD`, or "already committed in abc123") and **every edit the session made**, as red/green diffs with step numbers and which agent did it
  - **Ask the session why** asks it, in a read-only fork, why it changed the file and what could break
- **What counts:** Edit, Write and Read paths, plus absolute paths inside Bash, Grep and Glob calls (so `cd ~/other-repo && …` counts). Subagents' work is included.
  - Files are grouped by repo: nearest `.git`, else a folder you've run sessions in, else a README or manifest.
  - Folders of repos (`~/personal`), Downloads, Desktop and dot-folders are ignored.

**Session**: the agent's *moves* (one narrated intent plus its tool calls) form a staircase. That's 68 moves instead of 272 raw steps.
- The bot hops move to move and says, in the agent's own words, what it's doing.
- **↺ amber** = failed, then fixed (with what the detour cost). **✕ red** = still failing.
- **Failure stories:** what it tried, what it got, what fixed it, and what it cost. **teach it** writes the lesson to the project's `CLAUDE.md`, so every future session knows. **why?** asks the agent in a read-only fork.
- **Coach:** context weight, cache health, re-reads, failing tools, exploring in the main thread. Every tip is backed by a number.

## Talking to agents

The dock has three modes:
- **Discuss**: plan mode, read-only.
- **Build**: accepts edits.
- **Mission**: goal → plan → you approve → it runs.

Sessions that are open in your editor are forked, so your editor's copy is never touched. The **Playbook** is a system prompt added to every new session started from here.

## How it works

| Piece | Choice |
|---|---|
| Data | Tails `~/.claude/projects/**/*.jsonl` (byte offsets; noise skipped without parsing; full step detail read back on demand) |
| Backend | Python, FastAPI. REST for commands, SSE for live updates |
| Agents | `claude -p --output-format stream-json` (missions use `--permission-mode auto`) |
| UI | Vanilla JS + SVG iso engine. Motion copied from designed-to-scale: 680ms back-eased drop, 820ms moves |

- `data/`: cache, missions, goals, settings. Delete `data/cache.pkl` to force a full re-read.
- Security: binds to 127.0.0.1 only. Mutating routes need an `X-Agent-Player` header and a same-origin request. Done-checks run only after you approve the plan.
- Tuning the bot: `web/bot.js` → `HOP` (crouch, air and land times, arc, squash and stretch). Set `fps: 24` for frame-by-frame motion.
