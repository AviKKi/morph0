# Spike: multi-file Mini Apps, compiled on device

Spike for [#15](https://github.com/AviKKi/morph0/issues/15). It builds on the NSH Android spike, [#6](https://github.com/AviKKi/morph0/issues/6) (`spikes/nsh-android/`, on the `spike/nsh-android` branch), and feeds [#7](https://github.com/AviKKi/morph0/issues/7) (Mini App package, Stable/Draft lifecycle and crash handling). This is throwaway code; the branch is never merged.

## Verdict

**A Mini App can be several TSX/TS files on device.** Both ways of joining the files work on the `Pixel_8_API_36.1` arm64 emulator: a 6-file app renders, calls Kotlin through `host.call`, and its buttons respond.

**Recommended v1 shape: multi-file, joined by the Host itself (route b).** The Host compiles each file with NSH's own compiler and joins them with a small linker in Rust (about 450 lines, in `libmorph0_compiler.so`). Do not use NSH's bundler (route a, rolldown) in v1.

| | (a) NSH's bundler, `nsh_bundler::bundle` (rolldown) | (b) Host-side linker (this spike's `link.rs`) |
|---|---|---|
| Does it work on device? | **Yes.** Cross-compiles with one extra bindgen env var | **Yes** |
| Compiler `.so` (arm64, stripped) | **31.5 MB** (12.3 MB gzip). That is +15.0 MB over #6 | **18.7 MB** (7.0 MB gzip). That is +2.2 MB over #6 |
| Release APK, arm64 | 85.4 MB | 72.6 MB |
| Build of the 6-file app, warm p50 | 5.7–6.4 ms, plus writing the files to disk first | 7.3–7.9 ms, all in memory |
| Build, cold (first in process) | 10.3–10.8 ms in `bundle()` (13–18 ms wall) | 20.8–22.7 ms wall (compile 10.6–11.9 ms, link 0.2–0.4 ms) |
| Compile error: file:line | File name, then the code frame `,-[14:7]` | `error: components/Counter.tsx:14:7`, then the same frame |
| Several broken files | **Only the first** is reported | **All** are reported, one block each |
| Missing file / missing export | Reported, but **at the wrong line** (7 instead of 5: lines of the *compiled* module) and with an on-device path | Reported at the import's line and column in the source, listing the app's files or the module's exports |
| Import cycle | Accepted (ES semantics) | Rejected with the cycle spelled out |
| Runtime stack trace | `at Header (components/Header.tsx:8:42)`, through `bundle.js.map` | **The same** (`components/Header.tsx:8:42`), but only with a **15-line NSH patch** (below). Without it the trace says `bundle.js:34:41` |
| Input | Files in a directory on disk | Path → source map in memory |
| ES module semantics | Full: live bindings, cycles, dynamic `import()`, assets, CSS/Tailwind, `nsh.json` | A subset (see "Limits of the linker") |

**Why route (b):**
- **Size.** Route (b) costs 2.2 MB on top of the single-file compiler #6 already ships. Route (a) costs 15 MB, because rolldown pulls in `nsh-js` (a second QuickJS and JS runtime), tokio, resvg and zstd.
- **Better errors for the Agent.** Route (b) reports every broken file in one build, each with `path:line:col`. Link errors (missing file, missing export, cycle) point at the import in the source file.
- **Fits Draft/Stable.** The Host builds straight from the files it stores. Nothing has to be written to a directory first.
- **The same runtime traces as rolldown**, as long as NSH exposes the source map it already makes (see "The NSH patch").

**What route (a) would buy** is full ES-module semantics plus NSH's asset, CSS and `nsh.json` pipeline. If Mini Apps later need those, route (a) is proven to work on device, and switching costs about 13 MB of `.so`.

**Single-file only is not needed.** Multi-file costs about 4 ms more per build than one `compile_module` of the entry (warm p50 3.2–3.7 ms vs 7.3–7.9 ms), and about 2 MB of `.so`.

## Question (a): does NSH resolve local imports on Android?

**`nsh_bundler::compile_module` (what #6 ships) does not.** It compiles one module and keeps its imports as they are. Its own doc says "only nsh's native modules resolve at run time, so a single module importing nothing else is a whole app".

**The Android runtime cannot load a second module either.** I read the v0.7.2 source (`0c29b5e`):
- The QuickJS loader (`nsh-js/src/modules.rs`) resolves a relative import to a chunk id.
- But chunks only exist for a *split* bundle, and the host has to supply them (`MountSink::load_chunk`).
- The Android platform does not implement `load_chunk`. The engine's fallback is "this host does not load chunks (the app was built split)".
- `NshView.loadBundleFile` reads exactly `bundle.js`, plus `bundle.js.map`, `capabilities.json` and `app.json` next to it.
- So an app has to reach `NshView` as **one** `bundle.js`.

**NSH's bundler does resolve local imports, and it works on Android.** `nsh_bundler::bundle` is behind the crate's default `bundle` feature, which #6 turned off. Getting it to build for Android needed two things:
- **NSH's own `Cargo.lock`.** With a fresh lock, cargo picks rolldown 1.3.x sub-crates that don't compile against `rolldown = "=1.2.13"`. The spike's `compiler/Cargo.lock` is NSH v0.7.2's lock plus our crates.
- **`BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android` with the NDK sysroot**, for QuickJS's bindgen. NSH's `xtask android` sets the same thing.

The resulting `.so` bundled the 6-file app on device into `bundle.js` and `bundle.js.map`. `NshView` then ran it, and runtime errors were mapped back to the `.tsx` files.

Other APIs in v0.7.2 that I checked and that don't help:
- `bundle_hot` / `HotBundle` (dev HMR): needs the `bundle` feature too, and the release AAR has no HMR.
- `rewrite_imports`: only renames specifiers, also `bundle`-gated.
- `split` chunks: Android can't load them.

## Question (b): can the Host combine the files itself?

**Yes**, and the compile errors keep the file name and line. This is `compiler/src/link.rs`:

1. **Compile each file on its own** with `compile_module` (in practice `compile_module_with_map`, below). A compile error therefore always refers to the file's own lines.
   - Every file is compiled, not just the reachable ones, and all errors come back together.
   - Each error gets an `error: <path>:<line>:<col>` header, read from miette's `,-[l:c]` frame header. `compile_module`'s own text has no file name.
2. **Parse each compiled module** (plain ESM JS by now) with oxc, the same version NSH pins, and plan text edits:
   - **Local imports** (`./`, `../`): resolved against the importing file. The resolver tries the path as written, then `.tsx/.ts/.jsx/.js`, then `index.*`; `./x.js` also finds `x.tsx`. The import becomes `const Counter = __morph0_m["components/Counter.tsx"]["Counter"]`.
   - **Native imports** (`nsh`, `nsh:rt`, `nsh/base`) in non-entry modules: hoisted to the bundle's top as `import * as __morph0_nN from "nsh"`, with `const` reads in the module.
   - **`export const/function/class/default`, `export {…}`, `export {…} from`, `export *`:** these become getters on a frozen exports object.
   - **Removed text becomes spaces** (its newlines kept), so each compiled module keeps its lines and columns.
3. **Check the links:**
   - missing files: `error: App.tsx:5:26: cannot find module './components/Countr' (the app's files: …)`
   - missing exports: `error: App.tsx:5:10: './components/Counter' has no export named 'Countr' (it exports: Counter)`
   - cycles: `error: import cycle: lib/format.ts -> lib/index.ts -> lib/format.ts (…)`
4. **Emit dependencies first.** Each non-entry module becomes `__morph0_m["path"] = (() => { … return __morph0_exports({…}, [stars]); })();`. The entry goes last, unwrapped, keeping its own native imports and `mount(App)`.
5. **Join the per-file source maps** at each module's line offset (`oxc_sourcemap::ConcatSourceMapBuilder`) and write the result as `bundle.js.map`. NSH's symbolicator then maps runtime stack traces back to `components/Header.tsx:8:42`.

The linker takes **0.1–0.4 ms on device**; nearly all of a build is the per-file compile.

Concatenating the sources instead (strip local imports, compile once, map lines back) was rejected without being built. Two files that both `import { View } from "nsh"`, or that both declare a top-level `theme`, collide in one scope. Avoiding that needs a parser anyway, and at that point the module wrapper above is the simpler correct thing.

### The NSH patch (`nsh-bundler-compile-module-with-map.patch`)

`compile_native` already builds a source map; `compile_module` drops it. The patch adds a public `nsh_bundler::compile_module_with_map(name, source, ui_sets) -> Result<(code, map_json), String>` (15 lines) and removes one `expect(dead_code)`.

- `build.sh` clones v0.7.2 into `out/nsh-v0.7.2`, applies the patch, and `compiler/Cargo.toml` `[patch]`es the six NSH git crates to that copy.
- **For v1:** upstream it to NSH (a small, obviously useful API for hosts that can't bundle), or carry it as a vendored patch.
- Without it, route (b) still works. Runtime traces then say `bundle.js:<line>`, and the Host can name the file from the module line table the linker returns (`lib/theme.ts:11-21 components/Header.tsx:22-57 …`), but not the source line.

### Limits of the linker (v1 rules for the Agent's code)

| Pattern | Behavior |
|---|---|
| Import cycles | Rejected at link time |
| `import()` of a local file | Not rewritten: fails at run time |
| Top-level `await` outside the entry | Syntax error: non-entry modules are wrapped in an arrow function |
| `export let x` reassigned later | Importers see the value at import time (no live binding) |
| `export default function () {}` without a name | Becomes a `const`, so it is not hoisted |
| Re-exports (`export … from "./x"`) in the entry | Rejected |
| Bare imports other than NSH's modules (`react`, npm packages) | Fail when the bundle loads, as in a single file |
| Missing export of a *native* module | Caught by NSH's compiler (`` `nsh/base` has no export `Buton` ``, with "did you mean `Button`?") |
| Assets, CSS, `nsh.json` | Not handled (out of scope for v1 Mini Apps) |

These are fine rules for generated code, and each one can be stated in the Agent's system prompt or tool docs.

## Error message samples (on device, verbatim from `device-log.txt`)

The syntax error is identical in both routes except for the header. Route (b) adds the `error: path:line:col` line:

```
error: components/Counter.tsx:14:7

  x Expected corresponding JSX closing tag for 'View'.
    ,-[14:7]
  8 |   return (
  9 |     <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
    :      ^^|^
    :        `-- Opened here
 ...
 14 |     </Viewx>
    :       ^^|^^
    :         `-- Expected `</View>`
 15 |   );
    `----
```

Route (a) starts the same block with `components/Counter.tsx` alone. With two files broken, route (b) also prints:

```
error: components/Header.tsx:9:11

  x Unexpected token
    ,-[9:11]
  8 |   if (props.title === "THROW") throw new Error("Header: sample runtime error");
  9 |   return (;
    :           ^
```

Route (a) prints only the Header error.

A missing file. The import is on line **5** of `App.tsx`:

```
route b:  error: App.tsx:5:26: cannot find module './components/Countr' (the app's files: App.tsx, components/Counter.tsx, components/Header.tsx, lib/format.ts, lib/index.ts, lib/theme.ts)

route a:  [UNRESOLVED_IMPORT] Could not resolve './components/Countr' in data/data/dev.morph0.spike.multifile/files/src/rolldown/App.tsx
             ╭─[ data/data/dev.morph0.spike.multifile/files/src/rolldown/App.tsx:7:25 ]
           7 │ import { Counter } from "./components/Countr";
```

A missing export:

```
route b:  error: App.tsx:5:10: './components/Counter' has no export named 'Countr' (it exports: Counter)
route a:  [MISSING_EXPORT] "Countr" is not exported by "components/Counter.tsx".   ╭─[ App.tsx:7:10 ]
```

Rolldown reports positions in the module *after* NSH's JSX plugin, which prepends its `nsh:rt` import. That is why it says line 7 for code on line 5, and it quotes code that is not in the file.

A runtime error thrown in `components/Header.tsx`, as `NshView`'s error listener delivers it:

```
Error: Header: sample runtime error
    at Header (components/Header.tsx:8:42)
    at component (native)
    at <anonymous> (App.tsx:17:5)
    at App (App.tsx:21:11)
    at mount (native)
    at <anonymous> (App.tsx:25:7)
```

Both routes give this exact trace: route (b) through the joined map, route (a) through rolldown's. Without a map (route (b) before the patch) the frames were `at Header (bundle.js:34:41)` … `(bundle.js:175:7)`.

## Numbers

All numbers come from the `Pixel_8_API_36.1` emulator (arm64, Android 36) on an M-series Mac, with two other emulators running on the same host, so expect noise.

**The test app:** 6 files, 2,668 chars in total:

```
App.tsx
components/Header.tsx
components/Counter.tsx
lib/format.ts
lib/theme.ts
lib/index.ts   (a barrel: export * / export {} from)
```

| | Route (b) link | Route (a) rolldown |
|---|---|---|
| Output `bundle.js` | 6.3 KB (wrapper code, unminified) | 3.2 KB (scope-hoisted) |
| `bundle.js.map` | 5.5 KB | 5.6 KB |
| Cold build | 20.8 / 22.7 ms wall; `compile_module`×6 = 10.6 / 11.9 ms | 18.0 / 13.3 ms wall; `bundle()` = 10.8 / 10.3 ms |
| Warm build ×20, min / p50 / max | 7.26 / 7.32 / 7.49 ms and 7.34 / 7.85 / 8.55 ms (2 runs) | 4.88 / 5.67 / 7.63 ms and 5.79 / 6.41 / 8.04 ms (files already on disk) |
| Single `compile_module(App.tsx)`, ×20 warm, for reference | p50 3.24–3.73 ms | |
| `loadBundleFile` → app JS running | 99–110 ms cold, 17–90 ms on later reloads | 73–96 ms cold, 3–83 ms on later reloads |
| Edit 1 file (`theme.ts`) → rebuild | 7.9 ms | 7.0–7.8 ms (includes rewriting 6 files) |

Notes on the timings:
- Some later builds in the run took 13–30 ms. They ran right after other work, with the emulator CPU contended.
- On a host Mac, the linker compiles NSH's own multi-file example `examples/tasks` (6 files) in 0.4 ms and links it in 0.1–0.2 ms.

**Compiler `.so` sizes** (arm64, stripped, `opt-level=s`, fat LTO), all built with the same NSH v0.7.2 lock:

| Build | Size | gzip -9 | `.text` |
|---|---|---|---|
| #6 compiler (`compile_module` only) | 16.50 MB | 7.32 MB | 10.05 MB |
| + linker, oxc parser use, `oxc_sourcemap` (route b) | **18.69 MB** | 7.04 MB | 10.92 MB |
| + `bundle` feature (rolldown, nsh-js/QuickJS, tokio, resvg, zstd) (route a) | **31.54 MB** | 12.32 MB | 19.20 MB |

I didn't chase the route (b) delta. A likely part of it is `oxc`'s default `regular_expression` feature, because the crate depends on `oxc` without `default-features = false`.

## v1 recommendation for #7

**Package.** A Mini App's code is a set of files, keyed by a relative path (`App.tsx`, `components/Card.tsx`, `lib/store.ts`).
- The entry is always `App.tsx`, and it calls `mount`.
- `.tsx` and `.ts` only. Imports are relative (`./`, `../`) or NSH's modules.
- The Host stores the files as the source of truth, for both Draft and Stable.
- `bundle.js` and `bundle.js.map` are build outputs that the Host regenerates; they are never edited.

**Build.** On every Draft change, the Host runs `link_app(files, "App.tsx")`, then writes `bundle.js` and `bundle.js.map` next to the Host-written `capabilities.json` and `app.json`, then calls `loadBundleFile`.
- About 8 ms warm for a small app, plus about 20–100 ms to reload.
- A failed build leaves the last good Draft bundle running.

**Errors to the Agent:**
- **Build errors:** all of them, one block per file, each starting `error: path:line:col` and followed by the code frame.
- **Runtime errors:** from `NshView`'s error listener, with source-mapped `path:line:col` frames.

**Rules to state to the Agent:** no import cycles, no `import()` of local files, top-level `await` only in `App.tsx`, no npm packages.

**Upstream.** Ask NSH for `compile_module_with_map`, or vendor the 15-line patch. Without it, runtime traces name only `bundle.js` lines.

**Caps (suggested, not measured).** Up to about 50 files and 500 KB of source per Mini App. Compile time is linear in source size, at roughly 2 ms per 1–3 KB file warm.

## Suggestions for the Agent tools ticket (#10)

**File tools, not "write the app" tools.** Each tool takes a path inside the Mini App:
- `write_file(path, content)`
- `edit_file(path, old, new)`
- `delete_file(path)`
- `list_files()` / `read_file(path)`

**Building.** Builds happen implicitly after each edit batch, or through an explicit `build()` tool. A build returns either "ok" or the full error text above, which already names files and lines, so the Agent can fix several files in one turn.

**Runtime crashes** go back to the Agent as the mapped stack trace, and the trace's paths are the same keys the file tools take.

## Rebuild

Environment: as in #6.
- macOS arm64, JDK 17, Android SDK with platform 36
- **NDK 29.0.14206865**
- Rust stable ≥ 1.97 (built with 1.100.1), with target `aarch64-linux-android`
- `git` (to clone NSH v0.7.2 for the patch)

```sh
cd spikes/multi-file-mini-apps
./build.sh            # both routes: compiler with rolldown (31.5 MB .so) + APK
./build.sh link       # route (b) only (18.7 MB .so) + APK
# out/libmorph0_compiler.<variant>.so keeps each variant for size checks

adb install -r android/app/build/outputs/apk/release/app-release.apk
adb logcat -c && adb shell am start -W -n dev.morph0.spike.multifile/dev.morph0.spike.MainActivity
sleep 15 && adb logcat -d | grep -E "/(morph0|nsh) *\("    # what device-log.txt holds
```

Host checks (macOS). These need the patched NSH copy in `out/nsh-v0.7.2`, which `./build.sh` creates. Node is optional:

```sh
cd compiler
cargo test --release -- --nocapture                          # linker: sample app, errors, cycle, NSH's examples/tasks, source map, runs in Node with stubbed natives
cargo test --release --features rolldown rolldown -- --nocapture   # route (a) on the host
```

What runs on launch (`MainActivity`, logcat tag `morph0`):
1. Read `assets/app/**` (6 files).
2. Build them with route (b) into the left `NshView` and route (a) into the right one.
3. After 3 s:
   - warm benchmarks: 20 runs each of single compile, link and `bundle()`
   - edit `lib/theme.ts` and rebuild both routes
   - the six error samples, through both routes
4. After 8 s: build both routes with a title that makes `Header.tsx` throw, and log the mapped stack traces.
5. After 11 s: build a good version again.

Screenshots:
- [`screens/both-routes-on-device.png`](screens/both-routes-on-device.png): both routes rendered
- [`screens/after-taps.png`](screens/after-taps.png): after tapping "Add one" in each pane

Build outputs, none of them committed:
- `out/nsh-v0.7.2/` (patched NSH copy, 57 MB)
- `out/*.so`
- `android/app/libs/nsh.aar`
- `android/app/src/main/jniLibs/`
- the APK

## Not done / not verified

- **A physical phone:** none was available, so all timings come from the emulator.
- **Large apps:** about 20+ files or 100 KB+ of source, and build time against that size.
- **Upstreaming `compile_module_with_map` to NSH:** not filed. The patch only exists here.
- **Route (b) `.so` size:** not trimmed (oxc features, `opt-level`), and the size of route (a) without resvg/zstd was not explored.
- **Live bindings and ESM edge cases in route (b)**, beyond what's listed in "Limits of the linker". The Node smoke test covers the sample app's import and export forms only.
- **Hot reload preserving state:** the release AAR has no HMR, so each build restarts the Mini App, as in #6.
- **Runtime crash isolation between two views:** not tested. The runtime error here stopped only its own view's app, and a later `loadBundleFile` recovered it.
