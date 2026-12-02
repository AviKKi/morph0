#!/usr/bin/env bash
# Emulator check of #30, the Agent building a Mini App from chat, without a ChatGPT account: installs the
# debug APK (debuggable, so `run-as` can put the scripted Agent's script into the Host's private files:
# host/scripted-agent.ts), asks "Build me a budget tracker" from home, and checks that
#   - the tool calls show as one-line cards and run_draft ran the Draft in a hidden view (runtime.runHidden)
#     that rendered off screen, out of the accessibility tree;
#   - the launcher shows the new Mini App labelled "Draft"; the chat's Mini App card opens it and it works;
#   - Keep makes it Stable (the "Draft" label goes);
#   - a second request builds an app that throws: run_draft reports the runtime error with its stack mapped
#     to App.tsx, from the hidden run.
#
#   ANDROID_SERIAL=emulator-5556 scripts/e2e-agent.sh            build the debug APK, install, check
#   ANDROID_SERIAL=emulator-5556 scripts/e2e-agent.sh --no-build  check the debug APK already built
set -euo pipefail
source "$(dirname "$0")/lib.sh"

[ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to the emulator's adb serial (adb devices)"
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
PKG=dev.morph0
APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
FIXTURE="$ROOT/packages/agent-tools/test/fixtures/build-budget-tracker.json"

if [ "${1:-}" != "--no-build" ]; then
  "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
  "$ROOT/scripts/build-compiler.sh" >/dev/null
  echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --no-daemon -q assembleDebug)
fi
[ -f "$APK" ] || die "no APK at $APK"

"$ADB" wait-for-device
until [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done

fail() { echo "✗ $*" >&2; "$ADB" logcat -d -s morph0:* nsh:* | tail -30 >&2; exit 1; }
# Never leave the device in scripted mode.
trap '"$ADB" shell run-as "$PKG" rm -f files/store/test/codex-script.json >/dev/null 2>&1 || true' EXIT
log() { "$ADB" logcat -d -s "morph0:$1"; }
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
centre_of() {
  screen | tr '>' '\n' | grep -E "$1" | head -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk '{ print int(($1+$3)/2), int(($2+$4)/2) }'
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
hold_id() { local at; at="$(centre_id "$1")"; [ -n "$at" ] || fail "no node with testID '$1'"; "$ADB" shell input swipe $at $at 1200; }
type_into() { # type_into TESTID TEXT: types (spaces as %s) and waits until the field shows all of it
  tap_id "$1"
  "$ADB" shell input text "${2// /%s}"
  wait_for "text=\"$2\"" || fail "typing '$2' did not arrive"
}
ask() { type_into composer "$1"; tap_id ask-send; }

# The script: the fixture build, then a second app whose App.tsx throws while rendering.
script="$(node -e '
const fixture = require(process.argv[1]);
const broken = [
  { tool: "create_app", args: { name: "Broken", description: "Throws while rendering.", icon: { emoji: "💥", color: "#dc2626" }, capabilities: ["storage"] } },
  { tool: "write_file", args: { app: "broken", path: "App.tsx", content: [
    "import { mount, Text, View } from \"nsh\";",
    "",
    "function total(xs: number[]) {",
    "  return xs.reduce((a, b) => a + b, 0);",
    "}",
    "",
    "function App() {",
    "  const entries = JSON.parse(\"null\") as number[];",
    "  return (",
    "    <View style={{ flex: 1 }}>",
    "      <Text>{\"Total \" + total(entries)}</Text>",
    "    </View>",
    "  );",
    "}",
    "",
    "mount(App);",
    "",
  ].join("\n") } },
  { tool: "run_draft", args: { app: "broken" } },
  { text: "The Draft throws while it renders: `entries` is null in App.tsx." },
];
process.stdout.write(JSON.stringify({ steps: [...fixture.steps, ...broken] }));
' "$FIXTURE")"

echo "→ installing the debug APK on $ANDROID_SERIAL"
"$ADB" install -r "$APK" >/dev/null
"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null
# No notification prompt when the first turn starts ("Morph0 is working…", #26).
"$ADB" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
"$ADB" shell run-as "$PKG" mkdir -p files/store/test
"$ADB" shell "run-as $PKG sh -c 'cat > files/store/test/codex-script.json'" <<<"$script"
"$ADB" logcat -c
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" | grep -E "TotalTime|WaitTime" | sed 's/^/    cold start: /'

# 1. The scripted Agent signed in: home with the composer, no sign-in screen.
wait_for 'resource-id="composer"' || fail "home's composer never showed (scripted Agent not signed in?)"
echo "✓ scripted Agent: home with the composer"

# 2. Build me a budget tracker.
ask "Build me a budget tracker"
wait_for 'Built and ran: no errors' "" 120 || fail "the turn never showed 'Built and ran: no errors'"
for line in "Created Budget Tracker" "Wrote lib/money.ts" "Wrote components/EntryRow.tsx" "Wrote components/AddButton.tsx" "Wrote App.tsx"; do
  shows "$line" || fail "no tool card '$line'"
done
echo "✓ tool activity as one-line cards: create_app, 4 × write_file, run_draft"
log I | grep -q "host.call runtime.runHidden" || fail "run_draft never called runtime.runHidden"
log I | grep -E "perf runtime\.(load|rendered)" | sed 's/^.*perf/    perf/' | head -4
log I | grep -q "perf runtime.rendered" || fail "the hidden view never laid out its first views"
log E | grep -q "Mini App budget-tracker (draft) error" && fail "the Draft threw in its hidden run"
shows 'Spent \$0\.00' && fail "the hidden view is visible or in the accessibility tree"
echo "✓ run_draft ran the Draft in a hidden screen-sized view: it rendered, off screen and out of the accessibility tree"
wait_for 'resource-id="miniapp-card-budget-tracker"' || fail "no Mini App card in chat"
wait_for 'Draft: not kept yet' || fail "the Mini App card doesn't say Draft"
echo "✓ the turn ends with a Mini App card: Budget Tracker, a Draft"

# 3. The card opens the Draft; it works.
tap_id open-budget-tracker
wait_for 'text="Spent \$0\.00"' || fail "the Draft never rendered from the card"
tap "Add Coffee"
wait_for 'text="Spent \$4\.50"' || fail "the Draft's button did nothing"
echo "✓ the Mini App card opens the Draft, and it works (Add Coffee → Spent \$4.50)"

# 4. Back returns to the launcher, which shows it as a Draft; Keep makes it Stable.
"$ADB" shell input keyevent KEYCODE_BACK
wait_for 'resource-id="app-budget-tracker"' || fail "Back did not return to the launcher's Budget Tracker card"
shows 'text="Draft"' || fail "the launcher doesn't label it Draft"
echo "✓ the launcher shows Budget Tracker labelled Draft"
tap "Back to chat"
wait_for 'resource-id="keep-budget-tracker"' || fail "the chat's Keep is gone"
tap_id keep-budget-tracker
wait_for 'text="Kept"' || fail "Keep did not make it Stable"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for 'text="Draft"' gone || fail "the launcher still says Draft after Keep"
echo "✓ Keep makes it Stable: the card says Kept, the launcher's Draft label is gone"

# 5. A Draft that throws: run_draft's hidden run reports the error with its stack mapped to App.tsx.
"$ADB" logcat -c
tap "Back to chat"
wait_for 'resource-id="chat-input"' || fail "no chat input"
type_into chat-input "Build me a broken app"
# The keyboard covers the chat card's composer (uiautomator still reports it under the keys): submit with Enter.
"$ADB" shell input keyevent KEYCODE_ENTER
wait_for 'Ran: ' "" 120 || fail "run_draft of the broken app never reported"
grep -oE 'text="Ran: [^"]*"' <<<"$(screen)" | head -1 | sed 's/^/    card: /'
convo="$("$ADB" shell "run-as $PKG sh -c 'cat files/store/conversations/*.jsonl'" 2>/dev/null || true)"
grep -q 'The Draft threw while running' <<<"$convo" || fail "the Agent was not told the Draft threw"
grep -qE 'App\.tsx:[0-9]+' <<<"$(grep 'The Draft threw' <<<"$convo")" || fail "the stack was not mapped to App.tsx"
grep -oE 'at [a-zA-Z<>]+ \(App\.tsx:[0-9]+:[0-9]+\)' <<<"$convo" | head -2 | sed 's/^/    mapped: /'
echo "✓ a Draft that throws: run_draft returns the runtime error with its stack mapped to App.tsx"
grep -q "NSH error" <<<"$(log E)" && fail "the Host's NSH reported an error"

echo "✓ e2e-agent passed on $ANDROID_SERIAL"
