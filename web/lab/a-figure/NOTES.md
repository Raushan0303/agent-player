# Vesper as a figure of light

Open [the demo](http://127.0.0.1:7777/static/lab/a-figure/) on the existing lab server. The page uses the shared ES modules, CSS and fleet data directly. There is no build step.

## Design

`concept.png` is the single generated art reference. All visible geometry and lighting are procedural. A worker builds a signed distance field from the skull, jaw, facial planes, neck, shoulders, chest and clavicles. It marches horizontal polar sections, picks random triangles by surface area with a bias toward the viewer, projects the samples along the gradient, and computes normals and ambient occlusion. It keeps 70,000 samples within 0.0015 of the surface. The section geometry also carries a faint wash of light between points and a traveling scan. The eyes and crest follow the same pose as the cloud.

A four-panel studio is captured once with PMREM. The particle shader samples its reflections alongside a cream key and teal rim. Depth falloff, an obsidian backdrop and a soft pool sit behind the figure. The 30° camera puts the crown near 16% and the fade near 88% at the target desktop size.

The fleet determines the summary, legend, sessions and asks. Five hand-placed constellations use the current project and session order, with one light per session. The two equally bright amber requests alternate after the intro and approximately every ten seconds thereafter. Each comes forward for three seconds. A selected session takes priority.

## Controls and capture

- Move the pointer for head tracking and subtle camera parallax. Hover a light to see its project. Click a light or the floating ask to open the session. Tab and Enter also select sessions.
- Escape, the close button or a click on empty space dismisses the panel. Reply, Approve and Open are visual controls only.
- Space sends a speaking wave down the body. L replays the introduction. F toggles the frame readout.
- [Still view](http://127.0.0.1:7777/static/lab/a-figure/?still=1) skips the intro, uses seed 1187, fixes idle time at four seconds and holds the initial pixel ratio. It suppresses automatic asks and pointer parallax so the bust stays centered. Hover and click still work.
- Append `?open=<project-id>` to open the first session after the intro, or `&open=<project-id>` in still mode for an immediate selection.
- Wait for `window.__lab.ready` after navigation. It becomes true after the first composed frame. The harness exposes `open(id)`, `close()`, `replayIntro()` and `stats()`. Programmatic selection and dismissal are immediate in still mode. Live frame measurements start after the first half second.

## Performance

- The renderer uses the high-performance preference. The composer has a half-float, four-sample target. All scene layers composite without a depth buffer. RenderPass feeds UnrealBloomPass, whose first bright target and blur mip are half resolution in r187. OutputPass applies ACES filmic tone mapping and sRGB output.
- The worker transfers typed arrays once. The contour and fill meshes share a buffer, all motes use one point draw, the ten lights use one instanced draw, and links use one line batch. Renderer counters reset once per composed frame. The offscreen test counted **22 calls and 65,508 triangles**, including postprocessing, plus 70,000 points.
- The render loop reuses vectors, matrices, uniforms, buffers and projected coordinates. HTML anchors write only a translate3d transform after more than 0.25 px of movement. They use no layout measurements. The FPS text updates twice a second.
- Live resolution starts at the smaller of device pixel ratio and 2. The one-second controller drops by 0.25 above 7.5 ms, with a floor of 1.25 on Retina. It steps up after three seconds below 6.25 ms. The work estimate uses the larger of CPU submission time and asynchronous GPU time when available. Without GPU timers it also uses frame spacing below 110 fps. A display capped at 60 Hz can therefore reach the lowest scale.
- The page stops the renderer animation loop and pauses the GSAP timeline while hidden. Reduced motion shortens transitions and reduces the scatter, gaze, parallax, breathing, pulsing and displacement.

## Verification and next steps

All JavaScript passed `node --check`. An offscreen GLES test using the supplied Three.js renderer and passes rendered the resting and turned bust at desktop sizes, including 1512 × 982 at 2×. Scripted checks with a simulated DOM exercised all ten session clicks, the five project IDs, intro replay, automatic asks, keyboard actions, the capture harness and scale changes under simulated timing. The seeded point buffer passed the distance and finite-value checks.

The sandbox could not connect to the local server or launch Chromium or WebKit. The offscreen checks did not verify browser CSS, font placement, browser console output or sustained 120 fps on the target M4 Pro. Next I would profile the live WebView at 2×, check the ask and panel against native font metrics, and generalize constellation placement if the fleet size changes.
