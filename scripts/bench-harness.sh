#!/usr/bin/env bash
# The harness benchmark (spec §9; plan-D §5), with the scripted Agent (host/scripted-agent.ts), no ChatGPT
# account. On one device:
#   warm   one turn of 25 tiny execute_python runs and 25 run_command calls (grep, head, wc) on a 5,000-row CSV
#   cold   3 × (am force-stop, reopen, one Python run, one command): a new process, assets already extracted
#   clear  1 × after `pm clear`: the guest assets are extracted again and the Toybox probe runs again
# then peak RSS (VmHWM) of the app's process, the installed footprint of the extracted guest, and the Toybox
# probe's cache (toybox-capabilities.json).
# Every `morph0: perf <what> <ms> ms` line goes to .cache/verify/android/bench-<phase>.log, and
# scripts/harness-report.py perf turns them into perf.json ({phase: {metric: n, p50, p95, max}}).
# Emulator numbers are a regression signal, not a device claim.
#
#   ANDROID_SERIAL=emulator-5554 scripts/bench-harness.sh [--no-build]
set -euo pipefail
source "$(dirname "$0")/lib.sh"

[ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to the device's adb serial (adb devices)"
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
PKG=dev.morph0
APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
OUT="$CACHE/verify/android"
mkdir -p "$OUT"
WARM_N=25

if [ "${1:-}" != "--no-build" ]; then
  "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
  "$ROOT/scripts/build-compiler.sh" >/dev/null
  "$ROOT/scripts/build-execution.sh" >/dev/null
  [ -f "$ROOT/android/local.properties" ] || echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --no-daemon -q assembleDebug)
fi
[ -f "$APK" ] || die "no APK at $APK"

"$ADB" wait-for-device
until [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done

device=$("$ADB" shell 'echo "$(getprop ro.product.model)|$(getprop ro.build.version.sdk)|$(getprop ro.product.cpu.abi)|$(getprop ro.kernel.qemu)"' | tr -d '\r')
IFS='|' read -r model sdk abi qemu <<< "$device"
printf '{"serial":"%s","model":"%s","sdk":%s,"abi":"%s","emulator":%s}\n' "$ANDROID_SERIAL" "$model" "${sdk:-0}" "$abi" \
  "$([ "$qemu" = 1 ] && echo true || echo false)" > "$OUT/device.json"

fail() { echo "✗ $*" >&2; "$ADB" logcat -d -s morph0:* | tail -30 >&2; exit 1; }
trap '"$ADB" shell run-as "$PKG" rm -f files/store/test/codex-script.json >/dev/null 2>&1 || true' EXIT
as_app() { { "$ADB" shell "run-as $PKG sh -c '$1'" 2>/dev/null || true; } | tr -d '\r'; }
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
centre_id() {
  screen | tr '>' '\n' | grep -E "resource-id=\"$1\"" | head -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk '{ print int(($1+$3)/2), int(($2+$4)/2) }'
}
shows() { grep -qE "$1" <<<"$(screen)"; }
wait_for() { for _ in $(seq 1 "${2:-40}"); do shows "$1" && return 0; sleep 0.5; done; return 1; }
tap_id() { local at; at="$(centre_id "$1")"; [ -n "$at" ] || fail "no node with testID '$1'"; "$ADB" shell input tap $at; }
type_into() { tap_id "$1"; "$ADB" shell input text "${2// /%s}"; wait_for "text=\"$2\"" || fail "typing '$2' did not arrive"; }
say() { type_into chat-input "$1"; "$ADB" shell input keyevent KEYCODE_ENTER; }
replies() { as_app 'cat files/store/conversations/*.jsonl' | grep -o "$1" | wc -l | tr -d ' '; }
said() { # said TEXT COUNT: the reply TEXT appears COUNT times across the logs (the turn ended)
  for _ in $(seq 1 240); do [ "$(replies "$1")" -ge "$2" ] && return 0; sleep 0.5; done
  return 1
}
perf_lines() { "$ADB" logcat -d -s morph0:I | grep -E 'perf ' | sed -E 's/.*(perf .*)/\1/' || true; }
script() { "$ADB" shell "run-as $PKG sh -c 'mkdir -p files/store/test && cat > files/store/test/codex-script.json'" <<<"$1"; }
open_chat() {
  "$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
  wait_for 'resource-id="nav-chats"' || fail "home never showed (scripted Agent not signed in?)"
  tap_id nav-chats
  wait_for 'resource-id="chat-input"' || fail "the Chats tab has no input"
}

warm_script="$(node -e '
const n = +process.argv[1];
const rc = (args) => ({ tool: "run_command", args });
const py = (code) => ({ tool: "execute_python", args: { code } });
const csv = "/workspace/data.csv";
const seed = "import csv, random\nrandom.seed(1)\nw = csv.writer(open(\"data.csv\", \"w\", newline=\"\"))\nw.writerow([\"date\", \"name\", \"kind\", \"hours\"])\nfor i in range(5000):\n    w.writerow([f\"2026-12-{i % 28 + 1:02d}\", random.choice([\"Asha\", \"Ravi\", \"Mei\", \"Tom\"]), random.choice([\"Work\", \"Leave\", \"Sick\"]), random.randint(1, 9)])\nprint(\"seeded\")";
const cmds = [
  (i) => rc({ command: "grep", path: csv, patterns: ["Leave"], count: true }),
  (i) => rc({ command: "head", path: csv, lines: 20 }),
  (i) => rc({ command: "wc", path: csv, mode: "lines" }),
];
const steps = [py(seed), rc({ command: "wc", path: csv, mode: "lines" }), { text: "Warm." }];
for (let i = 0; i < n; i++) steps.push(py(`print(${i} * 2)`));
for (let i = 0; i < n; i++) steps.push(cmds[i % cmds.length](i));
steps.push({ text: "Benched." });
process.stdout.write(JSON.stringify({ steps }));
' "$WARM_N")"
# A new process opens a new Conversation, so its working files start empty: the run makes the file the command reads.
cold_script='{"steps":[{"tool":"execute_python","args":{"code":"open(\"data.csv\", \"w\").write(\"a\\nb\\n\"); print(\"cold\")"}},{"tool":"run_command","args":{"command":"wc","path":"/workspace/data.csv","mode":"lines"}},{"text":"Cold."}]}'

echo "→ installing the debug APK on $ANDROID_SERIAL"
"$ADB" install -r "$APK" >/dev/null 2>&1 || { "$ADB" uninstall "$PKG" >/dev/null; "$ADB" install "$APK" >/dev/null; }
"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null
"$ADB" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
script "$warm_script"
"$ADB" logcat -c
open_chat

# Warm: one turn makes the data and probes; the next is the 25 + 25.
say "Warm up"
said 'Warm\.' 1 || fail "the warm-up turn never ended"
"$ADB" logcat -c
say "Bench it"
said 'Benched\.' 1 || fail "the bench turn never ended"
perf_lines > "$OUT/bench-warm.log"
runs=$(grep -c '^perf python run' "$OUT/bench-warm.log" || true)
cmds=$(grep -c '^perf command' "$OUT/bench-warm.log" || true)
[ "$runs" -ge "$WARM_N" ] && [ "$cmds" -ge "$WARM_N" ] || fail "only $runs Python runs and $cmds commands logged"
echo "✓ warm: $runs Python runs, $cmds commands"

pid=$("$ADB" shell pidof "$PKG" | tr -d '\r')
as_app "cat /proc/$pid/status" | grep -E '^(VmHWM|VmRSS)' > "$OUT/bench-rss.txt" || true
hwm=$(awk '/VmHWM/ { print $2 }' "$OUT/bench-rss.txt")
rss=$(awk '/VmRSS/ { print $2 }' "$OUT/bench-rss.txt")
guest_kb=$(as_app 'du -sk no_backup/python' | awk '{ print $1 }')
exec_kb=$(as_app 'du -sk no_backup/execution' | awk '{ print $1 }')
as_app 'cat no_backup/execution/toybox-capabilities.json' > "$OUT/toybox-capabilities.json"
echo "✓ peak RSS ${hwm:-?} kB (now ${rss:-?} kB); extracted guest ${guest_kb:-?} kB; no_backup/execution ${exec_kb:-?} kB"

# Cold: a new process each time; the assets are already extracted.
: > "$OUT/bench-cold.log"
for i in 1 2 3; do
  "$ADB" shell am force-stop "$PKG"
  script "$cold_script"
  "$ADB" logcat -c
  open_chat
  say "Cold run $i"
  said 'Cold\.' "$i" || fail "cold run $i never ended"
  perf_lines >> "$OUT/bench-cold.log"
done
echo "✓ cold: 3 runs after force-stop"

# After pm clear: extraction and the probe again.
"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null
"$ADB" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
script '{"steps":[{"tool":"execute_python","args":{"code":"open(\"data.csv\", \"w\").write(\"a\\n\"); print(\"clear\")"}},{"tool":"run_command","args":{"command":"wc","path":"/workspace/data.csv","mode":"lines"}},{"text":"Cleared."}]}'
"$ADB" logcat -c
open_chat
say "After clear"
said 'Cleared\.' 1 || fail "the run after pm clear never ended"
perf_lines > "$OUT/bench-clear.log"
echo "✓ clear: 1 run after pm clear"

"$ADB" logcat -d -s AndroidRuntime:E | grep -q 'FATAL EXCEPTION' && fail "the app crashed"

python3 "$ROOT/scripts/harness-report.py" perf --out "$OUT/perf.json" "$OUT/bench-warm.log" "$OUT/bench-cold.log" "$OUT/bench-clear.log"
python3 - "$OUT" "${hwm:-0}" "${rss:-0}" "${guest_kb:-0}" "${exec_kb:-0}" <<'EOF'
import json, os, sys
out, hwm, rss, guest, ex = sys.argv[1], *map(int, sys.argv[2:])
d = json.load(open(os.path.join(out, "perf.json")))
d["rss"] = {"vmHwmKb": hwm, "vmRssKb": rss}
d["footprint"] = {"extractedGuestKb": guest, "noBackupExecutionKb": ex}
dev = os.path.join(out, "device.json")
if os.path.exists(dev):
    d["device"] = json.load(open(dev))
json.dump(d, open(os.path.join(out, "perf.json"), "w"), indent=2)
EOF
echo "✓ bench-harness done: .cache/verify/android/perf.json"
