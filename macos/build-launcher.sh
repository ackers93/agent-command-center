#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
app="$root/Agent Dashboard.app"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/agent-dashboard.XXXXXX")
trap 'rm -rf "$scratch"' EXIT

mkdir -p "$scratch/cache" "$scratch/Dashboard.iconset"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
swiftc -parse-as-library -O -module-cache-path "$scratch/cache" \
  macos/Launcher.swift -o "$scratch/AgentDashboard"

sips -s format png -c 960 960 public/meadow-day.jpg --out "$scratch/square.png" >/dev/null
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$scratch/square.png" --out "$scratch/Dashboard.iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$scratch/square.png" --out "$scratch/Dashboard.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$scratch/Dashboard.iconset" -o "$scratch/Dashboard.icns"

install -m 755 "$scratch/AgentDashboard" "$app/Contents/MacOS/AgentDashboard"
cp "$scratch/Dashboard.icns" "$app/Contents/Resources/Dashboard.icns"
cp macos/Info.plist "$app/Contents/Info.plist"
codesign --force --sign - "$app"
touch "$app"
printf 'Built %s\n' "$app"
