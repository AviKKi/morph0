# Harness report: size, performance, verification and limitations

The final report for the agent harness expansion (`spec.md`, batches A–D). The parts between `<!-- generated:… -->` markers are rewritten by `scripts/harness-report.py report` from `.cache/verify/` (what `pnpm verify:*` and `scripts/bench-harness.sh` write); everything else is written by hand. Each number says which build and device it came from. Emulator numbers are a regression signal, not a claim about real phones (spec §9).

## Environment

<!-- generated:env -->
- Commit: 4664c99+dirty (`+dirty`: uncommitted changes in the tree)
- Device for the Android numbers: emulator-5554 (sdk_gphone64_arm64, API 36, arm64-v8a, emulator)
- APK measured: `android/app/build/outputs/apk/release/app-release.apk` (release, arm64-v8a)
<!-- /generated:env -->

## Verification

The entry points are in the root `package.json` (`scripts/verify.sh`):

| Command | What it runs | Needs |
|---|---|---|
| `pnpm verify:fast` | `pnpm -r typecheck`, `pnpm -r test` (headless NSH tests, scripted SSE turns) | node, pnpm |
| `pnpm verify:runtime` | cargo tests of both crates (the real CPython WASI guest, sandbox and compatibility matrix), the licence check, Gradle JVM tests (`:app`, `:runtime`, `:contracts`) | Rust, NDK, JDK 17 |
| `pnpm verify:android` | `scripts/verify-android.sh`: one debug build, `e2e-python`, `e2e-command`, `e2e-attachments`, `e2e-artifacts`, then `bench-harness.sh` | one adb device, Pillow |
| `pnpm verify:size` | release build, `scripts/apk-size.py` against `size-baseline.json`, `scripts/check-release.sh` | build-tools |
| `pnpm verify:provider` | the live Codex smokes, text and vision; refuses unless `MORPH0_LIVE=1` | device, the Pi CLI's ChatGPT login |
| `pnpm verify:harness` | fast → runtime → android → size, stopping at the first failure; provider only with `MORPH0_LIVE=1` | all of the above |

CI (`.github/workflows/ci.yml`) runs `verify:fast`, the cargo tests, the licence check, the JVM tests, the release build and the size and release checks, and publishes the size table in the job summary. `verify:android`, `verify:provider` and so `verify:harness` stay local: the APK is arm64-only and GitHub's Linux runners can't emulate arm64 reliably. A `workflow_dispatch` job on a self-hosted device runner can come later.

<!-- generated:tests -->
| Tier | Result | Duration | Finished (UTC) |
|---|---|---:|---|
| verify:fast | pass | 32 s | 2026-12-08T22:47:50Z |
| verify:runtime | pass | 6 s | 2026-12-08T22:47:57Z |
| verify:android | pass | 362 s | 2026-12-08T22:53:59Z |
| verify:size | pass | 1 s | 2026-12-08T22:54:00Z |
| verify:provider | not run here (needs MORPH0_LIVE=1) | | |

Device steps (`verify:android`):

| Step | Result | Duration |
|---|---|---:|
| e2e-python | pass | 71 s |
| e2e-command | pass | 41 s |
| e2e-attachments | pass | 52 s |
| e2e-artifacts | pass | 125 s |
| bench-harness | pass | 72 s |
<!-- /generated:tests -->

## APK size

<!-- generated:size -->
Release vs release: `android/app/build/outputs/apk/release/app-release.apk` against `de442e0` (the last commit before A1), arm64-v8a, ZIP entry sizes.

| Group | Compressed MiB | Raw MiB | Stored as | Δ compressed MiB |
|---|---:|---:|---|---:|
| nsh | 50.46 | 50.46 | stored | +0.00 |
| compiler | 21.33 | 21.33 | stored | +0.00 |
| execution | 2.33 | 2.33 | stored | +2.33 |
| python_guest | 6.49 | 20.39 | deflated | +6.49 |
| python_stdlib | 3.85 | 9.99 | deflated | +3.85 |
| python_other | 0.04 | 0.33 | deflated | +0.04 |
| host | 0.97 | 3.27 | deflated | +0.07 |
| other_assets | 0.79 | 1.66 | deflated | +0.00 |
| dex | 1.10 | 3.14 | deflated | +0.11 |
| res | 0.01 | 0.01 | deflated/stored | +0.00 |
| other | 0.01 | 0.05 | deflated | +0.00 |
| **total** | **87.39** | 112.97 | | **+12.89** |

- APK file: 87.42 MiB, +12.90 MiB against the baseline's 74.52 MiB.
- Budget (spec §9, incremental compressed): 12.89 MiB against warn 15 / fail 25 MiB: **ok**.
- 16 KB pages: every LOAD segment of 3 `.so` aligned ≥ 16384: yes; `zipalign -c -P 16 4`: pass.
- Play download size: not measured (sideloaded APK, no Play estimate; `apkanalyzer` isn't installed).
<!-- /generated:size -->

The Python runtime is `libmorph0_execution.so`, `python.cwasm`, the stdlib and the notices. HANDOFF's earlier "about 14.6 MB" was the debug APK against an older debug build; release against release is the figure above. The rest of the growth is the Host bundle and Kotlin for attachments, commands and artifacts. Toybox, PdfRenderer and the document picker come from Android and add nothing.

The release APK is signed with the debug key, because Morph0 is a sideloaded personal app. It is not debuggable, and `scripts/check-release.sh` checks it has no debug entry points: no `<data android:scheme>`, no activity but `MainActivity`, no exported provider or service, nothing in `assets/host/` but the bundle, and no fixture or test assets. It fails on `app-debug.apk`, which shows the checks bite. It warns that `bundle.js` still contains the scripted Agent: one bundle serves both build types, so that code is in release but can't be reached (below).

## Installed footprint

<!-- generated:footprint -->
On emulator-5554 (sdk_gphone64_arm64, API 36, arm64-v8a, emulator), after the benchmark:

- Extracted guest (`no_backup/python/<key>`: `python.cwasm`, the stdlib zip, the licence, uncompressed): 30.5 MiB. It is stored twice: compressed in the APK, uncompressed here.
- `no_backup/execution` (the Toybox probe's cache): 16 kB.
<!-- /generated:footprint -->

## Latency

<!-- generated:latency -->
`scripts/bench-harness.sh` on emulator-5554 (sdk_gphone64_arm64, API 36, arm64-v8a, emulator): a regression signal, not a device claim (spec §9).

| Metric | n | p50 ms | p95 ms | max ms | Target |
|---|---:|---:|---:|---:|---|
| Command, warm (all adapters) | 25 | 8.0 | 14 | 14 | p95 < 250 ms |
| Python run, warm (guest already prepared) | 25 | 24 | 34 | 36 | p95 < 1 s |
| Python run, cold (new process) | 3 | 34 | 36 | 36 | < 3 s |
| Python prepare, cold (new process) | 3 | 18 | 19 | 19 | reported separately |
| Command, cold (new process) | 3 | 10 | 13 | 13 |  |
| Python prepare after pm clear (extract) | 1 | 154 | 154 | 154 | reported separately |
| Python run after pm clear | 1 | 24 | 24 | 24 | < 3 s |
| First command after pm clear (probe) | 1 | 92 | 92 | 92 |  |

From the e2e scripts' own logs (each a single run of its flows):

| Metric | n | p50 ms | max ms |
|---|---:|---:|---:|
| artifact export 660 bytes | 1 | 3.0 | 3.0 |
| artifact preview csv | 4 | 0.0 | 4.0 |
| artifact preview image | 2 | 7.0 | 8.0 |
<!-- /generated:latency -->

Earlier single runs, recorded in HANDOFF on emulator-5554 (arm64, API 36): Stop to Toybox child killed in 13 ms; image preview 17–46 ms, crop 7 ms, two PDF pages 114 ms, text and CSV ≤ 1 ms; artifact preview 0–10 ms and export 8–18 ms. The spec's targets (command p95 < 250 ms; Python cold < 3 s, warm p95 < 1 s) are met on the emulator with room to spare. None of this has been measured on a real phone.

## Memory

<!-- generated:rss -->
After the warm turn on emulator-5554 (sdk_gphone64_arm64, API 36, arm64-v8a, emulator): peak (VmHWM) 248 MiB, current (VmRSS) 248 MiB, for the whole app process (NSH, the Host, Wasmtime and the guest).
<!-- /generated:rss -->

## Toybox on the test device

<!-- generated:toybox -->
Probe cache from emulator-5554 (sdk_gphone64_arm64, API 36, arm64-v8a, emulator): Toybox `toybox 0.8.12-android`, key `google/sdk_gphone64_arm64/emu64a:16/BE4B.251210.005/14574095:user/release-keys|594768|1230768000000|probe1`, 10 applets listed.

| Adapter | Probe |
|---|---|
| base64 | on |
| cut | on |
| grep | on |
| head | on |
| sha256sum | on |
| sort | on |
| tail | on |
| tr | on |
| uniq | on |
| wc | on |
<!-- /generated:toybox -->

## Unsupported packages and applets

See `dependencies.md` for the full matrices.

- **Python:** no zlib (so no gzip, and zipfile and tarfile without compression), sqlite3, bz2, lzma, ssl, ctypes, multiprocessing or subprocess; threads can't start; no network or name lookup; no third-party packages (no numpy, pandas or Pillow).
- **Commands:** no pipes, shell, sed, awk, xargs, writes or path operands. Regex grep, sort, uniq, cut and tr need their Toybox adapter; if the probe turns one off, the command answers `unsupported`.

## Provider status

The live smokes have not run in this batch. Vision stays off (`CODEX_IMAGE_SUPPORT` in `packages/turn-runner/src/models.ts`) and the model is told it can't view images. To verify it: `MORPH0_LIVE=1 ANDROID_SERIAL=… pnpm verify:provider`, then record the `LIVE_RESULT` line in `models.ts` and ADR-0004.

## Release gating of debug tooling

The scripted Agent (`host/scripted-agent.ts`: fake sign-in, scripted Codex, the `vision` and `record` options) is debug-only, gated twice:

- Kotlin builds `HostFileStore` with `allowTest = BuildConfig.DEBUG`, so a release build reads nothing under `test/` and refuses to write, copy or move there.
- `host.ping` now answers `debug` (`BuildConfig.DEBUG`), and the Host passes it to `scriptedAgent`, which returns null without reading anything when it is false.

Tests: `FileCallsTest` (a release store can't read or write `test/codex-script.json`) and `host/Agent.test.tsx` (with `debug: false` the Host starts on sign-in even with a script present, and `scriptedAgent` reads no file). The UI preview fixtures (`morph0-debug://…`) were already behind `BuildConfig.DEBUG`; the constant-false branch is compiled out, so release dex holds none of their strings.

## Deviations from the spec

- **No §8.2 fixture registry or `morph0-test://` deep links.** The e2e scripts already seed state through the production storage, use scripted SSE and the real runtime, and assert from files and logcat; a registry would duplicate that seeding and add release surface for no new coverage. How the six fixtures are covered: execution-python by `e2e-python` turns 1–2; execution-command by `e2e-command` turn 2; attachments-compose by the `attachments-fixture` deep link and C1's picker check; attachments-result by `e2e-attachments` and `e2e-artifacts`; history-reopen by `e2e-artifacts` step 5 and the second turn of `e2e-attachments`; execution-timeout by `e2e-python` turns 3–4. Revisit if the four scripts take over about 15 minutes, their waits get flaky, or instrumentation assertions become necessary.
- **Pulley isn't used** (ADR-0002): the precompiled native `.cwasm` met the targets with no code generation on the phone.
- **The scripted Agent stays in the release bundle**, unreachable, instead of a second bundle per build type.
- **`NOTICE-execution.txt` isn't in the guest's `manifest.json`**, so the app doesn't extract it to storage; it's only needed in the APK.
- **The crate count is 110, not the 176 plan-D quoted**: 176 included the build machine's Cranelift (dev-dependency features), proc-macros and their dependencies. The notices cover what the `.so` links.
- **No Play download estimate and no x86_64 build**: the APK is arm64-only and sideloaded.

## Known limitations

- Nothing has been measured or run on a real phone; `ZN4227H5VV` hasn't been connected.
- Vision is unverified against the live endpoint and off.
- `run_command` runs Toybox in the app's own domain; `isolatedProcess` is deferred until an applet needs a path operand (ADR-0003).
- Where SELinux denies hard links (the emulator), artifact snapshots are copies, so real disk use can reach about twice what the quota counts (ADR-0005).
- An app crash between an attachment's move and its log write can leave an orphaned file that counts toward the quota until the Conversation is deleted.
- The guest is stored twice: compressed in the APK and extracted uncompressed into app storage.
- There is no in-app licences screen; the notices are APK assets.
- `cargo fmt --check` reports differences across `native/execution` (the crate is formatted to a wider line than rustfmt's default and has no `rustfmt.toml`), so CI doesn't run fmt.
