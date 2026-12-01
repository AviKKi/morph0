# Spike: NSH renders and hot-compiles TSX on the Pixel 8 emulator

Spike for [#6](https://github.com/AviKKi/morph0/issues/6). It builds on the research in [#2](https://github.com/AviKKi/morph0/blob/research/nsh-android-embedding/docs/research/nsh-android-embedding.md) (embedding) and [#3](https://github.com/AviKKi/morph0/blob/research/nsh-ui-primitives/docs/research/nsh-ui-primitives.md) (UI primitives). This is throwaway code; the branch is never merged.

## Verdict

**NSH holds up for Morph0 (ADR 0001 stands).** All five things the spike had to show worked on the `Pixel_8_API_36.1` arm64 emulator, first try. They use only NSH's public, released API plus one small Rust `.so` of our own.

| # | Item | Result |
|---|---|---|
| 1 | Embed NSH v0.7.2 (`nsh.aar`) and render a TSX screen | **Works** |
| 2 | Cross-compile `nsh_bundler::compile_module` for `aarch64-linux-android`, compile edited TSX on device, swap it in with `loadBundleFile` | **Works** with route (a), a separate `libmorph0_compiler.so`. About 2 ms per warm compile. |
| 3 | `host.call` from JS to a Kotlin function | **Works**; the round trip shows on screen |
| 4 | Two `NshView`s side by side | **Works**, each with its own VM. The left one reloads while the right one keeps running. |
| 5 | Streaming smoothness: a bottom-anchored `List` of streaming `TextView` rows | **Smooth on the emulator.** Engine commit p95 is about 1 ms. Frame timing is as good as or better than plain Android `TextView`s that do less work. |

The costs are **size** and **memory**:

- **Size:** the APK is 70 MB for arm64 only. 54 MB of that is `libnsh.so`, and the compiler adds 16.5 MB.
- **Memory:** two views take about 85 MB PSS.

Smoothness on a physical mid-range phone is **still unmeasured**, because none was available.

## What was built

```
spikes/nsh-android/
  build.sh            the whole build recipe (AAR fetch, Rust cross-compile, Gradle)
  measure.sh          one measured run on the connected device (gfxinfo, meminfo, NSH trace, screenshot)
  compiler/           Rust cdylib: JNI wrapper around nsh_bundler::compile_module (route a)
  android/            Gradle app (AGP 8.13.1, Kotlin 2.2.0, Gradle 8.14.3, compileSdk 36, minSdk 26)
    app/src/main/assets/tsx/App.tsx      left pane: a stand-in Mini App that calls host.call
    app/src/main/assets/tsx/Stream.tsx   right pane: List alignment="bottom" of streaming TextViews
    app/src/main/java/dev/morph0/spike/MainActivity.kt      the spike; runs itself on launch and logs to logcat tag "morph0"
    app/src/main/java/dev/morph0/spike/Compiler.kt          System.loadLibrary("morph0_compiler") + JNI
    app/src/main/java/dev/morph0/spike/BaselineActivity.kt  the same streaming with plain Android TextViews, no NSH
  screens/            screenshots of v1 (compiled on device) and v2 (edited, swapped, streamed)
```

What `MainActivity` does on launch:

1. **Compile and load both apps.**
   - Reads `App.tsx` and `Stream.tsx` from assets and compiles each **on device** with `libmorph0_compiler.so`.
   - Writes `files/apps/<app>/bundle.js`, plus a `capabilities.json` (`{"host": ["bridge.*"]}`) and an `app.json` (`{"id": "dev.morph0.mini.<app>"}`) that the Host writes itself.
   - Calls `setGrantedCapabilities("{\"host\": [\"bridge.*\"]}")` on each view, then `loadBundleFile` on the two `NshView`s side by side.
2. **Handle calls from JS.** Kotlin answers `bridge.deviceInfo` (`host.call`) with `Build.MODEL` and `SDK_INT`. It also handles `bridge.loaded` and `bridge.metrics` (`host.post`) to log timings.
3. **Edit and swap (after 3 s).**
   - Edits `App.tsx`'s source: the label goes from "v1: compiled on device" to "v2: edited + hot-swapped", and the background from blue to green.
   - Recompiles on device and calls `loadBundleFile` again on the left view.
   - Compiles the same source 20 more times as a warm benchmark, then compiles a broken source to log the error text.
4. **Stream (after 8 s).** Sends `stream.start` to the right view.
   - The view streams 8 Markdown replies, each into a new row of a `List alignment="bottom"`. Each reply has a heading, bold, inline code, a list, fenced TS code, a table and LaTeX.
   - The rate is 5 chars every 20 ms, about 250 chars/s, which is roughly LLM speed.
   - Each row owns its own `text` and `done` signals, so a chunk updates only one `TextView`.

Screenshots: [`screens/v1-compiled-on-device.png`](screens/v1-compiled-on-device.png), [`screens/v2-swapped-and-streamed.png`](screens/v2-swapped-and-streamed.png).

## Findings per item

### 1. Embedding (works)

- **Setup.** The app uses `implementation(files("libs/nsh.aar"))` with the **v0.7.2 release** AAR and nothing else. There was no Gradle or R8 trouble (minify is off in the spike).
- **First frame of a view** (NSH's own trace line): eval 0.8–1.8 ms, total 3.2–3.9 ms.
- **From the `loadBundleFile` call to the app's top-level JS running:**
  - **94–214 ms** in a cold process, with both views loading at once
  - **39–50 ms** to reload a view that is already warm
- **Activity launch** (`am start -W` TotalTime): 457–622 ms on a warm-ish device, including loading both `.so`s.
- **targetSdk 36 forces edge-to-edge.** The `NshView` draws under the status bar, and under an ActionBar if the theme has one. On the first run the ActionBar hid the TSX title. The Host's TSX must pad by the safe-area insets. The spike just uses a `NoActionBar` theme and a fixed `paddingTop`.

### 2. On-device compile and swap (works, route a)

**The compiler must be built from the same NSH source as the runtime.**
- `compile_module` checks JSX tags against `nsh/base`'s registry. A compiler built from `main` could accept components the v0.7.2 runtime doesn't have.
- The spike pins the compiler crate to tag **`v0.7.2` (`0c29b5e`)**, the release the AAR comes from.
- The research read `main@e7f83a9` instead. That is 437 commits later, though it also carries version 0.7.2.

**Building for Android needed no source changes.**
- `nsh-bundler` with `default-features = false` cross-compiled for `aarch64-linux-android` as is.
- The only native code is Oniguruma (`onig_sys`). It comes in through `nsh-base`'s `highlight` feature, which `nsh-bundler` forces on. It builds with the NDK clang, given the `CC_aarch64_linux_android` and `AR_…` env vars.
- NDK 29 gives 16 KB-aligned `LOAD` segments by default (checked with `llvm-readelf -l`).

**Compile latency on device.** Measured in MainActivity as wall-clock time around the JNI call, over 3 runs:
- **First compile in a fresh process:** 12.8–66 ms for App.tsx (1 KB). This includes building `nsh_base::registry()` and paging the library in.
- **Second module:** 2.2–19.7 ms for Stream.tsx (2.6 KB).
- **Warm (20 compiles of App.tsx):** min 1.7 ms, p50 1.75–2.24 ms, max 1.97–3.01 ms.
- So an Agent edit costs about **2 ms of compile plus about 45 ms of reload** before the Draft shows.

**Errors come back as text** with a code frame and no ANSI colours, good enough to hand straight to the Agent:

```
  x Unexpected token. Did you mean `{'}'}` or `&rbrace;`?
   ,----
 1 | export function App() { return <View>; }
   :                                        ^
   `----
```

**The swap works.** `loadBundleFile` replaced the running app in the left view while the right view kept running, and the new app made its own `host.call` straight away. With the release AAR there is no HMR, so the left app restarted from scratch, as #2 predicted.

#### Route (a): a separate `.so` (built)

`libmorph0_compiler.so` is **16.5 MB stripped** (7.3 MB gzip -9), with `.text` at 10.1 MB. It is built at `opt-level = "s"`, with fat LTO and `panic = "abort"`.

Symbol sizes from an unstripped build:

| Crates | Size |
|---|---|
| `nsh_base` | 3.4 MB |
| `nsh_core` | 2.7 MB |
| all `oxc_*` crates together | about 1.1 MB |
| `nsh_bundler` | 0.07 MB |

The rest is std, regex, markdown and html5ever.

**Most of the size is a second copy of `nsh-core` and `nsh-base`.** Two things pull it in:
- `nsh_base::registry()`: each registry entry links its component's code.
- `nsh-bundler` depends on `nsh-base` with `editor`, `emoji-picker`, `highlight`, `plot`, `rich-editor` and `term` turned on.

#### Route (b): a custom `libnsh.so` (not built)

What it would need, read from `nsh-cli`'s generated Rust-app runtime crate and `crates/xtask/src/android.rs`:
- **A `cdylib` crate** with `[lib] name = "nsh"`, because Java calls `System.loadLibrary("nsh")`. It depends on:
  - `nsh-platform-android`, which is also an `rlib`, with the features Morph0 wants
  - `nsh-bundler` with `default-features = false`
  - a JNI entry for compile

  `nsh-platform-android`'s `#[no_mangle]` JNI functions get re-exported from the cdylib. `nsh package` already relies on this.
- **The Java side from the same tag:** `classes.jar` out of the v0.7.2 AAR, or the output of `cargo xtask android-embed`.
- **NSH's release profile, copied in:** fat LTO, `codegen-units = 1` and its per-package `opt-level` overrides. A git dependency doesn't inherit NSH's workspace profiles.
- **The full runtime toolchain build** (QuickJS C, wgpu, naga and so on). This is where the Android targets in `rust-toolchain` and the NDK env from `build.sh` matter.

**Expected saving (inference).** The 16.5 MB second copy of `nsh-core` and `nsh-base` disappears. The compiler then adds roughly oxc plus `nsh-bundler`, about 1.5–3 MB. That matches the web runtime's "compiler feature, about 3 MB more".

**The cost** is that Morph0 owns an NSH runtime build. But that build is also the only way to:
- trim `libnsh.so`'s default features (shader, term, editor and so on)
- add Rust native modules

**A cheaper middle road to try first (not tried):** keep route (a), but compile against a `SetDescription` serialized at build time instead of linking `nsh_base::registry()`.

### 3. `host.call` → Kotlin (works)

- `host.call("bridge.deviceInfo", {from})` reached `NshView.handle("bridge.deviceInfo")` on the UI thread.
- The reply `{"model":"sdk_gphone64_arm64","sdk":36,"via":"kotlin"}` came back to JS and onto the screen, in both v1 and v2.
- The call needed **both** grants: the app's declared `capabilities.json` and the Host's `setGrantedCapabilities`.
- `host.post` (`bridge.loaded`, `bridge.metrics`) worked the same way.

### 4. Two `NshView`s (works)

- **Layout:** two views in a horizontal `LinearLayout` (weights 1:1), each with its own VM and engine thread.
- **Independence:** the left view was compiled, loaded, reloaded and called Kotlin while the right one waited, then the right one streamed. Each view needs its own `handle(...)` registrations.
- **Memory:**

  | Same APK, showing | PSS | Native heap |
  |---|---|---|
  | both NSH views, after streaming | 84.8 MB | about 29 MB |
  | the no-NSH baseline activity | 32.8 MB | about 11 MB |

- **Not tested:** a JS crash or limit hit in one view while the other runs.

### 5. Streaming smoothness (smooth on the emulator; a phone is still unmeasured)

**How it was measured.**
- `nsh test --trace` needs the `nsh` CLI, which isn't installed here. The spike uses the same per-commit trace that `--trace` prints instead. The AAR exposes it as `new NshView(context, /* trace */ true)`, which logs `nsh::perf: commit: …` and `turn: …` lines.
- Frame timing comes from `adb shell dumpsys gfxinfo`, reset at 4 s. Streaming ran from 8 s to about 18.5 s, on an emulator at 60 Hz.
- During runs 2 and 3 the Mac host was also running another agent's large Rust build, so expect noise.

| Run | NSH commit p50 / p95 / p99 / max | JS turn p95 / max | JS timer lateness p50 / p95 / max | Frames | gfxinfo janky (deadline missed) | Frame p50 / p90 / p99 |
|---|---|---|---|---|---|---|
| NSH 1 | 0.47 / 1.0 / 2.1 / 11.7 ms | 1.5 / 11.8 ms | 1 / 3 / 16 ms | 627 | 7.8 % | 23 / 36 / 57 ms |
| NSH 2 | 0.42 / 0.87 / 1.6 / 5.2 ms | 1.2 / 7.7 ms | 1 / 3 / 15 ms | 604 | 4.8 % | 23 / 29 / 44 ms |
| NSH 3 | 0.54 / 1.3 / 3.1 / 11.3 ms | 1.6 / 14.6 ms | 1 / 6 / 12 ms | 519 | 21.2 % | 27 / 48 / 97 ms |
| Baseline: plain `TextView`s, no NSH | – | – | – | 807 | 32.6 % | 18 / 38 / 81 ms |

How to read this:

- **The NSH engine is not the bottleneck.**
  - A chunk costs about 0.5 ms of JS, layout and mount on the engine thread (p95 about 1 ms), well inside a 16.7 ms frame.
  - That matches NSH's published desktop numbers (0.16–0.94 ms).
  - The 496 timer ticks ran in 10.4–10.7 s, against 9.9 s ideal.
- **The jank comes from the emulator's GPU emulation** (gfxstream, `-no-window`). That is where the 23 ms frame-duration p50 and the "Slow issue draw commands" jank come from. The plain-`TextView` baseline does far less work (no Markdown, no tables, no highlighting), yet it flags *more* frames as janky on the same emulator.
- **The chat behavior works.** The bottom-anchored `List` followed the end through all 8 replies with no manual scrolling (see the screenshot). Syntax highlighting, the table and RaTeX math all rendered while streaming.
- **A physical mid-range phone is still open.** None was available, and emulator frame times say nothing reliable about a real GPU. So the "ChatGPT-grade polish" risk in ADR 0001 is reduced but not retired. `./measure.sh nsh` reruns the whole measurement on any `adb` device.

## Sizes

| Thing | Size |
|---|---|
| `nsh.aar` v0.7.2 (all 3 ABIs, with symbols) | 76.9 MB |
| `libnsh.so` arm64, in the AAR | 79.4 MB |
| `libnsh.so` arm64, stripped (as Gradle packages it) | **52.9 MB** (21.5 MB gzip -9) |
| `libmorph0_compiler.so` arm64, stripped (route a) | **16.5 MB** (7.3 MB gzip -9) |
| `classes.dex` | 2.7 MB (0.9 MB deflated) |
| **APK, release, arm64-v8a only** (native libs stored uncompressed, the AGP default) | **70.4 MB** on disk, 72.2 MB uncompressed |
| Estimated download size (compressed libs) | about 30 MB |

## Exact build recipe

Environment:
- macOS arm64, JDK 17
- Android SDK at `~/Library/Android/sdk`, with platform 36 and build-tools 36
- **NDK 29.0.14206865**: r28 or newer, for 16 KB pages
- Rust **stable ≥ 1.97** (built with 1.100.1; run `rustup update stable`), with target `aarch64-linux-android`

```sh
cd spikes/nsh-android
./build.sh            # fetches nsh.aar v0.7.2, cross-compiles the compiler, assembles the APK
./measure.sh nsh      # or: ./measure.sh baseline   (needs a booted device/emulator on adb)
```

Rebuild only the Android compiler library (the part #15 needs):

```sh
cd spikes/nsh-android/compiler
rustup target add aarch64-linux-android
BIN=$ANDROID_HOME/ndk/29.0.14206865/toolchains/llvm/prebuilt/darwin-x86_64/bin
CC_aarch64_linux_android=$BIN/aarch64-linux-android26-clang \
CXX_aarch64_linux_android=$BIN/aarch64-linux-android26-clang++ \
AR_aarch64_linux_android=$BIN/llvm-ar \
CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=$BIN/aarch64-linux-android26-clang \
cargo build --release --target aarch64-linux-android
# -> compiler/target/aarch64-linux-android/release/libmorph0_compiler.so
#    copy to android/app/src/main/jniLibs/arm64-v8a/
cargo test --release   # host check: compiles a sample and both spike screens with the same compiler
```

Build outputs (none committed):

| Output | Size |
|---|---|
| `compiler/target/aarch64-linux-android/release/libmorph0_compiler.so` | 16.5 MB |
| `android/app/libs/nsh.aar` (downloaded from the v0.7.2 release `nsh-embed-android.zip`) | 77 MB |
| `android/app/src/main/jniLibs/arm64-v8a/` (the copied `.so`) | |
| `android/app/build/outputs/apk/release/app-release.apk` | 70 MB |
| `out/` (measure runs: logcat, gfxinfo, meminfo, screenshots) | |

Build times:
- First host build of the compiler: 6 m 42 s, including fetching the NSH git dependency.
- Android cross-build: 2 m 19 s.
- A no-op `build.sh`: about 10 s plus Gradle.

## Not done / not verified

- **A physical mid-range phone:** none was available, so all smoothness numbers come from the emulator.
- **`nsh test --trace` itself:** the CLI isn't installed. I used the AAR's identical per-commit trace instead.
- **Route (b), a custom `libnsh.so`:** not built. Its requirements and expected size are noted above.
- **Multi-file Mini Apps and on-device rolldown** (the `bundle` feature): not tried. That is #15.
- **Not exercised:**
  - crash and limit isolation between the two views
  - IME and keyboard insets
  - scrolling up while a reply streams
  - the `armeabi-v7a` and `x86_64` ABIs
  - R8 minification
  - cold-start memory on a low-RAM device
