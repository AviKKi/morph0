#!/usr/bin/env bash
# Builds the Python execution runtime (native/execution; Morph0_Harness_Expansion_Spec.md §4,
# plan A1 §5) for arm64 Android: libmorph0_execution.so (runtime-only Wasmtime, no compiler) and
# the guest assets it loads (python.cwasm precompiled on this machine, the stdlib zip, the CPython
# licence, manifest.json) plus NOTICE-execution.txt, the third-party notices for both
# (scripts/licenses-execution.py). Cached: re-running with nothing changed is a no-op. Prints the output
# directory; android/runtime/build.gradle.kts packages its jniLibs/ and assets/.
#
#   scripts/build-execution.sh            build (or reuse) the .so and assets
#   scripts/build-execution.sh --test     also run the crate's tests on this machine
#   scripts/build-execution.sh --device   also run the engine suites on a connected arm64 device (adb)
#
# Needs: Rust (edition 2024) with target aarch64-linux-android, Android NDK r28+
# (found under $ANDROID_HOME/ndk, or set ANDROID_NDK_HOME), curl, unzip, python3.
set -euo pipefail
source "$(dirname "$0")/lib.sh"

RUN_TESTS=0 RUN_DEVICE=0
for arg in "$@"; do
  case "$arg" in
    --test) RUN_TESTS=1 ;;
    --device) RUN_DEVICE=1 ;;
    *) die "unknown argument: $arg" ;;
  esac
done

crate="$ROOT/native/execution"
target=aarch64-linux-android

# 1. The pinned CPython WASI release, checksum-verified.
dist=$("$ROOT/scripts/fetch-python-wasi.sh")
read -r PY_VERSION _ _ < "$ROOT/third_party/python-wasi/VERSION"

# 2. The NDK (lib.sh's find_ndk): stable r28+, for 16 KB pages.
find_ndk

# 3. Everything below is keyed by what goes into it, toolchains and this script included.
key=$( (cat "$ROOT/third_party/python-wasi/VERSION" "$crate/Cargo.toml" "$crate/Cargo.lock" "$0" "$ROOT/scripts/licenses-execution.py"; \
  find "$crate/src" "$ROOT/third_party/python-wasi/notices" -type f | LC_ALL=C sort | xargs cat; \
  rustc --version; echo "ndk $NDK_REV") | sha256 | cut -c1-16)
out="$CACHE/execution/$key"
host="$out/host"
assets="$out/assets/python"
so="$out/jniLibs/arm64-v8a/libmorph0_execution.so"

# 4. Guest assets, made by the crate's build-host tool: strip DWARF, build the stdlib zip inside the
#    guest, precompile for the device with the same engine_config() the .so uses.
if [ ! -f "$assets/manifest.json" ]; then
  echo "→ building Python guest assets (CPython $PY_VERSION)" >&2
  (cd "$crate" && cargo build --profile tool --locked --features compile --bin morph0-execution-tool)
  tool="$crate/target/tool/morph0-execution-tool"
  rm -rf "$host" "$out/assets.part"
  part="$out/assets.part/python"
  mkdir -p "$host" "$part"
  "$tool" strip-debug "$dist/python.wasm" "$host/python.wasm"
  "$tool" build-stdlib --guest "$host/python.wasm" --home "$dist" --out "$part/stdlib/lib/python314.zip"
  "$tool" precompile "$host/python.wasm" "$part/python.cwasm" --target "$target"
  cp "$dist/LICENSE" "$part/LICENSE-cpython.txt"
  # Not in manifest.json: shipped for the notices, never extracted by PythonAssets.
  python3 "$ROOT/scripts/licenses-execution.py" --out "$part/NOTICE-execution.txt"

  # manifest.json: what PythonAssets (android/runtime) extracts and checks. `key` names the
  # extraction directory: the sha256 of the sorted file hashes, so new content means a new dir.
  files="python.cwasm stdlib/lib/python314.zip LICENSE-cpython.txt"
  entries="" sums=""
  for f in $files; do
    h=$(sha256 < "$part/$f")
    n=$(wc -c < "$part/$f" | tr -d ' ')
    entries="$entries${entries:+,}\"$f\":{\"sha256\":\"$h\",\"size\":$n}"
    sums="$sums$h $f"$'\n'
  done
  content_key=$(printf '%s' "$sums" | LC_ALL=C sort | sha256 | cut -c1-16)
  printf '{"python":"%s","wasmtime":"48.0.11","target":"%s","key":"%s","files":{%s}}\n' \
    "$PY_VERSION" "$target" "$content_key" "$entries" > "$part/manifest.json"
  rm -rf "$out/assets"
  mv "$out/assets.part" "$out/assets"
fi

if [ "$RUN_TESTS" = 1 ]; then
  (cd "$crate" && MORPH0_PY_GUEST="$host/python.wasm" MORPH0_PY_HOME="$assets/stdlib" MORPH0_PY_SRC="$dist" \
    cargo test --locked)
fi

# 5. The runtime-only .so (no features: no Cranelift on the device).
if [ ! -f "$so" ]; then
  echo "→ building libmorph0_execution.so (NDK $NDK_REV)" >&2
  rustup target add "$target" >/dev/null 2>&1 || true
  (
    cd "$crate"
    export CC_aarch64_linux_android="$NDK_BIN/aarch64-linux-android26-clang"
    export CXX_aarch64_linux_android="$NDK_BIN/aarch64-linux-android26-clang++"
    export AR_aarch64_linux_android="$NDK_BIN/llvm-ar"
    export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$NDK_BIN/aarch64-linux-android26-clang"
    cargo build --release --locked --lib --target "$target"
  )
  built="$crate/target/$target/release/libmorph0_execution.so"
  # 16 KB page compatibility (spec §9): every LOAD segment aligned to 0x4000 or more.
  for align in $("$NDK_BIN/llvm-readelf" -lW "$built" | awk '$1 == "LOAD" { print $NF }'); do
    [ $((align)) -ge 16384 ] || die "libmorph0_execution.so has a LOAD segment aligned to $align, below 16 KB"
  done
  mkdir -p "$(dirname "$so")"
  cp "$built" "$so.part"
  mv "$so.part" "$so"
fi

# 6. Optional: the engine suites on a connected arm64 device or emulator, through adb shell.
if [ "$RUN_DEVICE" = 1 ]; then
  command -v adb >/dev/null || die "--device needs adb"
  remote=/data/local/tmp/morph0-execution
  echo "→ running the engine suites on $(adb get-serialno)" >&2
  bins=$(
    cd "$crate"
    export CC_aarch64_linux_android="$NDK_BIN/aarch64-linux-android26-clang"
    export AR_aarch64_linux_android="$NDK_BIN/llvm-ar"
    export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$NDK_BIN/aarch64-linux-android26-clang"
    cargo test --release --locked --target "$target" --no-run --message-format=json 2>/dev/null |
      sed -n 's/.*"executable":"\([^"]*\)".*/\1/p'
  )
  adb shell "rm -rf $remote && mkdir -p $remote/home $remote/tmp $remote/target"
  adb push -q "$host/python.wasm" "$remote/python.wasm"
  adb push -q "$assets/stdlib" "$remote/home"
  for b in $bins; do
    name=$(basename "$b")
    adb push -q "$b" "$remote/$name"
    adb shell "cd $remote && TMPDIR=$remote/tmp CARGO_TARGET_TMPDIR=$remote/target MORPH0_PY_GUEST=$remote/python.wasm \
      MORPH0_PY_HOME=$remote/home/stdlib ./$name --skip stdlib_zip" || die "$name failed on the device"
  done
fi

ln -sfn "$key" "$CACHE/execution/current"
prune "$CACHE/execution" "$key"
echo "$CACHE/execution/current"
