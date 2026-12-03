#!/usr/bin/env bash
# Emulator check of #31, editing an existing Mini App with Draft and Keep, without a ChatGPT account (the
# scripted Agent of host/scripted-agent.ts, as scripts/e2e-agent.sh). The Agent builds Budget Tracker and
# the user keeps it and logs a coffee (real data). Then:
#   - the floating "Edit with chat" over the Stable opens a new Conversation about it; the Agent's edit
#     makes a Draft, and its propose_keep shows "Ready to keep?" on the chat's card;
#   - the Draft opens below the amber Draft strip (its view starts under the strip, measured), on a copy
#     of the real data; reset Draft data copies it again; Keep makes it Stable on the real data;
#   - a second edit leaves a Draft pending: the launcher says "Draft pending", opening runs Stable with
#     "Try Draft", and Discard on the strip throws the Draft away and leaves Stable as it was.
# Screenshots go to $E2E_SHOTS (default .scratch/e2e-edit).
#
#   ANDROID_SERIAL=emulator-5556 scripts/e2e-edit.sh            build the debug APK, install, check
#   ANDROID_SERIAL=emulator-5556 scripts/e2e-edit.sh --no-build  check the debug APK already built
set -euo pipefail
source "$(dirname "$0")/lib.sh"

[ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to the emulator's adb serial (adb devices)"
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
PKG=dev.morph0
APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
FIXTURE="$ROOT/packages/agent-tools/test/fixtures/build-budget-tracker.json"
SHOTS="${E2E_SHOTS:-$ROOT/.scratch/e2e-edit}"
mkdir -p "$SHOTS"

if [ "${1:-}" != "--no-build" ]; then
  "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
  "$ROOT/scripts/build-compiler.sh" >/dev/null
  echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --no-daemon -q assembleDebug)
fi
[ -f "$APK" ] || die "no APK at $APK"

"$ADB" wait-for-device
until [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done

fail() { echo "✗ $*" >&2; "$ADB" exec-out screencap -p > "$SHOTS/failure.png" 2>/dev/null || true; "$ADB" logcat -d -s morph0:* nsh:* | tail -30 >&2; exit 1; }
# Never leave the device in scripted mode.
trap '"$ADB" shell run-as "$PKG" rm -f files/store/test/codex-script.json >/dev/null 2>&1 || true' EXIT
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
bounds_of() { # bounds_of REGEX: "x1 y1 x2 y2" of the first node matching
  screen | tr '>' '\n' | grep -E "$1" | head -1 | sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/'
}
centre_of() { bounds_of "$1" | awk 'NF == 4 { print int(($1+$3)/2), int(($2+$4)/2) }'; }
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
  if "$ADB" shell dumpsys input_method | grep -q "mInputShown=true"; then "$ADB" shell input keyevent KEYCODE_BACK; sleep 1; fi
}
shot() { "$ADB" exec-out screencap -p > "$SHOTS/$1.png"; echo "    screenshot: $SHOTS/$1.png"; }

# The script: the fixture build, then two edits of Budget Tracker (each from its own Conversation).
script="$(node -e '
const fixture = require(process.argv[1]);
const app = "budget-tracker";
const edit1 = [
  { tool: "list_files", args: { app } },
  { tool: "edit_file", args: { app, path: "App.tsx", edits: [{ oldText: "<AddButton label=\"Lunch\" amount={12} onAdd={add} />", newText: "<AddButton label=\"Tea\" amount={3} onAdd={add} />" }] } },
  { tool: "run_draft", args: { app } },
  { tool: "propose_keep", args: { app } },
  { text: "Swapped **Add Lunch** for **Add Tea** ($3). Your entries are kept as they are. Ready to keep?" },
];
const edit2 = [
  { tool: "edit_file", args: { app, path: "App.tsx", edits: [{ oldText: ">Budget Tracker</Text>", newText: ">Budget Tracker v3</Text>" }] } },
  { tool: "run_draft", args: { app } },
  { text: "Retitled it **Budget Tracker v3**." },
];
process.stdout.write(JSON.stringify({ steps: [...fixture.steps, ...edit1, ...edit2] }));
' "$FIXTURE")"

echo "→ installing the debug APK on $ANDROID_SERIAL"
"$ADB" install -r "$APK" >/dev/null
"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null
"$ADB" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
"$ADB" shell run-as "$PKG" mkdir -p files/store/test
"$ADB" shell "run-as $PKG sh -c 'cat > files/store/test/codex-script.json'" <<<"$script"
"$ADB" logcat -c
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" | grep -E "TotalTime" | sed 's/^/    cold start: /'
wait_for 'resource-id="composer"' || fail "home's composer never showed (scripted Agent not signed in?)"

# 1. Build, keep, and log a coffee in the Stable: the real data.
type_into composer "Build me a budget tracker"
"$ADB" shell input keyevent KEYCODE_ENTER
wait_for 'resource-id="keep-budget-tracker"' "" 120 || fail "the build never ended with a Keep on its card"
tap_id keep-budget-tracker
wait_for 'text="Kept"' || fail "Keep did not make it Stable"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for 'resource-id="app-budget-tracker"' || fail "no launcher card"
tap_id app-budget-tracker
wait_for 'text="Spent \$0\.00"' || fail "the Stable never rendered"
wait_for 'content-desc="Edit with chat"' || fail "no floating Edit with chat over the Mini App"
shows 'resource-id="draft-strip"' && fail "a Stable with no Draft shows the Draft strip"
tap "Add Coffee"
wait_for 'text="Spent \$4\.50"' || fail "Add Coffee did nothing"
shot 1-stable
echo "✓ kept Budget Tracker runs full screen with a floating Edit with chat, no strip; a coffee is in its real data"

# 2. Edit with chat: a new Conversation about it; the edit makes a Draft; Ready to keep?
tap "Edit with chat"
wait_for 'resource-id="chat-editing"' || fail "Edit with chat did not open a new Conversation about the app"
grep -oE 'text="Ask for a change to [^".]*' <<<"$(screen)" | head -1 | sed 's/^text="/    hint: /'
type_into chat-input "Swap lunch for tea"
"$ADB" shell input keyevent KEYCODE_ENTER
wait_for 'resource-id="ready-to-keep-budget-tracker"' "" 120 || fail "propose_keep showed no Ready to keep? card"
shows 'text="Draft pending"' || fail "the card doesn't say Draft pending"
hide_keyboard
shot 2-ready-to-keep
echo "✓ Edit with chat: a new Conversation, the Agent's edit made a Draft, and its card asks Ready to keep?"

# 3. The Draft: below the amber strip, on a copy of the real data.
tap_id open-budget-tracker
wait_for 'text="Add Tea"' || fail "the Draft never rendered from the card"
wait_for 'text="Spent \$4\.50"' || fail "the Draft doesn't run on a copy of the real data"
strip="$(bounds_of 'resource-id="draft-strip"')"
title="$(bounds_of 'text="Spent \$4\.50"')"
[ -n "$strip" ] && [ -n "$title" ] || fail "no strip ($strip) or no Mini App title ($title)"
read -r _ _ _ strip_bottom <<<"$strip"
read -r _ title_top _ _ <<<"$title"
echo "    strip bounds [$strip], the Draft's first line under its title (Spent) top $title_top"
[ "$title_top" -ge "$strip_bottom" ] || fail "the Mini App's title ($title_top) is under the strip (bottom $strip_bottom)"
shot 3-draft
tap "Add Tea"
wait_for 'text="Spent \$7\.50"' || fail "Add Tea did nothing in the Draft"
tap_id strip-reset
wait_for 'text="Reset Draft data\?"' || fail "reset Draft data didn't ask"
tap "Reset"
wait_for 'text="Spent \$4\.50"' || fail "reset Draft data didn't bring back the real data's copy"
echo "✓ the Draft runs below the amber strip on a copy of the real data; reset Draft data copies it again"

tap "Add Tea"
wait_for 'text="Spent \$7\.50"' || fail "Add Tea did nothing in the Draft"
tap_id strip-keep
wait_for 'resource-id="draft-strip"' gone || fail "the strip stayed after Keep"
wait_for 'text="Add Tea"' || fail "the new Stable isn't the Draft's code"
wait_for 'text="Spent \$4\.50"' || fail "the new Stable doesn't run on the real data"
title="$(bounds_of 'text="Spent \$4\.50"')"
read -r _ kept_top _ _ <<<"$title"
echo "    kept Stable: Spent top $kept_top (full screen again)"
[ "$kept_top" -lt "$title_top" ] || fail "the kept Stable still starts below a strip ($kept_top)"
shot 4-kept
echo "✓ Keep: the Draft is the new Stable, on the real data (the Draft's tea is gone), full screen again"

# 4. Another edit left pending: the launcher says so; opening runs Stable with Try Draft; Discard.
tap "Edit with chat"
wait_for 'resource-id="chat-editing"' || fail "Edit with chat did not open a second new Conversation"
type_into chat-input "Retitle it"
"$ADB" shell input keyevent KEYCODE_ENTER
wait_for 'resource-id="discard-budget-tracker"' "" 120 || fail "the second edit's card has no Discard"
hide_keyboard
"$ADB" shell input keyevent KEYCODE_BACK
wait_for 'text="Draft pending"' || fail "the launcher doesn't say Draft pending"
shot 5-launcher-pending
tap_id app-budget-tracker
wait_for 'text="Try Draft"' || fail "opening a Mini App with a Draft pending offers no Try Draft"
shows 'text="Budget Tracker v3"' && fail "opening ran the Draft, not Stable"
shot 6-try-draft
tap_id strip-try-draft
wait_for 'text="Budget Tracker v3"' || fail "Try Draft didn't open the Draft"
tap_id strip-discard
wait_for 'text="Discard the Draft of Budget Tracker\?"' || fail "Discard didn't ask"
tap "Discard"
wait_for 'resource-id="draft-strip"' gone || fail "the strip stayed after Discard"
wait_for 'text="Budget Tracker"' || fail "Discard didn't go back to Stable"
shows 'text="Budget Tracker v3"' && fail "the Draft still shows after Discard"
shows 'text="Spent \$4\.50"' || fail "Stable's real data changed"
echo "✓ a pending Draft: launcher says Draft pending, opening runs Stable with Try Draft, Discard leaves Stable and its data"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for 'text="Draft pending"' gone || fail "the launcher still says Draft pending"
grep -q "NSH error" <<<"$("$ADB" logcat -d -s morph0:E)" && fail "the Host's NSH reported an error"

echo "✓ e2e-edit passed on $ANDROID_SERIAL"
