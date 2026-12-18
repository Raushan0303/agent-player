# Vesper phone remote, v2: Liquid Glass

Open: http://127.0.0.1:7777/static/lab/phone-v2/index.html

- Phone-sized windows get the page itself.
- Windows wider than 600px get the same page inside a 390×844 phone frame with a Dynamic Island. The frame scales down to fit short windows.

The old version stays at `web/lab/phone/` for comparison. Content and flows are the same; the visual design is new.

## What is on the screen

**Header**
- A small living emblem drawn in Canvas2D: a ring of segments, one per project, tinted by state, around a teal core.
- "Vesper" with "Mac · online".
- A large "2 need you" with the number in amber.
- Two chips: "2 working" and "4 to review".

**Needs you**
Reply cards for agents waiting on an answer.
- Reply opens an inline glass composer with a mic and Send.
- Send never sends at once. The floating "Tell Vesper" capsule turns into "Sending reply… / Undo" with a 4-second countdown ring. Only when the ring runs out does the card leave.

**Permissions**
- "agent-player wants to edit app.py" offers Deny and Allow once. Both also wait 4 seconds with Undo.
- "doubt-platform wants to run a database migration" has no allow button. It shows a lock, "Risky permissions are only approved on the Mac.", and "Open on your Mac".

**Working**
Rows with a slow shimmer on what the agent is doing right now. Tapping a row opens its details.

**To review**
- Swiping a row left shows "Mark reviewed". A full swipe commits it, with Undo.
- Tapping a row opens a glass bottom sheet. It has a draggable grabber: you can flick it down or drag it past about 30% to close it.
- The sheet shows the session, its status, the other sessions in the same project, "Mark reviewed" and "Open on Mac".

**Floating controls**
These follow the iOS 26 tab bar with a bottom accessory.
- A "Tell Vesper…" capsule sits above a Now / Projects / Settings tab bar.
- Scrolling down shrinks the tab bar to a circle showing the current tab, and the capsule slides in beside it. Scrolling back up, or reaching the top, restores both.
- Past the headline, a glass title pill ("● 2 need you") appears under the Dynamic Island. Tapping it scrolls to the top.

**Tabs**
- Projects lists the five projects with their state.
- Settings is a placeholder card.

## Files

| File | What it does |
|---|---|
| `index.html` | Markup, import map for GSAP, the SVG `<defs>` that holds the glass filters |
| `glass.css` | The Liquid Glass material: tint, backdrop blur, specular rims, sheen, press shine, and the `@supports` refraction hook |
| `app.css` | Layout, type, cards, lists, dock, sheet, backdrop aurora, scroll edges, phone frame, still/reduced-motion rules |
| `glass.js` | Refraction engine (Chromium): per-element SVG displacement filters built from Snell's law |
| `dock.js` | Tab bar + accessory: morph on scroll, adaptive tint, Tell Vesper, the 4-second send queue with Undo |
| `cards.js` | Reply card with composer, permission cards, working, review and project rows, swipe |
| `sheet.js` | Detail sheet: open/close, drag, flick, focus trap |
| `main.js` | Data, rendering, headline, title pill, tabs, intro, `window.__lab` |
| `ui.js` | Icons, small DOM helpers, gel press |
| `emblem.js` | The living emblem |
| `harness.js` | `?still=1`, keyboard inset, desktop preview scale, fps meter, `__lab` installer |
| `manifest.webmanifest`, `icon*.png`, `icon.svg` | Add to Home Screen as "Vesper", standalone, #05070b. No service worker. |

Data comes from `/static/lab/data/fleet.json`. Every word on screen is either from that file or describes a real action.

## How the glass is made

### Every browser

`.glass` in `glass.css` is built in six layers:

1. **Backdrop:** `backdrop-filter: blur() saturate(190%) brightness(1.06)` plus a dark translucent tint.
2. **Specular rim:** a `::before` hairline drawn as a gradient border cut out with `mask-composite: exclude`. It is brightest top-left, where the light enters, and glints again bottom-right.
3. **Inner depth:** inset box-shadows give a thin top highlight and a softer bottom one.
4. **Sheen:** a faint `::after` sheen across the top.
5. **Lift:** a soft drop shadow so the control floats.
6. **Press:** a gel squish (scaleX up, scaleY down, elastic spring back) and a light bloom at the touch point (`ui.js`).

Supporting rules:
- **Adaptive tint:** the dock warms over the amber asks and cools to teal over working agents (`data-tint`, in `dock.js` and `app.css`).
- **Scroll edges:** both are a masked gradient dim plus a light backdrop blur.
  - At the bottom, content softens and darkens as it slides under the dock, so the glass bends colour and light instead of showing a second copy of the text. Its height follows the dock morph.
  - At the top, the same treatment sits behind the title pill once you scroll.
- **Concentric radii:** the sheet sits 8px inside the screen corner, so its radius is the screen's minus 8 (40 on a phone, 47 in the 55px desktop frame). Cards are 30, lists 28, and the dock capsules 26 and 31.

Cards are calmer surfaces with no backdrop sampling: a solid tinted gradient with a hairline.

### Chromium: real refraction

This applies to desktop Chrome, Edge, Brave and Opera, and to Chrome on Android.

`glass.js` gives the tab bar, the accessory, the title pill and the sheet each their own SVG `<filter>`. The CSS appends it to the backdrop filter: `backdrop-filter: … url(#lg-n)`.

**Displacement map**
- The bend is computed once with Snell's law for a slab of glass with a convex squircle bezel. It is strongest at the rim and fades to nothing where the glass turns flat; this follows the thickness / bezel / index-of-refraction model used by archisvaze/liquid-glass.
- The shift is stored as an `feDisplacementMap` map: red holds x and green holds y, both around 128.
- The map is built from nine pieces: four corner tiles painted once at 2x in a canvas, four edge strips that stretch, and a neutral `feFlood` centre.
- Because of that, any width and height reuses the same tiles. While the dock morphs, only eight `feImage` rectangles and the displacement scale change each frame; no bitmap is redrawn.

**Dispersion (dock and pill)**
Three displacement passes, with red bending 10% more and blue 10% less, are recombined with `feColorMatrix` + arithmetic `feComposite`. Bright edges passing under the rim pick up a faint prismatic fringe.

**Clear rim, frosted middle (dock and pill)**
- The blue channel of the map marks how "clear" each point of the rim is.
- The sharp, bent image is kept only at the rim (`feComposite in`) and laid over a Gaussian-blurred copy.
- Result: a crisp lensing edge and a calm, legible centre. On these elements the SVG frost replaces the CSS blur.

**Required settings and guard**
- `color-interpolation-filters="sRGB"` is required; without it the map is gamma-shifted and everything drifts.
- Refraction runs only when the browser brand is Chromium and `CSS.supports('backdrop-filter', 'url(#lg)')` is true. That adds `html.refract`.
- The CSS that uses `--lg-url` sits inside `@supports (backdrop-filter: url(#lg))`.

### Safari (every browser on iPhone) and Firefox

They do not run SVG filters inside `backdrop-filter`, so `glass.js` does nothing there. They get the full blur / saturate / brightness / tint / rim material with no bending.

Add `?glass=flat` to the URL to preview exactly this look in Chrome; see `web/lab/shots/phone-v2-fallback*.png`.

## Motion (GSAP 3.15)

- **Load:** a staggered entrance.
- **Composer:** grows out of the Reply button through a `clip-path` inset.
- **Sheet:** slides up (`expo.out`), its contents stagger, and it follows the finger with a rubber band. A flick closes it.
- **Dock:** shrinks and expands with `back.out` springs, and the selected-tab lozenge stretches like liquid between tabs.
- **Gel press:** applies to every glass control and button.
- **Send:** the countdown ring drains over 4 seconds.
- **Ambient:** the aurora drifts slowly and the grain moves.

`prefers-reduced-motion` turns the ambient motion off.

## Test harness

- `?still=1`: no animation, final state (used for every screenshot).
- `?tab=projects` or `?tab=settings`: start on that tab.
- `?open=<session id>`: open a reply composer (for a needs-you session) or the detail sheet (for others), e.g. `?open=ap-2`, `?open=vs-1`.
- `?glass=flat`: force the Safari/Firefox material.
- `window.__lab`:
  - `ready`
  - `stats()`: returns fps, frame ms, pixelRatio, previewScale, refraction on/off, lens count, visible glass count, dock collapsed, send pending
  - `open(id)`, `close()`, `replayIntro()`
  - `reply(id, text)`, `send(id)`, `sheet(id)`
  - `scroll(y)`, `collapse(on)`, `tab(name)`, `swipe(id, px)`
- Keys:
  - Esc closes the sheet or composer.
  - F toggles the fps meter.
  - L replays the intro.

All screenshot runs reported no console errors or warnings. That includes animated runs of scroll → sheet and of reply → send → done.

## Performance

`backdrop-filter` is used only on:
- the two dock capsules
- the title pill, when shown
- the sheet and the composer, when open
- the two scroll edges

Lists and cards use no backdrop and no large shadows. The aurora is four blurred gradients animated with `transform` (plus `opacity` on the amber glow).

## Known limits and risks

- **No refraction on iPhone.** Every iPhone browser is WebKit, so on the owner's phone the page shows the blur-and-rim material, not the bending rim. The Chromium desktop preview is the only place the refraction shows on Apple hardware.
- **Refraction cost on Android is unmeasured.** Each dock capsule runs three displacement passes plus a blur. It was verified in headless Chrome with a GPU on a Mac, not on a real Android phone. If it stutters there, set `dispersion: 0` in `dock.js` and `main.js` (one pass instead of three).
- **Real Safari is not tested.** iOS Safari was never run. The fallback relies on standard `-webkit-backdrop-filter`, `-webkit-mask` and `env(safe-area-inset-*)`.
- **Nothing is sent.**
  - Voice is a preview: the mic button types a sample sentence and never asks for the microphone.
  - Sends, approvals and "Mark reviewed" are simulated after the 4-second Undo window. Nothing leaves the page.
- **Settings is a placeholder.** It says what will live there.
- **The phone frame is only a preview.** On desktop the safe areas (status bar 54px, home indicator) are emulated.

## References

- **Read:**
  - Apple Newsroom, June 2025 ("Apple introduces a delightful and elegant new software design"), for the material: translucent, reflects and refracts its surroundings, adapts to content, concentric with the hardware.
  - LogRocket, "How to create Liquid Glass effects with CSS and SVG".
  - Frontend Masters / master.dev, "Liquid Glass on the web", for the overview.
  - archisvaze/liquid-glass (liquidglass.archisvaze.com), for the displacement-map physics: bezel, thickness, index of refraction.
- **Not readable:** Apple's Human Interface Guidelines pages (Materials, Tab bars) and the new design gallery render with JavaScript, and the fetch tool got only their titles. Tab bar minimise and bottom accessory behaviour follow the iOS 26 tab bar as shipped.
- **Not used:** Mobbin needs a login. I did not log in anywhere.

## Screenshots

`web/lab/shots/`:

| File | Shows |
|---|---|
| `phone-v2-390.png` | 390×844 @3x, at rest |
| `phone-v2-composer.png` | reply composer open with text |
| `phone-v2-sending.png` | the 4-second "Sending reply… / Undo" countdown |
| `phone-v2-sheet.png` | detail sheet open |
| `phone-v2-scrolled.png` | scrolled: title pill, minimised tab bar, accessory inline |
| `phone-v2-review.png` | To review with a row swiped to "Mark reviewed" |
| `phone-v2-projects.png` | Projects tab |
| `phone-v2-360.png`, `phone-v2-430.png` | 360×780 and 430×932 |
| `phone-v2-desktop.png`, `phone-v2-desktop-scrolled.png` | 1512×982 desktop phone frame |
| `phone-v2-fallback.png`, `phone-v2-fallback-scrolled.png` | the Safari/Firefox material (`?glass=flat`) |
