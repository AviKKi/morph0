#!/usr/bin/env bash
# Builds libmorph0_compiler.so (native/compiler) for arm64 Android against NSH at the
# pinned tag with third_party/nsh/patches applied. Cached: re-running with nothing
# changed is a no-op. Prints the jniLibs directory Gradle packages.
#
#   scripts/build-compiler.sh            build (or reuse) the .so
#   scripts/build-compiler.sh --test     also run the crate's tests on this machine first
#
# Needs: Rust (edition 2024) with target aarch64-linux-android, Android NDK r28+
# (found under $ANDROID_HOME/ndk, or set ANDROID_NDK_HOME).
set -euo pipefail
source "$(dirname "$0")/lib.sh"

RUN_TESTS=0
[ "${1:-}" = "--test" ] && RUN_TESTS=1

# 1. NSH source at the tag, patched. Keyed by the patches, so changing one re-prepares.
patch_hash=$(cat "$ROOT"/third_party/nsh/patches/*.patch | sha256 | cut -c1-12)
src="$CACHE/nsh-src/$NSH_TAG-$patch_hash"
if [ ! -d "$src" ]; then
  echo "→ preparing NSH $NSH_TAG source with $(ls "$ROOT"/third_party/nsh/patches | wc -l | tr -d ' ') patch(es)" >&2
  rm -rf "$src.part"
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$NSH_TAG" https://github.com/longbridge/nsh "$src.part"
  head=$(git -C "$src.part" rev-parse HEAD)
  case "$head" in "$NSH_COMMIT"*) ;; *) die "tag $NSH_TAG is $head, expected $NSH_COMMIT" ;; esac
  for p in "$ROOT"/third_party/nsh/patches/*.patch; do git -C "$src.part" apply "$p"; done
  mv "$src.part" "$src"
fi
ln -sfn "$(basename "$src")" "$CACHE/nsh-src/current"

# 2. The NDK: stable r28+ (16 KB pages). ANDROID_NDK_HOME (then CI's ANDROID_NDK_LATEST_HOME) wins if it
#    qualifies; else the newest qualifying one under the SDK.
ndk_major() { sed -n 's/^Pkg.Revision *= *\([0-9]*\).*/\1/p' "$1/source.properties" 2>/dev/null; }
ndk=""
for d in "${ANDROID_NDK_HOME:-}" "${ANDROID_NDK_LATEST_HOME:-}" $(ls -d "$ANDROID_HOME"/ndk/*/ 2>/dev/null | sort -V -r); do
  d="${d%/}"
  [ -n "$d" ] && [ -f "$d/source.properties" ] || continue
  grep -qE "^Pkg.Revision *=.*-(beta|rc)" "$d/source.properties" && continue # stable NDKs only
  if [ "$(ndk_major "$d")" -ge 28 ]; then ndk="$d"; break; fi
done
[ -n "$ndk" ] || die "no Android NDK r28+ found; install one or set ANDROID_NDK_HOME"
ndk_rev=$(sed -n 's/^Pkg.Revision *= *//p' "$ndk/source.properties")

# 3. The .so, keyed by everything that goes into it, toolchains included.
key=$( (cat "$ROOT/third_party/nsh/VERSION" "$ROOT"/third_party/nsh/patches/*.patch \
  "$ROOT/native/compiler/Cargo.toml" "$ROOT/native/compiler/Cargo.lock"; \
  find "$ROOT/native/compiler/src" -type f | LC_ALL=C sort | xargs cat; \
  rustc --version; echo "ndk $ndk_rev") | sha256 | cut -c1-16)
out="$CACHE/compiler/$key/jniLibs"
so="$out/arm64-v8a/libmorph0_compiler.so"

if [ "$RUN_TESTS" = 1 ]; then
  (cd "$ROOT/native/compiler" && cargo test --release --locked)
fi

if [ ! -f "$so" ]; then
  case "$(uname -s)" in Darwin) host=darwin-x86_64 ;; Linux) host=linux-x86_64 ;; *) die "unsupported OS" ;; esac
  bin="$ndk/toolchains/llvm/prebuilt/$host/bin"
  echo "→ building libmorph0_compiler.so (NDK $ndk_rev)" >&2
  rustup target add aarch64-linux-android >/dev/null 2>&1 || true
  (
    cd "$ROOT/native/compiler"
    export CC_aarch64_linux_android="$bin/aarch64-linux-android26-clang"
    export CXX_aarch64_linux_android="$bin/aarch64-linux-android26-clang++"
    export AR_aarch64_linux_android="$bin/llvm-ar"
    export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$bin/aarch64-linux-android26-clang"
    cargo build --release --locked --target aarch64-linux-android
  )
  mkdir -p "$out/arm64-v8a"
  cp "$ROOT/native/compiler/target/aarch64-linux-android/release/libmorph0_compiler.so" "$so.part"
  mv "$so.part" "$so"
fi
ln -sfn "$key" "$CACHE/compiler/current"

# Keep only what's current, so the cache (and CI's copy of it) doesn't grow with every change.
prune() { # prune DIR KEEP: removes DIR's entries except KEEP and the `current` link
  local e
  for e in "$1"/*; do
    case "$(basename "$e")" in "$2" | current) ;; *) rm -rf "$e" ;; esac
  done
}
prune "$CACHE/compiler" "$key"
prune "$CACHE/nsh-src" "$(basename "$src")"

echo "$CACHE/compiler/current/jniLibs"
