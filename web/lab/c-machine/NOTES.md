# Vesper Core — The Living Machine

[Closed machine](http://127.0.0.1:7777/static/lab/c-machine/?still=1) · [Open project](http://127.0.0.1:7777/static/lab/c-machine/?still=1&open=user-apis) · [Four beads](http://127.0.0.1:7777/static/lab/c-machine/?still=1&open=agent-player) · [Play the intro](http://127.0.0.1:7777/static/lab/c-machine/)

## Design

The initial angle puts a project awaiting a reply on the front right. With the supplied fleet, the second request is visible on the left and the working sector sits between them. The asks shorten at word boundaries. Opening a sector brings it face on, shifts the camera framing left to make room for the panel and reveals the full ask.

The shell uses thirty curved plates. Each has a chamfer, a recessed face line, a machined inner lining and a light guide under its edge. Six tilted studio panels light the brushed metal through a single PMREM capture. Inside, three ticked gyroscopes surround a procedural plasma sphere. The two pole collars, turbine, floor glow and dust are also procedural. The 1536 × 1024 concept in `concept.png` served as the lighting and material reference. The page loads only the local modules, fonts, stylesheet and fleet.

## Controls

- Hover a plate or project label to lift its sector. Click either to open it. The lit gaps also accept clicks.
- Drag horizontally or use the left and right arrow keys to turn within limits. Tab and Enter work on the visible project names.
- Esc, the back arrow or a click outside the machine closes the panel. Reply, Approve and Open are visual controls only.
- L replays the assembly. F toggles the frame readout.
- `?still=1` seeds the procedural details, skips the intro and fixes idle time at four seconds. `?open=<project-id>` opens a project after assembly, immediately in still mode.
- `window.__lab.ready` turns true after the first composed frame. The harness also exposes `open(id)`, `close()`, `replayIntro()` and `stats()`. On a normal load the first frame precedes the end of the intro.

## Rendering and frame budget

- WebGLRenderer uses high performance mode. EffectComposer uses half-float targets and 4× MSAA. RenderPass feeds UnrealBloomPass and OutputPass with ACES filmic tone mapping and sRGB output. The vendored bloom pass halves the input dimensions for the first bright and blur buffers. Its subsequent mip levels halve again.
- Resolution starts at the lower of device scale and 2. The controller checks one-second windows, drops by 0.25 above 7.5 ms down to 1.25 on Retina, and steps back up after three seconds below 5.8 ms. Lower-density displays retain their native scale when below that floor.
- FPS measures actual presentation callbacks. The second number estimates work per frame from CPU time, asynchronous GPU queries where available and missed refresh intervals. It excludes ordinary 120 Hz sync wait. A browser limited to 60 Hz can trigger a lower render scale. The readout refreshes twice per second.
- The three latitude meshes and guides are shared. Two hundred eighty-eight ticks and twenty-four vanes use instancing. The sealed shell skips the inner lining. Counters include all passes and reset once per frame. At 1512 × 982 the settled closed view submitted 94 calls and 153,348 triangles. The open user-apis view submitted 90 calls and 213,062 triangles.
- The animation loop reuses vectors, transforms, uniforms and label records. Raycasting runs on pointer events. HTML positions update via translate3d after a change over 0.25 px, without measuring layout. FPS text and changed CSS transforms require strings. Buffer resizing and GSAP timeline setup occur separately from steady animation.
- Visibility changes suspend the renderer animation loop and pause GSAP. Reduced motion shortens the timelines and reduces the idle motion. The 360 px desktop panel scales down at smaller widths and moves below the machine at widths up to 700 px.

## Verification and next steps

All JavaScript modules passed `node --check`. Headless Chromium ran the real WebGL2 shaders with SwiftShader. The sandbox blocked direct access to the running localhost server, so the browser received the requested files directly from disk through request interception. No server was started.

I checked both requested framings, all five projects, nested agents, hover, seam selection, panel dismissal, project switching, intro replay, normal intro followed by open, reduced motion, resize and the FPS toggle. The browser reported no application exceptions or shader errors.

Native WKWebView presentation and 120 fps on the M4 Pro remain unverified. The next test is a sustained run at 1512 × 982 and device scale 2 on the target Mac, including the first opening and closing. Compare GPU time and resolution changes with the actual display cadence. If the GPU misses budget, profile the multisample resolve and bloom first. The bead layout currently has four distinct positions, enough for the largest supplied project. A larger fleet would need additional positions and label collision handling.
