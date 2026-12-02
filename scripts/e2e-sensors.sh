#!/usr/bin/env bash
# Emulator check for the sensors and location Capabilities (#34), on a device already set up: it keeps
# the app's data (no `pm clear`, so a ChatGPT sign-in survives) and drives the launcher's sensors demo.
#
#   ANDROID_SERIAL=emulator-5554 scripts/e2e-sensors.sh            build, install -r, check
#   ANDROID_SERIAL=emulator-5554 scripts/e2e-sensors.sh --no-build  check the APK already built
#
# Checks: an accelerometer watch hears a simulated reading (`adb emu sensor set`), pauses while Morph0
# is in the background and resumes when it's back; the light sensor reads; location.current answers a
# simulated GPS fix (`adb emu geo fix`); location off is a clear CapabilityError; sensors.steps without
# Android's Physical activity is os_denied. Consent prompts are answered Allow; Android's location
# permission is granted with `pm grant` (the dialog itself was checked by hand).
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
  [ -f "$ROOT/android/local.properties" ] || echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --no-daemon -q assembleRelease)
fi
[ -f "$APK" ] || die "no APK at $APK"

fail() { echo "✗ $*" >&2; "$ADB" logcat -d -s morph0:* nsh:E | tail -20 >&2; exit 1; }
dump() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
# The centre of the first node whose resource-id or text is $1.
center() {
  dump | python3 -c '
import re, sys
want = sys.argv[1]
for node in re.findall(r"<node [^>]*>", sys.stdin.read()):
    if re.search(r"(resource-id|text)=\"" + re.escape(want) + "\"", node):
        x1, y1, x2, y2 = map(int, re.search(r"bounds=\"\[(\d+),(\d+)\]\[(\d+),(\d+)\]\"", node).groups())
        print((x1 + x2) // 2, (y1 + y2) // 2)
        break' "$1"
}
tap() { local c; c="$(center "$1")"; [ -n "$c" ] || fail "nothing to tap: $1"; "$ADB" shell input tap $c; }
# The text of the node just before resource-id $1 (NSH puts a Text's string on the node before its id).
text_of() { dump | python3 -c '
import re, sys
nodes = re.findall(r"<node [^>]*>", sys.stdin.read())
for node in nodes:
    if "resource-id=\"" + sys.argv[1] + "\"" in node:
        m = re.search(r" text=\"([^\"]*)\"", node)
        print(m.group(1) if m else "")
        break' "$1"; }
# Waits up to $2 s for the result $1 to match the regex $3, re-running $4 (a command) each second.
wait_for() {
  local id=$1 seconds=$2 pattern=$3 each=${4:-true} got=""
  for _ in $(seq 1 "$seconds"); do
    eval "$each"
    got="$(text_of "$id")"
    grep -Eq "$pattern" <<<"$got" && { echo "$got"; return 0; }
    sleep 1
  done
  fail "$id: wanted /$pattern/, got: $got"
}
# Answers Morph0's consent dialog with Allow when it's up.
allow_if_asked() { local c; c="$(center Allow)"; [ -z "$c" ] || "$ADB" shell input tap $c; }

"$ADB" wait-for-device
until [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done

echo "→ installing on $ANDROID_SERIAL (data kept)"
"$ADB" install -r "$APK" >/dev/null
"$ADB" shell pm grant "$PKG" android.permission.ACCESS_COARSE_LOCATION
"$ADB" shell pm grant "$PKG" android.permission.ACCESS_FINE_LOCATION
"$ADB" shell pm revoke "$PKG" android.permission.ACTIVITY_RECOGNITION 2>/dev/null || true
"$ADB" shell cmd location set-location-enabled true
"$ADB" logcat -c
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
for _ in $(seq 1 20); do [ -n "$(center install-sensors-demo)" ] && break; sleep 1; done

# 1. The demo: two files importing from "morph0", built by the real linker.
[ -n "$(center app-sensors-demo)" ] || { tap install-sensors-demo; sleep 3; }
tap app-sensors-demo
for _ in $(seq 1 15); do [ -n "$(center demo-accel)" ] && break; sleep 1; done
[ -n "$(center demo-accel)" ] || fail "the sensors demo didn't open"
echo "✓ the sensors demo (morph0 imports in App.tsx and lib/format.ts) runs"

# 2. Accelerometer: readings of the simulated value.
"$ADB" emu sensor set acceleration 1.5:2.5:9 >/dev/null
tap demo-accel
sleep 2; allow_if_asked
wait_for accel-result 15 "x=1.5 y=2.5 z=9" >/dev/null || exit 1
"$ADB" emu sensor set acceleration -3:0.5:7.25 >/dev/null
got="$(wait_for accel-result 10 "x=-3 y=0.5 z=7.25")" || exit 1; echo "✓ $got"

# 3. Hidden, the sensor stops; back on screen, it starts again.
"$ADB" logcat -c
"$ADB" shell input keyevent KEYCODE_HOME
sleep 3
"$ADB" shell am start -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null 2>&1
sleep 2
out="$("$ADB" logcat -d -s morph0:I)"
grep -q "sensors: accelerometer stopped" <<<"$out" || fail "the accelerometer kept running in the background"
grep -q "sensors: accelerometer started" <<<"$out" || fail "the accelerometer didn't resume"
echo "✓ the accelerometer paused in the background and resumed"
tap demo-accel

# 4. Light.
"$ADB" emu sensor set light 321 >/dev/null
tap demo-light
got="$(wait_for light-result 10 "321 lux")" || exit 1; echo "✓ $got"
tap demo-light

# 5. location.current: a simulated GPS fix.
# The emulator's GPS replays its last fix when started: set it first.
"$ADB" emu geo fix 2.3522 48.8566 >/dev/null
tap demo-location
sleep 2; allow_if_asked
got="$(wait_for demo-result 40 "location: 48.857,2.352 .*precise=true" "$ADB emu geo fix 2.3522 48.8566 >/dev/null")" || exit 1; echo "✓ $got"

# 6. Location off: a clear CapabilityError (Play services may put its own dialog up: closed).
"$ADB" shell cmd location set-location-enabled false
sleep 2; c="$(center Close)"; [ -z "$c" ] || "$ADB" shell input tap $c
tap demo-location
got="$(wait_for demo-result 10 "CapabilityError os_denied location: Location is turned off")" || exit 1; echo "✓ $got"
"$ADB" shell cmd location set-location-enabled true
sleep 2; c="$(center Close)"; [ -z "$c" ] || "$ADB" shell input tap $c

# 7. Steps without Physical activity: os_denied (Android's dialog answered Don't allow).
# (sensors is allowed by now: the only dialog is Android's, whose "Allow" must not be tapped.)
tap demo-steps
for _ in $(seq 1 5); do c="$(center "Don’t allow")"; [ -n "$c" ] && { "$ADB" shell input tap $c; break; }; sleep 1; done
got="$(wait_for demo-result 10 "steps: CapabilityError os_denied sensors: Android refused Physical activity")" || exit 1; echo "✓ $got"

"$ADB" shell input keyevent KEYCODE_BACK
crashes="$("$ADB" logcat -d | grep -E "FATAL EXCEPTION" || true)"
[ -z "$crashes" ] || fail "a crash: $crashes"
echo "✓ sensors and location checks passed on $ANDROID_SERIAL"
