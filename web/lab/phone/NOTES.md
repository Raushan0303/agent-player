# Vesper Remote

[Open the phone preview](http://127.0.0.1:7777/static/lab/phone/) or [open the still view](http://127.0.0.1:7777/static/lab/phone/?still=1).

The feed starts with the Mac connection, the fleet summary and the two replies. Each metal plate around the teal core represents one project. Its inlay takes the project's state colour. The fixed dock holds the command field, Undo and the shared state legend. The permission examples have their own section so they don't change the fleet's reply count.

The fleet gives session counts, project states and named subagents. For the header I counted one primary agent per project plus each named subagent. This gives seven in the supplied data. The two demo permissions look up the requested project IDs in the fleet.

## Controls

- Tap Reply to expand an editor. Cancel collapses it and retains the draft. Send starts a four-second countdown. Undo returns to the draft.
- Use Allow once or Deny for the file edit. The migration can only open on the Mac. Opening it leaves the decision pending.
- Tap the working or review count to jump down the feed. Tap a row for details. Close with the handle, backdrop, close button or Escape.
- Swipe a review left to uncover Mark reviewed, or use the same action in the sheet. Undo restores the row in place.
- Type into Tell Vesper and press the arrow or Enter. Both mic buttons preview dictation with editable sample text. No microphone is accessed.
- F toggles the frame readout, initially hidden. L replays the entrance. Shortcuts are suppressed while typing.
- `?still=1` removes animation, including transitions. `?open=agent-player` opens a reply. `?still=1&open=video-studio` opens a review. The page exposes `window.__lab.ready`, `stats()`, `open(id)`, `close()` and `replayIntro()`.

All sends, decisions and Mac handoffs are simulated on this page. One action at a time gets the four-second Undo slot. Replies and reviews settle into idle locally. Reloading resets everything. The only data request is for the shared fleet. The standalone manifest includes home-screen icons. No service worker is registered.

## Rendering and performance

- The phone layout fills the viewport through 600 px. Wider windows show a 390 × 844 screen with a 44 px radius and a thin metal bezel. Short desktop windows scale the whole frame uniformly. Pointer distances account for the scale.
- The inner feed scrolls separately from the dock. The layout uses safe-area insets and visual viewport resize events for keyboards. Only the dock has backdrop blur. The few shadows are small state glows and zero-blur frame edges.
- The phone target is 60 fps. A 56 px Canvas2D rotor is painted on load and state changes, with device pixel ratio capped at 2. Rotation reuses the painted layer. There is no continuous canvas drawing or 3D scene. WebGL draws and triangles are zero, so adaptive 3D resolution, postprocessing and camera work don't apply.
- GSAP handles the stagger, reply height, sheet, swipe settlement, scrolling and countdown. Continuous effects use CSS. The working line shimmers over text only. The amber pulse takes 1.6 seconds. Reduced motion stops the ambient effects, skips the intro and shortens transitions.
- Frame sampling reuses a callback and numeric counters. It reads no layout and creates no per-frame objects. The text readout updates twice per second when visible. It measures actual animation frame intervals. There are no projected labels. Hiding the tab suspends sampling, CSS animation and GSAP motion. Undo uses a time deadline independent of drawing.

## Checks and next pass

All five modules passed `node --check`. The stylesheet, manifest, icon sizes, import targets and static asset paths were checked locally. Supplied font metrics were checked at 360, 374, 375, 390, 410 and 430 px. The emblem's drawing commands were inspected separately at small sizes.

A temporary in-memory DOM test double exercised the actual modules, shared GSAP and fleet with a controlled clock. It covered the normal and still starts, counts, reply and Undo, both permissions, the Mac-only restriction, microphone preview, commands, drag dismissal, swipe, review restoration, keyboard controls and project links.

The sandbox denied the localhost connection and prevented Chromium and WebKit from launching. Browser screenshots, console output, physical touch, software keyboard behaviour and sustained device frame rate remain unverified. The next pass should check the first fold, keyboard and safe areas on installed iOS and Android builds, then profile scrolling and dragging with the dock visible. The phone brief explicitly skips concept art.
