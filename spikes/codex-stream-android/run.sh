#!/usr/bin/env bash
# Runs the spike on an Android emulator or device through `nsh test --target android`.
#
#   NSH=/path/to/nsh DEVICE=emulator-5556 ./run.sh                 # all four tests
#   NSH=... DEVICE=... EFFORTS=high,xhigh ./run.sh "reasoning"      # one test (nsh test --filter)
#
# Needs: nsh v0.7.2 (`nsh 0.7.2 (0c29b5e)`; the CLI adds its Android runtime
# itself), node, jq, adb, and the Pi CLI signed in to ChatGPT/Codex
# (~/.pi/agent/auth.json). The access token is read here, passed to the test
# in its env and to the app as `host.params.token`; it is never printed, and
# never refreshed (refreshing would sign the Pi CLI out). Results are printed
# as `RESULT <entry> <json>` lines and saved under out/.
set -euo pipefail
cd "$(dirname "$0")"
NSH="${NSH:-nsh}"
DEVICE="${DEVICE:-${ANDROID_SERIAL:-}}"
[ -n "$DEVICE" ] || { echo "set DEVICE to an adb serial" >&2; exit 1; }
"$NSH" --version | grep -q "0.7.2 (0c29b5e)" || echo "warning: not nsh 0.7.2 (0c29b5e)" >&2

[ -d node_modules ] || npm ci
npm run bundle

expires=$(jq -r '."openai-codex".expires' ~/.pi/agent/auth.json)
if [ "$expires" -le "$(($(date +%s) * 1000))" ]; then
  echo "the Pi CLI's Codex token has expired; run pi once to refresh it (this script never refreshes)" >&2
  exit 1
fi

mkdir -p out
node idle-server.mjs > out/idle-server.log 2>&1 &
server=$!
trap 'kill $server 2>/dev/null' EXIT

stamp=$(date +%Y%m%d-%H%M%S)
(
  cd app
  PI_SPIKE_TOKEN="$(jq -r '."openai-codex".access' ~/.pi/agent/auth.json)" \
    "$NSH" test android.test.tsx --target android --device "$DEVICE" ${1:+--filter "$1"}
) 2>&1 | tee "out/run-$stamp.log"
grep '^RESULT' "out/run-$stamp.log" > "out/results-$stamp.txt" || true
echo "results: out/results-$stamp.txt"
