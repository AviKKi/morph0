#!/usr/bin/env bash
# Builds the login spike APK: NSH v0.7.2 nsh.aar + libmorph0_compiler.so (same recipe as
# spikes/nsh-android) + the Host TS bundle (codex-auth + pi-agent-core/pi-ai 1.7.0).
# Needs: node 24, Rust stable >= 1.97 with aarch64-linux-android, Android SDK + NDK r28+, JDK 17.
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_HOME:=$HOME/Library/Android/sdk}"
: "${NDK:=$ANDROID_HOME/ndk/29.0.14206865}"
BIN="$NDK/toolchains/llvm/prebuilt/darwin-x86_64/bin"

# 1. NSH's released Android runtime, pinned to v0.7.2 (0c29b5e).
if [ ! -f android/app/libs/nsh.aar ]; then
  mkdir -p android/app/libs
  curl -fsSL -o /tmp/nsh-embed-android.zip https://github.com/longbridge/nsh/releases/download/v0.7.2/nsh-embed-android.zip
  unzip -o -j /tmp/nsh-embed-android.zip nsh-embed-android/nsh.aar -d android/app/libs
fi

# 2. The on-device TSX compiler (nsh_bundler at v0.7.2). Skipped when already built/copied.
SO=android/app/src/main/jniLibs/arm64-v8a/libmorph0_compiler.so
if [ ! -f "$SO" ]; then
  rustup target add aarch64-linux-android
  (
    cd compiler
    export CC_aarch64_linux_android="$BIN/aarch64-linux-android26-clang"
    export CXX_aarch64_linux_android="$BIN/aarch64-linux-android26-clang++"
    export AR_aarch64_linux_android="$BIN/llvm-ar"
    export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$BIN/aarch64-linux-android26-clang"
    cargo build --release --target aarch64-linux-android
  )
  mkdir -p "$(dirname "$SO")"
  cp compiler/target/aarch64-linux-android/release/libmorph0_compiler.so "$SO"
fi

# 3. The Host TS bundle -> android/app/src/main/assets/host/host.js
[ -d node_modules ] || npm ci
node build.mjs

# 4. The APK. Output: android/app/build/outputs/apk/release/app-release.apk
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
(cd android && ./gradlew --no-daemon -q assembleRelease)
ls -l android/app/build/outputs/apk/release/app-release.apk
