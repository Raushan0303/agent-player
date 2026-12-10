#!/bin/zsh
# Muted test of the room-noise gate. The microphone never opens and nothing is spoken: recorded
# speech (macOS voices, mixed at "at the Mac" and "across the room" levels over a fan hiss) is
# played into Vesper's real hearing path, with real Deepgram for the conversation.
# Usage: scripts/gate-test.sh [output dir]
set -euo pipefail
cd "${0:A:h}/.."
out=${1:-${TMPDIR:-/tmp}/vesper-gate}
mkdir -p "$out"
python=/usr/bin/python3 # Plain Python: gate_scenario.py needs no packages.

swift build
./.build/debug/Vesper --selftest | tail -3
./scripts/bundle.sh >/dev/null

clip() { # name voice words
  say -v "$2" -o "$out/$1.aiff" "$3"
  afconvert -f WAVE -d LEI16@16000 -c 1 "$out/$1.aiff" "$out/$1.wav"
}
clip near1 Lekha "कैलकुलेटर खोलो"
clip tv Lekha "आज मौसम बहुत अच्छा है, चलो क्रोम खोलो और गाने चलाओ, फिर बाहर घूमने चलते हैं"
clip near2 Lekha "वॉल्यूम कम करो"
clip named Rishi "Vesper, notes kholo"
clip whisper Rishi "and then she began to whisper the answer to everyone in the room"
clip name Rishi "Vesper"
"$python" -I scripts/gate_scenario.py "$out"

open -n -W build/Vesper.app --args --gate-test "$out/conversation.wav" "$out/conversation.txt" --expect 0,20
open -n -W build/Vesper.app --args --gate-test "$out/wake.wav" "$out/wake.txt" --wake

echo "== conversation (expect: calculator REQUEST; TV ignored twice; unnamed volume at the Mac REQUEST; named notes REQUEST)"
grep -E "gate-test: (REQUEST|SUMMON|Vesper waits)|heard:|ignored" "$out/conversation.txt" || true
echo "== wake (expect: far 'whisper' ignored, too quiet; near 'Vesper' SUMMON)"
grep -E "gate-test: SUMMON|wake word" "$out/wake.txt" || true
