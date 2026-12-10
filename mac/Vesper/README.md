# Vesper for Mac

Vesper is a floating voice assistant for Claude Code sessions tracked by Agent Player. It runs as a macOS accessory, with no Dock icon. The orb and cards stay above other apps without taking keyboard focus.

## Build and launch

Use Apple Silicon, macOS 26 and Swift 6.3 Command Line Tools. The package uses only system frameworks. Start Agent Player on `http://127.0.0.1:7777` for live sessions and answers.

From the repository root, run

```sh
cd mac/Vesper
./scripts/bundle.sh
open build/Vesper.app
```

Launch the bundle for normal use so macOS has Vesper’s privacy descriptions. Quit via the orb’s secondary-click menu before replacing a running build. This is a local ad-hoc signature. A rebuild may trigger fresh permission prompts.

The script builds release into `.build`, creates an icon set from `../../web/brand/icon-512.png` with `sips`, packages it with `iconutil`, signs the app and verifies the signature. If `iconutil` cannot encode an icon set, a local Swift writer packages the same ten PNGs. The script uses `iconutil` to check that every size unpacks.

## Voice and brains

Vesper reads credentials from the project’s private `.env`. Keep keys there. The menu bar’s **Brain** submenu saves the selected brain across launches. A saved choice takes priority over `VESPER_BRAIN=api` or `VESPER_BRAIN=max`. With neither set, the app uses the API when `ANTHROPIC_API_KEY` is available and Max otherwise.

- **Claude Max (subscription)** uses the signed-in Claude CLI. A warm Haiku process handles consecutive turns, replacing itself after 12 replies, on cancellation and at the end of a hands-free session. Set `VESPER_CLI_MODEL` to override the CLI model.
- **Claude API (key)** uses Haiku over HTTPS. It requires `ANTHROPIC_API_KEY`. The API menu item is disabled when the key is missing. An unavailable API selection falls back to Max.
- Say “API pe chal”, “Max pe chal”, “subscription pe chal”, “switch to API” or “switch to Max”. These are local commands.
- **Voice input** uses Deepgram Nova-3 with `DEEPGRAM_API_KEY` and falls back to Apple Speech if the key is absent. **Speak answers aloud** starts on. With `ELEVENLABS_API_KEY`, Vesper streams ElevenLabs Flash v2.5 PCM as it arrives. The Mac speaker falls back to Deepgram Aura-2 and then system speech. Choose Ananya, Sarah, Alice or Gaurav from **Voice**. Relaunch after changing speech keys.
- Vesper starts the local voice server on port 7788 for task details. With the API brain and all three keys available, hands-free mode uses Pipecat for WebRTC audio, echo cancellation, turn detection and synthesis. The Mac handles planning and actions for both input modes.

Allow Microphone and Speech Recognition when prompted. Accessibility lets Vesper monitor Fn and double Option outside its own windows. If Fn opens the emoji picker, go to **System Settings → Keyboard** and set **Press 🌐 key to** to **Do Nothing**.

## Controls

| Gesture | Result |
| --- | --- |
| Hold Fn alone, then release | Ask one question. Taps shorter than 250 ms and shortcuts are discarded. The next press cuts off speech or a plan. In a Pipecat call it interrupts the bot. |
| Say “Vesper” or “Whisper”, double-tap Option, or press Control + Option + Space | Start a hands-free session. Say “so ja” or double-tap Option to end it. |
| Press Escape twice within one second or say “ruko” | Stop the current reply, plan or pending send. |
| Click the project heading | Open that task on the dashboard. |
| Click **Open** next to a review link | Open the agent’s link in the default browser. |
| Click an option or say “approve karo” | Show the message with a four-second countdown. Click **Cancel**, say “ruko” or press Escape twice to cancel it. Fn alone leaves the countdown running. |
| Secondary-click the orb or use the menu bar | Choose a brain or voice, enable or disable Fn, wake detection and automatic speech, or quit. |

Try “doubt wala dikha” for one task, “doubt platform ka kya scene hai” for its spoken story, or “kya pending hai” for the queue. The task card shows the latest request and any replies Vesper sent during this session. Expand **Waiting on** to see dependencies.

## Privacy and scope

- On-device wake detection uses Apple Speech. With wake off, the app releases the mic between interactions. A short in-memory pre-roll preserves speech when the mic is already active. While speaking, listening for a stop word helps prevent Vesper from transcribing her own voice as a new request.
- Deepgram receives active speech for transcription. Without that key, Apple Speech may use Apple’s servers if on-device dictation is unavailable. Speech providers receive the text they synthesize.
- While you talk, Vesper gathers recent session summaries, relevant agent replies, project descriptions and review links. It reuses details for up to two minutes, invalidating them when the session changes. The selected Claude brain receives the current request, recent conversation and relevant context.
- The Mac checks links against its safety rules and refuses requests to operate WhatsApp or Telegram. Agent replies go through the visible countdown.

## Offline checks

From `mac/Vesper`, run `swift run Vesper --selftest`. This runs fixtures and a synthetic audio conversion without opening windows, contacting services or using the microphone. For a synthetic card preview, run `./.build/debug/Vesper --snapshot-card .build/cards.png --fixture` after a debug build.

For a restricted environment that disallows SwiftPM’s nested manifest sandbox, use the same local paths as the packaging script.

```sh
source scripts/environment.sh
swift build -c release --scratch-path .build --cache-path .build/cache \
  --config-path .build/config --security-path .build/security \
  --manifest-cache local --disable-sandbox \
  -Xswiftc -strict-concurrency=complete -Xswiftc -warnings-as-errors
swift run --scratch-path .build --cache-path .build/cache \
  --config-path .build/config --security-path .build/security \
  --manifest-cache local --disable-sandbox \
  -Xswiftc -strict-concurrency=complete -Xswiftc -warnings-as-errors Vesper --selftest
build/Vesper.app/Contents/MacOS/Vesper --selftest
codesign --verify --strict --verbose=2 build/Vesper.app
```

The last two commands require a bundle built with `./scripts/bundle.sh`. The self-test exits nonzero on failure. Live microphone permissions, interruption sensitivity, full-screen behavior, service availability and editor navigation require a desktop session.
