# Vesper Core: the Jarvis view of all your agents

*Definition, 2026-12-18. Written so someone who has never seen Vesper or Agent Player can build it.*

## The idea in one paragraph

You run 4–5 coding agents at once (Claude and Codex sessions, one per project: dot-platform,
user-apis, auth-service…). Today you have to keep going back to Devin to read what each one did and
type the next prompt. Vesper Core removes that. You talk; Vesper carries your words to the right
agent and keeps it working, even when Devin is closed. When an agent needs you, it raises its hand
in front of you. When you ask "what did you do", you don't get a wall of text: you get a moving
picture of the work (the projects, the agents talking to each other, the files and APIs they
changed, the step where they got stuck), explained in plain words. It should feel like Jarvis: light
streaming in, structures forming, things lifting toward you when they matter.

## What it looks like

One dark, full-screen visual made of about 3,000 particles of light. The same particles pour from one
shape into the next, so every change of view feels alive rather than like a page load. There are
three shapes, one for each level of zoom.

### 1. Fleet Core: everything at once

A glowing chip seen at an angle, slowly rotatable by dragging.

- **Blocks:** each project is a block on the chip.
- **Pins:** each live agent session is a pin of light on its project's block.
- **Routes:** traces between blocks show agents working together: a mission handing work over, Codex
  reviewing Claude's work, a session reading another repo.
- **Callouts:** thin leader lines label the whole thing: "5 agents · 2 cooking · 1 hand raised".
- **Status line:** typed out letter by letter along the bottom: `FLEET READY // 5 AGENTS // 1 WAITING ON YOU`.

### 2. Project wheel: one project

When you pick a project, the chip dissolves and the particles swirl into a ring.

- **The ring:** every project sits around it, and the chosen one lifts out as a raised segment.
- **Bundles:** curved bundles of light run from it to every project it touches.
- **Right panel:** slides in with the goal, what's done, what's left, and what it is waiting on you for.

### 3. Work tree: one task

The ring collapses into a tree hanging from a glowing core.

- **Trunk:** the lead agent.
- **Branches:** its sub-agents.
- **Leaves:** the steps it took.
- **Pulses:** messages between agents (spawned, asked, handed back) travel down the branches as pulses of light.

### 4. Change map: "show me what you did"

The tree opens into a picture of the code itself.

- **Blocks:** the files it touched.
- **Paths:** each new or changed API is a path of light from the request, through the handler, to
  the database or service it calls.
- **Callouts:** each one says in one line what changed and why.
- **Replay:** steps through the work in order, like the site's chapter launch.
- **Stuck step:** where the agent got stuck, that node turns amber and Vesper says why.

### Launch

The first time it opens, and on "replay":

1. Particles rain in as streaks.
2. They gather into the Fleet Core.
3. The callouts draw themselves.
4. The status line types.

The whole sequence takes about 3 seconds at 60 fps, and 120 fps on a ProMotion screen. Reduced Motion
turns it into a plain fade.

## How you use it: the story

1. **You give work by voice, from anywhere.** "dot-platform को बोल payment retry वाला feature कर दे"
   (tell dot-platform to build the payment-retry feature). A pulse of light leaves the core and lands
   on dot-platform's block, and that block starts cooking. You go back to whatever you were doing.
   Devin does not need to be open.
2. **An agent raises its hand.** The moment any agent finishes, gets stuck or needs a decision, its
   block lifts toward you with an amber hand, wherever you are. It's always across all projects, never
   one project at a time. If you're mid-conversation with Vesper, Vesper says one line. Otherwise it's
   a silent chip, as now.
3. **You ask for status.** "क्या status है?" (what's the status?) Vesper answers in one or two
   spoken sentences, and the view flies to that project's wheel.
4. **You ask to see it.** "दिखा क्या किया" (show me what you did) opens the change map and replays
   the work. Points that are hard for a beginner get a plain explanation, as if teaching.
5. **You decide.**
   - "ठीक है, आगे बढ़" (fine, go ahead) sends approval.
   - "ये गलत है, ऐसे कर" (this is wrong, do it this way) sends your correction to that agent.
   - "बाद में" (later) folds it away.

   The agent keeps working. You never type in Devin.

## How it's built

### One visual, two places

The visual is a single web page in Agent Player, drawn on a canvas with our own 3D math. The
reference site needs no 3D library, and neither do we.

- **In the browser:** it shows at `localhost:7777/core`.
- **In Vesper:** Vesper shows the same page in a full-screen, transparent glass window over everything
  (Vesper already embeds web pages). That gives it the Jarvis feel and keeps one codebase.

### Talking to agents without Devin

Agent Player can already resume a Claude session in the background (`claude -p --resume`). Rule: one
writer per session.

- **Devin tab open:** if the session is open in a Devin tab, Vesper types there, as today.
- **Devin closed:** otherwise Vesper resumes it in the background, and the reply comes back to the Core.

### Safety stays

Approving something risky (deleting, pushing, paying, permissions) still needs a click, never voice
alone. Sends keep the 4-second cancel. WhatsApp and Telegram stay off limits.

### Where the data comes from

All of this already exists in Agent Player:

| Data | What it gives |
|---|---|
| Sessions list and live event stream | Blocks, pins, hand raised |
| Team API | The work tree: lead, sub-agents, messages |
| Missions and cross-repo links | Routes between blocks |
| Repo map, diff and trace | Files and call paths for the change map |
| Review verdicts (Codex) | What's wrong and what's verified |

### What's new

The **change summarizer**: after a task, a model reads the diff and the repo map and returns a small
JSON picture made of files, endpoints, the calls between them, one line per change and the stuck step.
It works the same way Vesper's answer cards already do.

## Build order

Each step is usable on its own.

| Step | What you get |
|---|---|
| 1. Engine + Fleet Core + launch | The chip, live from your real sessions, in the browser |
| 2. Wheel + tree + morphs | Click or speak a project and fly in, pulses on real events |
| 3. Vesper overlay | "core दिखा" (show the core) opens it full-screen over everything; raised hands lift the block |
| 4. Talk without Devin | Voice instructions reach any session, with the tab or background-resume rule |
| 5. Change map + replay + teach | "दिखा क्या किया" (show what you did): files, APIs, stuck step, plain-word explanations |

## Not in scope

Copying the reference site's name, words or layout: we take the technique and the feel.
