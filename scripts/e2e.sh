#!/usr/bin/env bash
# Emulator integration check: builds the APK, installs it on one device, launches the Host from a
# clean slate and asserts it reached Kotlin through host.call and showed the first-run sign-in screen.
# Grows into the acceptance demo (#36). Signing in needs a human (device code), so it is not run here.
# Mini Apps (#27, #28): the launcher's demo builds, runs, keeps its localStorage across a force-stop,
# and a second install of it keeps data of its own.
#
#   ANDROID_SERIAL=emulator-5554 scripts/e2e.sh            build, install, check
#   ANDROID_SERIAL=emulator-5554 scripts/e2e.sh --no-build  check the APK already built
#
# One emulator per parallel session: AVDs Pixel_8_API_36.1, _b, _c, addressed by serial.
set -euo pipefail
source "$(dirname "$0")/lib.sh"

[ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to the emulator's adb serial (adb devices)"
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
PKG=dev.morph0
APK="$ROOT/android/app/build/outputs/apk/release/app-release.apk"

if [ "${1:-}" != "--no-build" ]; then
  "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
  "$ROOT/scripts/build-compiler.sh" >/dev/null
  echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --no-daemon -q assembleRelease)
fi
[ -f "$APK" ] || die "no APK at $APK"

"$ADB" wait-for-device
until [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done

fail() { echo "✗ $*" >&2; "$ADB" logcat -d -s morph0:* | tail -20 >&2; exit 1; }

echo "→ installing on $ANDROID_SERIAL"
"$ADB" install -r "$APK" >/dev/null
"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null # first run: no saved tokens
"$ADB" logcat -c
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null

# Captured before grepping: with pipefail, `adb … | grep -q` can fail on SIGPIPE and flip a check.
log() { "$ADB" logcat -d -s "morph0:$1"; }

# 1. The Host's JS called Kotlin.
for _ in $(seq 1 30); do
  out="$(log I)"; grep -q "host.call host.ping" <<<"$out" && break
  sleep 1
done
grep -q "host.call host.ping" <<<"$out" || fail "Host never called host.ping"
echo "✓ host.call host.ping reached Kotlin"

# 2. First run: the device-code sign-in screen, after the Host read the (empty) token store.
dump=""
for _ in $(seq 1 15); do
  dump="$("$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true)"
  grep -q "Sign in with ChatGPT" <<<"$dump" && break
  sleep 1
done
grep -q "Sign in with ChatGPT" <<<"$dump" || fail "Host does not show the sign-in screen on first run"
grep -q "host.call auth.tokens.load" <<<"$(log I)" || fail "Host never read the token store"
echo "✓ first run shows 'Sign in with ChatGPT' after reading the token store"

# 3. No Android backup, and the NSH runtime reported no errors.
pkg="$("$ADB" shell dumpsys package "$PKG")"
grep -q "ALLOW_BACKUP" <<<"$pkg" && fail "allowBackup is on"
grep -q "NSH error" <<<"$(log E)" && fail "NSH reported an error"

# 4. A multi-file Mini App from the launcher (#27), from a clean install: the ten-file demo is built on
#    device, opens full screen, Back returns to the launcher, its bundle is a cache that survives a
#    restart, and Delete (after confirming) removes it.
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
# The centre of the first node whose text (or content-desc) is exactly $1, as "x y".
centre() { centre_of "(text|content-desc)=\"$1\""; }
# The centre of the node whose testID is exactly $1 (cards with the same name: app-demo, app-demo-2).
centre_id() { centre_of "resource-id=\"$1\""; }
centre_of() {
  screen | tr '>' '\n' | grep -E "$1" | head -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk '{ print int(($1+$3)/2), int(($2+$4)/2) }'
}
wait_for() { # wait_for TEXT [gone]
  for _ in $(seq 1 30); do
    if grep -qF "text=\"$1\"" <<<"$(screen)"; then [ "${2:-}" = gone ] || return 0; else [ "${2:-}" = gone ] && return 0; fi
    sleep 0.5
  done
  return 1
}
tap() { local at; at="$(centre "$1")"; [ -n "$at" ] || fail "nothing reads '$1'"; "$ADB" shell input tap $at; }
tap_id() { local at; at="$(centre_id "$1")"; [ -n "$at" ] || fail "no node with testID '$1'"; "$ADB" shell input tap $at; }
hold() { local at; at="$(centre "$1")"; [ -n "$at" ] || fail "nothing reads '$1'"; "$ADB" shell input swipe $at $at 1200; }
hold_id() { local at; at="$(centre_id "$1")"; [ -n "$at" ] || fail "no node with testID '$1'"; "$ADB" shell input swipe $at $at 1200; }
# Signed out (pm clear), the Host starts on sign-in; Mini Apps don't need ChatGPT: "Not now" is home.
launch_home() {
  "$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
  wait_for "Not now" || fail "no 'Not now' on the sign-in screen"
  tap "Not now"
  wait_for "Install demo Mini App" || fail "home has no 'Install demo Mini App'"
}
# Timings the Host logs: Kotlin's (compile, link, load, first render) and the launcher's own open.
perf() { "$ADB" logcat -d -s morph0:I nsh:I | grep -E "perf " | sed -E 's/.*(perf .*)/\1/'; }

"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null
"$ADB" logcat -c
launch_home
tap "Install demo Mini App"
wait_for "Demo" || fail "the demo's card never showed"
echo "✓ demo Mini App installed: its card shows in the launcher"

"$ADB" logcat -c
tap "Demo"
wait_for "10 files, linked on device" || fail "the demo never rendered"
wait_for "Tapped 0 times" || fail "the demo's counter never rendered"
compiles="$(log I | grep -c "perf compiler.compile" || true)"
[ "$compiles" = 10 ] || fail "expected 10 files compiled, saw $compiles"
log I | grep -q "perf compiler.link 10 modules" || fail "the demo was not linked"
echo "✓ demo opened full screen: 10 files compiled and linked on device"
perf | sed 's/^/    /'
tap "Tap me"
wait_for "Tapped 1 time" || fail "the demo's button did nothing"
echo "✓ the demo runs: its button works"

# 5. A crash (#29): the demo's Crash button throws from lib/format.ts after Tap me logged. The crash
#    screen shows the stack mapped to source and the console; Restart app reloads the view.
tap "Crash"
wait_for "Demo stopped" || fail "a crash did not show the crash screen"
dump="$(screen)"
grep -q "Demo crash after 1 tap" <<<"$dump" || fail "the crash screen does not show the error"
grep -q "lib/format.ts:9:" <<<"$dump" || fail "the crash's stack is not mapped to lib/format.ts:9 (its throw)"
grep -q "bundle.js:" <<<"$dump" && fail "the crash's stack still has bundle positions"
grep -q "\[log\] tapped 1" <<<"$dump" || fail "the crash screen does not show the console"
grep -q "Stable" <<<"$dump" || fail "the crash screen does not say Stable"
echo "✓ a crash shows the crash screen: error, stack mapped to lib/format.ts, console, Stable"
grep -oE "at [^&]*lib/format.ts:[0-9]+:[0-9]+\)?" <<<"$dump" | head -2 | sed 's/^/    /'
"$ADB" logcat -c
tap "Restart app"
wait_for "Demo stopped" gone || fail "Restart app left the crash screen up"
wait_for "Tapped 1 time" || fail "Restart app did not show the Mini App again" # its count is in localStorage
log I | grep -q "perf runtime.load" || fail "Restart app did not reload the bundle"
echo "✓ Restart app reloads the Mini App from its bundle (loadBundleFile)"
tap "Crash"
wait_for "Demo stopped" || fail "the restarted demo's Crash button did not reach the crash screen"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "Demo stopped" gone || fail "Back did not leave the crash screen"
wait_for "Install demo Mini App" || fail "Back from the crash screen did not return to the launcher"
echo "✓ the restarted demo runs and crashes again; Back from the crash screen closes the Mini App"
tap "Demo"
wait_for "Tapped 1 time" || fail "the demo did not open again after a crash"

"$ADB" shell input keyevent KEYCODE_BACK
wait_for "10 files, linked on device" gone || fail "Back did not close the Mini App"
wait_for "Install demo Mini App" || fail "Back did not return to the launcher"
"$ADB" shell dumpsys activity activities | grep -q "topResumedActivity=.*$PKG" || fail "Back left the Host"
echo "✓ Back returned to the launcher"

"$ADB" shell am force-stop "$PKG"
"$ADB" logcat -c
launch_home
wait_for "Demo" || fail "the demo is gone after a restart"
tap "Demo"
wait_for "10 files, linked on device" || fail "the demo never rendered after a restart"
log I | grep -q "perf compiler.compile" && fail "a cached bundle was rebuilt"
echo "✓ after a restart the demo opens from its cached bundle (no compile)"
perf | sed 's/^/    /'
# 5. localStorage (#28): the demo's counter is kept in localStorage, so the tap before the force-stop is
#    still there, and each Mini App sees only its own data.
wait_for "Tapped 1 time" || fail "the demo's localStorage did not survive a force-stop"
log I | grep -q "host.call morph0.storage.load" || fail "the demo never loaded its localStorage"
echo "✓ localStorage survives a force-stop: the demo still says 'Tapped 1 time'"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "Install demo Mini App" || fail "Back did not return to the launcher"

# A second install of the demo is a second Mini App (demo-2) writing the same key ("taps").
tap "Install demo Mini App"
for _ in $(seq 1 30); do [ -n "$(centre_id app-demo-2)" ] && break; sleep 0.5; done
[ -n "$(centre_id app-demo-2)" ] || fail "the second demo's card never showed"
tap_id app-demo-2
wait_for "Tapped 0 times" || fail "the second demo did not start on empty data"
for n in 1 2 3; do
  tap "Tap me"
  [ "$n" = 1 ] && want="Tapped 1 time" || want="Tapped $n times"
  wait_for "$want" || fail "the second demo's button did nothing"
done
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "Install demo Mini App" || fail "Back did not return to the launcher"
tap_id app-demo
wait_for "Tapped 1 time" || fail "the first demo saw the second demo's data"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "Install demo Mini App" || fail "Back did not return to the launcher"
"$ADB" shell am force-stop "$PKG"
launch_home
wait_for "Demo" || fail "the demos are gone after a restart"
tap_id app-demo-2
wait_for "Tapped 3 times" || fail "the second demo lost its data in a force-stop"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "Install demo Mini App" || fail "Back did not return to the launcher"
tap_id app-demo
wait_for "Tapped 1 time" || fail "the first demo lost its data in a force-stop"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "Install demo Mini App" || fail "Back did not return to the launcher"
echo "✓ two Mini Apps writing the same key keep their own values, across a force-stop (1 and 3)"
hold_id app-demo-2
wait_for "Delete Demo?" || fail "a long press did not ask to delete"
tap "Delete"
for _ in $(seq 1 30); do [ -z "$(centre_id app-demo-2)" ] && break; sleep 0.5; done
[ -z "$(centre_id app-demo-2)" ] || fail "the second demo was not deleted"

hold "Demo"
wait_for "Delete Demo?" || fail "a long press did not ask to delete"
tap "Cancel"
wait_for "Delete Demo?" gone || fail "Cancel did not close the dialog"
wait_for "Demo" || fail "Cancel deleted the demo"
hold "Demo"
wait_for "Delete Demo?" || fail "a long press did not ask to delete"
tap "Delete"
wait_for "No Mini Apps yet." || fail "Delete did not remove the demo"
"$ADB" shell am force-stop "$PKG"
launch_home
wait_for "No Mini Apps yet." || fail "the deleted demo came back after a restart"
echo "✓ deleting the demo asks first, then removes it for good"
grep -q "NSH error" <<<"$(log E)" && fail "NSH reported an error"
grep -q "Mini App .* error" <<<"$(log E)" && fail "a Mini App reported an error"

echo "✓ e2e passed on $ANDROID_SERIAL"
