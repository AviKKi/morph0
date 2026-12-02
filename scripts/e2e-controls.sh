#!/usr/bin/env bash
# Emulator check for #25, the chat's controls: Regenerate replaces the last reply; a long press on a message
# edits and resends it; the model name at the top opens the model + effort sheet and the choice sticks; the
# thinking summary collapses once a reply ends and opens again on a tap; token use shows, and past ~80% of
# the context window a banner offers a new Conversation.
#
# The device has no ChatGPT login, so this swaps the Host bundle in a copy of the release APK for
# host/test/device-controls.tsx: the real Host UI, Conversation store and android-shell, with the real turn
# runner over the scripted Codex backend. It ends by reinstalling the real APK.
#
#   ANDROID_SERIAL=emulator-5558 scripts/e2e-controls.sh            build, install, check
#   ANDROID_SERIAL=emulator-5558 scripts/e2e-controls.sh --no-build  check the APK already built
#   E2E_SHOTS=DIR …                                                   also save screenshots of each control
set -euo pipefail
source "$(dirname "$0")/lib.sh"

[ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to the emulator's adb serial (adb devices)"
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
PKG=dev.morph0
APK="$ROOT/android/app/build/outputs/apk/release/app-release.apk"
TOOLS="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)"

if [ "${1:-}" != "--no-build" ]; then
  "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
  "$ROOT/scripts/build-compiler.sh" >/dev/null
  echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --no-daemon -q assembleRelease)
fi
[ -f "$APK" ] || die "no APK at $APK"

# The release APK with the check's Host bundle, signed with the same (debug) key so it installs over it.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bundle" "$work/apk/assets/host"
(cd "$ROOT/host" && "$ROOT/scripts/nsh" build test/device-controls.tsx --release -o "$work/bundle" >/dev/null)
for f in bundle.js bundle.js.map app.json capabilities.json; do cp "$work/bundle/$f" "$work/apk/assets/host/$f"; done
cp "$APK" "$work/unsigned.apk"
zip -q -d "$work/unsigned.apk" 'assets/host/*' 'META-INF/*'
(cd "$work/apk" && zip -q -r "$work/unsigned.apk" assets/host)
"$TOOLS/zipalign" -p -f 4 "$work/unsigned.apk" "$work/aligned.apk"
"$TOOLS/apksigner" sign --ks "$HOME/.android/debug.keystore" --ks-pass pass:android --ks-key-alias androiddebugkey --key-pass pass:android \
  --out "$work/check.apk" "$work/aligned.apk"

"$ADB" wait-for-device
until [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done

fail() { echo "✗ $*" >&2; "$ADB" logcat -d -s morph0:* AndroidRuntime:E | tail -30 >&2; exit 1; }
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
centre_of() {
  screen | tr '>' '\n' | grep -E "$1" | head -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk '{ print int(($1+$3)/2), int(($2+$4)/2) }' || true # no match: empty, and the caller says what's missing
}
tap() { local at; at="$(centre_of "(text|content-desc)=\"$1\"")"; [ -n "$at" ] || fail "nothing reads '$1'"; "$ADB" shell input tap $at; }
tap_id() { local at; at="$(centre_of "resource-id=\"$1\"")"; [ -n "$at" ] || fail "no node with testID '$1'"; "$ADB" shell input tap $at; }
# hold TEXT: a long press on the last view that reads TEXT (a message's bubble comes after the chat's title).
hold() {
  local at
  at="$(screen | tr '>' '\n' | grep -E "(text|content-desc)=\"$1\"" | tail -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk '{ print int(($1+$3)/2), int(($2+$4)/2) }' || true)"
  [ -n "$at" ] || fail "nothing reads '$1'"
  "$ADB" shell input swipe $at $at 900
}
# shows TEXT [SECONDS]: TEXT appears somewhere on screen.
shows() { for _ in $(seq 1 $((${2:-15} * 2))); do grep -qF "$1" <<<"$(screen)" && return 0; sleep 0.5; done; return 1; }
# gone TEXT [SECONDS]: TEXT is nowhere on screen.
gone() { for _ in $(seq 1 $((${2:-10} * 2))); do grep -qF "$1" <<<"$(screen)" || return 0; sleep 0.5; done; return 1; }
type_text() { "$ADB" shell input text "${1// /%s}"; }
ask() { tap_id composer; type_text "$1"; tap_id ask-send; }
# The keyboard covers the chat card's composer once up (as on main), so a message goes with the IME's send key.
say() { tap_id chat-input; type_text "$1"; submit; }
# submit: the IME's send key, then the keyboard goes (Back hides it only while it is up).
submit() {
  "$ADB" shell input keyevent KEYCODE_ENTER
  sleep 1
  grep -q "mInputShown=true" <<<"$("$ADB" shell dumpsys input_method)" && "$ADB" shell input keyevent KEYCODE_BACK
  sleep 1
}
shot() { [ -z "${E2E_SHOTS:-}" ] || { mkdir -p "$E2E_SHOTS"; "$ADB" exec-out screencap -p > "$E2E_SHOTS/$1.png"; }; }
crashes() { grep -c "FATAL EXCEPTION" <<<"$("$ADB" logcat -d -s AndroidRuntime:E)" || true; }

echo "→ installing the check's Host (scripted Codex, fake sign-in) on $ANDROID_SERIAL"
"$ADB" install -r -g "$work/check.apk" >/dev/null
"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null
"$ADB" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
"$ADB" logcat -c
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
shows "Ask or build…" 30 || fail "the Host never reached home"
echo "✓ home, signed in (fake)"

# 1. Regenerate replaces the last reply.
ask "Hi"
shows "Answer 1." || fail "the first turn never answered"
shows "GPT-6.2 Sol · Medium" 1 || fail "the model name at the top is not the default (GPT-6.2 Sol · Medium)"
shows "/ 500k tokens" 1 || fail "no token use under the title"
tap "Regenerate"
shows "Answer 2." || fail "Regenerate never answered again"
gone "Answer 1." || fail "the regenerated reply is still there"
shot regenerate
echo "✓ Regenerate replaced 'Answer 1.' with 'Answer 2.'"

# 2. Edit-and-resend: a long press puts the message in the composer; sending drops what came after.
say "Second question"
shows "Answer 3." || fail "the second turn never answered"
hold "Hi"
shows "Editing message" || fail "a long press on a message did not start editing it"
shot editing
tap_id chat-input
"$ADB" shell input keyevent KEYCODE_MOVE_END
type_text " edited"
submit
shows "Answer 4." || fail "the edited message was never answered"
gone "Second question" || fail "the message after the edited one is still there"
gone "Answer 3." 1 || fail "the reply after the edited message is still there"
shows "Hi edited" 1 || fail "the edited message is not shown"
echo "✓ edit-and-resend: 'Hi' became 'Hi edited', what came after went, and it was answered"

# 3. The model sheet: the choice is the Conversation's and the next turn uses it.
tap_id model-button
shows "REASONING EFFORT" || fail "the model name did not open the model sheet"
shows "GPT-6 Luna" 1 || fail "the sheet does not list GPT-6 Luna"
shot model-sheet
tap "GPT-6 Luna"
tap "High"
tap "Done"
gone "REASONING EFFORT" || fail "Done did not close the model sheet"
shows "GPT-6 Luna · High" || fail "the model name did not change to GPT-6 Luna · High"
echo "✓ the model sheet: GPT-6 Luna at High is the Conversation's choice"

# 4. The thinking summary: open while the reply comes, collapsed once it ends, open again on a tap.
say "think it over"
shows "Answer 5." 20 || fail "the reasoning turn never answered"
shows "Thought" || fail "no collapsed thinking summary after the reply"
gone "Weighing the options" 3 || fail "the thinking summary did not collapse once the reply finished"
tap "Show thinking"
shows "Weighing the options before answering." || fail "tapping the summary did not open it"
shot thinking-open
tap "Hide thinking"
gone "Weighing the options" || fail "tapping again did not collapse the summary"
echo "✓ the thinking summary collapses once the reply ends, and opens and closes on a tap"

# 5. Token use past ~80% of the context window: a banner offers a new Conversation.
say "fill the context"
shows "Answer 6." || fail "the filling turn never answered"
shows "245k / 272k tokens" || fail "token use is not 245k of GPT-6 Luna's 272k"
shows "New Conversation" || fail "no banner past 80% of the context window"
shot banner
tap "New Conversation"
shows "New conversation" || fail "the banner did not open a new Conversation"
gone "Answer 6." || fail "the new Conversation still shows the old one's messages"
shows "GPT-6 Luna · High" 1 || fail "the new Conversation did not inherit the last choice"
say "Fresh start"
shows "Answer 7." || fail "the new Conversation never answered"
echo "✓ past 80% of the context window the banner opened a new Conversation, which inherited GPT-6 Luna · High"

[ "$(crashes)" = 0 ] || fail "the app crashed"

echo "→ reinstalling the real APK"
"$ADB" install -r "$APK" >/dev/null
"$ADB" shell pm clear "$PKG" >/dev/null
echo "✓ e2e-controls passed on $ANDROID_SERIAL"
