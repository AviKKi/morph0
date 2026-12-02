# Morph0

An Android app where a chat **Agent** builds and edits **Mini Apps** that live inside it. Vocabulary: [`GLOSSARY.md`](GLOSSARY.md). Decisions: [`docs/adr/`](docs/adr/). The v1 spec is [#19](https://github.com/AviKKi/morph0/issues/19).

A personal, sideloaded app: not on the Play Store.

## Layout

| Path | What |
|---|---|
| `host/` | The Host UI: NSH TSX, prebuilt into the APK at build time (`@morph0/host`) |
| `packages/*` | TS components (contracts, auth, turn-runner, …), one pnpm package each |
| `android/` | Gradle multi-module: `app` (android-shell), `runtime`, `bridge`, `tokenstore` |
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
(cd android && ./gradlew testDebugUnitTest) # Kotlin JVM tests, no emulator (needs scripts/fetch-nsh-aar.sh once)
ANDROID_SERIAL=emulator-5554 scripts/e2e.sh # build, install and check on an emulator
```

CI (`.github/workflows/ci.yml`) runs everything except `e2e.sh` on every PR. Emulator integration runs locally.

## Install

On an emulator or a phone with USB debugging, choosing the device by serial (`adb devices`):

```sh
adb -s emulator-5554 install -r -g android/app/build/outputs/apk/release/app-release.apk
```

`-g` grants the runtime permissions at install. It is also the easy route for SMS access: Android 15+ blocks `READ_SMS` for apps installed from Files or a browser until you turn on "Allow restricted settings" in App info, and `adb install` avoids that.

## Parallel sessions

Several agent sessions can build at once, each in its own worktree and each on its own emulator: AVDs `Pixel_8_API_36.1`, `Pixel_8_API_36.1_b` and `Pixel_8_API_36.1_c`. Start them with `emulator -avd <name>` and pass each session its serial as `ANDROID_SERIAL`. `.cache/` is per worktree, so copy it from an existing checkout to skip the downloads and the compiler build.
