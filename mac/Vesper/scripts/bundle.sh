#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/environment.sh

swift build -c release --scratch-path .build --cache-path .build/cache \
  --config-path .build/config --security-path .build/security \
  --manifest-cache local --disable-sandbox \
  -Xswiftc -strict-concurrency=complete -Xswiftc -warnings-as-errors

icon="../../web/brand/icon-512.png"
iconset="$PWD/.build/Vesper.iconset"
app="$PWD/build/Vesper.app"
mkdir -p "$iconset" "$app/Contents/MacOS" "$app/Contents/Resources"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$icon" --out "$iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$icon" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
icns="$app/Contents/Resources/Vesper.icns"
if ! iconutil -c icns "$iconset" -o "$icns" 2>.build/iconutil.log; then
  echo "iconutil could not encode this icon set. Using the local ICNS writer."
  swift -module-cache-path "$CLANG_MODULE_CACHE_PATH" scripts/icon.swift "$iconset" "$icns"
fi
check="$(mktemp -d "$TMPDIR/iconcheck.XXXXXX")"
iconutil -c iconset "$icns" -o "$check/Vesper.iconset"
for file in "$iconset"/*.png; do
  test -s "$check/Vesper.iconset/$(basename "$file")"
done
rm -r "$check"

plutil -lint Info.plist
cp Info.plist "$app/Contents/Info.plist"
install -m 755 .build/release/Vesper "$app/Contents/MacOS/Vesper"
# Vesper Core's type: Jost and JetBrains Mono (SIL OFL 1.1; see Resources/Fonts/OFL-*.txt).
mkdir -p "$app/Contents/Resources/Fonts"
install -m 644 Resources/Fonts/*.ttf Resources/Fonts/OFL-*.txt "$app/Contents/Resources/Fonts/"
# Silero VAD v5 weights (MIT) for Voice/Silero.swift; see Resources/silero_vad.NOTICE.txt.
install -m 644 Resources/silero_vad.bin "$app/Contents/Resources/silero_vad.bin"
install -m 644 Resources/silero_vad.NOTICE.txt "$app/Contents/Resources/silero_vad.NOTICE.txt"
# WeSpeaker ResNet34 speaker model (CC BY 4.0) for Voice/VoicePrint.swift; see Resources/speaker.NOTICE.txt.
rm -rf "${app:?}/Contents/Resources/SpeakerEmbedding.mlmodelc"
cp -R Resources/SpeakerEmbedding.mlmodelc "$app/Contents/Resources/SpeakerEmbedding.mlmodelc"
install -m 644 Resources/speaker.NOTICE.txt "$app/Contents/Resources/speaker.NOTICE.txt"
# Smart Turn v3.2 end-of-turn model (BSD 2-Clause) for Voice/SmartTurn.swift; see Resources/smartturn.NOTICE.txt.
rm -rf "${app:?}/Contents/Resources/SmartTurn.mlmodelc"
cp -R Resources/SmartTurn.mlmodelc "$app/Contents/Resources/SmartTurn.mlmodelc"
install -m 644 Resources/smartturn.NOTICE.txt "$app/Contents/Resources/smartturn.NOTICE.txt"
# Ad-hoc signatures default to a cdhash requirement, so every rebuild looked like a
# new app to macOS privacy (Microphone, Speech) and Keychain. Pin it to the bundle id.
codesign --force --sign - --timestamp=none \
  --requirements '=designated => identifier "in.vesper.mac"' "$app"
codesign --verify --strict --verbose=2 "$app"
printf 'Built %s\n' "$app"
