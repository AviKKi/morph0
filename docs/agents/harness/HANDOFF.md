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

## In progress: B `run_command` (committed as WIP)

The plan is `plan-B.md` and the commit is "WIP: run_command broker". The implement agent was cancelled partway. **Done so far:**

- Contracts: `src/command.ts`, the flat tool schema in `src/tools.ts`, `execution.runCommand` in `host-calls.json` with examples, and tests.
- The TS wrapper `host/execution.ts` `runCommand`, and the agent-tools tool, card and instructions, with tests.
- Kotlin: `WorkspaceScope.kt` (scope resolution pulled out of `ExecutionWorkspace`), `ScopedPaths.kt`, `CommandAdapters.kt` and `ProcessExecutor.kt`.
- `pnpm -r typecheck` and `pnpm -r test` pass, and Kotlin compiles.

**Missing, in plan order (§3, §4, §6):**

1. Kotlin: the Toybox runner and capability probe (cached per OS build, with broker fallbacks). Register `execution.runCommand` (in `ExecutionCalls` or a new `CommandCalls`) and wire it in `MainActivity`. **Until then the model is offered `run_command` and every call fails on the device.**
2. The Kotlin JVM tests from plan §4.1, using a fake process executor, and the adversarial fixtures from §5 in `android/app/src/test/resources/command-fixtures/`.
3. Device check: `scripts/e2e-command.sh` (§6).
4. Then run the verify agent.

Decisions already made for B:
- A flat object schema with a `command` enum, because a top-level `oneOf` is rejected. Validate in both TS and Kotlin.
- `base64` only encodes.
- Reject regular files with nlink > 1.

Probe findings (plan §0.1): toybox 0.8.12, and `ProcessBuilder` exec works from the app and from an isolatedProcess. Watch for these quirks:
- `--color=never` still prints colours.
- `sort -o` writes files, so never pass it.
- `base64 -d` returns exit 0 on bad input.
- `grep` exits with 1 when nothing matches.

## Not started

- **C2: context projection, vision, `list_attachments` and `inspect_attachment`.** The plan is `plan-C2.md` (written before A2 was committed, so rebase its file references onto it). Key facts:
  - Vendored Pi already serialises `{type:"image"}` as `input_image`, both in user messages and inside `function_call_output`.
  - `turn-runner.ts:145` persists tool results verbatim, so strip images before they reach the log.
  - Put a pure `buildModelMessages` where `chat-state.ts` `historyOf` is now.
  - Ship vision **off** until an opt-in live Codex smoke passes.
  - Previews can't be cached next to the originals, because `AttachmentStore.recover()` deletes extra files.
- **C3: artifacts.** `/outputs` publishing already exists from A2. Still to do: an artifact card in chat, preview, export or share through `ACTION_CREATE_DOCUMENT` or FileProvider, and `list_artifacts`.
- **D:** consolidate the instructions. Add ADRs for the WASI runtime, the command broker trust model and attachment routing. Add the `verify:*` scripts (spec §8.3) and the size and performance report. Add licence notices for CPython and Wasmtime (`third_party/python-wasi/`). Add debug-only fixture deep links (§8.2) if they are still wanted.

## Known gaps and risks

- The CPython guest has no zlib, sqlite3 or threads.
- An imported image's dimensions ignore EXIF rotation; the C2 plan fixes this.
- Orphaned attachment files are possible if the app crashes between the move and the log write; they count toward the quota until the Conversation is deleted.
- `cargo fmt --check` reports differences in `native/execution` `src/bin/morph0-execution-tool.rs`. CI doesn't run fmt.
- Nothing has been tested on a real phone yet.
