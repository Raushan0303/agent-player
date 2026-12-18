#!/bin/bash
# Build "Agent Player.app": Vesper Core in a desktop window. With --install, copy it to
# ~/Applications, where Spotlight and Launchpad find it.
set -euo pipefail
cd "$(dirname "$0")/.."
here="$PWD"
root="$(cd ../.. && pwd)"
work="$here/.build"
export CLANG_MODULE_CACHE_PATH="$work/module-cache"
export TMPDIR="$work/tmp"
mkdir -p "$CLANG_MODULE_CACHE_PATH" "$TMPDIR"

# Built inside the hidden .build folder, so Spotlight offers only the installed copy.
app="$work/Agent Player.app"
rm -rf "${app:?}"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"

swiftc -O -swift-version 6 -parse-as-library -warnings-as-errors \
  -target "$(uname -m)-apple-macos14.0" -module-cache-path "$CLANG_MODULE_CACHE_PATH" \
  Sources/main.swift -o "$app/Contents/MacOS/AgentPlayer"

# The icon is drawn in code (scripts/icon.swift).
iconset="$work/AgentPlayer.iconset"
rm -rf "${iconset:?}"
mkdir -p "$iconset"
swift -module-cache-path "$CLANG_MODULE_CACHE_PATH" scripts/icon.swift "$work/icon-1024.png"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$work/icon-1024.png" --out "$iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$work/icon-1024.png" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
icns="$app/Contents/Resources/AgentPlayer.icns"
if ! iconutil -c icns "$iconset" -o "$icns" 2>"$work/iconutil.log"; then
  echo "iconutil could not encode this icon set. Using Vesper's ICNS writer."
  swift -module-cache-path "$CLANG_MODULE_CACHE_PATH" ../Vesper/scripts/icon.swift "$iconset" "$icns"
fi

plutil -lint Info.plist
cp Info.plist "$app/Contents/Info.plist"
plutil -replace AgentPlayerRoot -string "$root" "$app/Contents/Info.plist"
codesign --force --sign - --timestamp=none \
  --requirements '=designated => identifier "in.agentplayer.desktop"' "$app"
codesign --verify --strict "$app"
printf 'Built %s\n' "$app"

if [ "${1:-}" = "--install" ]; then
  dest="$HOME/Applications/Agent Player.app"
  rm -rf "${dest:?}"
  ditto "$app" "$dest"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$dest"
  printf 'Installed %s\n' "$dest"
fi
