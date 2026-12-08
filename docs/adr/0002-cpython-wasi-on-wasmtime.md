# The Agent's Python is CPython for WASI on a pinned Wasmtime, precompiled off the phone

`execute_python` runs the prebuilt CPython 3.14 WASI Preview 1 guest on Wasmtime 48.x (an LTS line, pinned exactly), because we wanted real CPython semantics in a sandbox that doesn't rely on Android's process isolation: the app's UID can read everything the app owns, and the guest can't. The guest is precompiled with Cranelift on the build machine into `python.cwasm`; the `.so` on the phone is runtime-only, with no compiler or JIT. Each run gets a fresh instance from a cached engine and module, sees only the logical mounts (`/workspace`, `/inputs`, `/outputs`, `/tmp`, `/python`), and is bounded by memory, an epoch timeout, cancel, an output cap and a write quota. With `app`, a run edits a staged copy of the Draft, which Kotlin commits only if the run exits 0, the Draft still validates, and the Draft's fingerprint (its exact content when staging started) hasn't changed.

## Considered Options

- **Chaquopy or native CPython**: no sandbox; a script runs as the app and can reach its data and network.
- **Pyodide**: needs a JS/Emscripten host, and its wheels don't load on WASI.
- **Pulley, Wasmtime's interpreter** (the spec's suggested start): dropped, because a precompiled native `.cwasm` met the latency targets without any code generation on the phone.

## Consequences

- The guest has no zlib (so no gzip or deflate), sqlite3 or threads, and no third-party packages; adding them needs a custom CPython WASI build.
- `python.cwasm` only loads into the exact engine configuration and target it was compiled for, so both are part of its cache key.
- The release APK grows by about 12.7 MiB compressed for the runtime, guest and stdlib (`docs/agents/harness/report.md`), and the guest is extracted uncompressed into app storage as well.
