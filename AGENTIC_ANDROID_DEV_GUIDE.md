# Agentic Android development: fast feedback for Morph0

Research checked 2026-12-05. This is a reference for choosing and building a faster development loop, not a list of features already installed. Verify tool versions and `--help` before use. The speedup ranges in the original comparison (2–20×) are hypotheses, not measurements of this repository; they depend on the baseline and cannot be multiplied together.

## Choose the cheapest feedback loop that answers the question

1. Inspect `README.md`, the relevant code and existing tests. For Host/TS logic run `pnpm --filter @morph0/host test` or the affected package's test; for Kotlin use the narrowest Gradle unit test. Run `pnpm typecheck` when TS interfaces change. The README contains setup and full commands.
2. For an Android framework interaction, try a focused host-side test if its behavior is supported. For NSH native rendering, Android permissions, lifecycle, IME, sensors, SMS, JNI, or actual app integration, use an arm64 emulator or device.
3. Reuse an existing scripted `scripts/e2e-*.sh` scenario when it covers the task; inspect the script first, especially its data-reset and permission behavior. Use a dedicated disposable AVD. Capture a screenshot and logs for visual or runtime failures.
4. If a repeated journey is slow, measure it, then add a deterministic fixture or replay at the appropriate seam. Keep one realistic end-to-end path for integration confidence.

Morph0's Host is **NSH TSX**, not Jetpack Compose. `android/app` embeds an `NshView`; its Host bundle is built into APK assets, and Mini App bundles are loaded by `NshMiniAppScreen`. The Android build requires the pinned NSH AAR and the compiler JNI library. The app currently targets arm64 (`android/app/build.gradle.kts`). Commands below are examples to adapt, not evidence that a new integration exists.

## 1. Skip navigation and setup

**Existing seam.** `scripts/e2e-agent.sh` injects a scripted Agent into the debug app using `run-as`; `scripts/e2e-demo.sh` and `host/AcceptanceDemo.test.tsx` share deterministic Agent fixtures. The contract package has fake Host implementations and scripted Codex responses. Prefer extending these seams over repeatedly signing in and prompting a real model. See the README for what each script resets; several mutate app state and permissions.

**Add a fixture when needed.** Define named, versioned scenarios such as `draft-with-error` with fixed clock, app data, network responses and navigation target. Load them through a debug-only entry point or existing injection seam; assert that the expected screen and state are ready before measuring. Reset through a specific fixture command, and keep secrets and real user data out of snapshots and fixtures. Test clean-install and actual sign-in separately when those are the subject.

**Optional deep links.** If navigation is the bottleneck, add a debug-source-set-only intent filter and validate the fixture name before routing. The current manifest has only the launcher filter; the example below requires implementing the debug route first. A package-qualified intent targets the app, while an unqualified intent tests real link resolution:

```sh
adb -s "$ANDROID_SERIAL" shell am start -W -a android.intent.action.VIEW \
  -d 'morph0-debug://fixture/draft-with-error' dev.morph0
```

Keep debug fixture entry points out of release builds and avoid accepting arbitrary file paths or credentials. See Android's [deep link testing instructions](https://developer.android.com/training/app-links/create-deeplinks#testing-filters).

## 2. Render UI without booting Android

For a real Compose screen in another Android module, add deterministic `@Preview` functions with representative states. Install [Android CLI](https://developer.android.com/tools/agents/android-cli), use `android preview list --help` to find the module's previews, then render one from the Android project directory:

```sh
android preview render :app --fqn=com.example.app.HomeScreenKt.HomeScreenPreview
```

The [render command](https://developer.android.com/tools/agents/android-cli/commands/preview_render) emits an image; `--component-tree` requests tree output. Exact FQN, build configuration and output flags are project-specific. Google's [Compose Preview Screenshot Testing](https://developer.android.com/studio/preview/compose-screenshot-testing) adds host-side reference-image comparisons and is experimental; check its current requirements.

**Morph0 limitation:** neither Compose Preview nor Android CLI renders NSH TSX or its native `NshView`. Use existing headless NSH tests for state and behavior and an actual Android screenshot for native visual verification. A separate NSH desktop/web preview could be investigated, but needs a compatible host, fixtures, dimensions and comparison against Android before its output is trusted; it is not an existing Morph0 workflow.

## 3. Explore once, replay many times

The existing E2E shell scripts are already replayable tests. Add stable accessibility labels/IDs where needed, wait for observable conditions instead of fixed sleeps, and assert the outcome, including negative cases. Reuse a fixture to establish the initial state; capture screenshot, hierarchy and logcat on failure.

For a new flow, evaluate [Maestro](https://docs.maestro.dev/get-started/quickstart): it runs YAML flows against an installed app through the device accessibility interface. Example after checking actual screen labels:

```yaml
appId: dev.morph0
---
- launchApp
- assertVisible: "REPLACE WITH ACTUAL LABEL"
```

```sh
maestro test path/to/flow.yaml
```

Alternatively [agent-device](https://github.com/callstack/agent-device/blob/main/website/docs/docs/commands.md) supports `.ad` script replay (`agent-device replay ./session.ad`); [Speedrun](https://github.com/hubastard/speedrun) runs compatible Maestro flows. Check supported commands and behavior at the pinned version before migrating a flow. Tool authors' benchmarks are workload-specific. Accessibility-based selectors require the NSH screen to expose useful semantics; inspect the tree and retain screenshots when it does not.

## 4. Use lightweight simulation selectively

[Robolectric](https://robolectric.org/getting-started/) runs supported Android framework behavior on the JVM using Android framework code and shadows. Add it only for tests that need Android APIs and benefit from running without a device; select an SDK configuration, deterministic dependencies and explicit assertions. [Its shadows have limits](https://robolectric.org/extending/); passing tests do not validate the real Android system, JNI/arm64 NSH renderer or OEM behavior. Existing pure Kotlin tests under `android/*/src/test` already run on the JVM and need no Robolectric merely to test pure logic.

[Robolectric Simulator](https://robolectric.org/simulator/) is a separate, experimental interactive host-side runner. To evaluate it, follow its plugin setup for a disposable branch, run `./gradlew simulateDebug` from `android/`, and compare the target screen with the real arm64 app. Check its JDK and rendering requirements first; native NSH/JNI compatibility is unverified. Treat failures or visual differences as limitations to investigate, not proof of emulator behavior.

The name “android-simulator” is ambiguous. For example, [Jadenfix/android-simulator](https://github.com/Jadenfix/android-simulator) should be evaluated against its current README and actual supported behavior before adopting it; a simulated Android UI or prebuilt apps cannot be assumed to execute Morph0's APK and native libraries. Require a proof: install the actual arm64 APK, load NSH and the compiler, exercise the needed system API, and compare results with an emulator. Until then it is an exploratory tool, not a substitute for an Android runtime.

## 5. Avoid native recompilation for UI edits

Morph0 already separates the native shell and compiler from TSX. Run focused headless tests while editing `host/` or TS packages, and preserve cached AAR and compiler outputs. `BuildHostBundle` in `android/app/build.gradle.kts` tracks Host/package sources and outputs; Gradle can reuse unchanged native work, but a changed Host bundle is still packaged into the APK. Measure `:app:buildHostBundle` and `:app:assembleDebug` before changing that pipeline.

Upstream [NativeShell's development workflow](https://nsh.dev/docs/getting-started/) uses QuickJS and hot updates for TSX and can forward a development server to Android. This does **not** establish that Morph0's embedded, pinned, patched NSH setup supports that workflow. To investigate: use the repository's pinned CLI (`scripts/nsh`), inspect its help and source, build a disposable debug-only loader or dev host, load a known TSX change, and time edit-to-visible-update. Compare the result and native capabilities with the packaged app. Rebuild the native shell, NSH AAR or compiler when their code, ABI, permissions, native dependencies or bridge implementation change. Do not expose a development bundle endpoint in release builds. See [NSH Android embedding](https://nsh.dev/docs/embedding-android/) for bundle loading and lifecycle.

## 6. Move verification outside the emulator

- Run pure Kotlin domain and bridge tests via `(cd android && ./gradlew testDebugUnitTest :contracts:test)`; use Gradle's `--tests` with an existing fully qualified test class for a smaller loop. The app module's Gradle configuration still requires the NSH AAR even for some unit-test tasks.
- Run TS tests via the affected pnpm package and shared contract suites; use scripted model responses instead of live calls unless testing the provider integration itself. Rust compiler tests are `scripts/build-compiler.sh --test`.
- For Android Views or Compose with compatible host rendering, evaluate [Roborazzi](https://github.com/takahirom/roborazzi) with Robolectric: add its documented plugin/dependencies, write a capture test, record an approved reference using the generated `recordRoborazziDebug` task, then run `verifyRoborazziDebug` in a pinned rendering environment. Confirm generated task names with `./gradlew tasks`. Review diffs before updating baselines. Morph0's NSH native rendering is not established to work under Robolectric; prototype it before depending on screenshots.
- Keep device tests for native rendering, actual capability grants, lifecycle, system UI, install and platform integration. A green mock proves behavior at the mock seam, not end-to-end behavior.

## 7. Make emulator interaction cheaper

Use a dedicated arm64 AVD matching the app ABI. Check `adb devices -l`, set `ANDROID_SERIAL`, and keep the emulator running across iterations. Android [Quick Boot snapshots](https://developer.android.com/studio/run/emulator-snapshots) can restore a prepared state; do not put real credentials in a shared snapshot. A snapshot is not a substitute for clean-install coverage. For headless runs, consult the [emulator command-line options](https://developer.android.com/studio/run/emulator-commandline); `-no-window` removes the window, while `-no-snapshot` disables Quick Boot and causes a cold boot.

For baseline inspection, with a disposable test device selected:

```sh
adb -s "$ANDROID_SERIAL" shell am start -W -n dev.morph0/.MainActivity
adb -s "$ANDROID_SERIAL" exec-out screencap -p > /tmp/morph0-screen.png
adb -s "$ANDROID_SERIAL" logcat -d -t 500 > /tmp/morph0-logcat.txt
```

Capture the hierarchy using `uiautomator dump` if accessibility inspection is useful; prefer semantic selectors to coordinates. Reduce animations only on a disposable AVD when they are not under test, and document or restore device settings afterward. [Agemu](https://github.com/piotr-graczyk-dev/agentic-emulator) provides CLI/MCP control, screenshots and trees over stock Android emulators; its managed AVD requirements may require a separate device. [agent-device](https://github.com/callstack/agent-device) is another option. Neither replaces the guest OS. Evaluate installation, supported host/AVD architecture, device selection, screenshot fidelity and compatibility with NSH before adopting.

## Measure and decide

For a representative change, record cold setup, warm setup, build, launch/fixture setup, interaction, assertion and total elapsed time separately. Run baseline and candidate on the same machine, AVD, fixture, versions and assertion; perform several warm runs and report medians, failures and what was excluded. Also compare a cold run when startup matters. Record whether app data was reset and whether caches or snapshots were used. Promote a technique only when it preserves the behavior being checked and improves this repository's measured loop.

The commands and tool integrations in this guide were researched against documentation and repository sources; new preview, replay, simulation, screenshot and hot-reload integrations were not installed or executed as part of this research.
