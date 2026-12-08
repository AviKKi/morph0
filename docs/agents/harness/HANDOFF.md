# Handoff: agent harness expansion (Python, commands, attachments)

This handoff is for the agent that picks up implementing `docs/agents/harness/spec.md` (a copy of `Morph0_Harness_Expansion_Spec.md`). Read `AGENTS.md` first. The spec has four batches:

- **A:** CPython WASI execution.
- **B:** the Toybox `run_command` broker.
- **C:** attachments, context projection and artifacts.
- **D:** instructions, ADRs, verify scripts and a size report.

## How the work is run

The user wants the main session kept small. Each task uses **three sub-agents in turn: plan → implement → verify**.

- The plan agent researches and spikes. It writes `.cache/plans/plan-<task>.md`, which is gitignored, so copy finished plans into this folder.
- The implement agent writes the code and the tests, then runs the checks. It does not commit.
- The verify agent reviews the diff against the plan and the spec, re-runs the checks, runs the device check, fixes real bugs and commits.

Don't run the implement agents for two tasks in parallel. They edit the same files: `agent-tools/src/tools.ts`, `instructions.ts`, `host-calls.json`, `MainActivity.kt`, `services.ts` and `nsh.json`.

**Device.** The user's phone `ZN4227H5VV` hasn't been connected, so every device check so far ran on `emulator-5554` (arm64, API 36). Use the phone when `adb devices` lists it.

**Checks.**
- `pnpm -r typecheck`
- `pnpm -r test`
- `cd android && ./gradlew :app:testDebugUnitTest :runtime:testDebugUnitTest :app:assembleDebug`
- `cd native/execution && cargo test --locked`

## Done

| Task | Commit | What |
|---|---|---|
| C1 attachment import | `de442e0` | SAF picker (`attachments.*` Host calls) and a streaming copy into per-Conversation storage with sha256. Limits are 25 MiB per file and 100 MiB per Conversation. Imports also check MIME type, read image size and PDF page count, and record `AttachmentRef` (`packages/contracts/src/attachments.ts`) plus `UserInput.attachmentIds`. A message can be attachments only, the sent message shows its chips, old logs are read unchanged, and deleting a Conversation deletes its files. The model sees only a one-line `attachmentNote` (turn-runner); C2 replaces it. |
| A1 Python runtime | `9a9d98f` | `native/execution` (Wasmtime `=48.0.11` + CPython 3.14.9 WASI, precompiled `python.cwasm`, stdlib as a `.pyc` zip). The run's mounts are `/workspace` (rw, cwd), `/inputs` (ro), `/outputs`, `/tmp` and `/python` (ro). Limits: 128 MiB of memory, an epoch timeout, cancel, 16 KiB of output and a write quota. `NativeExecution.kt` and `PythonAssets.kt` are in `android/runtime`. Scripts: `scripts/fetch-python-wasi.sh` and `scripts/build-execution.sh` (`--test`, `--device`). 45 cargo tests plus a JNI smoke under androidTest. On the emulator a warm run takes about 35 ms. The APK grows by about 14.6 MB. |
| A2 `execute_python` | `3165544` | `ExecutionWorkspace.kt` and `ExecutionCalls.kt` (Host call `execution.runPython`), `host/execution.ts`, and `packages/contracts/src/execution.ts`. The run gets a staged copy of the Draft, which is committed atomically in Kotlin and refused if the "Draft fingerprint" changed. Nothing is committed when a run fails. `/outputs` is published. Stop is passed to native cancel. Tool, card and instructions are in agent-tools. `scripts/e2e-python.sh` is a five-turn scripted device check and passes. |
| B `run_command` | `8123194`, `b351ad9` | One `run_command` tool (flat schema, `command` enum) over `execution.runCommand`. Kotlin: `WorkspaceScope`, `ScopedPaths` (logical paths only, NOFOLLOW walk, open-then-fstat, symlinks/FIFOs/hard links refused outside `/inputs`), `ArgvBuilder` (fixed `/system/bin/toybox`, per-applet flag allowlist, patterns behind `-e`, `--` before operands, never `sort -o` or `--color`), `ProcessRunner` (env `LC_ALL=C.UTF-8` only, cwd `/`, file on stdin only, concurrent drains, 25 MiB stdin / 1 MiB stdout caps, deadline 10 s default, 30 s max, destroy then destroyForcibly), `BrokerCommands` (ls/stat/find/cat/diff and fallbacks), `ToyboxProbe` (golden cases per adapter, run from the app, cached in `no_backup/execution/toybox-capabilities.json` keyed on the build fingerprint). grep exit 1 is "no matches". Deviations from the plan: commands take shared claims (refused while Python runs in that scope and the other way round); the probe doesn't list applets, an adapter is off when its golden cases fail. Verify fixed: hard-linked `/inputs` originals (a Python run's scratch, or one a crash left) were refused; ANSI codes are now stripped; exit polling backs off from 1 ms. `scripts/e2e-command.sh` passes on emulator-5554: probe ran as `u:r:untrusted_app`, outputs match the Mac's, escapes refused, Stop kills the Toybox child within 13 ms of `execution.cancel`. Small commands take 6–10 ms (first call with probe 80 ms); a warm Python run takes 21–25 ms (prepare 150 ms cold). Not yet run on ZN4227H5VV. No ADR yet (task D). |
| C2 context projection, vision, inspect tools | `5da82e9` | Pure router and projection in `packages/turn-runner/src/context/` (budgets per §6.2: 4 inline images, 1536 px, 1 MiB, 2,000/500 text tokens, CSV header + 5 rows, 2 PDF pages per call; 8 MiB request cap via Pi `onPayload`). `host/context.ts` projects each turn (send, retry, regenerate): a manifest of every attachment, fenced `untrusted="true"` text/CSV samples, images inline only in the current turn (resent once per tool-loop request, references afterwards). Tool-result images go to the model via `transformContext` (most recent 4) and are replaced by reference text before the log (`persistableMessage`); ids and order unchanged. `context_limit` error when history alone overflows. Kotlin `AttachmentInspector.kt` + `AndroidAttachmentRenderer` on a dedicated `attachmentRender` thread: bounds checked (100 MP / 16384 px) before decode, power-of-2 sampling, EXIF orientation applied, JPEG re-encode (no EXIF/GPS), PdfRenderer ≤1536 px per page, encrypted → `encrypted`, corrupt → `malformed`, `pdf_text` → `unavailable`; logs ids, kinds, ms and bytes only. Probe sizes are now EXIF-oriented. **Vision is off** (`CODEX_IMAGE_SUPPORT` unverified in `src/models.ts`): the model is told truthfully it can't view images. **The live vision smoke (`packages/turn-runner/live/run.sh --vision`) is pending the user's opt-in**; record its `LIVE_RESULT` in `models.ts` and the ADR. Verify fixed: `CsvPreview` over-counted bytes, so a small CSV lost rows. `scripts/e2e-attachments.sh` (scripted Agent with debug-only `vision`/`record` script options) passes on emulator-5554: photo 4032×3024 EXIF 6 → 1152×1536 upright, no EXIF; crop 800×1000 correct; PDF pages 1085×1536; locked/broken PDFs give clean errors; inline photo once per request (9/9), none next turn; no base64 in the log; originals unchanged; no ANR. Preview latency: image 17–46 ms, crop 7 ms, 2 PDF pages 114 ms, text/CSV ≤1 ms. No ADR yet (task D). |

## Not started

- **C3: artifacts.** `/outputs` publishing already exists from A2. Still to do: an artifact card in chat, preview, export or share through `ACTION_CREATE_DOCUMENT` or FileProvider, and `list_artifacts`.
- **D:** consolidate the instructions. Add ADRs for the WASI runtime, the command broker trust model and attachment routing. Add the `verify:*` scripts (spec §8.3) and the size and performance report. Add licence notices for CPython and Wasmtime (`third_party/python-wasi/`). Add debug-only fixture deep links (§8.2) if they are still wanted.

## Known gaps and risks

- The CPython guest has no zlib, sqlite3 or threads.
- Orphaned attachment files are possible if the app crashes between the move and the log write; they count toward the quota until the Conversation is deleted.
- `cargo fmt --check` reports differences in `native/execution` `src/bin/morph0-execution-tool.rs`. CI doesn't run fmt.
- Nothing has been tested on a real phone yet.
