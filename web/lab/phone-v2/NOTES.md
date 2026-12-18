# Vesper phone remote, v2: Calm

Open: http://127.0.0.1:7777/static/lab/phone-v2/index.html

- Phone-sized windows get the page itself.
- Windows wider than 600px get the same page inside a plain 390×844 phone frame. The frame scales down to fit short windows.

The old version stays at `web/lab/phone/` for comparison.

## Look

On 2026-12-18 the Liquid Glass look was replaced with a calm assistant-app look. It is modelled on the Claude and ChatGPT iOS apps and on Dot; see `web/lab/refs/NOTES.md`, section G. Content, flows and safety rules did not change.

- **Background:** plain obsidian (`#05070b`). There is no aurora, glow, stripes, grain or anything else moving behind the content.
- **Surfaces:** solid. Cards and lists are `#0c1016` with a 1px hairline. The sheet is solid `#0e1218`.
- **Glass:** one light frost (`blur(14px)`, no saturate, no rim glow) on the "Tell Vesper…" capsule only. There are no SVG refraction filters any more.
- **Colour:**
  - Amber is only for "needs you": the headline number, the needs diamond, and the project state label.
  - Teal is only for working: the working dot and the "doing" line.
  - Everything else is ink and slate. The primary buttons (Send, Allow once, Mark reviewed, Undo) are warm ink with dark text.
- **Type:** Jost 300 for the headline and titles; the system UI font everywhere else.
  - Headline: 40px.
  - Ask text: 17px.
  - Meta lines: 14.5px.
  - Section titles: 15px semibold slate.
- **Top and bottom edges:** two static gradient shades, no blur.
  - Content fades out under the dock.
  - After you scroll, a shade at the top appears behind the compact title "◆ 4 need you".

## What is on the screen

**Header**
- A small static emblem: one segment per project, tinted by state, around a warm core.
- "Vesper" with "Mac · online".
- "4 need you". The count is waiting sessions plus waiting permissions.
- Chips: "2 working" and "4 to review". Tapping a chip scrolls to that section.

**Needs you**
Reply cards.
- Reply opens a composer in place. It has a mic preview and Send.
- Send waits 4 s. The capsule shows a countdown ring, "Sending reply…" and Undo.

**Permissions**
- A safe request offers Deny and Allow once. Both wait 4 s with Undo.
- A risky request has no allow button. It shows a lock, "Risky permissions are only approved on the Mac." and "Open on your Mac".

**Working**
Each row shows the session title, what the agent is doing now (teal, with a soft glint) and its helpers. Tapping a row opens the details sheet.

**To review**
- Swipe a row left to reveal "Mark reviewed". A full swipe commits it.
- Either way there is a 4 s Undo.
- Tapping a row opens the sheet.

**Sheet**
- It sits inset from the screen edges, with corners concentric to the device.
- Drag the top strip down past about 30% to close it, or flick it. A short drag settles back.
- Close also works with ×, a tap on the scrim, or Esc.

**Dock**
- The "Tell Vesper…" capsule sits above an icon-only tab bar: Now, Projects, Settings.
- The dock is static. It no longer shrinks on scroll.

**Tabs**
- Projects lists the five projects with their state.
- Settings is a placeholder card.

## Files

| File | What it does |
|---|---|
| `index.html` | Markup. No import map: there is no GSAP and no SVG filter defs. |
| `glass.css` | `.frost`, the one light frosted material (used by the Tell Vesper capsule) |
| `app.css` | Tokens, type, cards, rows, states, dock, shades, sheet, the desktop frame, and the still and reduced-motion rules |
| `ui.js` | Icons, DOM helpers, `doing()` (text with a glint), and the motion helpers `play`, `fadeIn`, `fadeOut`, `reflow` (FLIP) and `settled` |
| `dock.js` | The tab pill, the three capsule faces (input, countdown, done), the 4-second queue with Undo, and Tell Vesper |
| `cards.js` | The reply card with composer, permission cards, working rows, swipeable review rows and project rows |
| `sheet.js` | The details sheet: open, close, drag, flick, settle, focus trap |
| `main.js` | Data, state, headline, chips, compact title, tabs, intro, `window.__lab` |
| `emblem.js` | The static emblem (Canvas2D, drawn only when state changes) |
| `harness.js` | `?still=1`, keyboard inset, desktop preview scale, the frame meter and the `__lab` installer |
| `manifest.webmanifest`, `icon*.png`, `icon.svg` | Add to Home Screen as "Vesper", standalone, #05070b. No service worker. |

Data comes from `/static/lab/data/fleet.json`.

## Motion

- Only `transform` and `opacity` animate. Motion uses the Web Animations API or CSS, so WebKit runs it on the compositor. No library is used.
- **Entrance:** a short fade-up stagger (420 ms, 35 ms apart) for the masthead, cards and groups. The dock fades in.
- **Reply composer:** the layout changes at once. The content below slides into place (FLIP, 320 ms) and the composer fades in. Closing runs in reverse. Nothing animates height.
- **Dismiss:** a card or row fades out (with a slight scale), then the gap closes with FLIP.
- **Swipe:** the row is translated over an action layer that never moves. Releasing it snaps the row back or open (300 ms).
- **Sheet:**
  - Opens with a glide up (420 ms) and no bounce.
  - Closing runs at the flick's speed (180–320 ms).
  - Drag uses direct transforms with a rubber band upward.
- **Countdown ring:** two half rings rotate behind clips, transform only. Right half, 0–2 s; left half, 2–4 s.
- **Tab pill:** slides between tabs (300 ms).
- **Constant loops,** only these two:
  - The amber needs diamond breathes: opacity 1 → .35 → 1 over 2 s.
  - The working "doing" line has a glint every 3.2 s. A masked window moves one way while its copy of the text moves back, so the letters stay put; both are transforms.
- **Reduced motion:** `prefers-reduced-motion` stops both loops and every UI animation.
- **Still mode:** `?still=1` does the same and hides the glint.

## Test harness

- `?still=1`: no motion, final state. Used for every screenshot.
- `?tab=projects` or `?tab=settings`: start on that tab.
- `?open=<session id>`: open the reply composer (needs sessions) or the sheet (others), e.g. `?open=ap-2`, `?open=vs-1`.
- `?fps=1`: show the frame meter. It runs only while shown, so an idle page requests no frames.
- `?glass=flat`: still accepted, but it no longer changes anything. Every browser now gets the same look.
- `window.__lab`:
  - `ready`
  - `stats()`: fps and frame ms (only while the meter runs), pixelRatio, previewScale, `frosted` (visible elements with a backdrop filter; it is 1), `running` (running animations), `pending`, `sheet`
  - `open(id)`, `close()`, `replayIntro()`
  - `reply(id, text)`, `send(id)`, `sheet(id)`
  - `scroll(y)`, `tab(name)`, `swipe(id, px)`
- Keys:
  - Esc closes the sheet or the composer.
  - F toggles the frame meter.
  - L replays the intro.

## Checked on 2026-12-18

**Behaviour.** In headless Chrome, with real touch input, all of these passed with no console errors:
- headline count 4 (2 asks + 2 permissions)
- send waits, countdown reads 3 after about 1.2 s, Undo keeps the text
- after 4 s the reply is sent, the card leaves and the count drops
- the risky permission has no allow button; Allow once waits 4 s too
- a partial swipe snaps open at 96px; Mark reviewed waits; Undo brings the row back
- a long swipe commits
- the sheet: a short drag settles back, while a flick and a slow long drag both close it
- tabs switch
- Tell Vesper sends, and Undo restores the text

**Frame timing in WebKit.** These come from the WKWebView harness: about 5 s per run, on the 120 Hz display, at native present rate. "Old" is the Liquid Glass page; "new" is this one.

| Run | Old: rate · p95 · p99 · over 16.7 ms · web CPU · GPU | New: rate · p95 · p99 · over 16.7 ms · web CPU · GPU |
|---|---|---|
| idle | 119.7/s · 9.5 · 11.7 ms · 0.7% · 10% · 0% | 119.8/s · 9.5 · 12.1 ms · 1.0% · 4% · 0% |
| scroll (whole page, 7.5 s wave) | 117.1/s · 11.8 · 16.5 ms · 3.5% · 21% · 43% | 119.7/s · 9.7 · 11.9 ms · 0.7% · 8% · 1% |
| sheet open/close every 0.9 s | 118.8/s · 11.6 · 19.5 ms · 3.2% · 12% · 4% | 119.9/s · 10.2 · 13.1 ms · 1.2% · 5% · 1% |
| reply open/close every 0.9 s | 119.2/s · 12.1 · 17.0 ms · 4.5% · 13% · 8% | 119.7/s · 10.5 · 15.1 ms · 1.7% · 5% · 2% |

Running animations at rest went from 15 to 8: the four breathing diamonds plus two glints, each made of two transforms.

## Known limits

- **Real iPhone Safari is not tested.** The numbers above come from WKWebView on the Mac, which uses the same engine as iPhone Safari.
- **Nothing is sent.**
  - Voice is a preview: the mic types a sample sentence and never asks for the microphone.
  - Sends, approvals and Mark reviewed are simulated after the 4-second Undo window.
- **Settings is a placeholder.**
- **The desktop frame is only a preview.** Its safe areas are emulated.

## Screenshots

`web/lab/shots/` holds `phone-v3-main.png`, `-composer`, `-permission`, `-sheet` and `-flat`, all 390×844 @3x. `phone-v3-before-*.png` shows the Liquid Glass version for comparison.
