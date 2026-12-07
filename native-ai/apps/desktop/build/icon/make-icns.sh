#!/usr/bin/env bash
# Regenerates icon.icns from icon.svg on macOS (sips renders the SVG, iconutil packs the sizes).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
sips -s format png "$here/icon.svg" --out "$work/icon-1024.png" >/dev/null
set="$work/icon.iconset"
mkdir "$set"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$work/icon-1024.png" --out "$set/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$work/icon-1024.png" --out "$set/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$set" -o "$here/icon.icns"
