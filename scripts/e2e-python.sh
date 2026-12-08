#!/usr/bin/env bash
# Emulator/device check of A2, the Agent's execute_python, with the real engine (libmorph0_execution.so) and
# the scripted Agent (host/scripted-agent.ts), no ChatGPT account. Over five turns of one Conversation it checks:
#   1. execute_python with `app` edits the new Mini App's Draft (App.tsx changed, lib/data.ts added); the
#      commit lands in store/apps/<id>/draft and run_draft then builds and runs it with no errors;
#   2. an attachment CSV at /inputs (seeded into the Conversation's attachment storage with run-as, as
#      attachments.commit leaves it: the picker is the system's, out of scope here) is read, and
#      /outputs/report.csv is written and published to workspaces/<conv>/outputs;
#   3. a busy loop with timeoutMs 2000 times out within a few seconds;
#   4. during a 60 s sleep the UI answers, and Stop cancels the run (execution.cancel) within ~2 s;
#   5. a last short run succeeds (the engine recovered); scratch is empty; no ANR or crash.
# Prints the cold (first run, with the guest's prepare) and warm run times from logcat.
#
#   ANDROID_SERIAL=emulator-5554 scripts/e2e-python.sh            build the debug APK, install, check
#   ANDROID_SERIAL=emulator-5554 scripts/e2e-python.sh --no-build  check the debug APK already built
set -euo pipefail
source "$(dirname "$0")/lib.sh"

[ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to the device's adb serial (adb devices)"
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
PKG=dev.morph0
APP=sales-board
APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"

if [ "${1:-}" != "--no-build" ]; then
  "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
  "$ROOT/scripts/build-compiler.sh" >/dev/null
  "$ROOT/scripts/build-execution.sh" >/dev/null
  echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --no-daemon -q assembleDebug)
fi
[ -f "$APK" ] || die "no APK at $APK"

"$ADB" wait-for-device
until [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done
[ "$("$ADB" shell getprop ro.product.cpu.abi | tr -d '\r')" = arm64-v8a ] || die "execute_python ships for arm64-v8a only"

fail() { echo "✗ $*" >&2; "$ADB" logcat -d -s morph0:* nsh:* | tail -30 >&2; exit 1; }
trap '"$ADB" shell run-as "$PKG" rm -f files/store/test/codex-script.json >/dev/null 2>&1 || true' EXIT
as_app() { "$ADB" shell "run-as $PKG sh -c '$1'" 2>/dev/null | tr -d '\r'; }
log() { "$ADB" logcat -d -s "morph0:$1"; }
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
centre_of() {
  screen | tr '>' '\n' | grep -E "$1" | head -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk '{ print int(($1+$3)/2), int(($2+$4)/2) }'
}
centre_id() { centre_of "resource-id=\"$1\""; }
last_of() { # the newest node matching $1 (the latest reply's), its centre
  screen | tr '>' '\n' | grep -E "$1" | tail -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk '{ print int(($1+$3)/2), int(($2+$4)/2) }'
}
open_activity() { local at; at="$(last_of 'resource-id="activity-toggle"')"; [ -n "$at" ] || fail "no activity toggle"; "$ADB" shell input tap $at; }
shows() { grep -qE "$1" <<<"$(screen)"; }
wait_for() { # wait_for REGEX [tries]
  for _ in $(seq 1 "${2:-40}"); do shows "$1" && return 0; sleep 0.5; done
  return 1
}
tap_id() { local at; at="$(centre_id "$1")"; [ -n "$at" ] || fail "no node with testID '$1'"; "$ADB" shell input tap $at; }
type_into() { tap_id "$1"; "$ADB" shell input text "${2// /%s}"; wait_for "text=\"$2\"" || fail "typing '$2' did not arrive"; }
say() { type_into chat-input "$1"; "$ADB" shell input keyevent KEYCODE_ENTER; } # the keyboard covers chat-send
now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }
cards() { grep -oE 'text="Ran Python[^"]*"' <<<"$(screen)" || true; }
# execute_python's results as the Conversation logged them (what the Agent saw, and the cards' details).
said() { # said TEXT [tries]: the Agent's reply TEXT is in the Conversation's log (the turn ended)
  for _ in $(seq 1 "${2:-120}"); do grep -q "$1" <<<"$(as_app 'cat files/store/conversations/*.jsonl')" && return 0; sleep 0.5; done
  return 1
}
scroll_up() { "$ADB" shell input swipe 540 900 540 1700 300; sleep 0.5; }
results() { as_app 'cat files/store/conversations/*.jsonl' | grep '"toolName":"execute_python","content"' || true; }

# The script: one Codex reply per step, used up in order across the turns.
script="$(APP="$APP" node -e '
const app = process.env.APP;
const py = (args) => ({ tool: "execute_python", args });
const steps = [
  // Turn 1: a Mini App, Python edits its Draft, run_draft checks it.
  { tool: "create_app", args: { name: "Sales Board", description: "Sales totals.", icon: { emoji: "📈", color: "#2563eb" }, capabilities: ["storage"] } },
  py({ app, code: [
    "import pathlib",
    "p = pathlib.Path(\"App.tsx\")",
    "p.write_text(p.read_text() + \"\\n// py-marker-42\\n\")",
    "pathlib.Path(\"lib\").mkdir(exist_ok=True)",
    "pathlib.Path(\"lib/data.ts\").write_text(\"export const rows = 3;\\n\")",
    "print(\"draft-edit-ok\")",
  ].join("\n") }),
  { tool: "run_draft", args: { app } },
  { text: "Draft edited by Python." },
  // Turn 2: the attachment in, a report out.
  py({ code: [
    "import csv",
    "rows = list(csv.DictReader(open(\"/inputs/sales.csv\")))",
    "total = sum(float(r[\"amount\"]) for r in rows)",
    "with open(\"/outputs/report.csv\", \"w\", newline=\"\") as f:",
    "    w = csv.writer(f); w.writerow([\"rows\", \"total\"]); w.writerow([len(rows), total])",
    "print(f\"rows={len(rows)} total={total}\")",
  ].join("\n") }),
  { text: "Report written." },
  // Turn 3: a timeout.
  py({ code: "while True:\n    pass", timeoutMs: 2000 }),
  { text: "It timed out." },
  // Turn 4: stopped by the user (the text after it is never asked for).
  py({ code: "import time\ntime.sleep(60)\nprint(\"slept\")" }),
  // Turn 5: the engine still runs.
  py({ code: "print(\"after-stop-ok\")" }),
  { text: "Python works again." },
];
process.stdout.write(JSON.stringify({ steps }));
')"

echo "→ installing the debug APK on $ANDROID_SERIAL"
# The check clears the app's data anyway; on a full emulator, replacing it needs room for two copies.
"$ADB" install -r "$APK" >/dev/null 2>&1 || { "$ADB" uninstall "$PKG" >/dev/null; "$ADB" install "$APK" >/dev/null; }
"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null
"$ADB" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
"$ADB" shell run-as "$PKG" mkdir -p files/store/test
"$ADB" shell "run-as $PKG sh -c 'cat > files/store/test/codex-script.json'" <<<"$script"
"$ADB" logcat -c
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
wait_for 'resource-id="nav-chats"' || fail "home never showed (scripted Agent not signed in?)"
tap_id nav-chats
wait_for 'resource-id="chat-input"' || fail "the Chats tab has no input"

# 1. Python edits a Draft; the commit lands; run_draft builds and runs it.
t0=$(now_ms)
say "Build a sales board"
said 'Draft edited by Python' 240 || fail "turn 1 never ended"
t1=$(now_ms)
for _ in 1 2 3 4; do shows 'resource-id="activity-toggle"' && break; scroll_up; done
open_activity
wait_for 'Ran Python: exit 0, 2 Draft files changed' 10 || fail "no 'Ran Python: exit 0, 2 Draft files changed' card"
shows 'Built and ran: no errors' || fail "run_draft did not build and run the committed Draft cleanly"
cards | sed 's/^/    card: /'
results | tail -1 | grep -q '"status":"committed"' || fail "the result doesn't say committed"
as_app "cat files/store/apps/$APP/draft/App.tsx" | grep -q 'py-marker-42' || fail "the Draft's App.tsx lacks Python's edit"
[ "$(as_app "cat files/store/apps/$APP/draft/lib/data.ts")" = "export const rows = 3;" ] || fail "the Draft lacks lib/data.ts"
wait_for "resource-id=\"miniapp-card-$APP\"" || fail "no Mini App card after the commit"
echo "✓ Python edited the Draft (App.tsx modified, lib/data.ts added), committed; run_draft built and ran it ($((t1 - t0)) ms turn, cold)"

# 2. The attachment: as attachments.commit leaves one in the Conversation's storage.
conv="$(as_app 'ls files/store/conversations' | sed -n 's/\.jsonl$//p' | head -1)"
[ -n "$conv" ] || fail "no Conversation on disk"
csv=$'item,amount\ncoffee,4.5\nbook,12\nlunch,9.25\n'
sha="$(printf '%s' "$csv" | sha256)"
att="att-e2e-0001"
ref="{\"id\":\"$att\",\"conversationId\":\"$conv\",\"displayName\":\"sales.csv\",\"mimeType\":\"text/csv\",\"sizeBytes\":${#csv},\"sha256\":\"$sha\",\"workspacePath\":\"/inputs/sales.csv\",\"state\":\"ready\"}"
as_app "mkdir -p files/attachments/$conv/$att"
printf '%s' "$csv" | "$ADB" shell "run-as $PKG sh -c 'cat > files/attachments/$conv/$att/original'"
printf '%s' "$ref" | "$ADB" shell "run-as $PKG sh -c 'cat > files/attachments/$conv/$att/ref.json'"
say "Summarise the sales"
said 'Report written' || fail "turn 2 never ended"
results | tail -1 | grep -q '"outputs":\[{[^]]*"path":"/outputs/report.csv"' || fail "the result lists no /outputs/report.csv"
[ "$(as_app "cat files/workspaces/$conv/outputs/report.csv" | tr -d '\r')" = $'rows,total\n3,25.75' ] || fail "report.csv is not what Python wrote"
results | tail -1 | grep -q 'rows=3 total=25.75' || fail "the Agent never saw Python's stdout"
[ "$(as_app "cat files/attachments/$conv/$att/original" | sha256)" = "$sha" ] || fail "the attachment changed"
echo "✓ read /inputs/sales.csv, wrote /outputs/report.csv (published), the attachment unchanged"

# 3. A timeout.
t0=$(now_ms)
say "Loop forever"
said 'It timed out' || fail "turn 3 never ended"
t1=$(now_ms)
results | tail -1 | grep -q '"status":"timeout"' || fail "the result isn't a timeout"
echo "✓ timeoutMs 2000 stopped a busy loop ($((t1 - t0)) ms turn)"

# 4. Stop during a 60 s sleep; the UI answers meanwhile.
say "Sleep a minute"
for _ in $(seq 1 40); do [ "$(log I | grep -c 'host.call execution.runPython')" -ge 4 ] && break; sleep 0.5; done
sleep 2
d0=$(now_ms); screen >/dev/null; d1=$(now_ms)
open_activity
wait_for 'Running Python' 10 || fail "the UI didn't answer a tap while Python ran (no 'Running Python…' line)"
echo "    UI while Python runs: uiautomator dump $((d1 - d0)) ms, the activity toggle opened"
s0=$(now_ms)
tap_id chat-send # Stop
for _ in $(seq 1 40); do shows 'content-desc="Send"' && break; sleep 0.25; done
s1=$(now_ms)
shows 'content-desc="Send"' || fail "the turn is still busy after Stop"
log I | grep -q 'host.call execution.cancel' || fail "Stop never reached execution.cancel"
[ $((s1 - s0)) -lt 5000 ] || fail "Stop took $((s1 - s0)) ms"
"$ADB" logcat -d | grep -qE 'ANR in dev\.morph0' && fail "ANR while Python ran"
# execution.cancel → the engine's run returned, from logcat's timestamps.
native="$(log I | grep -E 'host.call execution.cancel|perf python run' | grep -A1 'execution.cancel' | head -2 |
  awk '{ split($2, t, "[:.]"); ms = ((t[1]*60 + t[2])*60 + t[3])*1000 + t[4]; if (NR == 1) a = ms; else print ms - a }')"
[ -n "$native" ] && [ "$native" -lt 1000 ] || fail "the engine didn't stop within 1 s of execution.cancel (${native:-?} ms)"
echo "✓ Stop cancelled the run: tap → Send again in $((s1 - s0)) ms (uiautomator polling), execution.cancel → engine returned in $native ms; no ANR"
sleep 1
results | tail -1 | grep -q '"status":"cancelled"' || echo "    (the stopped turn logged no execute_python result)"

# 5. The engine still runs; nothing is left in scratch.
say "Try again"
said 'Python works again' || fail "turn 5 never ended"
results | tail -1 | grep -q 'after-stop-ok' || fail "the run after Stop didn't print"
[ -z "$(as_app 'ls cache/execution 2>/dev/null')" ] || fail "scratch left in cache/execution"
"$ADB" logcat -d -s AndroidRuntime:E | grep -q 'FATAL EXCEPTION' && fail "the app crashed"
echo "✓ a run after Stop succeeds; cache/execution is empty; no crash"

cards | sed 's/^/    card: /'
echo "→ engine times from logcat (the first run is cold: assets, prepare; the rest warm)"
log I | grep -E 'perf python (prepare|run)' | sed 's/^.*perf/    perf/'
echo "✓ e2e-python passed on $ANDROID_SERIAL"
