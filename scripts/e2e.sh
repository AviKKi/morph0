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
echo "✓ e2e passed on $ANDROID_SERIAL"
