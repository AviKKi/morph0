#!/usr/bin/env bash
# Fetches NSH's Android runtime (nsh.aar) at the pinned tag into .cache/, once.
# Prints the aar's path. Gradle reads it from there (android/app/build.gradle.kts).
set -euo pipefail
source "$(dirname "$0")/lib.sh"

aar="$CACHE/nsh-aar/$NSH_TAG/nsh.aar"
if [ ! -f "$aar" ]; then
  zip="$CACHE/nsh-aar/$NSH_TAG/nsh-embed-android.zip"
  echo "→ downloading nsh-embed-android.zip $NSH_TAG (~150 MB)" >&2
  download "https://github.com/longbridge/nsh/releases/download/$NSH_TAG/nsh-embed-android.zip" "$zip"
  unzip -o -q -j "$zip" nsh-embed-android/nsh.aar -d "$(dirname "$aar").part"
  mv "$(dirname "$aar").part/nsh.aar" "$aar"
  rm -rf "$(dirname "$aar").part" "$zip"
fi
echo "$aar"
