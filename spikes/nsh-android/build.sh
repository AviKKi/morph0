#!/usr/bin/env bash
# Builds the spike APK: NSH v0.7.2 nsh.aar + libmorph0_compiler.so (nsh_bundler for arm64 Android).
# Needs: Rust stable >= 1.97 with aarch64-linux-android, Android SDK + NDK (r28+ for 16 KB pages), JDK 17.
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_HOME:=$HOME/Library/Android/sdk}"
: "${NDK:=$ANDROID_HOME/ndk/29.0.14206865}"
BIN="$NDK/toolchains/llvm/prebuilt/darwin-x86_64/bin"

# 1. NSH's released Android runtime (no compiler inside).
if [ ! -f android/app/libs/nsh.aar ]; then
  mkdir -p android/app/libs
  curl -fsSL -o /tmp/nsh-embed-android.zip https://github.com/longbridge/nsh/releases/download/v0.7.2/nsh-embed-android.zip
  unzip -o -j /tmp/nsh-embed-android.zip nsh-embed-android/nsh.aar -d android/app/libs
fi

# 2. The compiler .so (route a). Output: compiler/target/aarch64-linux-android/release/libmorph0_compiler.so
rustup target add aarch64-linux-android
(
  cd compiler
  export CC_aarch64_linux_android="$BIN/aarch64-linux-android26-clang"
  export CXX_aarch64_linux_android="$BIN/aarch64-linux-android26-clang++"
  export AR_aarch64_linux_android="$BIN/llvm-ar"
  export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$BIN/aarch64-linux-android26-clang"
  cargo build --release --target aarch64-linux-android
)
mkdir -p android/app/src/main/jniLibs/arm64-v8a
cp compiler/target/aarch64-linux-android/release/libmorph0_compiler.so android/app/src/main/jniLibs/arm64-v8a/

# 3. The APK. Output: android/app/build/outputs/apk/release/app-release.apk
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
(cd android && ./gradlew --no-daemon -q assembleRelease)
ls -l android/app/build/outputs/apk/release/app-release.apk
