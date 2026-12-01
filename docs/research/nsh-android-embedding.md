# NSH on Android: embedding, in-process compile, hot reload, native extensions

Research for [#2](https://github.com/AviKKi/morph0/issues/2). Question: what does NSH provide for embedding on Android, and can it do what Morph0 needs at runtime (Host UI and Mini Apps in NSH, on-device TSX compile, Draft → Stable swaps, a Bridge to device features)?

**Sources, pinned.** NSH source at [`longbridge/nsh@e7f83a9`](https://github.com/longbridge/nsh/tree/e7f83a901887636e0f6c17b1b2dbec3666a8ad97) (`main`, 2026-12-02, workspace version `0.7.2`; latest tagged release `v0.7.2`, 2026-11-27). The nsh.dev docs are built from `website/` in that repo ([website/README.md](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/README.md)), so each doc claim cites both the nsh.dev page and its source file at that commit. The binary measurements come from the `v0.7.2` release asset `nsh-embed-android.zip`.

Below, `src:` links point at `github.com/longbridge/nsh/blob/e7f83a9…/<path>`. **Verified** means read in docs or source, or measured. **Inference** means reasoned from them but not run on a device.

## Verdict

**Yes, with one gap that Morph0 has to build: the shipped `nsh.aar` cannot compile TSX.** Everything else Morph0 needs at runtime is a public, documented API of `NshView`:

- several independent views, each with its own VM, limits, capabilities and storage
- loading JS from app-private storage, which replaces the running app
- a JSON call/event channel from a Mini App's JS to Kotlin, gated per name

What's missing:

- **On-device compile.** `nsh_bundler::compile_module` (TSX → JS, a single module) is a small pure-Rust crate (oxc). NSH already ships it inside a runtime on the web playground, but it is not linked into the Android runtime. Morph0 must cross-compile it for Android itself, as a separate `.so` or in a custom `libnsh.so`. This has not been built for Android by anyone yet (inference: it should build, since it is pure Rust and already builds for wasm32).
- **Native features.** SMS, sensors and location are not in NSH on Android. `nsh-extra`'s `Location` is Apple and web only. Morph0 implements them in Kotlin behind `host.call`, with no Rust needed.

Biggest risks, in order:

1. Getting the compiler onto Android, and multi-file Mini Apps. `compile_module` handles one module, and the runtime cannot import the app's own other files. The alternatives are on-device rolldown bundling (heavier and unproven) or keeping each Mini App to a single file.
2. Size. The arm64 `libnsh.so` is about **53 MB loaded** (79 MB with symbols), before Morph0's own code.
3. A Mini App without a declared capability set may do everything, `process` and `fs` included. The Host must always set a grant.
4. Release builds have no hot module replacement. Every Draft load restarts the app, and only `Storage` survives.

## 1. `nsh.aar` / `NshView` embedding

| Item | Finding | Source |
|---|---|---|
| Artifact | `dist/nsh/embed/android/nsh.aar` (release) and `nsh-dev.aar` (also connects to `nsh dev`). Released as `nsh-embed-android.zip`; built from a checkout with `cargo xtask android-embed [--abi …] [--no-dev]`. | **Verified.** [nsh.dev/docs/android § Get the library](https://nsh.dev/docs/android/#get-the-library), src: `website/docs/android.md` L91–124 |
| Pinned version | `0.7.2` (tag `v0.7.2`, 2026-11-27); this research reads `main@e7f83a9`. | **Verified.** `Cargo.toml` L10; GitHub releases API |
| ABIs | `arm64-v8a`, `armeabi-v7a`, `x86_64`. minSdk 26, compileSdk 35. | **Verified.** `android.md` L10, L106–112; src: `crates/xtask/src/android.rs` L16–23 |
| Build steps | Gradle: `debugImplementation(files("libs/nsh-dev.aar"))` and `releaseImplementation(files("libs/nsh.aar"))`. The AAR carries R8 keep rules for `com.longbridge.nsh`. Building it yourself needs the Android SDK and NDK and Rust stable ≥ 1.97 with the Android targets (`rust-toolchain.toml`). | **Verified.** `android.md` L116–124; `rust-toolchain.toml`; `Cargo.toml` L12 |
| License | Apache-2.0. | **Verified.** `LICENSE-APACHE`, `Cargo.toml` L13 |
| Manifest | Declares `INTERNET` and `ACCESS_NETWORK_STATE`, plus a `PROCESS_TEXT` query. The dev AAR also turns on cleartext traffic. | **Verified.** `AndroidManifest.xml` inside the v0.7.2 `nsh.aar`; `android.md` L560–562 |
| Binary size | `nsh.aar` is 76.9 MB. arm64 `libnsh.so` is 79.4 MB on disk, of which **52.9 MB is loaded sections** (`.text` 35.3 MB). The rest is `.symtab`/`.strtab`, which Gradle strips. armeabi-v7a is 58.0 MB on disk. These are the default features: shader (wgpu), editor, rich-editor, plot, term, highlight, math, emoji-picker, zlib, crypto, websocket, updater, svg. | **Verified (measured)** by parsing the ELF section headers of the v0.7.2 AAR. Feature list: src: `crates/nsh-platform-android/Cargo.toml` L20 |
| Trimming | Every big part is a Cargo feature of `nsh-platform-android`. The xtask builds `-p nsh-platform-android` with default features only, so a smaller AAR means building with `--no-default-features --features js,…` yourself. | **Verified:** `android.rs` L341–355. Saving: not measured. |
| Embedding API | `NshView` is a `FrameLayout`. Load with `loadAssetBundle(dir)` (bytecode `.nshc`, APK assets only), `loadBundleFile(File)` (JS source `bundle.js` from any file) or `runPackage(NshPackage)` (signed). Each takes `setErrorListener`, `setLimits`, `setGrantedCapabilities`, `setStorageDirectory`, `setCacheOptions`, `setParams`, `send`, `handle`, `registerComponent`, `handleBack` and `destroy`. | **Verified.** `android.md` L200–233; src: `crates/nsh-platform-android/java/com/longbridge/nsh/NshView.java` L436–535 |
| Activity setup | Use `adjustResize` (NshView scrolls focused inputs clear of the IME itself) and declare `configChanges`. Otherwise rotation destroys the view and restarts the app from scratch. | **Verified.** `android.md` L564–593 |

## 2. In-process TSX compilation

**What exists (verified).** `nsh_bundler::compile_module(name, source, ui_sets) -> Result<String, String>` turns one TSX, JSX, TS or JS module into the ES module the runtime runs. It removes TypeScript and compiles JSX in one oxc pass, and keeps imports. Errors come back as plain text with a code frame and no ANSI colours. Warnings go to `log` (`target: "nsh::build"`). It returns no source map. ([src: `crates/nsh-bundler/src/lib.rs` L45–66](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-bundler/src/lib.rs#L45-L66), test `compile_module_errors_have_a_code_frame_without_colors` L117–122)

- `default-features = false` drops rolldown, tokio, resvg and `nsh-js`, which leaves "only `compile_module`, which also builds for WebAssembly". It still depends on `nsh-core` and `nsh-base` (for theme classes) and on `oxc`. (src: `crates/nsh-bundler/Cargo.toml` L15–35, L40–61)
- **Precedent: a runtime that compiles.** `nsh-platform-web`'s `compiler` feature links `compile_module` into the playground's wasm runtime ("about 3 MB more") and exports it as `nsh_compile`. (src: `crates/nsh-platform-web/Cargo.toml` L36–38, `src/lib.rs` L955–972)
- `ui_sets` are the component sets the compiler checks tags against. The web runtime passes the registries it has linked (`lib.rs` L963–967). Morph0 would pass `nsh_base::registry()`, as the crate's own test does (`lib.rs` L72–83).

**What is missing on Android (verified).**

- `nsh-platform-android` has no dependency on `nsh-bundler` (src: `crates/nsh-platform-android/Cargo.toml`), and `NshView` has no compile method.
- The v0.7.2 arm64 `libnsh.so` contains no `nsh_bundler`, `oxc_parser`, `oxc_transformer` or `rolldown` symbols. It does contain `rquickjs`. (Measured: a string search of the shipped `.so`.)
- No CI job builds `nsh-bundler` for an Android target. Android CI builds and clippies only `nsh-platform-android` and `nsh-extra` (src: `crates/xtask/src/android.rs` L296–335).

**Does it build for `aarch64-linux-android`? Not verified.** The inference is that it should: oxc and the bundler's compile path are pure Rust, the same code builds for `wasm32-unknown-unknown` in CI, and `nsh-core` and `nsh-base` already build for Android inside `libnsh.so`. Not run here, because this machine has no NDK or Android Rust target. **This is the first thing to prove in the spike (§16.2 of the background doc).**

**How Morph0 would wire it (inference).** There are two shapes:

- **(a)** A separate Morph0 Rust `.so` that depends on `nsh-bundler` (`default-features = false`) and exposes `compile(name, source) -> code | error` over JNI. This is simplest and leaves `nsh.aar` untouched. The cost is a second copy of `nsh-core`, `nsh-base` and oxc in the APK, size unmeasured. `nsh-core` statics are not shared with `libnsh.so`, which is harmless for a pure compile.
- **(b)** A custom `libnsh.so`: a cdylib crate that depends on `nsh-platform-android` and `nsh-bundler`, plus `classes.jar` from the AAR. `nsh package` builds Rust apps' Android runtimes this way, from a generated crate that depends on `nsh-platform-android` (src: `crates/nsh-cli/src/rust_app.rs` ~L2860–2890). This route needs no second copy, but Morph0 then owns an NSH runtime build.

**Inputs and outputs for loading (verified).** `loadBundleFile(File)` reads `bundle.js` (source only; `.nshc` is refused), plus `bundle.js.map`, `capabilities.json` and `app.json` from the same directory if they are present, and serves `assets/` beside it. The bundle is not bytecode, so it is evaluated as source. (src: `NshView.java` L445–465; `crates/nsh-platform-android/src/host.rs` L1185–1240) So Morph0's flow is: write `compile_module` output as `drafts/<app>/bundle.js` with a Host-written `capabilities.json` and `app.json`, then `loadBundleFile`. Bytecode is never an option from storage, by design: "QuickJS does not validate bytecode" (`android.md` L228–231).

**Multi-file Mini Apps.** At run time the loader resolves only registered native and standard modules and bundle chunks. Any other import fails with `could not load module '%s' (only registered native modules and bundle chunks can be imported at run time)` (src: `crates/nsh-js/src/modules.rs` L1046–1075). So `compile_module` output works only for a Mini App that is **one file**, or for files the Host concatenates or bundles first. Real bundling is the `bundle` feature: rolldown with a multi-thread tokio runtime. Whether that builds or behaves well on Android is unknown (no evidence either way).

**Type checking.** None on device. `compile_module` strips types without checking them. NSH's own `nsh check` runs TypeScript 7's native `tsc` downloaded from npm (`website/docs/cli.md` L164–170), which is a desktop tool.

## 3. Loading new code without restarting the Host; several views; isolation

| Need | Finding | Status |
|---|---|---|
| Load a new bundle into a running Host | Calling `loadBundleFile`, `loadAssetBundle` or `runPackage` again on a view "replaces the running app". Events sent during the reload go to the next app. | **Verified.** `android.md` L196–197, L280–283 |
| Keep state across a reload | **Release: no hot module replacement.** HMR exists only through `nsh dev` (dev AAR `connectDevServer`). It patches changed modules and keeps top-level signals and navigators, and falls back to a full reload otherwise. In release, a reload restarts the app's JS. `Storage` (per app id, on disk) survives. | **Verified.** `dev-server-and-debugging.md` L120–159; `architecture.md` L132–133; `NshView.java` L720–733 (returns `false` on the release AAR) |
| Several views at once (Host UI + Mini App, or Stable + Draft) | "Each `NshView` is one independent engine with its own JS VM; there are no global singletons, so several can run at once." Each engine has its own engine thread. | **Verified (docs).** `android.md` L83–84; `architecture.md` L43–47. Not exercised on a device. |
| JS isolation between views | One QuickJS VM per view. Limits are per VM: 256 MB heap, 4096 KB stack, 10 s load, 2 s per call and 200 000 nodes by default, all settable. A call over budget is interrupted and the VM goes on; out of memory or over the node quota stops the VM. | **Verified.** `sandbox-and-capabilities.md` L28–99; `android.md` L492–500 |
| Hardening | Outside dev builds, `eval` is removed, the `Function`, `AsyncFunction` and generator constructors throw, and shared prototypes are frozen. | **Verified.** `sandbox-and-capabilities.md` L101–122 |
| Data isolation | `Storage` is per app id by default (`files/nsh/<app id>`). The id comes from `app.json` beside the bundle, or `setStorageDirectory(File)` overrides it. Engines that share an id share entries (`Storage.on("change")` hears other engines). **The Host must write `app.json` or call `setStorageDirectory` itself**, so an Agent-written id cannot reach another Mini App's data. | **Verified** (`android.md` L213, L233–240; `website/modules/nsh.md` `Storage`); the risk is inference |
| Process-wide state | `ndk-context` (JavaVM + application Context) is set once per process, when the first `NshView` is made. | **Verified.** `android.md` L390–408 |

**Draft → Stable (inference).** Run the Draft in its own `NshView`, with its own storage dir if the Draft must not touch Stable's data. Show errors from `setErrorListener`. On accept, move the files to Stable and `loadBundleFile` again in the Stable view. Because the VMs are separate, a crashing or looping Draft is stopped by its limits and does not take the Host UI view down. That is the documented design; a native crash in `libnsh.so` would still kill the process.

## 4. Native extensions: JS → Rust → Kotlin

There are three mechanisms, all verified in docs and source.

1. **Host channel: JS ↔ Kotlin, no Rust.**
   - The app calls `await host.call(name, args, { timeout })` or `host.post(name, data)` and listens with `host.on(event, fn)`.
   - The Host handles calls with `nshView.handle(name) { data, reply -> reply.resolve(…) / reply.reject(…) }` on the UI thread and pushes events with `send(name, data)`. The payload is JSON: maps, lists, strings, numbers and booleans.
   - Calls are gated by the `host` capability, which lists exact names or prefixes like `"bridge.*"`. Host functions are never granted by default, even to an app with no `capabilities`.
   - Default timeout is 30 s.
   - (`android.md` L242–283; `sandbox-and-capabilities.md` L348–369; `docs/dev/js-modules.md` "The host channel")
   - **This is Morph0's Bridge.** SMS via `ContentResolver`, sensors and location are ordinary Kotlin behind `bridge.sms.read` and similar names. The Host checks its own per-Mini-App Capability grants before answering.
2. **Rust native modules (nshm / `#[native_module]`).** A Rust crate registers `#[module]` structs, functions and classes. An `async fn` returns a Promise to TSX, and TSX imports the module by its specifier. On Android, Rust reaches Java through `ndk_context` or `nsh::activity::with_env`, `nsh::permissions::request`, `activity::start_for_result`, `proxy::implement` (Java interfaces), `receiver::register` (broadcasts) and `presenting_activity`. (`nshm.md` L722–790, L906–927; `android.md` L366–458) **But** these crates must be linked into `libnsh.so`. `nsh package` does that for packaged apps; `cargo xtask android-embed` builds only `nsh-platform-android`. So with the stock AAR, Morph0 cannot add Rust modules: that needs route (b) above.
3. **Native components (views).** `registerComponent(name, factory)` with a Java/Kotlin `NshComponent` (`view()`, `setProp`, `command`, `destroy`); TSX uses `nativeComponent(name, …)`. Capabilities do not apply to them. (`native-components.md` L10–30, L337–400; `sandbox-and-capabilities.md` L465–467)

**Device features NSH already covers on Android (verified).**

- From `nsh-extra`: Camera, Share, Speech and Push have Android code.
- **Location does not.** `available()` is `false` on Android, and there is no `location/android.rs` (src: `crates/nsh-extra/src/`; `nshm.md` L238–241).
- No SMS or sensor module exists.

## 5. JS runtime limits

| Topic | Finding | Source |
|---|---|---|
| Engine | QuickJS via `rquickjs` (package `quickjs-jit` `=0.14.2`). | `Cargo.toml` L257 |
| `fetch` | Native global. Requests go through `HttpURLConnection` on Android, streaming both ways; NSH follows redirects itself and checks every hop. Gated by `capabilities.network` (hosts, methods, paths). WebSocket and `net.connect` (raw TCP) are also available, also gated. | `architecture.md` L128–129; `sandbox-and-capabilities.md` L165–218, L420–421; `website/modules/globals.md` "Fetch" |
| Timers, promises, async | `setTimeout` and friends, `requestAnimationFrame`, microtasks. The time budget is per call (one timer, one event, one microtask drain), never per app. | `globals.md` "Timers and frames"; `sandbox-and-capabilities.md` L47–53 |
| Module resolution | Only native modules (`nsh`, `nsh/*`, `nsh:rt`), the 11 standard modules (`buffer`, `crypto`, `path`, `url`, `zlib`, `os`, `console`, `fs/promises`, `process`, `net`, `websocket`) and bundle chunks. `import()` of the app's own modules works only inside one bundle, with a literal relative path. No npm or filesystem resolution at run time. | `modules.rs` L947–1075; `website/modules/standard-modules.md`; `project-structure.md` L272–281 |
| `eval` / `Function` | Removed or throwing in release, allowed in dev builds. | `sandbox-and-capabilities.md` L101–122 |
| Danger: no-capabilities default | "An app without `"capabilities"` may do everything," including `fs/promises`, `process.run/spawn`, `net`. A request must pass both the app's declaration and the Host's grant, and a `null` grant means "what the app declares". **Morph0 must always call `setGrantedCapabilities(…)` before loading a Mini App** and write its `capabilities.json` itself. | `sandbox-and-capabilities.md` L157–163, L435–463; `android.md` L207, L502–511 |

## Open questions → spike

1. Build `nsh-bundler` (`default-features = false`) for `aarch64-linux-android`, and measure the extra `.so` size for route (a) against route (b).
2. Choose between single-file Mini Apps and on-device rolldown bundling (`bundle` feature) for multi-file Mini Apps.
3. Measure cold-load time and memory for two to three `NshView`s at once on a mid-range arm64 device.
4. Measure how small `libnsh.so` gets with `--no-default-features --features js,…`.
5. Decide whether source maps matter for the Agent's fix loop. `compile_module` returns none, so runtime stack traces point into the compiled JS.
