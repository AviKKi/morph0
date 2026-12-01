#!/usr/bin/env bash
# PROTOTYPE (issue #9): build the Host/chat UX prototype, install it on $ANDROID_SERIAL and launch it.
#   ANDROID_SERIAL=emulator-5556 prototypes/host-chat-ux/run.sh            # default variant A
#   prototypes/host-chat-ux/run.sh B chat                                   # jump to variant B, screen "chat"
# Needs: JDK 17, Android SDK (ANDROID_HOME), a booted arm64 device/emulator. No Rust (TSX is prebuilt on the Mac).
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_HOME:=$HOME/Library/Android/sdk}"
: "${ANDROID_SERIAL:=emulator-5556}"
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
source ./tools.sh

# 1. TSX -> bundle.js with the NSH v0.7.2 bundler, on the Mac (no on-device compiler needed).
(cd app && "$NSH" build)
rm -rf android/app/src/main/assets/app && mkdir -p android/app/src/main/assets/app
cp app/.nsh/out/bundle.js app/.nsh/out/app.json android/app/src/main/assets/app/
[ -f app/.nsh/out/capabilities.json ] && cp app/.nsh/out/capabilities.json android/app/src/main/assets/app/

# 2. NSH's released Android runtime.
if [ ! -f android/app/libs/nsh.aar ]; then
  mkdir -p android/app/libs
  curl -fsSL -o /tmp/nsh-embed-android.zip https://github.com/longbridge/nsh/releases/download/v0.7.2/nsh-embed-android.zip
  unzip -o -j /tmp/nsh-embed-android.zip nsh-embed-android/nsh.aar -d android/app/libs
fi

# 3. APK, install, launch.
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
# Gradle wrapper reused from the spike (no second wrapper jar committed)
../../spikes/nsh-android/android/gradlew -p android --no-daemon -q assembleRelease
"$ADB" -s "$ANDROID_SERIAL" install -r android/app/build/outputs/apk/release/app-release.apk >/dev/null
"$ADB" -s "$ANDROID_SERIAL" shell am force-stop dev.morph0.proto.hostchat
"$ADB" -s "$ANDROID_SERIAL" shell am start -n dev.morph0.proto.hostchat/.MainActivity \
  --es variant "${1:-A}" --es screen "${2:-home}" >/dev/null
echo "✓ launched on $ANDROID_SERIAL (variant ${1:-A}, screen ${2:-home})"
