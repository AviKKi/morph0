#!/usr/bin/env bash
# Fetches the pinned CPython WASI release (third_party/python-wasi/VERSION) into .cache/, once,
# and checks it against the pinned sha256. Prints the unpacked directory, which holds
# python.wasm, LICENSE and lib/python3.14/. scripts/build-execution.sh turns it into device assets
# (Morph0_Harness_Expansion_Spec.md §4.1; plan A1 §2).
set -euo pipefail
source "$(dirname "$0")/lib.sh"

read -r PY_VERSION PY_URL PY_SHA256 < "$ROOT/third_party/python-wasi/VERSION"
base="$CACHE/python-wasi/$PY_VERSION"
dist="$base/dist"
if [ ! -f "$dist/python.wasm" ]; then
  zip="$base/python.zip"
  if [ ! -f "$zip" ]; then
    echo "→ downloading CPython $PY_VERSION WASI (~14 MB)" >&2
    download "$PY_URL" "$zip"
  fi
  got="$(sha256 < "$zip")"
  [ "$got" = "$PY_SHA256" ] || { rm -f "$zip"; die "CPython WASI zip checksum mismatch (got $got, pinned $PY_SHA256)"; }
  rm -rf "$dist.part"
  unzip -q "$zip" -d "$dist.part"
  [ -f "$dist.part/python.wasm" ] || die "CPython WASI zip has no python.wasm"
  rm -rf "$dist"
  mv "$dist.part" "$dist"
fi
echo "$dist"
