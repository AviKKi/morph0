#!/usr/bin/env bash
# Emulator check for sms.read (#35): the launcher's SMS demo queries the inbox after the user's consent
# and Android's own READ_SMS dialog, and reads SMS injected into the emulator (adb emu sms send). Then
# Android refusing READ_SMS without a dialog (as it does under Android 15+ restricted settings, or after
# "Don't allow" twice) shows the Host's onboarding over the covered Mini App: "Open App info" lands in
# Morph0's App info, Back returns to the Mini App.
#
#   ANDROID_SERIAL=emulator-5558 scripts/e2e-sms.sh            build, install, check
#   ANDROID_SERIAL=emulator-5558 scripts/e2e-sms.sh --no-build  check the APK already built
#
# Installs WITHOUT -g so the permission flow is the user's. Clears Morph0's data on the device.
set -euo pipefail
source "$(dirname "$0")/lib.sh"

[ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to the emulator's adb serial (adb devices)"
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
PKG=dev.morph0
APK="$ROOT/android/app/build/outputs/apk/release/app-release.apk"
READ_SMS=android.permission.READ_SMS

if [ "${1:-}" != "--no-build" ]; then
  "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
  "$ROOT/scripts/build-compiler.sh" >/dev/null
  echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --no-daemon -q assembleRelease)
fi
[ -f "$APK" ] || die "no APK at $APK"
"$ADB" get-state >/dev/null 2>&1 || die "$ANDROID_SERIAL is not attached"
until [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done

fail() { echo "✗ $*" >&2; "$ADB" logcat -d -s morph0:* | tail -20 >&2; exit 1; }
log() { "$ADB" logcat -d -s "morph0:$1"; }
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
centre() { centre_of "(text|content-desc)=\"$1\""; }
centre_id() { centre_of "resource-id=\"$1\""; }
centre_of() {
  screen | tr '>' '\n' | grep -E "$1" | head -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk '{ print int(($1+$3)/2), int(($2+$4)/2) }'
}
# wait_for PATTERN [gone]: a node whose text matches the extended regex PATTERN (anchored to the attribute).
wait_for() {
  for _ in $(seq 1 30); do
    if grep -qE "text=\"$1\"" <<<"$(screen)"; then [ "${2:-}" = gone ] || return 0; else [ "${2:-}" = gone ] && return 0; fi
    sleep 0.5
  done
  return 1
}
tap() { local at; at="$(centre "$1")"; [ -n "$at" ] || fail "nothing reads '$1'"; "$ADB" shell input tap $at; }
tap_id() { local at; at="$(centre_id "$1")"; [ -n "$at" ] || fail "no node with id '$1'"; "$ADB" shell input tap $at; }
resumed() { "$ADB" shell dumpsys activity activities | grep -m1 -E "topResumedActivity=" || true; }
granted() { "$ADB" shell dumpsys package "$PKG" | grep -E "$READ_SMS: granted=true" >/dev/null; }
launch_home() {
  "$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
  wait_for "Not now" || fail "no 'Not now' on the sign-in screen"
  tap "Not now"
  wait_for "Install SMS demo" || fail "home has no 'Install SMS demo'"
}

echo "→ installing on $ANDROID_SERIAL (no -g: READ_SMS starts ungranted)"
# A fresh install (an adb install, like `adb install -r`, is not restricted): no data, READ_SMS never asked.
"$ADB" uninstall "$PKG" >/dev/null 2>&1 || true
"$ADB" install "$APK" >/dev/null
granted && fail "READ_SMS is granted before the check"

# 1. Two SMS arrive, from a bank and from a phone number (the emulator's modem).
stamp="$(date +%s)"
"$ADB" emu sms send 5550001111 "Dinner at 8? ($stamp)" >/dev/null
sleep 1
"$ADB" emu sms send 56767 "Rs 250.00 debited from a/c XX1234 at SWIGGY ($stamp)" >/dev/null
sleep 2
echo "✓ injected 2 SMS (tag $stamp)"

# 2. The SMS demo: consent, then Android's dialog, then the inbox, newest first.
"$ADB" logcat -c
launch_home
tap "Install SMS demo"
wait_for "SMS Demo" || fail "the SMS demo's card never showed"
tap "SMS Demo"
wait_for "Newest 5" || fail "the SMS demo never rendered"
tap "Newest 5"
wait_for "Allow SMS Demo to use your SMS messages\?" || fail "no consent dialog at the first sms.query"
echo "✓ the first sms.query waits on the consent dialog"
tap "Allow"
for _ in $(seq 1 30); do [ -n "$(centre_id com.android.permissioncontroller:id/permission_allow_button)" ] && break; sleep 0.5; done
[ -n "$(centre_id com.android.permissioncontroller:id/permission_allow_button)" ] || fail "Android's SMS permission dialog did not follow Allow"
echo "✓ Allow is followed by Android's own SMS permission dialog"
tap_id com.android.permissioncontroller:id/permission_allow_button
wait_for "newest: [0-9]+ messages?" || fail "the query did not answer after both Allows"
dump="$(screen)"
granted || fail "READ_SMS is not granted after Android's dialog"
grep -qF "56767: Rs 250.00 debited from a/c XX1234 at SWIGGY ($stamp)" <<<"$dump" || fail "the injected bank SMS is not in the answer"
grep -qF "5550001111: Dinner at 8? ($stamp)" <<<"$dump" || fail "the injected SMS from a number is not in the answer"
first="$(tr '>' '\n' <<<"$dump" | grep -E 'resource-id="sms-row-0"' | sed -E 's/.*text="([^"]*)".*/\1/')"
[ "$first" = "56767: Rs 250.00 debited from a/c XX1234 at SWIGGY ($stamp)" ] || fail "newest first: row 0 is '$first'"
echo "✓ sms.query answers the injected SMS, newest first: $(grep -oE 'newest: [0-9]+ messages?' <<<"$dump")"
tap "Containing debited"
wait_for "debited: [0-9]+ messages?" || fail "the contains query did not answer"
dump="$(screen)"
grep -qF "Dinner at 8? ($stamp)" <<<"$dump" && fail "contains: 'debited' let a non-matching SMS through"
grep -qF "SWIGGY ($stamp)" <<<"$dump" || fail "contains: 'debited' dropped the bank SMS"
echo "✓ contains filters the body: $(grep -oE 'debited: [0-9]+ messages?' <<<"$dump")"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "Install SMS demo" || fail "Back did not return to the launcher"

# 3. Android refuses READ_SMS with no dialog (pulled, then fixed: what restricted settings and a second
#    "Don't allow" look like to the app). Revoking kills the Host, so it starts again.
"$ADB" shell pm revoke "$PKG" "$READ_SMS"
"$ADB" shell pm set-permission-flags "$PKG" "$READ_SMS" user-set user-fixed
"$ADB" logcat -c
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
wait_for "Not now" && tap "Not now"
wait_for "SMS Demo" || fail "the SMS demo is gone after a restart"
tap "SMS Demo"
wait_for "Newest 5" || fail "the SMS demo did not open again"
tap "Newest 5"
wait_for "Let SMS Demo read your SMS" || fail "Android's refusal did not show the SMS onboarding"
dump="$(screen)"
grep -q "Allow restricted settings" <<<"$dump" || fail "the onboarding does not explain Allow restricted settings"
grep -q 'resource-id="sms-result"' <<<"$dump" && fail "the Mini App is not covered by the onboarding"
log I | grep -q "host.call morph0.sms.query" || fail "the Mini App never called morph0.sms.query"
echo "✓ os_denied shows the SMS onboarding over the covered Mini App"
tap "Open App info"
for _ in $(seq 1 20); do resumed | grep -qE "com.android.settings" && break; sleep 0.5; done
resumed | grep -qE "com.android.settings" || fail "Open App info did not open Settings: $(resumed)"
wait_for "Morph0" || fail "Settings is not on Morph0's App info"
echo "✓ Open App info lands in Morph0's App info: $(resumed | sed -E 's/.*(com.android.settings[^ ]*).*/\1/')"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "newest: CapabilityError os_denied sms.read" || fail "back from App info, the Mini App is not shown with its os_denied"
echo "✓ back from App info, the Mini App is back, its query refused os_denied"

# 4. Back from the onboarding returns to the Mini App too.
tap "Newest 5"
wait_for "Let SMS Demo read your SMS" || fail "a second refusal did not show the onboarding"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "Let SMS Demo read your SMS" gone || fail "Back did not leave the onboarding"
wait_for "newest: CapabilityError os_denied sms.read" || fail "Back from the onboarding did not show the Mini App"
echo "✓ Back from the onboarding returns to the Mini App"

# 5. Granted again in App info (as the user would), the next query reads the inbox.
"$ADB" shell pm clear-permission-flags "$PKG" "$READ_SMS" user-set user-fixed
"$ADB" shell pm grant "$PKG" "$READ_SMS"
tap "Newest 5"
wait_for "newest: [0-9]+ messages?" || fail "granted again, the query still fails"
echo "✓ granted again in App info, the next query reads the inbox without asking"

# 6. The real thing: Android 15+ restricted settings. Installed as a downloaded file would be (package
#    source DOWNLOADED_FILE, as from a browser), Android answers READ_SMS with its "App was denied access
#    to SMS" dialog instead of asking. Close it: the onboarding; through App info, "Allow restricted
#    settings" in its ⋮ menu, then Permissions → SMS → Allow; back in Morph0 the query reads the inbox.
"$ADB" shell am force-stop "$PKG"
"$ADB" uninstall "$PKG" >/dev/null
"$ADB" push "$APK" /data/local/tmp/morph0-e2e-sms.apk >/dev/null 2>&1
"$ADB" shell pm install --package-source 3 /data/local/tmp/morph0-e2e-sms.apk >/dev/null
"$ADB" shell rm /data/local/tmp/morph0-e2e-sms.apk
"$ADB" shell dumpsys package "$PKG" | grep -q "packageSource=3" || fail "could not install as a downloaded file"
"$ADB" logcat -c
launch_home
tap "Install SMS demo"
wait_for "SMS Demo" || fail "the SMS demo's card never showed (restricted install)"
tap "SMS Demo"
wait_for "Newest 5" || fail "the SMS demo never rendered (restricted install)"
tap "Newest 5"
wait_for "Allow SMS Demo to use your SMS messages\?" || fail "no consent dialog (restricted install)"
tap "Allow"
wait_for "App was denied access to SMS" || fail "Android did not apply restricted settings: $(resumed)"
echo "✓ installed as a downloaded file, Android blocks READ_SMS as a restricted setting"
tap "Close"
wait_for "Let SMS Demo read your SMS" || fail "the restricted-settings refusal did not show the onboarding"
echo "✓ the restricted-settings refusal shows the SMS onboarding"
tap "Open App info"
wait_for "App info" || fail "Open App info did not open App info"
tap "More options"
wait_for "Allow restricted settings" || fail "App info has no 'Allow restricted settings'"
tap "Allow restricted settings"
sleep 1
tap "Permissions"
wait_for "SMS" || fail "App info's permissions have no SMS"
tap "SMS"
wait_for "SMS access for this app" || fail "no SMS permission page"
tap "Allow"
sleep 1
granted || fail "READ_SMS not granted after Allow restricted settings"
for _ in 1 2 3; do resumed | grep -q "$PKG/" && break; "$ADB" shell input keyevent KEYCODE_BACK; sleep 1; done
wait_for "newest: CapabilityError os_denied sms.read" || fail "back in Morph0, the SMS demo is not shown"
tap "Newest 5"
wait_for "newest: [0-9]+ messages?" || fail "after Allow restricted settings, the query still fails"
echo "✓ Allow restricted settings, then SMS → Allow in App info: the next query reads the inbox"

pkg="$("$ADB" shell dumpsys package "$PKG")"
grep -q "android.permission.RECEIVE_SMS" <<<"$pkg" && fail "the Host asks for RECEIVE_SMS"
grep -q "android.permission.SEND_SMS" <<<"$pkg" && fail "the Host asks for SEND_SMS"
echo "✓ the installed Host requests READ_SMS only (no RECEIVE_SMS, no SEND_SMS)"
grep -q "NSH error" <<<"$(log E)" && fail "NSH reported an error"
grep -q "Mini App .* error" <<<"$(log E)" && fail "a Mini App reported an error"
echo "✓ e2e-sms passed on $ANDROID_SERIAL"
