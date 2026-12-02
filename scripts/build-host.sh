#!/usr/bin/env bash
# Prebuilds the Host UI (host/, NSH TSX) into the files the android-shell loads:
# bundle.js, bundle.js.map, app.json, capabilities.json.
#   scripts/build-host.sh [OUT_DIR]     (default: .cache/host-bundle)
# Gradle runs this into the APK's generated assets (android/app/build.gradle.kts).
set -euo pipefail
source "$(dirname "$0")/lib.sh"

out="${1:-$CACHE/host-bundle}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
(cd "$ROOT/host" && "$ROOT/scripts/nsh" build --release -o "$tmp" >&2)
mkdir -p "$out"
for f in bundle.js bundle.js.map app.json capabilities.json; do
  [ -f "$tmp/$f" ] || die "nsh build did not produce $f"
  cp "$tmp/$f" "$out/$f"
done
echo "$out"
