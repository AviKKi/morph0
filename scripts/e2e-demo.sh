#!/usr/bin/env bash
# The acceptance demo (#36) on one emulator, with the provider swapped for scripted SSE (the scripted Agent
# of host/scripted-agent.ts, as scripts/e2e-agent.sh), so no ChatGPT usage:
#
#   sign in (the real sign-in screen, a scripted device code that approves itself)
#   → "Build me a budget tracker" → Keep → opened from the launcher; three entries logged
#   → a restart: still signed in, the entries are there
#   → "Add a monthly chart by category": the Draft runs on a copy of the data; Keep; the data is intact
#   → a broken edit ("Show my biggest expense"): a syntax error, then a Draft that throws, both fixed by the
#     Agent's fix loop in the same turn, while Stable runs as it was
#   → an edit that crashes when used ("Add an undo button"): the Draft's crash screen, "Ask Agent to fix",
#     the fix tried in the Draft and kept, Stable as it was in between and the data intact at the end
#
# The turns are packages/agent-tools/test/fixtures/build-budget-tracker.json then acceptance-demo.json
# (headless: host/AcceptanceDemo.test.tsx; on the real compiler: native/compiler link_tests). At the end it
# reports cold start, single-file compile and ten-file link+load times against the spec's targets
# (non-blocking). The Host's data is reset first, except a real ChatGPT sign-in (files/auth), which the
# scripted Agent never reads and which is still there afterwards.
#
#   ANDROID_SERIAL=emulator-5554 scripts/e2e-demo.sh            build the debug APK, install, run the demo
#   ANDROID_SERIAL=emulator-5554 scripts/e2e-demo.sh --no-build  run it with the debug APK already built
#   E2E_SHOTS=DIR …                                              screenshots (default .scratch/e2e-demo)
set -euo pipefail
source "$(dirname "$0")/lib.sh"

[ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to the emulator's adb serial (adb devices)"
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
PKG=dev.morph0
APP=budget-tracker
APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
FIXTURES="$ROOT/packages/agent-tools/test/fixtures"
SHOTS="${E2E_SHOTS:-$ROOT/.scratch/e2e-demo}"
mkdir -p "$SHOTS"
PERF="$(mktemp)"
STARTED=$(date +%s)

if [ "${1:-}" != "--no-build" ]; then
  "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
  "$ROOT/scripts/build-compiler.sh" >/dev/null
  echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --no-daemon -q assembleDebug)
fi
[ -f "$APK" ] || die "no APK at $APK"

"$ADB" wait-for-device
until [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done

fail() {
  echo "✗ $*" >&2
  "$ADB" exec-out screencap -p > "$SHOTS/failure.png" 2>/dev/null || true
  "$ADB" logcat -d -s morph0:* nsh:* | tail -30 >&2
  exit 1
}
# Never leave the device in scripted mode (the script and the fake session go; a real sign-in stays).
trap '"$ADB" shell run-as "$PKG" rm -rf files/store/test >/dev/null 2>&1 || true; rm -f "$PERF"' EXIT
trap 'echo "✗ unexpected failure at line $LINENO of $0" >&2' ERR
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
centre_of() {
  screen | tr '>' '\n' | grep -E "$1" | head -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk 'NF == 4 { print int(($1+$3)/2), int(($2+$4)/2) }' || true
}
centre() { centre_of "(text|content-desc)=\"$1\""; }
centre_id() { centre_of "resource-id=\"$1\""; }
shows() { grep -qE "$1" <<<"$(screen)"; }
wait_for() { # wait_for REGEX [gone] [tries]
  for _ in $(seq 1 "${3:-40}"); do
    if shows "$1"; then [ "${2:-}" = gone ] || return 0; else [ "${2:-}" = gone ] && return 0; fi
    sleep 0.5
  done
  return 1
}
tap() { local at; at="$(centre "$1")"; [ -n "$at" ] || fail "nothing reads '$1'"; "$ADB" shell input tap $at; }
tap_id() { local at; at="$(centre_id "$1")"; [ -n "$at" ] || fail "no node with testID '$1'"; "$ADB" shell input tap $at; }
type_into() { # type_into TESTID TEXT: types (spaces as %s) and waits until the field shows all of it
  tap_id "$1"
  "$ADB" shell input text "${2// /%s}"
  wait_for "text=\"$2\"" || fail "typing '$2' did not arrive"
}
# The keyboard covers the chat card: Back hides it (only when it's up, else Back would close the card).
hide_keyboard() {
  local ime; ime="$("$ADB" shell dumpsys input_method)" # captured first: `adb … | grep -q` can SIGPIPE under pipefail
  if grep -q "mInputShown=true" <<<"$ime"; then "$ADB" shell input keyevent KEYCODE_BACK; sleep 1; fi
}
shot() { "$ADB" exec-out screencap -p > "$SHOTS/$1.png"; echo "    screenshot: $SHOTS/$1.png"; }
as_app() { "$ADB" shell "run-as $PKG sh -c '$1'" 2>/dev/null | tr -d '\r'; }
# The real data: the Bridge's file of the "entries" key (app-store's dataKeyFile: "k" + base64url of the key).
REAL_DATA="files/store/apps/$APP/data/kZW50cmllcw"
real_data() { as_app "cat $REAL_DATA"; }
# Stable's code, as one hash: any change to any of its files changes it.
stable_hash() { as_app "cd files/store/apps/$APP/stable && find . -type f | sort | xargs cat | sha256sum"; }
# The Conversation whose log has $1 (the user's words in it).
conversation() { as_app "grep -l \"$1\" files/store/conversations/*.jsonl | head -1 | xargs cat"; }
# The perf lines logged since the last call (Kotlin's compile/link/load, the launcher's open), kept for the report.
collect_perf() { "$ADB" logcat -d -s morph0:I nsh:I | grep -E "perf " | sed -E 's/.*(perf .*)/\1/' >> "$PERF" || true; "$ADB" logcat -c; }
cold_start() { "$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" | tr -d '\r' | awk -F': ' '/TotalTime/ { print $2 }'; }
# The scripted backend's replies from turn $1 on (it starts at its first reply again in a new process).
script_from() {
  node -e '
    const [build, demo, from] = [require(process.argv[1]), require(process.argv[2]), process.argv[3]];
    const turns = [{ name: "build", steps: build.steps }, ...demo.turns];
    const i = turns.findIndex((t) => t.name === from);
    if (i < 0) throw new Error("no turn " + from);
    process.stdout.write(JSON.stringify({ signIn: "device-code", steps: turns.slice(i).flatMap((t) => t.steps) }));
  ' "$FIXTURES/build-budget-tracker.json" "$FIXTURES/acceptance-demo.json" "$1"
}
put_script() {
  local script; script="$(script_from "$1")" || fail "couldn't make the script from turn $1"
  "$ADB" shell "run-as $PKG sh -c 'mkdir -p files/store/test && cat > files/store/test/codex-script.json'" <<<"$script"
}
ask_from() { node -e 'const d = require(process.argv[1]); process.stdout.write(d.turns.find((t) => t.name === process.argv[2]).ask)' "$FIXTURES/acceptance-demo.json" "$1"; }

echo "→ installing the debug APK on $ANDROID_SERIAL"
# Never uninstall: that would take a real sign-in with it. A Host signed with another key is for the user to remove.
out="$("$ADB" install -r "$APK" 2>&1)" || fail "couldn't install the debug APK over the installed Host: $out"
"$ADB" shell am force-stop "$PKG"
# A clean Host: everything but a real ChatGPT sign-in (its tokens in files/auth, its key in the Keystore).
as_app 'rm -rf cache code_cache shared_prefs databases no_backup app_*; mkdir -p files; cd files && for f in * .[!.]*; do [ "$f" = auth ] || [ ! -e "$f" ] || rm -rf "$f"; done; true' >/dev/null
[ -z "$(as_app 'ls files | grep -vx auth')" ] || fail "the Host's data was not reset"
"$ADB" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
put_script build
"$ADB" logcat -c

# 1. Sign in: the real sign-in screen, a scripted device code.
first_launch="$(cold_start)"
wait_for 'text="Sign in with ChatGPT"' || fail "the Host did not start on its sign-in screen"
shows 'resource-id="composer"' && fail "home showed before signing in"
tap "Sign in with ChatGPT"
code=""
for _ in $(seq 1 20); do # the code approves itself after a few seconds: read it from the dump that shows it
  code="$(screen | tr '>' '\n' | grep 'resource-id="user-code"' | sed -E 's/.*text="([^"]*)".*/\1/' || true)"
  [ -n "$code" ] && break
  sleep 0.3
done
[ -n "$code" ] || fail "no device code on the sign-in screen"
shot 01-device-code
wait_for 'resource-id="composer"' || fail "the approved code did not lead home"
echo "✓ signed in: the sign-in screen showed device code $code, approved, then home with the composer"

# 2. Build me a budget tracker; Keep; open it from the launcher and log three entries.
type_into composer "Build me a budget tracker"
tap_id ask-send
wait_for "resource-id=\"keep-$APP\"" "" 120 || fail "the build never ended with a Keep on its Mini App card"
shows 'Built and ran: no errors' || fail "the build's run_draft card does not say it ran clean"
shot 02-built
tap_id "keep-$APP"
wait_for 'text="Kept"' || fail "Keep did not make it Stable"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "resource-id=\"app-$APP\"" || fail "Back did not show the launcher's Budget Tracker card"
shows 'text="Draft"' && fail "the launcher still labels it Draft after Keep"
echo "✓ \"Build me a budget tracker\": built, ran clean, kept; on the launcher"
tap_id "app-$APP"
wait_for 'text="Spent \$0\.00"' || fail "Budget Tracker never opened from the launcher"
tap "Add Coffee"; wait_for 'text="Spent \$4\.50"' || fail "Add Coffee did nothing"
tap "Add Lunch"; wait_for 'text="Spent \$16\.50"' || fail "Add Lunch did nothing"
tap "Add Coffee"; wait_for 'text="Spent \$21\.00"' || fail "the second Add Coffee did nothing"
shot 03-entries
echo "✓ opened from the launcher, it works: Coffee, Lunch, Coffee → Spent \$21.00"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "resource-id=\"app-$APP\"" || fail "Back did not return to the launcher"
sleep 1 # localStorage writes are persisted in the background
collect_perf

# 3. A restart (the process killed): still signed in, the entries still there.
"$ADB" shell am force-stop "$PKG"
put_script chart
data="$(real_data)" || fail "no real data at $REAL_DATA"
[ "$(grep -o '"label"' <<<"$data" | wc -l | tr -d ' ')" = 3 ] || fail "the real data does not hold the three entries: $data"
launched=$(date +%s%N 2>/dev/null || echo 0)
cold="$(cold_start)"
wait_for "resource-id=\"app-$APP\"" || fail "the launcher has no Budget Tracker after a restart"
ready=$(date +%s%N 2>/dev/null || echo 0)
shows 'text="Sign in with ChatGPT"' && fail "signed out by a restart"
tap_id "app-$APP"
wait_for 'text="Spent \$21\.00"' || fail "the entries did not survive a restart"
echo "✓ after a restart: still signed in, Budget Tracker shows Spent \$21.00 (its 3 entries on disk)"

# 4. Add a monthly chart by category (Edit with chat): the Draft on a copy of the data; Keep; data intact.
tap "Edit with chat"
wait_for 'resource-id="chat-editing"' || fail "Edit with chat did not open a Conversation about the app"
type_into chat-input "$(ask_from chart)"
"$ADB" shell input keyevent KEYCODE_ENTER
wait_for "resource-id=\"ready-to-keep-$APP\"" "" 120 || fail "the chart edit did not end with Ready to keep?"
hide_keyboard
shot 04-chart-turn
tap_id "open-$APP"
wait_for 'text="[A-Z][a-z]+ by category"' || fail "the Draft has no monthly chart"
for row in 'Lunch: \$12\.00' 'Coffee: \$9\.00' 'Spent \$21\.00'; do shows "text=\"$row\"" || fail "the Draft's chart is missing '$row' (a copy of the real data)"; done
shows 'resource-id="draft-strip"' || fail "the Draft runs without its strip"
shot 05-chart-draft
tap_id strip-keep
wait_for 'resource-id="draft-strip"' gone || fail "the strip stayed after Keep"
for row in '[A-Z][a-z]+ by category' 'Lunch: \$12\.00' 'Coffee: \$9\.00' 'Spent \$21\.00'; do shows "text=\"$row\"" || fail "after Keep, the Stable is missing '$row'"; done
[ "$(real_data)" = "$data" ] || fail "Keep changed the real data"
shot 06-chart-kept
echo "✓ \"Add a monthly chart by category\": the Draft charted a copy of the data; after Keep the Stable charts the entries logged before the edit (Lunch \$12.00, Coffee \$9.00), data unchanged"

# 5. A broken edit, fixed by the Agent's fix loop; Stable as it was until Keep.
kept="$(stable_hash)" || fail "couldn't hash Stable's code"
tap "Edit with chat"
wait_for 'resource-id="chat-editing"' || fail "Edit with chat did not open a Conversation"
type_into chat-input "$(ask_from broken)"
"$ADB" shell input keyevent KEYCODE_ENTER
wait_for "resource-id=\"ready-to-keep-$APP\"" "" 120 || fail "the broken edit was never fixed (no Ready to keep?)"
hide_keyboard
shot 07-fix-loop
log="$(conversation "$(ask_from broken)")" || fail "no Conversation of the broken edit"
grep -q 'It has syntax errors; fix them:' <<<"$log" || fail "edit_file did not report the syntax error"
grep -oE 'It has syntax errors; fix them:\\n[^\\]*' <<<"$log" | head -1 | sed 's/.*\\n/    syntax error: /' || true
grep -q 'The Draft threw while running' <<<"$log" || fail "run_draft did not report the Draft throwing"
grep -oE 'The Draft threw while running:\\n[^\\]*' <<<"$log" | head -1 | sed 's/.*\\n/    runtime error: /' || true
grep -oE 'at [A-Za-z<>]+ \(App\.tsx:[0-9]+:[0-9]+\)' <<<"$log" | head -1 | sed 's/^/    mapped: /' || true
grep -q 'biggest' <<<"$(grep -oE 'The Draft threw while running:\\n[^\\]*' <<<"$log")" || fail "the runtime error is not the missing biggest import"
[ "$(grep -o 'The Draft builds and runs without errors' <<<"$log" | wc -l | tr -d ' ')" -ge 1 ] || fail "the fixed Draft never ran clean"
[ "$(stable_hash)" = "$kept" ] || fail "the broken edit touched Stable"
echo "✓ broken edit: a syntax error, then a Draft that threw (biggest not imported), both fixed in the same turn; it ends running clean"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for 'text="Draft pending"' || fail "the launcher doesn't say Draft pending"
tap_id "app-$APP"
wait_for 'text="Try Draft"' || fail "opening Budget Tracker with a Draft pending offers no Try Draft"
for row in 'Spent \$21\.00' 'Lunch: \$12\.00'; do shows "text=\"$row\"" || fail "Stable is not as it was during the broken edit ('$row')"; done
shows 'text="Biggest: ' && fail "opening ran the Draft, not Stable"
echo "✓ Stable was never broken: unchanged on disk, and it runs as before (Spent \$21.00, its chart) with Try Draft"
tap_id strip-try-draft
wait_for 'text="Biggest: Lunch \$12\.00"' || fail "the fixed Draft does not show the biggest expense"
tap_id strip-keep
wait_for 'resource-id="draft-strip"' gone || fail "the strip stayed after Keep"
wait_for 'text="Biggest: Lunch \$12\.00"' || fail "the kept Stable does not show the biggest expense"
[ "$(real_data)" = "$data" ] || fail "Keep changed the real data"
shot 08-biggest-kept
echo "✓ the fixed Draft kept: Biggest: Lunch \$12.00 on the real data"

# 6. An edit that crashes when used: the crash screen; Ask Agent to fix; the fix tried and kept.
kept="$(stable_hash)" || fail "couldn't hash Stable's code"
tap "Edit with chat"
wait_for 'resource-id="chat-editing"' || fail "Edit with chat did not open a Conversation"
type_into chat-input "$(ask_from undo)"
"$ADB" shell input keyevent KEYCODE_ENTER
wait_for "resource-id=\"discard-$APP\"" "" 120 || fail "the undo edit never ended with its Mini App card"
hide_keyboard
tap_id "open-$APP"
wait_for 'text="Undo last"' || fail "the Draft has no Undo last"
tap "Undo last"
wait_for 'text="Budget Tracker stopped"' || fail "Undo last did not crash the Draft"
dump="$(screen)"
tr '>' '\n' <<<"$dump" | grep 'resource-id="crash-version"' | grep -q 'text="Draft"' || fail "the crash screen does not say Draft"
grep -qE "property (&apos;|')label(&apos;|') of undefined" <<<"$dump" || fail "the crash screen does not show the error"
grep -oE 'at undo \(App\.tsx:[0-9]+:[0-9]+\)' <<<"$dump" | head -1 | sed 's/^/    crash: /' || true
grep -qE 'App\.tsx:[0-9]+:[0-9]+' <<<"$dump" || fail "the crash's stack is not mapped to App.tsx"
shot 09-crash
echo "✓ the Draft crashed on Undo last: the crash screen says Draft, with the error and its stack mapped to App.tsx"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for 'text="Budget Tracker stopped"' gone || fail "Back did not leave the crash screen"
wait_for "resource-id=\"app-$APP\"" || fail "Back from the crash screen did not return to the launcher"
tap_id "app-$APP"
wait_for 'text="Try Draft"' || fail "Stable with a crashing Draft offers no Try Draft"
for row in 'Spent \$21\.00' 'Biggest: Lunch \$12\.00'; do shows "text=\"$row\"" || fail "Stable is not as it was while its Draft crashes ('$row')"; done
shows 'text="Undo last"' && fail "opening ran the crashing Draft, not Stable"
[ "$(stable_hash)" = "$kept" ] || fail "the crashing edit touched Stable"
echo "✓ Stable is untouched by the crashing Draft and runs as before"
tap_id strip-try-draft
wait_for 'text="Undo last"' || fail "Try Draft did not open the Draft"
tap "Undo last"
wait_for 'text="Budget Tracker stopped"' || fail "Undo last did not crash the Draft again"
tap "Ask Agent to fix"
wait_for 'resource-id="crash-attachment"' || fail "Ask Agent to fix did not attach the crash to a new Conversation"
type_into chat-input "$(ask_from fix)"
"$ADB" shell input keyevent KEYCODE_ENTER
wait_for "resource-id=\"ready-to-keep-$APP\"" "" 120 || fail "the fix turn did not end with Ready to keep?"
hide_keyboard
shot 10-fixed
log="$(conversation "$(ask_from fix)")" || fail "no Conversation of the fix"
grep -q "label' of undefined" <<<"$log" || fail "the Agent was not given the crash"
grep -q 'The Draft builds and runs without errors' <<<"$log" || fail "the fixed Draft never ran clean"
[ "$(stable_hash)" = "$kept" ] || fail "the fix touched Stable before Keep"
echo "✓ Ask Agent to fix: the crash went to a new Conversation with the user's note; the Agent's fix runs clean"
tap_id "open-$APP"
wait_for 'text="Undo last"' || fail "the fixed Draft did not open"
wait_for 'text="Spent \$21\.00"' || fail "the fixed Draft is not on a copy of the data"
tap "Undo last"
wait_for 'text="Spent \$16\.50"' || fail "the fixed Undo last did not remove the newest entry"
shows 'text="Budget Tracker stopped"' && fail "the fixed Draft crashed"
tap_id strip-keep
wait_for 'resource-id="draft-strip"' gone || fail "the strip stayed after Keep"
for row in 'Undo last' 'Spent \$21\.00' 'Biggest: Lunch \$12\.00' 'Lunch: \$12\.00' 'Coffee: \$9\.00'; do
  wait_for "text=\"$row\"" || fail "the final Stable is missing '$row'"
done
[ "$(real_data)" = "$data" ] || fail "the real data changed"
shot 11-final
echo "✓ the fix works in the Draft (Undo last: \$16.50 on Draft data) and is kept; the Stable runs on the real data, intact: Spent \$21.00"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "resource-id=\"app-$APP\"" || fail "Back did not return to the launcher"
grep -q "NSH error" <<<"$("$ADB" logcat -d -s morph0:E)" && fail "the Host's NSH reported an error"
collect_perf

# 7. Ten files: the launcher's demo Mini App, built on device, for the link+load time.
tap "Install demo Mini App"
wait_for 'resource-id="app-demo"' || fail "the ten-file demo's card never showed"
tap_id app-demo
wait_for 'text="10 files, linked on device"' || fail "the ten-file demo never rendered"
sleep 1
collect_perf
"$ADB" shell input keyevent KEYCODE_BACK

echo "✓ the acceptance demo passed on $ANDROID_SERIAL in $(( $(date +%s) - STARTED )) s"

# Timings against the spec's targets (measured, non-blocking).
echo "Timings (targets from the spec, non-blocking):"
report() { # report NAME MS TARGET
  awk -v n="$1" -v ms="$2" -v t="$3" 'BEGIN { printf "  %s %-44s %8.1f ms   (target < %d ms)\n", (ms + 0 < t ? "✓" : "⚠"), n, ms, t }'
}
report "cold start (am start -W TotalTime, restart)" "$cold" 2000
# TotalTime ends at the Activity's first frame; the launcher drawn by the Host's JS comes after (timed coarsely, by polling the screen).
echo "    to the launcher's Budget Tracker card: <= $(( (ready - launched) / 1000000 )) ms (polled); first launch after install and reset: $first_launch ms"
compiles="$(grep -E '^perf compiler\.compile ' "$PERF" | awk '{ print $(NF-1) }' | sort -n || true)"
n=$(wc -l <<<"$compiles" | tr -d ' ')
median="$(awk '{ a[NR] = $1 } END { print (NR % 2 ? a[(NR+1)/2] : (a[NR/2] + a[NR/2+1]) / 2) }' <<<"$compiles")"
max="$(tail -1 <<<"$compiles")"
report "single-file compile (median of $n)" "$median" 50
report "single-file compile (slowest)" "$max" 50
link="$(grep -E '^perf compiler\.link 10 modules' "$PERF" | tail -1 | awk '{ print $(NF-1) }' || true)"
load="$(grep -E '^perf runtime\.load' "$PERF" | tail -1 | awk '{ print $(NF-1) }' || true)"
rendered="$(grep -E '^perf runtime\.rendered' "$PERF" | tail -1 | awk '{ print $(NF-3) }' || true)"
[ -n "$compiles" ] || { echo "  ⚠ no compile timings logged"; compiles=0; }
[ -n "$link" ] && [ -n "$load" ] || { echo "  ⚠ no ten-file link or load timing logged"; exit 0; }
[ -n "$rendered" ] || rendered="$load"
# loadBundleFile returns before the bundle's JS runs: "load" is until its first views are laid out.
# The ten files are the launcher's demo Mini App (host/ui/demo-app.ts), built on device as a Draft's run would be.
report "10-file link+load (link $link + load to first views $rendered)" "$(awk -v a="$link" -v b="$rendered" 'BEGIN { print a + b }')" 1000
echo "    loadBundleFile itself $load ms; the launcher's whole open (10 compiles + link + load):$(grep -E '^perf open demo' "$PERF" | tail -1 | sed 's/perf open demo//')"
