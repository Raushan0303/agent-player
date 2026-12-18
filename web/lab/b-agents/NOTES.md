# Vesper Lab B · Agents on a project

The main stage uses the local fleet. Each session gets a jointed ceramic figure. An assistant is 70% of full size and shares its main session's side of the stage. The amber request gets the front right post, a camera-facing pose, a raised open hand and a floating faceted diamond. Both the visor and diamond use a 1.6-second pulse. The panel and particle arcs, floor ring and lowered head distinguish the other three states.

The fleet-wide summary counts sessions. The stage also shows named sub-agents. The tab strip uses the project state from the data. All project and agent names, descriptions and requests come from the JSON.

The 1536×1024 concept is saved in `concept.png`. The runtime draws all surfaces, light guides, effects and figures procedurally. It has no dependency on the concept image.

## Try it

- [Default still](http://127.0.0.1:7777/static/lab/b-agents/?still=1)
- [Two completed sessions and one idle session](http://127.0.0.1:7777/static/lab/b-agents/?still=1&project=video-studio)
- Hover a figure or label to look up. Click either to focus the camera and open details. The panel's action button is illustrative. Esc or the close button returns to the project.
- Select another pill to change projects. L replays the introduction. F toggles the frame counter.
- `?project=<id>` selects the initial project. `?open=<id>` selects it after the intro. With `?still=1` either selection is immediate, randomness is seeded, the intro is skipped and the scene clock stays at four seconds.
- `window.__lab.ready` indicates the first completed composition. The harness also exposes `open(projectId)`, `close()`, `replayIntro()` and `stats()`. Project changes are animated even when the idle clock is frozen.

## Rendering and performance

- Three.js r187 uses high-performance WebGL2, half-float targets with four MSAA samples, RenderPass, UnrealBloomPass and OutputPass with ACES Filmic mapping to sRGB. The vendored bloom implementation halves the incoming drawing-buffer dimensions for its first mip. A high luminance cutoff isolates the emitters.
- A one-time PMREM capture uses a dark room and six studio panels. The deck, rim and core have lathed bevels. Analytic patches under the figures provide contact shadows, softened reflections and reflected light. There is no live reflection camera or dynamic shadow map.
- One physical platform serves five independently built casts. Only the active cast is visible. The rigs write into instanced batches shared across all figures in a cast. The fins are instanced. Each active panel uses one Points draw for its stream. The renderer resets its counters once per whole frame so the statistics include postprocessing.
- The application frame loop reuses matrices, vectors, buffers, uniforms and light slots. Text updates are limited to changed projected transforms over 0.25 CSS pixels and the twice-per-second FPS readout. Projection uses cached viewport dimensions. The loop makes no DOM layout measurements.
- The drawing ratio starts at the smaller of device DPR and 2. A one-second average above 7.5 ms reduces it by 0.25 to a floor of 1.25 or the native DPR on lower-density screens. Three seconds below 5.4 ms restores a step. FPS measures display cadence. The millisecond reading measures CPU frame work and takes the higher GPU time when asynchronous disjoint timer queries are available. A cadence check also catches missed refreshes when GPU timing is unavailable.
- The renderer uses `setAnimationLoop` and suspends it in hidden tabs. Reduced motion shortens GSAP transitions, attenuates parallax and pulsing, and slows the idle poses and streams.

## Checks and limitations

- Ran `node --check` for every shipped JavaScript file. Exercised all five projects with the real fleet and GSAP using a temporary DOM and renderer test double. Checked hover, detail selection, Esc, replay, interrupted transitions, URL selection, visibility changes and simulated resolution changes.
- The sandbox blocked the localhost connection and both headless browser launches. For visual checks I ran the Three.js scene and composer offline through Apple's software OpenGL renderer, adapting WebGL calls and shader headers locally. I checked projected label anchors separately. These checks cannot establish browser typography, WebKit compatibility, browser console output or the 120 fps target.
- The post layout and three light slots cover the supplied fleet. More sessions or multiple assistants in a single session would need more positions. The current desktop design prioritizes the 1512×982 viewport.
- Next I would profile the full-resolution MSAA and bloom passes on the target display and check the font and label placement in WKWebView during transitions.
