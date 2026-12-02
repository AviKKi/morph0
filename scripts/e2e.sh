#!/usr/bin/env bash
# Emulator integration check: builds the APK, installs it on one device, launches the Host and
# asserts it rendered and reached Kotlin through host.call. Grows into the acceptance demo (#36).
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

# 2. The Host rendered Kotlin's reply.
dump=""
for _ in $(seq 1 15); do
  dump="$("$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true)"
  grep -q "Shell: android-shell" <<<"$dump" && break
  sleep 1
done
grep -q "Morph0" <<<"$dump" || fail "Host screen does not show 'Morph0'"
grep -q "Shell: android-shell" <<<"$dump" || fail "Host screen does not show the shell's ping reply"
echo "✓ Host rendered 'Morph0' and the shell's reply"

# 3. No Android backup, and the NSH runtime reported no errors.
pkg="$("$ADB" shell dumpsys package "$PKG")"
grep -q "ALLOW_BACKUP" <<<"$pkg" && fail "allowBackup is on"
grep -q "NSH error" <<<"$(log E)" && fail "NSH reported an error"

# 4. A multi-file Mini App from the launcher (#27), from a clean install: the ten-file demo is built on
#    device, opens full screen, Back returns to the launcher, its bundle is a cache that survives a
#    restart, and Delete (after confirming) removes it.
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
# The centre of the first node whose text (or content-desc) is exactly $1, as "x y".
centre() {
  screen | tr '>' '\n' | grep -E "(text|content-desc)=\"$1\"" | head -1 |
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
hold() { local at; at="$(centre "$1")"; [ -n "$at" ] || fail "nothing reads '$1'"; "$ADB" shell input swipe $at $at 1200; }
# Timings the Host logs: Kotlin's (compile, link, load, first render) and the launcher's own open.
perf() { "$ADB" logcat -d -s morph0:I nsh:I | grep -E "perf " | sed -E 's/.*(perf .*)/\1/'; }

"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null
"$ADB" logcat -c
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
wait_for "Install demo Mini App" || fail "launcher has no 'Install demo Mini App'"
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

"$ADB" shell input keyevent KEYCODE_BACK
wait_for "10 files, linked on device" gone || fail "Back did not close the Mini App"
wait_for "Install demo Mini App" || fail "Back did not return to the launcher"
"$ADB" shell dumpsys activity activities | grep -q "topResumedActivity=.*$PKG" || fail "Back left the Host"
echo "✓ Back returned to the launcher"

"$ADB" shell am force-stop "$PKG"
"$ADB" logcat -c
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
wait_for "Demo" || fail "the demo is gone after a restart"
tap "Demo"
wait_for "10 files, linked on device" || fail "the demo never rendered after a restart"
log I | grep -q "perf compiler.compile" && fail "a cached bundle was rebuilt"
echo "✓ after a restart the demo opens from its cached bundle (no compile)"
perf | sed 's/^/    /'
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "Install demo Mini App" || fail "Back did not return to the launcher"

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
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
wait_for "No Mini Apps yet." || fail "the deleted demo came back after a restart"
echo "✓ deleting the demo asks first, then removes it for good"
grep -q "NSH error" <<<"$(log E)" && fail "NSH reported an error"
grep -q "Mini App .* error" <<<"$(log E)" && fail "a Mini App reported an error"

echo "✓ e2e passed on $ANDROID_SERIAL"
