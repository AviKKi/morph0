# CPython 3.14.9 (WASI), pinned

The `execute_python` engine (`native/execution`, Morph0_Harness_Expansion_Spec.md §4) runs the prebuilt CPython WASI Preview 1 release from [brettcannon/cpython-wasi-build](https://github.com/brettcannon/cpython-wasi-build), built with wasi-sdk 24. `VERSION` holds the version, the release URL and the zip's sha256; the scripts read it.

Nothing large is committed. The scripts download and build into `.cache/` (gitignored):

| What | Script | Cached at |
|---|---|---|
| `python-3.14.9-wasi_sdk-24.zip`, checksum-checked and unpacked | `scripts/fetch-python-wasi.sh` | `.cache/python-wasi/3.14.9/dist/` |
| `python.wasm` without `.debug*` sections (7,887,831 B, sha256 `18f37bfd…0dca`) | `scripts/build-execution.sh` | `.cache/execution/<key>/host/` |
| `lib/python314.zip`: stored, unchecked-hash `.pyc`, built by the guest (10,471,128 B, sha256 `d9fa16a4…4d40`) | `scripts/build-execution.sh` | `.cache/execution/<key>/assets/python/stdlib/` |
| `python.cwasm` for aarch64-linux-android, Wasmtime 48.0.11 (21,382,104 B, sha256 `640922a9…aa7c`) | `scripts/build-execution.sh` | `.cache/execution/<key>/assets/python/` |
| `libmorph0_execution.so` (arm64, runtime-only Wasmtime) | `scripts/build-execution.sh` | `.cache/execution/<key>/jniLibs/arm64-v8a/` |

All three guest outputs are reproducible: the hashes above were the same on every build.

## What the guest can do

Imports that work include json, csv, re, pathlib, math, statistics, collections, datetime, hashlib, decimal, zipfile (stored entries only), tarfile (uncompressed only), random, uuid, tomllib, xml.etree, email, pickle, asyncio and unittest.

Missing from this build: `zlib` (so gzip and deflate), `sqlite3`, `bz2`, `lzma`, `ssl`, `ctypes`, `multiprocessing`, socket name lookup, and threads (`Thread.start()` raises). Getting zlib or sqlite3 needs a custom CPython WASI build; the 3.15 and 3.16 builds from the same repo lack them too.

## Licences

The APK ships `assets/python/LICENSE-cpython.txt` (PSF-2.0, from the release) and `assets/python/NOTICE-execution.txt`, which `scripts/licenses-execution.py` generates at build time: the notices of the C code linked into the guest (`notices/*.txt`, committed) and of the 110 crates in `libmorph0_execution.so` (`notices/crates.tsv`), with their licence texts. The full manifest, per-licence counts and the compatibility matrix are in [docs/agents/harness/dependencies.md](../../docs/agents/harness/dependencies.md).

Changing `VERSION` changes the cache key, so the next build re-fetches and rebuilds. Upgrades are deliberate PRs.
