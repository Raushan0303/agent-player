# Vesper Core layout: the final form

The owner's brief (Dec 18, in their words, translated):
- Keep the Fleet core format of the original: Silicon core, then wheel, then tree, a list on the left, callouts with leader lines, and a launch you can replay. Build that original layout properly, with our projects where it has chapters, presented our own way.
- Every mark must mean something and say what it means. The owner asked: "61 pins: what does it mean? 20 routes? 16 blocks? One big, one small, one smaller? DP: what is that?" So: no unexplained numbers, sizes or codes. Elaborate.
- Opening a project shows who is working on it, from where and since when.
- Opening a session shows the project's architecture and what the agent did to it.
- One person should be able to run 10 sessions at once from this.
- It must hold 120 Hz and never lag.

## Words and marks (the same in every view)

| Mark | Means | Colour |
|---|---|---|
| ◆ diamond | an agent needs you: it has stopped and waits for your answer | amber |
| ● dot with flowing light | an agent is working right now | teal |
| ○ ring | the agent finished; the result waits for your review | white |
| · small dot | quiet: nothing running, nothing waiting | slate |

Rules:
- Amber is used for "needs you" and nothing else.
- Size never encodes anything. All blocks are the same size, and so are all pins.
- There are no codes (no "UA-04", no "DP"): every project and session is called by its name.
- Every number on screen has a noun and a sentence saying what it counts ("2 agents need you", never just "2").
- Where a session runs is said in words: "Claude Code in Devin", "Codex", "Vesper (background)", "Terminal".
- Times are written as "now", "4 min", "2 h", "3 days".
- "Needs you" lists are oldest first: the first to ask is answered first.

## The frame (shared by all three views, as in the original)

```
┌ Vesper ─────────── ▣ Fleet core   ◎ Project wheel   ⅄ Work tree ───── ⌕ Search 17 sessions  /   🔇  ◐ ┐
│                                                                                                    │
│ Fleet                      (callouts sit in the corners of the stage, each with a leader line      │
│ 17 agent sessions in        to the exact mark it describes)                                        │
│ 9 projects                                                                                         │
│ One block per project,                         [ THE STAGE: chip · wheel · tree ]                   │
│ one pin per session.                                                                               │
│                                                                                                    │
│ agent-player        ◆ ● ·                                                                          │
│ 1 needs you · 1 working · 1 quiet                                                                  │
│ user-apis               ◆                                                                          │
│ 1 needs you                                                                                        │
│ doubt-platform          ●                                                                          │
│ working · 4 min                                                                                    │
│ …                                                                                                  │
│                                                                                                    │
│ ↻ Replay launch   FLEET READY // 2 NEED YOU · 3 WORKING · 2 TO REVIEW // CHOOSE A PROJECT          │
└────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Top bar:**
  - Vesper on the left.
  - The three view tabs in the centre.
  - Search, sound and theme on the right. Search finds projects and sessions; Enter opens the best match.
  - The Tasks button is removed.
- **Left column:**
  - The title "Fleet", a subtitle that counts sessions and projects, and one sentence saying what a block and a pin are.
  - Then the project list. This is the original's chapter list: one row per project with a session in the last 7 days or one waiting on you.
  - **Row line 1:** the project name and one mark per session (up to 5, then "+N").
  - **Row line 2:** the sessions by state in words ("1 needs you · 1 working · 1 quiet"), or the working time.
  - **Row order:** projects that need you, then working, then to review, then quiet. Within each group, the oldest ask comes first.
  - **Hover:** a row lights its block, arc or branch on the stage.
  - **Click:** opens that project in the Project wheel.
  - The selected row is white, with the original's tick at the left edge.
- **Bottom left:** "↻ Replay launch".
- **Bottom line:** a mono status sentence saying where you are and what you can do next.
- **Bottom right:** nothing by default. F shows the frame rate. The yaw, tilt and particle numbers are gone.

## 1. Fleet core (`#/`): "Who needs me, and what is everyone doing?"

The chip on its stepped mound, as in the original.

| Original | Ours |
|---|---|
| 14 blocks, one for each chapter | one block for each project, named on the block, all the same size |
| 116 pins, one for each term | one pin for each agent session, Claude or Codex, at the edge of the plate. Its trace runs from its project's block. |
| 26 routes, one for each link between chapters | a teal route joins two blocks when an agent in one project edited files in the other |

Marks:
- **Block:**
  - It lifts and breathes amber (a 2 s cycle) when any of its sessions needs you.
  - It has a teal dot pattern when one of its sessions is working; otherwise it is slate.
- **Pin:** its shape and colour come from the table above.
  - A needs-you pin has a halo: the hand raised.
  - A working pin's trace carries running light.
- **Edge group:** the pins of one project sit together on the edge nearest its block. The project's name is written there only if it has a live session.

The four corner callouts are what a manager acts on. Each explains its own mark in one sentence and lists up to 3 sessions; every row is clickable.

```
 2 agents need you  ───────────┐                               ┌──── 3 agents are working
 Amber pins. Each one has      │                               │     Teal light runs along a pin's
 stopped until you answer.     │                               │     line while its agent works.
 user-apis · 2 h               │                               │     doubt-platform · 4 min
 Test WhatsApp PR #2 on the    ▼         [ CHIP ]              ▼     Fixing a stale comment, running
 test server: connect a real                                         tests
 number…                                                             agent-player · now
 agent-player · 1 day                                                Building the Vesper UI
 Add the five test-command…

 10 sessions are quiet ◄───────                    ─────────► 2 results to review
 Slate pins. Nothing running,                                  White rings. The work is done and
 nothing waiting: english,                                     waits for your check.
 auth-service, backend and 7 more.                             agent-mesh · InferRoute 9/10 review…
                                                               video-studio · 3D explainer film…
```

- **Leader lines:** each points at one real mark. "Need you" points at the oldest amber pin, "working" at a working pin's trace, "review" at a white ring and "quiet" at a slate pin.
- **Clicking:**
  - A "need you" row opens that session's work tree with the reply box ready.
  - A "working" or "review" row opens the session's work tree.
  - A block opens its project. A pin opens its session.
- **When a list is empty,** the callout says so in words: "Nobody needs you. Every agent can carry on on its own."
- **Routes:** hovering one says "An agent in user-apis edited 36 files in another-file."
- **Status:** FLEET READY // 2 NEED YOU · 3 WORKING · 2 TO REVIEW // CHOOSE A PROJECT

## 2. Project wheel (`#/p/<project>`): "Who is on this project, from where, since when?"

The original's radial wheel.

| Original | Ours |
|---|---|
| ring of chapter arcs | ring of project arcs (one per project) |
| terms written outside each arc | the project's session titles written outside its arc |
| inner rings: Concept, Skill, Tool, Ethics | inner rings by state: needs you (outermost), working, to review, quiet (innermost), named on one spoke |
| term nodes on their ring | one node per session, on its state ring, at its project's angle, with the shape from the table |
| teal curves between related terms | a curve from a session to another project's arc when that agent edited files there |
| core orb in the centre | Vesper's orb |

- **All projects (no selection):** three legend callouts.
  - "9 projects, 17 sessions: each project is an arc; its sessions are written outside it."
  - "4 rings: the rings sort sessions. The outermost needs you, then working, then to review; quiet sessions sit at the centre."
  - "3 links: a curve joins a session to another project when it edited files there."
- **One project selected:**
  - The wheel turns so that project's arc faces right (3 o'clock), so its session names read level. The other projects dim.
  - The legend callouts give way to one callout on the right, with a leader line to the arc:

```
 Who's on user-apis
 1 agent session

 ◆ WhatsApp workflow replies on test server
   Claude Code in Devin · started 66 days ago · active 2 h ago
   Needs you: Test WhatsApp PR #2 on the test server…
   Memory 10% used · 39 helper agents, none running
   Open work tree →
```

- **Each session in the callout** gives:
  - what it is (its title)
  - where it runs
  - since when (started, last active)
  - what it is doing or asking now
  - how full its memory is
  - its helper agents
- **Clicking:** a session (in the callout, its name outside the arc, or its node) opens its work tree. Another arc switches project.
- **Status:** PROJECT WHEEL // USER-APIS // 1 SESSION // CHOOSE A SESSION

## 3. Work tree (`#/s/<session>`): "What did this agent do to the system, and where is it stuck?"

The original's signal tree: a root at the top, a row of nodes, leaves fanning down, and names written at the bottom.

| Original | Ours, for one session |
|---|---|
| core orb at the top | the session: its orb, with its title |
| row of chapter nodes (□ CT-01 …) | the project's architecture areas: the service(s) and their main folders (e.g. "crm/companies", "workflows", "invoices", "migrations", "tests"), plus its stores (Postgres, outside APIs). These come from Agent Player's repo map. |
| terms fanning out, names at the bottom | files. A bright square is a file this agent edited, a dim dot a file it only read, faint dust the rest of that area. Only touched files are named at the bottom. |
| (nothing) | other repos this agent edited hang on a separate branch at the far right, labelled "another repo" |

- **Callouts on the right:**

```
 Where it stands                                 Needs you
 Task: WhatsApp workflow replies on test server  Test WhatsApp PR #2 on the test server: connect a
 Goal: messages send from workflows and replies  real number with the normal Connect button…
 flow back, end to end.                          Why: only you can connect a real number on test.
 Now: code is merged to dev; Meta sends replies  ┌──────────────────────────────────────────────┐
 to the test server; PR #2 conflict fixed.       │ Tell user-apis what to do next…   ⌘↵ to send │
 Next: once you test, it checks the service logs.└──────────────────────────────────────────────┘
                                                 Open in Devin    Mark reviewed (only for review)
```

- **Top-left legend:** "12 files changed in 4 areas. Bright squares: files this agent edited. Dim dots: files it read. Faint dust: the rest of the project."
- **Its own blockers** ("waiting on you", "waiting on another agent") are listed under Needs you.
- **If nothing waits on you,** that callout says "Nothing needed from you" and shows the next step.
- **Clicking:**
  - A file opens a small card: its path, edits and reads, the last thing done to it, and "Open in Devin".
  - An area node lights its files.
  - The project name opens the wheel.
- **No selection** (the Work tree tab with nothing chosen): the original's whole tree. The core is at the top, the projects form the row and the sessions are the leaves, with session titles at the bottom.
- **Status:** WORK TREE // USER-APIS // 12 FILES CHANGED IN 4 AREAS

## Clicks and keys (the whole map)

| Where | Click | Goes to |
|---|---|---|
| list row, block, arc, tree project node | project | Project wheel, that project |
| pin, wheel node or name, tree leaf, callout row | session | Work tree, that session (a "need you" row focuses the reply box) |
| tab Fleet core | | `#/` |
| tab Project wheel | | the current or last project, or all projects |
| tab Work tree | | the current or last session, or the whole tree |
| Esc | | one level up: session, then project, then fleet |
| / | | search |
| F | | frame rate |

Hovering any mark shows a one-line tooltip in words, for example "user-apis · 1 session · needs you: Test WhatsApp PR #2…".

## Motion and speed

- **Target:** 120 Hz in the desktop app.
- **Camera:** holds still and moves only on a view change, a drag or a scroll. Labels and callouts don't move while it is still.
- **What animates:** only meaningful things. Light runs along working traces, needs-you breathes on a 2 s cycle, the core orb turns, and transitions take 0.6–0.9 s.
- **Launch (Replay):**
  1. The plate draws.
  2. Blocks rise in order of urgency, with their names typing in.
  3. Traces run out to the pins.
  4. The callouts type in.

  It lasts 2.4 s, and any click skips it.
- **A new "needs you":** that pin lifts with its halo, and the "need you" callout adds the row with a short type-in.
- **Under load,** quality steps down (particle density, resolution) before the frame rate does. That part is engine work, done separately in engine.js and gl.js.

## Data (all from the running server; no server change needed)

- **Sessions:** `/api/stage`, which covers Claude and Codex. Each has state, the ask, the headline, the model and where it runs.
- **Which sessions show:** updated in the last 7 days, or waiting on you. Tests are hidden: sessions run from temporary folders, and Vesper's own scratch checks.
- **Per session:** `/api/sessions/<id>` gives the brief (goal, after goal, next, blockers), memory used, helpers, top files, the step list and other repos. Its recent steps give the full list of files touched.
- **Per project:** `/api/repo?cwd=…` gives services, stores, endpoints by area and the file tree with line counts.
- **Project state:** the most urgent state among its sessions.

## Removed

- Codes (UA-04, DP-17 …)
- sizes that meant nothing
- edge labels that weren't project names
- falling decorative lines
- the yaw, tilt and particle telemetry
- the always-open right panel (what it held now lives in the callouts)
- the Tasks button

## Done means

- Someone seeing it for the first time can say what a block, a pin, a route, a ring and a leaf are, without help.
- No number appears without a noun.
- From the Fleet, answering an agent takes one click, then typing.
- Opening a project shows, for each session, where it runs, since when and what it is doing.
- Opening a session shows the project's areas and the files the agent changed.
- The F readout holds about 120 fps at normal load.
