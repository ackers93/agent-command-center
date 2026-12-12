#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
case "${1:-dashboard}" in
  dashboard)
    app="$root/Agent Dashboard.app"
    source=Launcher
    executable=AgentDashboard
    plist=Info
    icon=Dashboard
    art=meadow-day
    ;;
  shared-codex)
    app="$root/Codex Shared.app"
    source=SharedCodex
    executable=SharedCodex
    plist=SharedCodex
    icon=SharedCodex
    art=ridge-night
    ;;
  *)
    printf 'Usage: %s [dashboard|shared-codex]\n' "$0" >&2
    exit 2
    ;;
esac
scratch=$(mktemp -d "${TMPDIR:-/tmp}/agent-launcher.XXXXXX")
trap 'rm -rf "$scratch"' EXIT

mkdir -p "$scratch/cache" "$scratch/$icon.iconset"
swiftc -parse-as-library -O -module-cache-path "$scratch/cache" \
  "macos/$source.swift" -o "$scratch/$executable"

sips -s format png -c 960 960 "public/$art.jpg" --out "$scratch/square.png" >/dev/null
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$scratch/square.png" --out "$scratch/$icon.iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$scratch/square.png" --out "$scratch/$icon.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$scratch/$icon.iconset" -o "$scratch/$icon.icns"

mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
install -m 755 "$scratch/$executable" "$app/Contents/MacOS/$executable"
cp "$scratch/$icon.icns" "$app/Contents/Resources/$icon.icns"
cp "macos/$plist.plist" "$app/Contents/Info.plist"
codesign --force --sign - "$app"
touch "$app"
printf 'Built %s\n' "$app"
