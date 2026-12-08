#!/usr/bin/env bash
# The turn runner's live check on an Android emulator or phone: `nsh test --target android` runs
# live/app.tsx on the device against chatgpt.com. The access token comes from the Pi CLI's ChatGPT login
# (~/.pi/agent/auth.json), reaches the test in its environment and the app as host.params.token (memory
# only). It is never printed and never refreshed: refreshing would sign the Pi CLI out.
#   ANDROID_SERIAL=emulator-5554 packages/turn-runner/live/run.sh
#   ANDROID_SERIAL=emulator-5554 packages/turn-runner/live/run.sh --vision   the opt-in vision smoke (plan C2 §7)
set -euo pipefail
cd "$(dirname "$0")/.."
[ -n "${ANDROID_SERIAL:-}" ] || { echo "set ANDROID_SERIAL to an adb serial" >&2; exit 1; }
auth=~/.pi/agent/auth.json
expires=$(jq -r '."openai-codex".expires // 0' "$auth")
[ "$expires" -gt "$(($(date +%s) * 1000))" ] || { echo "the Pi CLI's Codex token has expired; run pi once" >&2; exit 1; }
suite=live/live.test.tsx
vision=0
if [ "${1:-}" = "--vision" ]; then suite=live/vision.test.tsx; vision=1; fi
MORPH0_LIVE_TOKEN="$(jq -r '."openai-codex".access' "$auth")" MORPH0_LIVE_VISION="$vision" \
  ../../scripts/nsh test "$suite" --target android --device "$ANDROID_SERIAL"
