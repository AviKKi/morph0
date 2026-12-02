#!/usr/bin/env bash
# Emulator check for #26, turns survive backgrounding: a turn started in the foreground finishes while the
# Host is in the background, under the "Morph0 is working…" foreground service, which runs only while a
# turn is in flight; a turn killed with the process is offered as "Continue?" and answers when pressed.
#
# The device has no ChatGPT login, so this swaps the Host bundle in a copy of the release APK for
# host/test/device-turns.tsx: the real Host UI, Conversation store and android-shell, with the real turn
# runner over the scripted Codex backend. It ends by reinstalling the real APK.
#
#   ANDROID_SERIAL=emulator-5558 scripts/e2e-turns.sh            build, install, check
#   ANDROID_SERIAL=emulator-5558 scripts/e2e-turns.sh --no-build  check the APK already built
#   E2E_SHOTS=DIR …                                               also save screenshots of the notification and "Continue?"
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
(cd "$ROOT/host" && "$ROOT/scripts/nsh" build test/device-turns.tsx --release -o "$work/bundle" >/dev/null)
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
# shows TEXT [SECONDS]: TEXT appears somewhere on screen (a reply's text is one node).
shows() { for _ in $(seq 1 $((${2:-15} * 2))); do grep -qF "$1" <<<"$(screen)" && return 0; sleep 0.5; done; return 1; }
service() { "$ADB" shell dumpsys activity services "$PKG" | tr -d '\r'; }
service_running() { grep -q "isForeground=true foregroundId=26" <<<"$(service)"; }
# uiautomator waits for an idle UI, so it can't see a reply while it streams: a turn's start shows as the service.
turn_started() { for _ in $(seq 1 20); do service_running && return 0; sleep 0.5; done; return 1; }
notified() { grep -q "Morph0 is working" <<<"$("$ADB" shell dumpsys notification --noredact | tr -d '\r')"; }
# Captured before grepping: with pipefail, `adb … | grep -q` can fail on SIGPIPE and flip a check.
in_front() { grep -q "topResumedActivity=.*$PKG" <<<"$("$ADB" shell dumpsys activity activities)"; }
alive() { [ -n "$("$ADB" shell pidof "$PKG" | tr -d '\r')" ]; }
ask() { # ask TEXT (no spaces' trouble: input text takes %s for a space)
  tap_id composer
  "$ADB" shell input text "${1// /%s}"
  tap_id ask-send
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
service_running && fail "the turn service runs with no turn in flight"
echo "✓ home, signed in (fake), no turn service"

# 1. A quick turn: the service starts and stops around it, and stopping it that fast crashes nothing.
ask "Hi"
shows "Quick answer." || fail "the quick turn never answered"
for _ in $(seq 1 20); do service_running || break; sleep 0.5; done
service_running && fail "the turn service still runs after the turn ended"
[ "$("$ADB" logcat -d -s morph0:I | grep -c "host.call shell.turnService")" = 2 ] || fail "expected the service started and stopped once"
[ "$(crashes)" = 0 ] || fail "the app crashed"
echo "✓ a quick turn starts the service and stops it when it ends"
"$ADB" shell input keyevent KEYCODE_BACK

# 2. A ~20 s turn: streaming in the foreground, then the user leaves; it finishes in the background.
ask "Tell me a story slowly"
turn_started || fail "no foreground service while the turn is in flight"
notified || fail "no 'Morph0 is working…' notification while the turn is in flight"
if [ -n "${E2E_SHOTS:-}" ]; then "$ADB" shell cmd statusbar expand-notifications; sleep 2; shot notification; "$ADB" shell cmd statusbar collapse; fi
echo "✓ while the turn streams: TurnService is a foreground service with the 'Morph0 is working…' notification"
"$ADB" shell input keyevent KEYCODE_HOME
left=$(date +%s)
sleep 1
in_front && fail "HOME did not background the Host"
ended=""
for _ in $(seq 1 90); do
  in_front && fail "the Host came back to the front during the check"
  service_running || { ended=$(date +%s); break; }
  sleep 1
done
[ -n "$ended" ] || fail "the turn never ended in the background (service still running after 90 s)"
alive || fail "the process died in the background"
echo "✓ the turn ended in the background $((ended - left)) s after the Host left the screen; the service stopped then"
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
shows "word399" || fail "back in front, the reply is not complete"
echo "✓ back in front, the whole reply is there (word0 … word399)"
"$ADB" shell input keyevent KEYCODE_BACK

# 3. A turn killed with the process: "Continue?" on reopening, which answers it.
ask "Another story slowly"
turn_started || fail "no foreground service while the second turn is in flight"
"$ADB" shell input keyevent KEYCODE_HOME
sleep 2
service_running || fail "no foreground service while the second turn is in flight"
"$ADB" shell am force-stop "$PKG" # Android killing the process (no root to kill -9 a release app)
sleep 3
alive && fail "the process is still alive after being killed"
service_running && fail "the turn service came back after the process died"
notified && fail "the 'Morph0 is working…' notification outlived the process"
echo "✓ killed mid-turn: no process, no service, no notification left behind"
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
shows "Ask or build…" 30 || fail "the Host never reached home after the kill"
service_running && fail "the turn service runs after a restart with no turn"
tap_id history
shows "Another story slowly" || fail "the drawer does not list the interrupted Conversation"
tap "Another story slowly"
shows "Continue?" || fail "the interrupted Conversation does not offer 'Continue?'"
shows "Morph0 was closed before this reply finished." 1 || fail "the interrupted reply does not say why"
shot continue
echo "✓ reopened: the interrupted Conversation offers 'Continue?'"
tap "Continue\\?" # a regex: the ? is literal
turn_started || fail "Continue did not run the turn again under the foreground service"
shows "word399" 60 || fail "the continued turn never finished"
for _ in $(seq 1 20); do service_running || break; sleep 0.5; done
service_running && fail "the turn service still runs after the continued turn ended"
shows "Continue?" 1 && fail "'Continue?' is still offered after the turn answered"
[ "$(crashes)" = 0 ] || fail "the app crashed"
echo "✓ Continue answers the interrupted message; the service runs for it and stops after"

echo "→ reinstalling the real APK"
"$ADB" install -r "$APK" >/dev/null
"$ADB" shell pm clear "$PKG" >/dev/null
echo "✓ e2e-turns passed on $ANDROID_SERIAL"
