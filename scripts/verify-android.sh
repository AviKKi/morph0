#!/usr/bin/env bash
# `pnpm verify:android` (plan-D §4): one debug build, then the harness's device checks on one device, each from
# a clean install state (they `install -r` and `pm clear` themselves), then the benchmark.
#   e2e-python.sh, e2e-command.sh, e2e-attachments.sh, e2e-artifacts.sh   (--all adds the older e2e*.sh and e2e-app-storage.sh)
#   bench-harness.sh                                                         (--no-bench skips it)
# Each script's output goes to .cache/verify/android/<name>.log, its wall time and exit code to
# results.json; every `morph0: perf <what> <ms> ms` line they print is gathered into perf-e2e.json. The
# Toybox probe's cache from e2e-command is kept as toybox-capabilities.json.
#
#   scripts/verify-android.sh [--no-build] [--all] [--no-bench] [--with-instrumented]
# Needs: ANDROID_SERIAL or exactly one adb device, node, python3 with Pillow (e2e-attachments).
set -euo pipefail
source "$(dirname "$0")/lib.sh"

BUILD=1 ALL=0 BENCH=1 INSTRUMENTED=0
for arg in "$@"; do
  case "$arg" in
    --no-build) BUILD=0 ;;
    --all) ALL=1 ;;
    --no-bench) BENCH=0 ;;
    --with-instrumented) INSTRUMENTED=1 ;;
    *) die "unknown argument: $arg" ;;
  esac
done

ADB="$ANDROID_HOME/platform-tools/adb"
OUT="$CACHE/verify/android"
mkdir -p "$OUT"

# 1. Prerequisites, before building anything.
[ -x "$ADB" ] || die "no adb at $ADB"
if [ -z "${ANDROID_SERIAL:-}" ]; then
  devices=$("$ADB" devices | awk 'NR > 1 && $2 == "device" { print $1 }')
  [ "$(echo "$devices" | grep -c .)" = 1 ] || die "set ANDROID_SERIAL: $(echo "${devices:-no devices}" | tr '\n' ' ')"
  ANDROID_SERIAL="$devices"
fi
export ANDROID_SERIAL
command -v node >/dev/null || die "node is needed"
python3 -c 'import PIL' 2>/dev/null || die "python3 with Pillow is needed (pip install Pillow)"

# 2. One build.
if [ "$BUILD" = 1 ]; then
  "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
  "$ROOT/scripts/build-compiler.sh" >/dev/null
  "$ROOT/scripts/build-execution.sh" >/dev/null
  [ -f "$ROOT/android/local.properties" ] || echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --console=plain -q :app:assembleDebug)
fi

device=$("$ADB" shell 'echo "$(getprop ro.product.model)|$(getprop ro.build.version.sdk)|$(getprop ro.product.cpu.abi)|$(getprop ro.kernel.qemu)"' | tr -d '\r')
IFS='|' read -r model sdk abi qemu <<< "$device"
printf '{"serial":"%s","model":"%s","sdk":%s,"abi":"%s","emulator":%s}\n' "$ANDROID_SERIAL" "$model" "${sdk:-0}" "$abi" \
  "$([ "$qemu" = 1 ] && echo true || echo false)" > "$OUT/device.json"
echo "→ $ANDROID_SERIAL: $model, API $sdk, $abi"

scripts=(e2e-python e2e-command e2e-attachments e2e-artifacts)
[ "$ALL" = 1 ] && scripts+=(e2e-agent e2e-turns e2e-edit e2e-controls e2e-sensors e2e-sms e2e-demo e2e-app-storage)

now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }
results=() status=0
step() { # step NAME COMMAND…
  local name="$1" start code; shift
  echo "→ $name"
  start=$(now_ms)
  set +e
  "$@" 2>&1 | tee "$OUT/$name.log"
  code=${PIPESTATUS[0]}
  set -e
  results+=("{\"name\":\"$name\",\"ok\":$([ "$code" = 0 ] && echo true || echo false),\"exitCode\":$code,\"durationMs\":$(( $(now_ms) - start ))}")
  [ "$code" = 0 ] || status=1
  return 0
}

if [ "$INSTRUMENTED" = 1 ]; then
  step runtime-instrumented bash -c "cd '$ROOT/android' && ./gradlew --console=plain :runtime:connectedDebugAndroidTest"
fi
for s in "${scripts[@]}"; do
  step "$s" "$ROOT/scripts/$s.sh" --no-build
  if [ "$s" = e2e-command ]; then
    "$ADB" shell run-as dev.morph0 cat no_backup/execution/toybox-capabilities.json > "$OUT/toybox-capabilities.json" 2>/dev/null || true
  fi
done
[ "$BENCH" = 1 ] && step bench-harness "$ROOT/scripts/bench-harness.sh" --no-build

( IFS=,; echo "{\"serial\":\"$ANDROID_SERIAL\",\"steps\":[${results[*]}]}" ) > "$OUT/results.json"
python3 "$ROOT/scripts/harness-report.py" perf --out "$OUT/perf-e2e.json" "$OUT"/e2e-*.log >/dev/null
echo
node -e '
  const r = require(process.argv[1]);
  for (const s of r.steps) console.log(`${s.ok ? "✓" : "✗"} ${s.name.padEnd(18)} ${(s.durationMs / 1000).toFixed(0).padStart(5)} s`);
  console.log(`total ${(r.steps.reduce((a, s) => a + s.durationMs, 0) / 1000).toFixed(0)} s`);
' "$OUT/results.json"
exit "$status"
