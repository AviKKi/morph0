#!/usr/bin/env bash
# Builds the #15 spike APK: NSH v0.7.2 nsh.aar + libmorph0_compiler.so.
#   ./build.sh            the compiler with NSH's bundler (feature rolldown): both routes on device
#   ./build.sh link       the compiler without it (Host-side linker only), the v1 candidate
# Also leaves both .so variants' sizes in out/ when built.
# Needs: Rust stable >= 1.97 with aarch64-linux-android, Android SDK + NDK (r28+ for 16 KB pages), JDK 17.
set -euo pipefail
cd "$(dirname "$0")"
VARIANT="${1:-rolldown}"
: "${ANDROID_HOME:=$HOME/Library/Android/sdk}"
: "${NDK:=$ANDROID_HOME/ndk/29.0.14206865}"
TC="$NDK/toolchains/llvm/prebuilt/darwin-x86_64"
BIN="$TC/bin"

# 1. NSH's released Android runtime (no compiler inside).
if [ ! -f android/app/libs/nsh.aar ]; then
  mkdir -p android/app/libs
  curl -fsSL -o /tmp/nsh-embed-android.zip https://github.com/longbridge/nsh/releases/download/v0.7.2/nsh-embed-android.zip
  unzip -o -j /tmp/nsh-embed-android.zip nsh-embed-android/nsh.aar -d android/app/libs
fi

# 2. NSH v0.7.2 source plus one function (nsh_bundler::compile_module_with_map), which the
#    Host-side linker needs for source maps. compiler/Cargo.toml [patch]es the git crates to it.
if [ ! -d out/nsh-v0.7.2 ]; then
  git clone --quiet --depth 1 --branch v0.7.2 https://github.com/longbridge/nsh out/nsh-v0.7.2
  (cd out/nsh-v0.7.2 && git apply ../../nsh-bundler-compile-module-with-map.patch)
fi

# 3. The compiler .so. Cargo.lock is NSH v0.7.2's own lock plus ours: rolldown's
#    sub-crates are only compatible at the versions NSH locks.
rustup target add aarch64-linux-android
FEATURES=()
[ "$VARIANT" = rolldown ] && FEATURES=(--features rolldown)
(
  cd compiler
  export CC_aarch64_linux_android="$BIN/aarch64-linux-android26-clang"
  export CXX_aarch64_linux_android="$BIN/aarch64-linux-android26-clang++"
  export AR_aarch64_linux_android="$BIN/llvm-ar"
  export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$BIN/aarch64-linux-android26-clang"
  # rolldown pulls nsh-js (QuickJS, bindgen): give bindgen the NDK sysroot, as NSH's xtask does.
  CLANG_INCLUDE=$(ls -d "$TC"/lib/clang/*/include | head -1)
  export BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android="--target=aarch64-linux-android26 --sysroot=\"$TC/sysroot\" -idirafter \"$CLANG_INCLUDE\""
  cargo build --release --target aarch64-linux-android ${FEATURES[@]+"${FEATURES[@]}"}
)
mkdir -p out android/app/src/main/jniLibs/arm64-v8a
cp compiler/target/aarch64-linux-android/release/libmorph0_compiler.so "out/libmorph0_compiler.$VARIANT.so"
cp compiler/target/aarch64-linux-android/release/libmorph0_compiler.so android/app/src/main/jniLibs/arm64-v8a/
ls -l out/*.so

# 4. The APK. Output: android/app/build/outputs/apk/release/app-release.apk
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
(cd android && ./gradlew --no-daemon -q assembleRelease)
ls -l android/app/build/outputs/apk/release/app-release.apk
