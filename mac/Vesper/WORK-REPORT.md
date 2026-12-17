# Vesper background work

**239/239 offline checks passed.** The fixtures and 126 numbered frames are in `.build/work/`. All rendering stayed offscreen. The live app, microphone, audio output, network and models were unused.

## Implementation

| Changed files under `Sources/Vesper/` | Purpose |
| --- | --- |
| `Core/BackgroundWork.swift`, `Core/SelfTest.swift` | Main-actor observable store, lifecycle, matching, privacy and motion checks |
| `App/Assistant.swift`, `App/HotKeys.swift`, `UI/Stage.swift` | Task events, existing actions, Escape when already registered, failed verdict callback |
| `UI/Panels.swift`, `UI/WorkLayer.swift`, `UI/WorkMotion.swift`, `UI/WorkContent.swift` | One nonactivating corner window, pointer regions, shared glass and four detail views |
| `UI/CardView.swift`, `UI/CardMotion.swift`, `UI/CardVisual.swift` | Reused notification, queue, footer, secure field, actions and diagrams. One finite pulse replaces the idle loop. |
| `App/Main.swift`, `UI/CardSnapshot.swift`, `UI/WorkSnapshot.swift` | Offline flags, shared fixtures and bitmap timings |

`README.md` documents the controls. No package dependencies changed.

`BackgroundWork` keeps in-memory items keyed by kind and source ID. Each carries project, title, phase, start and finish dates, steps, result and optional ask route, app, verdict and issues. The store tracks raised cards and one open ID. Waiting tasks retain their references when folded. Reopening a need resolves its card through the existing session index. Computer steps accept fixed tool labels and recognized app names. Free-form command descriptions, spoken requests, drafts, keys and session titles stay out of the store.

Assistant feeds asks from `askSession`, reviews from `review` and `verdictArrived`, and computer work from `compute`, `computerStepped`, `computed`, `computeFailed` and `stopComputer`. Session updates reconcile folded needs. The briefing queue seeds waiting chips, and `brief` and `focus` reach the layer through `present` and the overlay’s show/hide methods. Approve and Redo use the Stage decision path, including `markReviewed` and the existing send countdown. Stop calls `stopComputer()`.

The planner can call `openWork(matching project: String) -> Bool`, `closeWork()` and `openWorkID: String?`. Matching prefers normalized exact names, prefixes, substrings, then current app. A need wins a tie over active work, followed by recency. The planner and voice implementations are unchanged.

## Motion and cost

A persistent rounded glass shape changes bounds inside the fixed window. Chips are 270 × 40 pt, cards 392 pt wide and panels 484 pt wide, with scrolling past 70% of the visible screen height. Up to three chips remain visible alongside the expanded surfaces. The +N menu reaches overflow. Answers stay pinned while open. Finished chips linger 3.5 seconds, failures 7 seconds. A queued spoken result starts its dismissal deadline when released.

| Motion | Timing and curve | Release avg / worst (ms) | Debug avg / worst (ms) |
| --- | --- | ---: | ---: |
| `birth` | 460 ms. A radial point blooms into a seam, then glass and text appear with staggered smoothstep curves. | 0.385 / 0.811 | 0.366 / 0.893 |
| `cook` | 3.8 s. A narrow linear gradient crosses the chip or active step. | 0.320 / 0.588 | 0.327 / 0.965 |
| `fall` | 333 ms at constant acceleration, 8 pt rebound over 210 ms and one 225 ms edge reflection. The second card waits 210 ms and falls for 460 ms. | 1.602 / 2.912 | 1.604 / 2.792 |
| `fold` | 360 ms. The card text recedes before a smoothstep contraction into an amber chip. | 1.272 / 3.205 | 1.319 / 8.715 |
| `expand` | 440 ms. A damped spring opens the chip to panel size. The sides reach reading width first. | 2.182 / 3.247 | 2.178 / 3.344 |
| `collapse` | 340 ms. The panel folds into its chip with a short rim highlight. | 1.394 / 3.354 | 1.405 / 3.500 |
| `widen` | 360 ms. The same damped spring grows a card into its panel. | 2.803 / 3.520 | 2.756 / 4.070 |
| `glow` | 560 ms. A single half-sine pulse marks completion. | 0.355 / 0.672 | 0.371 / 1.588 |
| `dissolve` | 380 ms. Text recedes and the glass contracts into a streak that rises 18 pt and fades. | 0.358 / 0.741 | 0.380 / 1.112 |

Three consecutive runs per build sampled each curve at 120 Hz, covering 2,649 frames per build. Times include the motion sample, background restore and SwiftUI render into a flushed 2× bitmap. PNG encoding and initial setup are excluded. Raw logs are in `.build/work/release-{1,2,3}.log` and `.build/work/final-{1,2,3}.log`.

**Release met the 4 ms target in these runs.** Debug exceeded it during fold and widen. The self-test process also printed a nonfatal IOSurface listener diagnostic. Offscreen rendering uses translucent frost over a cached desktop gradient. Real Liquid Glass, display cadence, focus, click-through, screen lock and sleep still need a desktop test.

SwiftUI uses the display animation schedule during finite transitions. Slow light uses a repeating offset only while cooking and stops on lock or display sleep. Reduce Motion uses 140 ms fades. Secure fields alone can request keyboard focus.

## Reproduce from `mac/Vesper`

```sh
source scripts/environment.sh
for mode in debug release; do
  swift build -c "$mode" --scratch-path .build --cache-path .build/cache \
    --config-path .build/config --security-path .build/security \
    --manifest-cache local --disable-sandbox \
    -Xswiftc -strict-concurrency=complete -Xswiftc -warnings-as-errors
done
.build/debug/Vesper --selftest
mkdir -p .build/work
for fixture in chips panel-ask panel-review panel-computer panel-need; do
  .build/debug/Vesper --snapshot-work ".build/work/$fixture.png" --fixture "$fixture"
done

# All sequences in playback order
.build/debug/Vesper --demo-work .build/work/frames

# Each individual sequence in its own folder
for motion in birth cook fall fold expand collapse widen glow dissolve; do
  .build/debug/Vesper --demo-work ".build/work/$motion" --motion "$motion"
done

# Three timing runs per build, with no PNG encoding
for mode in debug release; do
  for run in 1 2 3; do
    ".build/$mode/Vesper" --work-cost
  done
done
```
