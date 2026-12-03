# Morph0

An Android app where a chat **Agent** builds and edits **Mini Apps** that live inside it. Vocabulary: [`GLOSSARY.md`](GLOSSARY.md). Decisions: [`docs/adr/`](docs/adr/). The v1 spec is [#19](https://github.com/AviKKi/morph0/issues/19).

A personal, sideloaded app: not on the Play Store.

## Layout

| Path | What |
|---|---|
| `host/` | The Host UI: NSH TSX, prebuilt into the APK at build time (`@morph0/host`) |
| `packages/*` | TS components (contracts, auth, turn-runner, …), one pnpm package each |
| `packages/contracts/` | Every seam between components: TS interfaces, `host.call` JSON schemas, the Bridge `.d.ts`, a fake and a contract test suite per interface. Built first; changes go through their own PR |
| `android/` | Gradle multi-module: `app` (android-shell), `runtime`, `bridge`, `tokenstore`, and `contracts` (the `host.call` schemas and validator for JVM tests) |
| `native/compiler/` | `libmorph0_compiler.so`: NSH's TSX compiler for Mini Apps, on device |
| `third_party/nsh/` | The NSH pin (v0.7.2, `0c29b5e`) and the patches Morph0 carries |
| `scripts/` | Fetch/build/test scripts; downloads and builds are cached in `.cache/` (gitignored) |

## Prerequisites

- Node 24 and pnpm 10 (`corepack enable`)
- JDK 17
- Android SDK with platform 36 and NDK r28+ (`ANDROID_HOME`, default `~/Library/Android/sdk`; or set `ANDROID_NDK_HOME`)
- Rust stable with `rustup target add aarch64-linux-android`
- For the emulator check: an arm64 AVD (`Pixel_8_API_36.1`)

The NSH CLI and runtime are downloaded by the scripts, pinned to `third_party/nsh/VERSION`. You don't install NSH yourself.

## Build

```sh
pnpm install
scripts/fetch-nsh-aar.sh          # NSH's Android runtime, once (~150 MB download)
scripts/build-compiler.sh         # the on-device compiler .so, once per change (~3 min cold)
cd android && ./gradlew assembleRelease
# → android/app/build/outputs/apk/release/app-release.apk (~70 MB, arm64)
```

Gradle prebuilds `host/` with the pinned NSH CLI into the APK's assets on every build.

## Test

```sh
pnpm typecheck                              # nsh check (TypeScript) on every TS package
pnpm test                                   # headless `nsh test` on every TS package
scripts/build-compiler.sh --test            # the compiler crate's tests on this machine
(cd android && ./gradlew testDebugUnitTest :contracts:test) # Kotlin JVM tests, no emulator (needs scripts/fetch-nsh-aar.sh once)
ANDROID_SERIAL=emulator-5554 scripts/e2e.sh # build, install and check on an emulator
ANDROID_SERIAL=emulator-5554 scripts/e2e-sms.sh # sms.read: injected SMS, consent, restricted-settings onboarding
ANDROID_SERIAL=emulator-5554 scripts/e2e-turns.sh # a turn finishes in the background; a killed one offers "Continue?" (scripted Codex, no login)
ANDROID_SERIAL=emulator-5554 scripts/e2e-controls.sh # Regenerate, edit-and-resend, the model sheet, thinking, the nearly-full banner (scripted Codex, no login)
ANDROID_SERIAL=emulator-5554 scripts/e2e-agent.sh # the Agent builds a Mini App from chat, with a scripted Codex (debug APK)
ANDROID_SERIAL=emulator-5554 scripts/e2e-edit.sh  # Edit with chat, the Draft strip, Keep, reset Draft data, Try Draft, Discard (debug APK)
ANDROID_SERIAL=emulator-5554 scripts/e2e-demo.sh  # the whole acceptance demo with a scripted Codex, plus the timings (debug APK)
ANDROID_SERIAL=emulator-5554 packages/turn-runner/live/run.sh # live Codex turns on the device (uses the Pi CLI's ChatGPT login, never refreshes it)
```

The turn runner bundles Pi (`pi-agent-core` + `pi-ai` 1.7.0, unpatched) into `packages/turn-runner/pi/pi.bundle.js`, committed so the Host build needs no Node step. `pnpm typecheck` fails when it is stale; `pnpm --filter @morph0/turn-runner bundle-pi` makes it again.

The Agent's tools (`packages/agent-tools`) serve NSH's docs at the pinned version from `packages/agent-tools/docs/vendored.json`, made from the pinned NSH source (`.cache/nsh-src`, fetched by `scripts/build-compiler.sh`) with the Bridge `.d.ts`; it is committed too. `pnpm typecheck` fails when it is stale (it skips the check without the NSH source); `pnpm --filter @morph0/agent-tools vendor-docs` makes it again.

`e2e-agent.sh` installs the debug APK, puts a scripted Agent's script into the Host's private files with `run-as` (`host/scripted-agent.ts`: a fake session, and scripted Codex replies instead of chatgpt.com), asks "Build me a budget tracker" from home and checks the tool cards, `run_draft`'s hidden run, the Mini App card, the launcher's Draft label and Keep, then a Draft that throws.

`e2e-demo.sh` is the acceptance demo (#36) end to end with the scripted Agent: the real sign-in screen with a scripted device code, "Build me a budget tracker", three entries that survive a restart, "Add a monthly chart by category" kept with the data intact, a broken edit fixed by the fix loop, and a Draft crash fixed through "Ask Agent to fix", with Stable checked unchanged in between. Its turns are `packages/agent-tools/test/fixtures/build-budget-tracker.json` and `acceptance-demo.json` (also run headless by `host/AcceptanceDemo.test.tsx` and through the real compiler by `native/compiler` tests). It resets the Host's data except a real ChatGPT sign-in (`files/auth`), never uninstalls, and ends with cold start, single-file compile and ten-file link+load times against the spec's targets (non-blocking).

CI (`.github/workflows/ci.yml`) runs everything except `e2e.sh` on every PR. Emulator integration runs locally. `e2e.sh` clears Morph0's data on the device, installs the launcher's ten-file demo Mini App (`host/ui/demo-app.ts`), opens, closes, reopens and deletes it, checks that its `localStorage` counter survives a force-stop and that a second install keeps data of its own, and prints the on-device build timings.

`e2e-sms.sh` reinstalls Morph0 without `-g`, injects SMS into the emulator (`adb emu sms send`), and walks the SMS demo (`host/ui/sms-demo.ts`) through consent, Android's SMS dialog and the inbox query; then Android refusing READ_SMS, and a real Android 15+ restricted-settings install (`pm install --package-source 3`, as a downloaded file), each showing the Host's onboarding and its way through App info.

## Contracts

Components depend only on `@morph0/contracts` (`packages/contracts`) and are built and tested alone against it:

- `@morph0/contracts`: the seam interfaces (`ProviderAuth`/`TokenStore`, `TurnRunner`, `AppStore`, `Builder`, `Runtime`, `ConversationStore`, `HostFiles`, the `AgentTool` set), their error types and limits, and `validateHostMessage`.
- `@morph0/contracts/fakes`: an in-memory fake per interface, `createFakeHost` (plays Kotlin's side of `host.call`, validating both ways), and `scriptedCodex`/`codexReplies` (replays Codex SSE: text, reasoning, streamed tool calls, aborts, 401, 429, silent stalls).
- `@morph0/contracts/contract`: a contract suite per interface. A real implementation's test file runs it (`appStoreContract("AppStore", () => world)`); `test/fakes.test.ts` runs every suite against the fakes, so fakes and real implementations keep the same promises.
- `schemas/host-calls.json`: every `host.call` message between the Host's JS, Mini App views and Kotlin, with shared valid/invalid examples. Kotlin tests validate against the same file through `android/contracts` (`HostCallSchemas.assertValid`).
- `bridge/morph0.d.ts`: the Bridge API Mini Apps see, type checked against a sample Mini App (`bridge/App.tsx`).

## Install

On an emulator or a phone with USB debugging, choosing the device by serial (`adb devices`):

```sh
adb -s emulator-5554 install -r -g android/app/build/outputs/apk/release/app-release.apk
```

`-g` grants the runtime permissions at install. It is also the easy route for SMS access: Android 15+ blocks `READ_SMS` for apps installed from Files or a browser until you turn on "Allow restricted settings" in App info, and `adb install` avoids that.

## Parallel sessions

Several agent sessions can build at once, each in its own worktree and each on its own emulator: AVDs `Pixel_8_API_36.1`, `Pixel_8_API_36.1_b` and `Pixel_8_API_36.1_c`. Start them with `emulator -avd <name>` and pass each session its serial as `ANDROID_SERIAL`. `.cache/` is per worktree, so copy it from an existing checkout to skip the downloads and the compiler build.
