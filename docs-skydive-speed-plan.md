# Skydive → Vesper

**The biggest speedup for Vesper will come from eliminating model round trips.** Let Claude decide several actions at once, let Swift execute them locally, and start planning before the user finishes speaking.

I inspected Vesper's source code read-only. Nothing was modified.

## 1. What Skydive actually does

**I couldn't watch the BetterWay Short itself.** YouTube playback was inaccessible, and its [video record](https://viralshooter.com/v/CkeDGOkRFo0) confirms a 93-second Short without captions. I recovered the [OpenAI launch presentation](https://www.youtube.com/watch?v=suIHOhNhgao), its [timestamped transcript](https://www.usetranscribe.io/yt/suIHOhNhgao/skydive-chatgpt-tool), and [scene-by-scene analysis](https://postcutoff.com/v/openai-introducing-skydive-in-chatgpt-livestream/).

### Demo walkthrough

These timestamps belong to OpenAI's December 14 presentation. I cannot verify which excerpts BetterWay included.

| Time | User's instruction | What happens |
|---|---|---|
| 02:04 | Activates Skydive | Floating blue orb appears and starts listening. |
| 02:11 | Asks whether it can hear him, then requests red text, bigger text and removal | Desktop overlay changes with successive spoken instructions. |
| 02:35 | Open 2048, move left/down/up, play independently, go faster | Chrome opens, tiles move individually, then rapid autonomous gameplay begins. |
| 03:27 | Draft an email to Andrew, add a haiku, underline words, change fonts and sizes | Gmail draft develops as instructions continue. An overlay explains a formatting limitation. |
| 04:34 | Press Send | Skydive pauses for review. Verbal confirmation releases the action. |
| 04:48 | Illustrate what we're discussing | Excalidraw builds a diagram while another presenter explains the architecture. |
| 06:22 | Find a man wearing sunglasses in a recording | Opens QuickTime, scrubs footage, misses initially, accepts a correction and pauses at the requested shot. |
| 07:10 | Referee rock-paper-scissors | Live camera labels, scores and automatic photographs. |
| 08:11–10:51 | Draw a clock, redesign it, improve it | Illustrator artwork changes alongside an overlay checklist. |
| 12:55–14:05 | Cut footage, zoom, adjust color, undo, export | Premiere executes successive voice instructions. Six seconds separate an exposure request and its reversal. |

The remarkable behavior is continuous steering. The user can change their mind while execution continues. [Launch coverage](https://techcrunch.com/2026/12/14/openais-skydive-offers-high-speed-voice-controlled-computer-use/) · [Editing analysis](https://orfloat.com/notes/openai-skydive/)

### Confirmed speed techniques

| Technique | Evidence |
|---|---|
| Acting during speech | Native streaming audio tokens enter the model while it reasons and acts. |
| Continuous vision | Live desktop video, including during actions, replaces repeated screenshot requests. |
| Concurrent processing | Audio, vision, reasoning and execution overlap. OpenAI optimized inference, networking and client software together. |
| Direct manipulation | Visible cursor, clicking, typing, navigation and application switching. |
| Visual feedback | Text, drawings and annotations avoid waiting for spoken responses. |
| Action speed | Deliberate, Balanced (default), Fast. Independently adjustable from model speed. |
| Model speed | Default and Fastest. |
| Interruption | Mouse movement or typing can pause execution. Stop button or double Escape within one second ends the task. |
| Safety | Fast internal activation classifier, followed by deeper reasoning for flagged actions. Sensitive actions receive a short review pause. |

Sources: [OpenAI — Meet Skydive](https://openai.com/index/meet-skydive/) · [Official controls](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac) · [Terra system card](https://deploymentsafety.openai.com/gpt-6-1-terra/skydive)

### Actual benchmark numbers

OpenAI's synthetic moving-target test, with exact counters reported by [Orfloat](https://orfloat.com/notes/openai-skydive/).

| System | Average reaction | Clicks/min |
|---|---:|---:|
| Existing ChatGPT computer use | 4,656 ms | 12 |
| Skydive Default | 276 ms | 210 |
| Skydive Fastest | 178 ms | 322 |

OpenAI confirms **17× and 26× faster reactions**, respectively. OSWorld task completion improved from approximately 11 minutes to 2 minutes at similar accuracy. [Official benchmarks](https://openai.com/index/meet-skydive/)

These measure visual reaction time. Voice-to-first-action latency remains unpublished.

**Unconfirmed:** frame rate, action batching, speculative execution algorithm, AX usage, exact cursor delays and model internals. The following architecture is my proposed approximation for Vesper.

---

## 2. Ordered implementation plan

All gains below are engineering estimates based on your measurements and the inspected code. They overlap and should not be added together.

### 1. Measure the real latency

**Files:** `VoiceInput.swift`, `Assistant.swift`, `MacTools.swift`, `GateTest.swift`, `TurnTest.swift`.

Extend `TurnTiming` with Silero's `VoiceActivity.shared.lastSpeech`, first interim, Deepgram final, `emitHeld`, model request/response, first actual OS event and verified completion.

Current `input.lastSpeech` uses an RMS threshold. Current timing ends at planning or audio.

Replay the same 50 tasks plus recorded noisy-room speech. Track p50/p95, success, model calls, tokens and premature actions.

**Gain:** Measurement only. Prevent misleading optimization results.

### 2. Remove unconditional execution delays

**Files:** `MacTools.swift` → `press`, `click`, `key`, `scroll`, `setValue`, `type`. `Reflex.swift` → `front`.

Today these sleep for 350, 300, 250, 200, 200 and 150 ms respectively, excluding typing.

Replace sleeps with AX notifications or bounded readiness polling. Execute independent keys immediately. Prefer AX value assignment for ordinary editable fields and retain keyboard fallback.

**Gain:** 150–350 ms per eligible action. Measure dispatch-to-ready time and wrong-window failures. Never continue after a readiness timeout without rechecking state.

### 3. Start general planning during speech

**Files:** `Assistant.swift` → `interim`, `startEarly`, `handle`, `reflex`. `Reflex.swift` → `request`, `decode`. `WarmClaude.swift`.

Currently `startEarly` requires 150 ms of quiet, and execution awaits matching final words.

Use stable Deepgram prefixes during speech. Send Claude the current words, conversation, foreground application and completed actions. Return a structured plan containing a safe executable prefix and deferred remainder.

Initially allow only reversible app activation before finalization. Cancel obsolete plans using generation IDs. Reconcile completed actions against final intent.

Route single-word follow-ups through the active computer context before applying the fragment rule. Preserve coding-session routing.

**Gain:** 0.5–1.5 s when speculation succeeds. Measure early-hit rate, corrections, wasted calls and unintended activation.

### 4. Shorten end-of-turn detection adaptively

**Files:** `DeepgramSTT.swift` → `endpoint`. `VoiceInput.swift` → `heard`, `settle`.

Keep nova-3, Silero and AEC3. Experiment with 250–300 ms Deepgram endpointing and 350–450 ms Silero silence for stable, complete requests. Retain longer waits for uncertainty, dictation and noisy speech.

**Gain:** Approximately 350–450 ms on clean turns. Replay Hinglish pauses, self-corrections, background speech and interrupted sentences. Reject configurations that increase truncation materially.

### 5. Give Reflex eyes and batch actions

**Highest-impact architectural change.**

**Files:** `Reflex.swift`, `MacTools.swift`, `Assistant.swift`, `ClaudeAPI.swift`. Add `ScreenState.swift` and `ActionExecutor.swift`.

Vesper already has a direct Anthropic API implementation. Extend it to accept optional images.

During an active request, obtain a compact AX snapshot concurrently with speech processing. Send Claude the goal, relevant history, application/window identity, numbered controls and current state.

Example response:

```json
{
  "actions": [
    {"focus": 12},
    {"type": "wireless headphones"},
    {"keys": "return"}
  ],
  "verify": {"textAppears": "Results"}
}
```

Swift validates and executes the sequence locally. Check preconditions before each action. Stop at unexpected UI changes, uncertainty or confirmation boundaries.

Bind handles to snapshot generations because `MacTools.tree()` currently resets them. Return only changed state for replanning.

**Gain:** Three avoided model calls save roughly 4.2–6 s. Measure calls per successful task, stale targets and recovery rates.

### 6. Maintain local live screen state

**Files:** `ScreenState.swift`, `MacTools.swift` → `screenshot`, `tree`, `ClaudeAPI.swift` → `body`, `send`.

Use ScreenCaptureKit `SCStream` locally at an initial 5–10 fps, alongside AX change notifications. Keep only the latest permitted frame in memory.

Send Claude a fresh image or relevant crop only when AX is insufficient. Detect completion locally. Maintain a bounded task summary and recent actions instead of replaying accumulated screenshots and tool history.

Retain `ComputerAgent.run` for complex fallback with bounded context and completed-action records.

**Gain:** 1.4–2 s per eliminated observation round trip. Track image count, token volume, task accuracy and CPU usage. Target eliminating million-token runs.

### 7. Make interruption and confirmation deterministic

**Implement this safeguard before enabling Steps 3–6.**

**Files:** `Guard.swift`, `Safety.swift`, `MacServer.swift`, `ActionExecutor.swift`, `Assistant.swift`, `HotKeys.swift`.

Current consequential-action confirmation relies substantially on the agent prompt. Enforce it in the executor across every route, including shell fallback.

- Require explicit confirmation bound to the exact send, deletion or payment.
- Cancel queued actions on physical mouse/keyboard takeover, spoken stop or existing double Escape.
- Exclude WhatsApp/Telegram applications, web content and data from capture, observation and execution. Fail closed when ownership is uncertain.
- Add adjustable execution pacing and concise visual progress through the existing orb.

**Target:** Stop dispatch within 100 ms of local cancellation. Test interruptions mid-batch and require zero unauthorized actions.

## 3. Realistic performance targets

| Metric | Today | Proposed target |
|---|---:|---:|
| Simple voice → first action | Under-reported | 0.3–0.9 s |
| Screen-based task median | 5.2 s | 1.5–2.5 s |
| Predictable local action spacing | 200–350 ms sleeps | 20–80 ms |
| Model calls for predictable five-action task | Multiple | 1–2 |

**My recommendation:** prioritize screen-aware Reflex with locally executed action batches. That's the largest achievable improvement under Anthropic's per-request image constraint. Vesper can approximate Skydive's responsiveness on predictable workflows, while genuinely new visual decisions will remain constrained by Claude API latency.