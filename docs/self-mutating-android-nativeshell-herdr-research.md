# Self-mutating Android apps — NativeShell + Herdr

> Consolidated implementation research · 1 December 2026
> 
> Sources: recovered conversations from 25–30 November, the prior Android app factory research brief, and the separate Pi Codex OAuth guide. This is an engineering handoff, not a claim that the implementation exists.

**Original research brief · 26–29 November 2026; extended through 1 December 2026**  
**Working concept:** AppMama-like app creation, Herdr-like moddability, Native Shell / GPUI-inspired UI, and a minimal on-device APK packaging pipeline.  
**Status:** Architecture exploration, not an implemented or tested system.


## Start here: the implementation direction

The product is **an agent-editable native Android shell**, capable of creating its own independently installable descendants. Herdr's desktop app is the model for mutable UI and stable session infrastructure; AppMama is the model for creating real APKs, but not for the toolchain footprint. NativeShell (NSH) is the runtime candidate, rather than a requirement to port GPUI itself. Keep Pi's agent loop, not its TUI. Use ACP for structured external agents and a PTY/SSH fallback for terminal-only interactions.

| Workstream | First implementation question | Where to read |
|---|---|---|
| Native runtime | Can an ARM64 Android host load and replace TSX without rebuilding APKs? | §§4, 16 |
| Agent runtime | Can we embed a Rust/Pi-style loop with scoped tools and no Node? | §§6, 16 |
| APK factory | Can we specialize two own-template APKs and update one safely? | §§8–10, 16 |
| Herdr mobile | Can UI modules reload without losing agent/terminal sessions? | §§5, 7, 17 |
| Provider login | How does Pi's historical Codex browser OAuth flow work? | §20 |
| Implementation sequence | Which spikes gate the rest, and what evidence is needed? | §§13, 19 |

**Constraints recovered from your discussions:** native UI, small runtime/toolchain, precompiled native code, on-device edits, independently installed applications, configurable app identity/icons/permissions, and a new mobile mod system rather than Pi's desktop TUI. No signature bypass or third-party app patching is needed.

**Status labels:** *Recovered* = prior chat or saved research; *Proposed* = engineering synthesis to guide implementation; *Spike* = must be proven on an actual device. All upstream implementation details are historical research leads unless specifically verified at a pinned commit during implementation.

## 1. The idea we are trying to build

Build an Android application that creates other independently installable Android applications from natural-language prompts. Unlike a conventional mobile IDE, it should not need to ship a complete Android development toolchain to generate every app.

The key insight is to separate **the native runtime, which is compiled ahead of time**, from **the application-specific code, which is generated and edited on the phone**.

A generated app should have its own launcher icon, name, Android application ID (package name), declared permissions, data sandbox and initial UI. It should also be possible for that app to contain an embedded coding agent, allowing its owner to keep modifying it after installation rather than repeatedly returning to the original builder.

There are two closely related products in this idea:

- **Herdr-like Android client:** manage agents, sessions, terminals and remote machines, with its own UI and behavior editable through mods.
- **General app factory:** generate independent apps using the same precompiled runtime, with optional embedded agents and app-generation capability.

The Android Herdr client can be the first application built using the framework; it is not necessary to make every generated app a terminal multiplexer.

Here, “self-replication” means explicitly authorized creation of new app instances and installation through Android's ordinary user-controlled installer. It does not mean autonomous propagation, background installation, modification of third-party APKs, or bypassing OS security.

### Core constraints from our discussions

- No full Node.js runtime just to run a coding agent, if avoidable.
- Avoid shipping Gradle, JDK, Kotlin compiler, Android SDK/NDK and Rust compiler in every app.
- Reuse precompiled native code rather than recompiling Rust or JNI for each feature.
- Prefer real native UI instead of relying on a WebView for every application.
- Keep an agent inside the generated app so the user can continue prompting it to change its UI and behavior.
- Adopt Herdr's editable UI/mod philosophy, not necessarily its existing desktop renderer or Pi's TUI.
- Generate a genuine APK on the phone, with the requested app ID, icon, name and permission manifest, and sign it using a key controlled by the app owner.
- Preserve Android's application identity, signing, permission, and installation boundaries.

## 2. Mental model: AppMama vs Herdr vs our approach

| | AppMama | Herdr | Proposed app factory |
|---|---|---|---|
| Primary purpose | Build Android applications with AI | Manage coding agents and terminals | Build apps that remain editable by their owners |
| Native code | Compiled during app build | Precompiled Rust desktop application | Precompiled reusable Android host |
| Editable layer | Generated Android project | JavaScript mods, layout, keybindings | TSX / JS app modules and mods |
| Build pipeline | Embedded Android toolchain | Native app development outside the mod loop | Small TSX compiler + APK resource/manifest packager + signer |
| Installation | Real generated APK | Desktop application | Independent signed APK per generated app |
| Agent after installation | Builder can iterate on projects; embedded agent in each output is not established | Agents can edit Herdr configuration/mods | Embedded agent is a first-class optional component of generated apps |
| Main limitation | Full build environment costs storage, memory and time | Desktop assumptions | Native capabilities are limited to what the precompiled shell exposes |

AppMama is the **product reference**, Herdr is the **self-customizing application reference**, and Native Shell is the **runtime candidate**. Pi or a Rust port of Pi is the **agent-harness candidate**. ACP is an **interoperability protocol**, not a UI framework or local model engine.

## 3. High-level architecture

```mermaid
flowchart TD
    U[User prompt] --> A[Embedded agent harness]
    A --> T[Capability-scoped tools]
    T --> W[App workspace: TSX, logic, assets, config]
    W --> C[In-process NSH compiler]
    C --> P[Native preview + tests]
    P --> R{User-approved change}
    R -->|Runtime-only| L[Activate new local module revision]
    R -->|New identity or manifest| F[APK factory]
    H[Precompiled Android host: DEX + Rust libs + NSH] --> F
    W --> F
    F --> S[Local signing + verification]
    S --> I[Android system installer]
    I --> N[Independent generated app]
    N --> E[Its own optional embedded agent]
    E --> W2[Its own app workspace]
```

### The three planes

1. **Trusted native host:** Android activity/application, Native Shell runtime, native bridges, compiler, permission broker, revision manager, and optional packaging/signing service. It is released through normal app builds and is not arbitrarily rewritten by an LLM.
2. **Mutable application plane:** TSX, JS business logic, assets, view configurations, skills, mods and schema migrations. This is what an agent normally changes. The host validates, previews and activates revisions.
3. **Identity/package plane:** Android manifest, package identity, version, launcher resources and APK signing. Changes here produce a new APK and require the appropriate installation workflow.

The host's capabilities bound what mutable application code can do. A new native capability absent from the host requires a new trusted host release, not just a different prompt.

## 4. Native Shell (NSH) vs GPUI vs GPUI Shell

Earlier discussions considered porting GPUI to Android. That remains an interesting native editor/terminal option, but current NSH documentation provides a more direct mobile implementation path.

| Technology | Role | Relevance |
|---|---|---|
| GPUI | Rust UI framework associated with Zed | Excellent reference for desktop UI primitives and rendering; direct Android port adds platform work |
| GPUI Shell / GPUI Kit | Extensible desktop UI ecosystem | Reference for dynamic, agent-editable UI and mods |
| Native Shell (NSH) | Rust-based cross-platform native UI framework | Primary runtime candidate; Android backend uses Android native views, not a GPUI Vulkan port |
| QuickJS | Embedded JS engine | Execute generated TSX/JS modules without shipping Node.js |
| NSH bundler | Rust compiler/bundler | Candidate for compiling generated TSX inside the Android host |

NSH's documented Android embedding API uses `nsh.aar` and `com.longbridge.nsh.NshView`. It loads TSX bundles or signed packages. Its architecture uses a Rust reactive graph and platform renderer, with JavaScript for TSX application modules. A Rust-only NSH application does not require the JS engine, whereas our mutable TSX variant does.

Its compiler is documented as usable in process via `nsh_bundler::compile_module`. This is especially relevant: we can investigate linking that compiler into the Android host instead of shipping an external JS compiler or Node. This does **not** prove the bundler has already been tested on Android in this exact embedded setup.

```text
Generated TSX + JS logic
         │
         ▼
  NSH bundler (Rust)
         │
         ▼
 QuickJS module sandbox
         │
         ▼
 Rust state/layout/reconciliation
         │
         ▼
 Android native views + controlled native bridges
```

**Important correction to our initial GPUI framing:** share the app/mod language and design principles with Herdr/GPUI where practical, but use NSH's Android backend rather than assuming the desktop Herdr GPUI executable already runs on Android. A raw GPUI Android port is a separate, higher-risk path. Zed Android community ports are useful references for terminal/editor requirements that NSH may not already meet.

References: [NSH](https://nsh.dev/), [source](https://github.com/longbridge/nsh), [architecture](https://nsh.dev/docs/architecture/), [Android embedding](https://nsh.dev/docs/android/), [packaging](https://nsh.dev/docs/packaging/), [project configuration](https://nsh.dev/docs/project-structure/), [Longbridge GPUI Kit](https://github.com/longbridge/gpui-kit), [GPUI in Zed](https://github.com/zed-industries/zed), [community Zed Android port](https://github.com/Dylanmurzello/zed-android-port).

## 5. Herdr as the first application and the mod architecture

Herdr is no longer just a reference to a terminal multiplexer. Its ecosystem separates the terminal/agent runtime from the desktop app. The desktop UI supports JS mods, layout and keybinding customization; edits can be reloaded while the separate runtime retains terminals. The agent guide teaches coding agents to manipulate this environment.

Potential reuse:

- `herdr-core`: inspect its session/terminal APIs, protocol, PTY implementation and remote-machine support.
- `herdr-app`: inspect its mod lifecycle, layout model, action API, state subscriptions, reload behavior and default agent instructions.
- Original Herdr TUI: useful source of operational concepts such as workspaces, agent detection, native session restore and socket APIs. Not the UI we want to ship verbatim.

### Android version

```mermaid
flowchart LR
    UI[NSH TSX: tabs, agent views, mod UI] --> API[Typed host API]
    API --> SES[Session registry]
    API --> ACP[ACP client]
    API --> PTY[Terminal / SSH adapter]
    ACP --> LOC[Embedded local harness]
    ACP --> REM[Remote agent gateway]
    PTY --> HC[Remote Herdr core or SSH host]
    SES --> DB[(Local session storage)]
```

Start with a small mobile NSH client, remote sessions/SSH and structured agent events. Do not assume Android can launch every Linux CLI binary or preserve every terminal forever in the background. Investigate foreground-service restrictions, reconnect logic and terminal rendering/input separately.

Mods should be first-class units, with stable IDs, versioned configuration and declared capability access. A mod can contribute a panel, command, menu, dialog, settings page, background task or a new data view. Ordinary app modules and mods should share the same capability model, though their lifecycle and entry points can differ.

Potential mod API (illustrative, not upstream Herdr/NSH APIs):

```ts
interface ModDefinition {
  id: string;
  apiVersion: number;
  capabilities: string[];
  activate(ctx: ModContext): void;
  deactivate?(): void;
}

// ctx.ui.registerPanel(...)
// ctx.commands.register(...)
// ctx.sessions.subscribe(...)
// ctx.storage.open(...)
```

Keep core functionality accessible even if the user's latest mod crashes. The mod system should not be able to rewrite its own permission broker, signing authority or recovery path.

References: [Herdr](https://herdr.dev/), [original TUI](https://github.com/herdrdev/herdr), [Herdr Core](https://github.com/herdrdev/herdr-core), [Herdr desktop app](https://github.com/herdrdev/herdr-app), [default agent instructions](https://github.com/herdrdev/herdr-app/blob/master/defaults/AGENTS.md), [Herdr skill](https://github.com/herdrdev/herdr/tree/master/skills/herdr).

## 6. Embedded coding harness: Pi, Rust and QuickJS

Our prior question was how difficult it would be to run `pi.dev` under `nsh.dev` without embedding the whole Node runtime. Since we want a new NSH mod system and mobile UI anyway, the best thing to reuse is the **agent loop and session semantics**, not necessarily the full CLI.

### Options to investigate

| Option | What we reuse | Main trade-off |
|---|---|---|
| TypeScript Pi core on QuickJS | `pi-ai`, `pi-agent-core`, selected session logic | Need host adapters for Node/Web APIs and dependencies; easiest to track upstream TS when compatibility works |
| Rust Pi port embedded natively | Rust agent loop, provider streams, session logic | Android cross-compilation and host integration; avoids Node; existing Rust implementation reduces porting work |
| Pi core compiled to WASM | Portable computation/agent components | Networking, file IO, process APIs and async host bindings still need adapters; extra VM cost |
| Small custom Rust harness | Minimal tool calling, provider access, session storage | Lowest dependency footprint but recreates upstream behavior and auth integrations |
| Remote ACP agents | Existing Codex, Claude Code, OpenCode, Pi binaries on another machine | No local CLI/toolchain needed, but network/remote host required |

### Candidate repositories

- [Pi](https://pi.dev/) / [earendil-works/pi](https://github.com/earendil-works/pi): provider abstraction, agent loop and CLI. Inspect `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` first.
- [yannelli/pi-rust](https://github.com/yannelli/pi-rust): an existing Rust port. Its README describes embedded QuickJS, Node built-in compatibility and RPC/JSON compatibility with upstream Pi. Earlier research highlighted `pi-embedded`; verify its present public API and Android target support against the pinned commit. This makes a from-scratch Rust rewrite less attractive.
- [jefby/pi_rust](https://github.com/jefby/pi_rust): another Rust port focused on the coding-agent loop; compare its embedding and maintenance characteristics.

**Suggested evaluation:** try a tiny embedded Rust/Pi loop and a stripped TypeScript Pi core side-by-side. If the Rust port builds on Android and exposes suitable library APIs, prefer it to maintaining a large QuickJS Node compatibility layer. Do not port Pi's TUI or existing extension loader solely for parity. Keep skills/prompts and a new capability-scoped extension SDK where useful.

### Node API compatibility checklist

Inspect actual imports before promising full compatibility: `fs`, `path`, `process`, streams, buffers, timers, `crypto`, `fetch`, HTTP/SSE, `os`, event emitters, dynamic loading, child processes, auth/browser flows and package resolution. QuickJS is a JS engine, not Node.js. NSH's host modules and pi-rust's QuickJS shims are different implementations and should not be assumed interchangeable.

WASM is not inherently a smaller or easier solution than a Rust Android library. For the MVP, native Rust linked into the host is a simpler candidate for networking and filesystem tools; consider WASM later for isolated portable computation if justified.

### Agent tool surface

The agent should work on a scoped app workspace and expose structured tools rather than unrestricted shell access:

`read`, `list`, `search`, `apply_patch`, `compile`, `preview`, `test`, `get_logs`, `show_diff`, `request_capability`, `activate_revision`, `rollback`, `request_export_apk`.

Host-side validation and user approval are required for activation, sensitive capability changes and APK export/install. API credentials remain in a host-controlled credential store, rather than in agent-visible source files or exported APK assets.

## 7. ACP and Cydonia: don't build a separate UI for every agent

In the recent Cydonia discussion, the interesting observation was that an opinionated app can be built over shared agent/session primitives instead of inventing a new integration for every coding agent.

Cydonia is a Rust/GPUI desktop knowledge base with articles, boards, tables, canvases, live designs and ACP agent sessions. It is a useful reference for artifact-oriented UI and semantic agent interaction. It is not established to be built on Herdr; a Herdr mod reproducing some of its experience is an architectural hypothesis, not an existing implementation.

**ACP (Agent Client Protocol)** separates a client UI from the coding agent. It provides structured session updates, messages, plans, tool-call state, permission interactions and other capabilities, rather than requiring the client to infer everything from terminal screen contents.

| Agent | ACP entry point / adapter | Deployment assumption |
|---|---|---|
| Codex CLI | `codex-acp`, distributed via `@agentclientprotocol/codex-acp` | Adapter talks to Codex app-server; run on a compatible machine |
| Claude Code / Claude Agent | `claude-agent-acp`, via `@agentclientprotocol/claude-agent-acp` | Adapter uses Claude Agent SDK; compatible host and auth required |
| OpenCode | `opencode acp` | Native ACP command on the host |
| Pi | Third-party `pi-acp` adapter, e.g. `Attamusc/pi-acp` | Existing Pi adapter requires its own runtime; a native embedded harness can expose our own adapter |

The usual local client spawns an ACP server process and exchanges JSON-RPC messages via stdin/stdout. For an Android client connecting to a remote machine, use an authenticated remote bridge, SSH transport or other supported ACP transport; don't assume an arbitrary ACP process can run on Android. Negotiate protocol versions and capabilities rather than assuming every agent implements the same operations.

For local in-process use, define an internal agent event interface and map it to ACP semantics where helpful. There is no need to spawn a subprocess solely to make an embedded agent appear to be remote.

References: [ACP docs](https://agentclientprotocol.com/), [agent directory](https://agentclientprotocol.com/get-started/agents), [ACP implementation comparison](https://harnessnotes.com/acp), [Pi adapter](https://github.com/Attamusc/pi-acp), [Cydonia](https://cydonia.sh/). Native Herdr ACP support/issue status was discussed but is not established by the retrieved material; check current upstream issues before deciding whether to contribute an adapter.

## 8. The minimal APK factory

This is the main differentiator from AppMama.

**Build once off-device:** use normal Android development tools to produce a generic shell with fixed Kotlin/Java classes, DEX, precompiled Rust `.so` libraries, NSH, optional agent harness, compiler and capability bridges. Keep reusable resource inputs and stable IDs where necessary. Build separate variants if desired (viewer-only, agent-enabled, factory-enabled).

**Package many times on-device:** generate app code and resources, construct a package manifest from validated configuration, assemble APK, align, sign and verify it. No application-specific native code compilation is needed for apps that stay within the shell's capabilities.

### Two packaging approaches

| Approach | Description | Risk / benefit |
|---|---|---|
| A. Resource relinking | Reuse DEX/native libraries, compile changed resources and link manifest/resources using a small Android-compatible AAPT2 pipeline | More systematic resource and manifest handling; requires ported AAPT2, framework resource input and careful resource ID compatibility |
| B. Controlled template transformation | Use our own known prebuilt APK template, change structured manifest/resources and replace app assets with a format-aware packager | Potentially much smaller; fragile unless binary XML, resources, package references and APK layout are handled correctly |

Start with A as the baseline if its dependencies are acceptable, and benchmark B against it. Use the known template only, not arbitrary third-party APKs. Existing open-source implementations below give evidence that a controlled shell factory is worth testing.

### APK contents (conceptual)

```text
GeneratedApp.apk
├── AndroidManifest.xml      # binary manifest for this app identity
├── classes.dex             # shared precompiled host
├── classes2.dex            # optional shared dependencies
├── resources.arsc          # linked/consistent resource table
├── res/                    # icon, label, splash/theme resources
├── lib/arm64-v8a/          # shared native host + NSH + optional agent
│   └── *.so
└── assets/
    ├── app.bundle          # generated NSH module
    ├── app.config.json     # bootstrap configuration
    └── seed/               # optional editable source, skills, assets
```

APK signing metadata is generated by the signer, not reused from the original template. Keep launcher icons in proper adaptive/legacy resource forms. A resource ID used by compiled DEX must continue to resolve to the correct resource after relinking.

### Minimal toolchain inventory

| Component | Needed on device? |
|---|---|
| Rust compiler / Cargo / NDK | No for routine generation; needed off-device to build host or add native capabilities |
| Kotlin compiler / D8 / R8 / Gradle | No if all Android classes remain precompiled and resources remain compatible |
| Node.js / npm | No if NSH compiler and embedded harness meet requirements |
| NSH bundler | Yes, embedded or equivalent compact compiler |
| Resource + manifest packaging | Yes: AAPT2 plus required inputs, or a tested format-aware template packager |
| ZIP assembly + alignment | Yes, a small native library or equivalent tool |
| APK signer + verification | Yes, compact supported implementation with local keys |
| Java runtime | Not inherently needed for JS/Rust host; might be required by a chosen standalone signing/resource tool; prefer library integration or evaluate alternatives |
| PackageInstaller | Android OS component; user confirmation still applies |

### Important constraints on package identity

`applicationId` is the installed app's identity, not necessarily the source-code namespace. Design host components with stable fully qualified class names. Avoid hard-coded package strings, duplicate provider authorities and fixed app-specific deep links. Test FileProvider authority, custom permissions, intents, `BuildConfig`, generated resource namespaces and any third-party library assumptions.

Changing the package name is not an update. It creates a separate installed app with a separate data sandbox. Renaming an existing app's identity while preserving its data requires an explicit export/import migration. Changing just its launcher name/icon usually requires a new APK, unless predeclared activity aliases already cover the desired change.

### Signing and installation

Use a stable, user-controlled signing key per generated app identity (or another deliberately chosen ownership model). Keep keys protected; never place private keys or API tokens inside exported APKs. A child app that needs to publish future APK revisions must have a defined signing-authority workflow, e.g. explicitly mediated by the builder or user-authorized key provisioning; Android Keystore keys are normally isolated to their owning app and cannot simply be copied to a child.

For ordinary updates: same application ID, compatible signing certificate/lineage, and a valid versionCode progression. For a new app: unique application ID and designated signing key. A modified APK must be signed again. Android's system installer controls consent and installation; do not silently install or bypass unknown-source restrictions.

APK alignment must precede signing when using apksigner-style tooling. Validate both APK layout and native ELF compatibility for 16 KB page-size devices. Alignment alone cannot fix incompatible native binaries. Check Android developer-verification rules for the intended distribution market before release.

References: [AAPT2](https://developer.android.com/tools/aapt2), [command-line build](https://developer.android.com/build/building-cmdline), [manifest](https://developer.android.com/guide/topics/manifest/manifest-element), [APK signing](https://developer.android.com/tools/apksigner), [zipalign](https://developer.android.com/tools/zipalign), [16 KB support](https://developer.android.com/guide/practices/page-sizes), [app signing](https://developer.android.com/studio/publish/app-signing).

## 9. Self-editing and app generation are distinct operations

```mermaid
flowchart TD
    Q[User requests change] --> D{Does it change native identity or capabilities?}
    D -->|No| M[Edit TSX/JS/data modules]
    M --> V[Compile and validate in staging]
    V --> A[Approve and activate]
    A --> B[Retain last known-good revision]
    D -->|Manifest or icon/name| K[Prepare updated APK]
    K --> S[Authorize signing and installation]
    D -->|New package ID| N[Create independent app APK]
    N --> S
    D -->|Native feature absent from host| H[Build trusted host release off-device]
```

| User request | Required operation |
|---|---|
| Add a dashboard, change theme or business logic | Local module revision |
| Add a SQLite field | Module revision + versioned data migration |
| Use an already-declared, implemented camera capability | Runtime capability request + Android permission consent where applicable |
| Add an undeclared camera permission | New APK manifest and user-approved update, plus an existing camera bridge |
| Add arbitrary new Rust/JNI implementation | New compiled native host release |
| Create another app from this app | New identity, app-specific source/assets, signing and explicit installation |
| Modify app icon, name, version or manifest | Repackage and sign; normal update if identity stays the same |

### Revision and recovery model

Store editable source and generated artifacts separately. Use a staging revision, compile, run smoke tests, preview and show the diff. Activate atomically after approval. Retain previous source/bundle versions and database backup/migration recovery where necessary. Provide a trusted recovery UI that works even if every mutable module fails. An agent must not be able to modify the recovery, security or signing boundaries.

A generated app may include the agent and the full factory as optional capabilities. Whether every child should be able to create another child is an explicit product decision; it adds package size, signing/permission complexity and distribution-policy exposure. Default to agent-enabled apps without packaging authority unless requested.

## 10. Distribution and Play Store reality

Google Play distinguishes between an ordinary app's interpreted content and updating the distributed application itself. Current policy prohibits Play apps from self-updating outside Play and downloading executable DEX/JAR/native libraries outside Play; interpreted code has a limited exception but still must comply with Play policies and must not bypass Android permissions. `REQUEST_INSTALL_PACKAGES` is a restricted permission with user-driven installation and additional policy requirements. Bundling other APKs as assets and self-modification can also raise policy issues under that permission's rules.

A user-generated APK built locally is not automatically the same as a downloaded `.so`, but that distinction does not guarantee Play eligibility. AppMama's Play listing is evidence a related product exists, not proof that our exact self-editing or factory approach would pass review. In particular, generating new native code on the phone is not a blanket exception to Play's policy.

Recommended research split:

- **Direct-distribution prototype:** user-controlled APK generation and explicit install/update, on a test device; evaluate Android platform behavior first.
- **Potential Play-distributed edition:** normal Play updates for its native host, carefully scoped interpreted modules, and export/install capabilities only if permitted after policy review. Avoid relying on a bundled APK template or installer permission being automatically acceptable.

References: [Play Device and Network Abuse policy](https://support.google.com/googleplay/android-developer/answer/16559646), [REQUEST_INSTALL_PACKAGES policy](https://support.google.com/googleplay/android-developer/answer/12085295), [sensitive permissions and APIs](https://support.google.com/googleplay/android-developer/answer/16558241), [SDK requirements](https://support.google.com/googleplay/android-developer/answer/13323374).

## 11. Related products and research references

### Previously discussed

| Project | Why it matters |
|---|---|
| [AppMama](https://appmama.app/) · [on-device build architecture](https://appmama.app/build-apk-on-android) · [Play listing](https://play.google.com/store/apps/details?id=dev.appmama) | Closest product reference. Its published description says it ships Termux-derived Linux tooling, JDK, Gradle, Node and ARM Android build tools. It compiles real APKs on-device, rather than simply generating browser apps. |
| [Appacadabra](https://github.com/dmvieira/appacadabra) | Open-source reference for AI-generated web micro-apps with mobile-device bridges and a mutable runtime. Useful for capability design, not proof of a native NSH APK factory. |
| [Herdr](https://herdr.dev/) | Mod-driven agent UI, terminals, sessions and remote orchestration. |
| [Native Shell](https://nsh.dev/) | Dynamic native UI, sandboxed TSX and an Android embedding SDK. |
| [Pi](https://pi.dev/) / [pi-rust](https://github.com/yannelli/pi-rust) | Reusable agent loop and provider/session tooling without necessarily shipping Node. |
| [Cydonia](https://cydonia.sh/) | Structured artifacts and ACP-driven agent sessions within a GPUI desktop app. |
| Zedra / Zed Android community ports | Earlier references for GPUI-style Android editor possibilities. Exact Zedra repository identity was not recovered; the linked Zed Android port in section 4 is a separately verified reference. |
| Wabi, MyHapps, BYVE | Earlier product-discovery leads; exact product identities, capabilities and repository links were not recovered reliably. Do not treat them as established technical implementations. |

### Additional references found during this consolidation

These were not necessarily in the original conversations; they materially strengthen the minimal APK factory research.

| Project | Relevance |
|---|---|
| **[iappyxOS](https://github.com/iappyx/iappyxOS)** | Particularly close packaging reference. MIT-licensed repo describes a prebuilt WebView shell, injected HTML/JS, binary manifest package customization, local APK signing and user-controlled installation. Study its own-template packaging and signing implementation; replace WebView runtime with NSH in our design. Claims about device compatibility and key handling require testing. |
| [web-to-app](https://github.com/shiaho777/web-to-app) | Separate builder and generated shell modules; useful comparison for shell asset packaging and resource/manifest handling. Focus on its own-shell generation rather than cloning other apps. |
| [PocketCode](https://github.com/M1ssbe4r/PocketCode) | Android-first agent workspace with editing, terminal and Gradle-based Android builds. Useful full-toolchain comparison. |
| [jefby/pi_rust](https://github.com/jefby/pi_rust) | Additional Rust agent-harness port to compare against yannelli/pi-rust. |
| [NSH in-process compiler](https://nsh.dev/docs/architecture/) and [Android packaging configuration](https://nsh.dev/docs/packaging/) | Stronger evidence that a mobile packager could reuse existing NSH compilation and packaging abstractions rather than designing a new UI compiler. |

## 12. Suggested repository structure (proposal)

```text
android-app-factory/
├── android-host/          # Kotlin Android activity, lifecycle, installation UI
├── crates/
│   ├── runtime/           # NSH integration + native capabilities
│   ├── agent/             # embedded Pi-compatible harness
│   ├── compiler/          # TSX compiler integration
│   ├── workspace/         # revisions, file access, data migration
│   ├── mod-sdk/           # capability contracts + contribution lifecycle
│   ├── acp-client/        # structured local/remote agent connections
│   ├── herdr-client/      # terminal/session/remote adapters
│   ├── apk-factory/       # own-shell packaging + validation
│   └── signing/           # owner-mediated signing / key references
├── modules/
│   ├── builder/           # app factory UI
│   ├── herdr-mobile/      # first self-editable application
│   └── agent-ui/          # reusable agent controls and diff review
├── templates/             # precompiled host artifacts + resource inputs
├── skills/                # agent instructions for app/mod development
└── tests/                 # Android packaging, runtime and security tests
```

Conceptual app descriptor, not an actual NSH config:

```json
{
  "applicationId": "com.example.fieldnotes",
  "displayName": "Field Notes",
  "versionCode": 1,
  "icon": "assets/icon.png",
  "entry": "src/App.tsx",
  "capabilities": ["storage.sqlite", "camera.capture"],
  "androidPermissions": ["android.permission.CAMERA"],
  "hostProfile": "agent-enabled",
  "embeddedAgent": true,
  "apkFactoryEnabled": false
}
```

The descriptor is validated against the selected host profile; the agent cannot invent a permission or native capability that the host has not explicitly implemented/authorized. Separate user grants from manifest declarations and internal JS sandbox grants.

## 13. Prototype sequence and go/no-go tests

| Phase | Deliverable | Proof required |
|---|---|---|
| 0. Runtime spike | Embed `nsh.aar`, load sample TSX on arm64 Android | Native views, input, network and lifecycle working; record binary sizes |
| 1. On-device compiler | Edit TSX source and compile in process | No Node/JDK/Gradle for runtime edits; meaningful errors and latency measurements |
| 2. Embedded agent | Prompt → edit files → compile → preview → approval | One real LLM provider, scoped file access, visible diff and crash recovery |
| 3. APK factory | Make two independent apps from the same precompiled shell | Distinct package IDs/icons/names, valid signatures, both install/launch, independent app data |
| 4. Manifest and update | Add an implemented but initially undeclared permission; build update | Same app identity and certificate, new version, data preserved, Android permission consent respected |
| 5. Child self-editing | Generated app updates its own TSX | No parent builder required for ordinary edits; rollback works; no credentials leaked in APK |
| 6. Herdr mobile | Structured agent panel, session list and terminal/SSH access | Resume and reconnect to remote agent; build mod from within client |
| 7. Interoperability | ACP client and local harness adapter | Codex/Claude/OpenCode/Pi on supported remote hosts; tool/permission events correctly represented |
| 8. Distribution review | Direct-install workflow, then Play-specific policy review | 16 KB devices, signing ownership, install consent, manifest minimization and policy feasibility |

Phases 0–4 are the critical technical risks; do these before building a polished mobile IDE. Phase 6 can be developed independently after the NSH runtime works.

### Metrics worth recording

- Download size, installed size and peak RSS for each host variant.
- TSX compile/preview latency and APK packaging/signing latency on a midrange ARM64 phone.
- Total storage per generated app (native libraries duplicated across independently installed APKs unless a different supported platform architecture is chosen).
- Cold start, UI frame stability, agent streaming responsiveness and memory limits.
- Success rate across Android versions and 4 KB / 16 KB page configurations.
- Update/data preservation, lost-key recovery and failed-revision recovery.

No measured values are available yet; do not present size or latency targets as benchmarks.

## 14. Open decisions and blockers

1. **Native runtime:** can NSH's in-process compiler and needed native bridges be embedded on Android with an acceptable footprint? Does its native UI cover terminal/editor requirements?
2. **Packaging strategy:** AAPT2 relinking vs controlled binary-resource template transformation. Which produces correct manifest/resource references and handles adaptive icons consistently?
3. **Agent:** TS Pi subset on QuickJS vs native pi-rust library vs small custom Rust harness. Verify actual dependency graph, mobile target, API and auth.
4. **Signing ownership:** who signs updates once a generated child is independent of its original builder? How does the user back up keys or transfer signing authority securely?
5. **Capabilities:** what is the initial fixed native bridge set, and how are per-app JS sandbox grants, Android manifest declarations and runtime permissions coordinated?
6. **Distribution:** can a Play edition support the desired APK-generation flow and installation permission, or must the factory remain a separately distributed product?
7. **Child generation:** should every generated app contain a full packager, or should factory capability be opt-in? What footprint does each profile impose?
8. **Persistence:** safe app-module upgrades, schema migrations, device-level backups, export/import when package identity changes.
9. **Herdr compatibility:** upstream APIs, licensing, mod portability, Android PTY/SSH lifecycle and native ACP support need a source-level review. Do not assume a desktop mod can be dropped into NSH unchanged.
10. **Agent security:** isolation of untrusted prompts, downloaded content and generated modules; restrict secrets, file access, network and package/signing operations; explicit approvals and recovery path.
11. **Planning UI (optional later):** prior Wayfinder discussion suggested branching research sessions, human-in-the-loop exploration, linked questions, hypotheses and returning to parent decisions. Cydonia-like documents/boards/canvases could become another mod; it is not required to prove the APK factory.

## 15. Where I would begin

First build a minimal NSH-based Android shell with a TSX editor and in-process compilation. Use the **same precompiled DEX and native libraries** to generate two correctly signed APKs with different app IDs, icons and manifests. Demonstrate an update of one APK without losing its data, and a local TSX change without any APK rebuild. Study iappyxOS for its template-based packaging and NSH for the runtime and compiler.

Only after those boundaries work, embed a small Pi-like harness and develop the Herdr mobile client as the first genuinely agent-editable application. Add ACP as the bridge to external coding agents; keep the embedded agent independent of a full desktop CLI stack.

The differentiator is not merely “AI makes an APK.” It is **an independently installable native app with its own agent-editable source and a reusable precompiled host**, so ongoing changes do not require the whole native build toolchain.

## 16. Recovered additions: Android-first alternatives, toolchain decisions and runtime integration

The November 25–29 discussions also considered these projects. Some names were only recovered from conversation summaries; do not substitute an unrelated repo for an unverified one.

| Reference | Recovered finding | Implication |
|---|---|---|
| Dikciz Launcher | Earlier response described HTML/CSS/JS UI, Lua/JS logic and external-agent interaction via MCP/HTTP/WebSocket. Exact upstream link not recovered. | Dynamic UI/modification reference; verify identity before depending on it. |
| Pocket Pi | Earlier response described Pi with Termux and a native Android bridge. Exact upstream link not recovered. | Useful comparison against running a full CLI environment; not the desired minimal native harness. |
| Appacadabra | Mutable web micro-apps and native bridges; source linked in §11. | Useful capabilities model; WebView is not the default target. |
| NativeShell | Earlier response identified Longbridge NSH, Apache-2.0, TSX/QuickJS, modules, skills and native Rust extensions. | Candidate, not proof of complete Android compiler or embedded-agent support. Verify license and source tree at the selected commit. |
| iappyxOS | Earlier shortlist cited shell-based APK generation and extensive native bridges. | Read actual packaging, key-management and bridge code; exact bridge counts not relied on. |
| Shizuku | Discussed as a possible Android integration option alongside NSH/Pocket Pi. | Out of the core MVP; ordinary app-local functionality does not need elevated privileges. |

### 16.1 What to carry forward from the APK-patching discussion

The user explicitly narrowed the requirement to simple APK metadata editing and re-signing. LSPatch was mentioned in exploratory research, but its runtime-hook/signature-bypass features are unnecessary. The relevant reusable ideas are archive handling, binary Android manifest/resource handling, alignment, signing, and validation. Use only the project's own shell templates. Do not make the project a generic app cloner or third-party APK patcher.

- [`apksig`](https://android.googlesource.com/platform/tools/apksig/) is a candidate Java signing/verification library; validate Android runtime compatibility before adopting it. `apksigner` is the reference CLI. A library can avoid bundling an entire JDK on the device if integration is supported.
- [Apktool](https://apktool.org/) is a desktop comparison/debugging reference for manifest/resource inspection; avoid shipping a full disassembler/rebuilder unless the own-template pipeline actually needs it.
- DEX/JNI classes and fixed native libraries are treated as immutable between host releases. Do not perform string replacement across arbitrary binaries to rename packages. Inspect all package-coupled manifest declarations, authorities and resource references in the owned template.
- Signed APKs cannot be modified while preserving their original signature. Distinct apps need distinct package identities; updates require the existing signing identity or supported signing lineage. A renamed application is not an in-place update of the old application.
- Start with a controlled app label, launcher icon, manifest and bundle. Defer more complex resource editing until the first two independent installs and a same-ID update pass.

### 16.2 NativeShell integration spike (proposed)

Before designing a large SDK, pin NSH's source commit and build one example using its Android AAR. Trace the loader path from Android `NshView` to Rust and QuickJS. Verify the actual bundler crate, entry point, dependency graph, runtime inputs and whether Android targets compile. Do not assume that the upstream desktop CLI, compiler and runtime have the same available APIs on Android.

Build a minimal host with a fixed recovery screen and an editable counter or notes view. Copy editable source into app-private storage on first launch. Compile a second revision, load it in a staging view or process as supported, validate it, switch active revision, then restart the Android process and confirm persistence. Introduce a syntax error and a crashing module; prove the trusted recovery screen still loads. If the in-process compiler cannot be built, investigate offline-prebundled modules as a temporary baseline, not as proof that arbitrary on-device TSX compilation works.

Investigate NSH limitations around synchronous filesystem APIs, module resolution, dynamic TypeScript loading, timers/streams and restricted `eval`/`Function`. Any JS engine compatibility shims required for Pi must not weaken the app-module sandbox. Keep the provider/network implementation and arbitrary native bridges out of generated code.

## 17. Later client/server and agent interoperability discussion (30 November)

The later conversation asked which of Codex, Claude, Pi and OpenCode had adopted client/server architecture and whether one client could support them all. The recovered conclusion was to use ACP as the common structured interface while treating runtime lifecycle as a separate responsibility.

| Agent | Native or existing interface discussed | ACP integration | Important distinction |
|---|---|---|---|
| Codex | `codex app-server`; thread, turn, approvals, auth, streaming and resume/fork operations | `npx -y @agentclientprotocol/codex-acp` | ACP adapter translates the app-server protocol; not an Android-native Codex binary. |
| Claude Code | Claude Agent SDK / structured agent interaction | `@agentclientprotocol/claude-agent-acp` | SDK/adapter deployment is not evidence that the CLI is an embeddable Android library. |
| OpenCode | Client/server architecture and native `opencode acp` command discussed | Native ACP command | Verify current server transport, version and auth on the selected host. |
| Pi | Headless RPC, `pi --mode rpc` | Third-party `pi-acp` adapter | RPC does not imply persistent remote daemon; local Rust embedding is a separate path. |

These interface names come from previous discussions and the saved brief; recheck at pinned upstream versions rather than assuming feature parity. Reference [Codex app-server](https://github.com/openai/codex/tree/main/codex-rs/app-server), [OpenCode](https://github.com/anomalyco/opencode), [ACP](https://agentclientprotocol.com/), and the adapters in §7.

### 17.1 Protocol and supervisor boundary (proposed)

ACP's JSON-RPC session events are useful for mobile-native interaction: prompt, streamed response, plan, tool progress, file changes, user permissions and cancel. A local ACP process normally communicates over newline-delimited stdin/stdout. In a remote architecture, keep processes alive on the remote supervisor and associate them with authenticated, user-scoped sessions. Define reconnect/replay, authorization, session mapping and transport failure semantics separately; the existence of ACP is not a guarantee that a process survives an Android disconnect.

```mermaid
flowchart LR
    UI[Mutable NSH mobile UI] --> API[Stable session API]
    API --> REG[Persistent session registry]
    API --> LOCAL[Local embedded Rust harness]
    API --> ACP[ACP adapter client]
    API --> TERM[PTY and SSH fallback]
    ACP --> REMOTE[Authenticated remote supervisor]
    TERM --> REMOTE
    REMOTE --> C[Codex / Claude / OpenCode / Pi]
    LOCAL --> WORK[Scoped app workspace]
```

Minimum internal interface (illustrative, not a wire protocol): `createSession`, `resumeSession`, `prompt`, `cancel`, `subscribeEvents`, `respondToPermission`, `closeSession`. An event carries session ID, sequence number, timestamp, kind and typed payload. Persist identifiers and relevant user-approved artifacts; do not persist secrets in event logs. Normalize common events and expose provider-specific capabilities without pretending unsupported features exist. A terminal screen remains available for workflows that require a raw PTY.

### 17.2 Cydonia and Wayfinder-inspired extension (not an MVP requirement)

Cydonia suggested that a workspace may present documents, boards, canvases and agent sessions as first-class artifacts rather than everything being a terminal. The later Wayfinder conversations similarly discussed discovery questions, forked/linked investigations, hypotheses and structured decisions. The useful design idea is **Ask → Branch → Investigate → Return → Decide**, allowing a user to pursue several clarifications before returning to the parent decision. Keep the session graph, knowledge/artifact graph and decision/dependency graph separate. This can become a mod in the Herdr-style client, using the stable session API and Markdown/frontmatter artifacts; do not force it into the first runtime or APK packaging spike. Actual Wayfinder skill schemas and Herdr protocol compatibility have not been audited here.

## 18. Provider authorization and product implications

An earlier conversation considered signing in with Codex/ChatGPT so users can use their own account allowance rather than requiring a separate API key. A prior answer reported no public app-builder revenue share and described separate premium services as the potential monetization path; that is historical discussion, not a current entitlement, legal conclusion, or business plan. Check official current provider eligibility, integration terms and authorization requirements before shipping. Do not assume that an existing client registration, a user's ChatGPT subscription, or a working OAuth token grants the project distribution rights or arbitrary API access.

For implementation, keep authentication behind a `ProviderAuth` interface and allow a documented, authorized API-key provider first. The Pi authorization-code guide in §20 is retained as reference material, with its original Kotlin snippets and limitations. Do not make replication of legacy Pi authentication a prerequisite for the NSH runtime, APK factory, or agent-loop spike. Never bundle tokens into generated APKs; a child has its own credential boundary and obtains credentials through a supported, user-authorized process. Avoid copying a third-party OAuth client ID into a production application without authorization.

## 19. Implementation backlog and acceptance criteria (proposed)

The earlier prototype sequence is preserved in §13. This more concrete ordering prioritizes proving the native runtime and APK factory before investing in a polished agent UI. Runtime and packaging can be parallel workstreams; agent integration depends on the scoped workspace, not on the factory.

| ID | Task | Depends on | Done when |
|---|---|---|---|
| S0 | Pin upstream versions; record build instructions, licenses and artifact sizes | — | Reproducible ARM64 host build; exact repo SHAs documented |
| S1 | Fixed Android host + NshView example | S0 | Native view renders; state, input and lifecycle work on a physical phone |
| S2 | Local TSX workspace and on-device compile/load | S1 | User edits a counter/notes module without rebuilding or installing APK |
| S3 | Revision store + trusted recovery | S2 | Compile/runtime failures cannot replace last-known-good; rollback after restart |
| P1 | Owned APK template specialization | S0 | Two package IDs, names, icons, launchable artifacts with no per-app native compilation |
| P2 | Alignment, local signing, verification, system installer | P1 | Both APKs install independently; wrong-signature update rejected |
| P3 | Manifest changes and updates | P2 | Same-ID higher-version update preserves data; permission remains user-controlled |
| A1 | Minimal embedded agent loop/provider | S3 | One authorized provider streams text/tool calls; no Node/CLI required |
| A2 | Scoped workspace tools and approval flow | A1 | Prompt edits TSX, previews diff, user approves, rollback survives bad module |
| C1 | Agent-enabled generated child | P3, A2 | Child starts independently and edits own workspace without parent builder; no token embedded |
| H1 | Herdr-style mobile session UI + mod SDK | S3 | Mod adds a panel and reloads without killing session state |
| H2 | Remote session supervisor, ACP, SSH/PTY | H1 | Reconnect to existing remote session, handle permissions and cancellation |
| D1 | Distribution & security review | C1, H2 | Test support matrix, signing recovery, permissions, policy and footprint |

```mermaid
flowchart TD
    S0[Pin upstream and build] --> S1[NSH host]
    S1 --> S2[On-device TSX]
    S2 --> S3[Revision and recovery]
    S0 --> P1[APK template]
    P1 --> P2[Align sign install]
    P2 --> P3[Manifest and update]
    S3 --> A1[Agent loop]
    A1 --> A2[Scoped agent tools]
    P3 --> C1[Self-editable child]
    A2 --> C1
    S3 --> H1[Herdr mod UI]
    H1 --> H2[ACP and PTY]
    C1 --> D1[Release review]
    H2 --> D1
```

### 19.1 Workspace contract to implement early

Proposed layout inside each app's private storage:

```text
workspace/
  app.json                  # validated descriptor; identity changes are requests
  revisions/<id>/src/       # editable TSX/JS and local assets
  revisions/<id>/bundle/    # compiler output, separately retained
  revisions/<id>/meta.json  # parent, hash, schema version, status, timestamp
  active.json               # atomically selected active revision
  sessions/                 # agent session records; no credentials
  data/                     # application state, not part of source rollback
  exports/                  # user-authorized export artifacts
```

A revision has states `draft → compiled → validated → active`, with `failed` and `superseded` outcomes. Use a last-known-good pointer and a trusted boot path; promote only after validation and approval. Database migrations need their own versioning/backup plan because swapping source does not automatically undo schema changes. Keep tokens and signing keys outside the workspace. Generated code must not be able to change its own trust level, host capability set, signing authority or approval logic.

### 19.2 Practical first demo

1. Launch an NSH native notes app from the shell.
2. Edit a TSX file locally to add a search field; show preview and activate. Restart and demonstrate the change persisted.
3. Export two notes-app variants with different package IDs, labels and icons; install each via the Android installer. Add data to both and show it remains isolated.
4. Update only one variant with a new version and a supported manifest declaration; confirm existing data persists and runtime permission consent remains separate.
5. Add an embedded agent that makes a user-approved TSX change within one child. Keep the other child unchanged; demonstrate rollback on error.

This is the first compelling proof of the actual differentiator. Measure APK bytes, installed size, peak memory, compiler latency, cold startup and package build latency rather than guessing performance. The full desktop-style session manager, arbitrary package ecosystem, Play publication and provider-specific subscription auth are intentionally later milestones.

## 20. Appendix: Pi.dev Codex authorization-code login on Android

The following is the previous dedicated research guide integrated verbatim in substance (headings renumbered). It records the legacy Pi implementation as inspected on 29 November 2026, **not an approved third-party integration contract**. For any production implementation use a provider-authorized registration and current official documentation; keep OAuth credentials inaccessible to generated modules. No live authentication test or compilation was performed in this consolidation.

**Scope:** Reproduce Pi's `openai-codex` browser login (OAuth 2.0 Authorization Code + PKCE), including callback handling, token exchange and refresh. This document does not cover device-code login, the newer Sign in with ChatGPT protocol, inference APIs, or UI frameworks.

**Source inspected:** Pi upstream `main`, 29 November 2026. The legacy Codex client registration and endpoints are implementation details, not a guarantee of third-party API access. Use a provider-authorized client registration for your own distributed application; do not assume that copying Pi's public client ID grants permission to use it.

### 20.1 Protocol overview

The Android application acts as a public OAuth client. It generates a PKCE verifier, starts a temporary local HTTP listener, opens the system browser, receives the authorization code, and exchanges that code over HTTPS. No hosted callback server or client secret is necessary for Pi's flow.

```mermaid
sequenceDiagram
    participant A as Android app
    participant B as System browser
    participant O as OpenAI OAuth server
    A->>A: Generate verifier, challenge, state
    A->>A: Bind 127.0.0.1:1455
    A->>B: Launch authorization URL
    B->>O: GET /oauth/authorize
    O->>B: User login and authorization
    O-->>B: Redirect to localhost callback
    B->>A: GET /auth/callback?code=...&state=...
    A->>A: Validate state and claim callback once
    A-->>B: Return local completion page
    A->>O: POST /oauth/token with code and verifier
    O-->>A: Access token, refresh token, expiry
    A->>A: Extract account ID and encrypt credentials
```

The authorization code is short-lived and single-use. The PKCE verifier proves that the client exchanging the code is the client that initiated the login. The `state` value correlates the redirect to the pending login and protects against login CSRF.

### 20.2 Configuration used by Pi

| Setting | Pi's value |
|---|---|
| Provider | `openai-codex` |
| Authorization URL | `https://auth.openai.com/oauth/authorize` |
| Token URL | `https://auth.openai.com/oauth/token` |
| Public client ID | `app_EMoamEEZ73f0CkXaXp7hrann` |
| Redirect URI | `http://localhost:1455/auth/callback` |
| Local bind address (default) | `127.0.0.1` |
| Scope | `openid profile email offline_access` |
| PKCE | `S256` |
| Client secret | None |
| Default originator | `pi` (can be set through the agent-name option) |

Do not confuse the **bind address** with the **redirect URI**. Pi binds to `127.0.0.1`, but sends `http://localhost:1455/auth/callback` to OpenAI in both authorization and token exchange. Keep the registered redirect URI exact. An arbitrary port, Android custom scheme or `127.0.0.1` URL is not automatically accepted by this legacy registration.

### 20.3 Android setup

- Add `<uses-permission android:name="android.permission.INTERNET" />` to `AndroidManifest.xml`.
- Use AndroidX Browser (Custom Tabs) or `Intent.ACTION_VIEW` for authentication.
- Use an HTTP client such as OkHttp for token exchange. Use a small embedded HTTP server bound explicitly to loopback for receiving the callback.
- Perform socket and HTTPS operations off the main thread. Keep the login session in an application-scoped coordinator, not solely in an Activity.
- Use Android Keystore-backed encryption for the persisted token record.

The Kotlin examples below are implementation snippets, not a complete Gradle project. Supply a client ID and originator that you are authorized to use. The table above records the values actually used by Pi for comparison.

### 20.4 Generate the authorization request

Pi generates a 32-byte random PKCE verifier, encodes it as unpadded base64url, hashes the resulting string with SHA-256, and base64url-encodes the hash. It also creates a separate random 16-byte state encoded in hexadecimal.

```kotlin
import android.net.Uri
import android.util.Base64
import java.security.MessageDigest
import java.security.SecureRandom

private const val REDIRECT_URI = "http://localhost:1455/auth/callback"
private const val TOKEN_URL = "https://auth.openai.com/oauth/token"
private val rng = SecureRandom()

private fun randomBytes(n: Int) = ByteArray(n).also { rng.nextBytes(it) }

private fun b64url(bytes: ByteArray): String = Base64.encodeToString(
    bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP
)

data class PendingLogin(
    val verifier: String,
    val state: String,
    val url: Uri
)

fun createLogin(clientId: String, originator: String): PendingLogin {
    val verifier = b64url(randomBytes(32))
    val challenge = b64url(MessageDigest.getInstance("SHA-256")
        .digest(verifier.toByteArray(Charsets.UTF_8)))
    val state = randomBytes(16).joinToString("") {
        (it.toInt() and 0xff).toString(16).padStart(2, '0')
    }
    val url = Uri.parse("https://auth.openai.com/oauth/authorize")
        .buildUpon()
        .appendQueryParameter("response_type", "code")
        .appendQueryParameter("client_id", clientId)
        .appendQueryParameter("redirect_uri", REDIRECT_URI)
        .appendQueryParameter("scope", "openid profile email offline_access")
        .appendQueryParameter("code_challenge", challenge)
        .appendQueryParameter("code_challenge_method", "S256")
        .appendQueryParameter("state", state)
        .appendQueryParameter("id_token_add_organizations", "true")
        .appendQueryParameter("codex_cli_simplified_flow", "true")
        .appendQueryParameter("originator", originator)
        .build()
    return PendingLogin(verifier, state, url)
}
```

Keep the verifier and state private and tied to this login attempt. Do not regenerate them when the browser returns. The initial URL must contain the challenge, never the verifier. Pi's legacy browser request does not send a nonce or resource parameter.

### 20.5 Start the callback server and launch the browser

Start listening **before** launching the browser. For an embedded server or a `ServerSocket`, use the following contract:

```text
Bind:     127.0.0.1:1455
Method:   GET
Path:     /auth/callback
Query:    code, state (or error, error_description)
Lifetime: one pending login attempt
```

Use an explicit loopback address; do not bind to `0.0.0.0` or expose the listener on the LAN. If implementing raw sockets, use a bounded HTTP parser, read timeouts and proper response framing, or prefer an established HTTP server implementation.

```kotlin
import android.app.Activity
import androidx.browser.customtabs.CustomTabsIntent

fun openLogin(activity: Activity, login: PendingLogin) {
    // Start and await readiness of your loopback server first.
    CustomTabsIntent.Builder().build().launchUrl(activity, login.url)
}
```

Use the external browser rather than an embedded WebView: the user enters their password and completes MFA on the provider's own website. The app should never collect those credentials.

#### Callback contract

A successful redirect resembles:

```http
GET /auth/callback?code=EXAMPLE_CODE&state=ORIGINAL_STATE HTTP/1.1
Host: localhost:1455
```

Implement the handler in this order:

1. Require GET and exact `/auth/callback` path; otherwise return 404.
2. Parse the query safely; require exactly one `state` and compare it against the pending session. Reject mismatch with 400.
3. Reject duplicate or already claimed callbacks.
4. If an OAuth `error` is present, stop the attempt and show a sanitized error.
5. Require exactly one nonempty `code`.
6. Atomically claim the attempt so that only one token exchange runs.
7. Send a simple HTML page with `Cache-Control: no-store`. Tell the user to return to the app to finish. Never echo the code or tokens.
8. Pass the code to the token exchange routine and close the listener in cleanup.

Pi acknowledges receipt in the browser before exchanging the code; an Android app should mark login complete only after the token exchange and credential storage succeed.

#### Manual fallback

If the listener cannot start (for example, port 1455 is already occupied), Pi allows the user to paste the redirect URL or authorization code. Its parser also handles query strings and `code#state`, and validates a supplied state. For Android, prefer a full redirect URL with mandatory state validation rather than copying Pi's weaker bare-code fallback. Accept pasted redirects only from the expected URI and the current login attempt. Do not use the clipboard to store tokens.

The fallback may not be practical in all mobile browsers: a failed localhost navigation does not always expose a copyable URL. If needed, close the pending session and let the user retry.

### 20.6 Exchange the authorization code

Send an HTTPS POST with a form-encoded body, using the same registered redirect URI and the original PKCE verifier.

```http
POST /oauth/token HTTP/1.1
Host: auth.openai.com
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code&client_id=CLIENT_ID&code=AUTH_CODE&code_verifier=VERIFIER&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback
```

Kotlin/OkHttp implementation:

```kotlin
import okhttp3.FormBody
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

private val http = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .build()

data class CodexTokens(
    val access: String,
    val refresh: String,
    val expiresAtMs: Long,
    val accountId: String
)

private fun requestTokens(body: FormBody): CodexTokens {
    val request = Request.Builder().url(TOKEN_URL).post(body).build()
    http.newCall(request).execute().use { response ->
        check(response.isSuccessful) { "Token request failed: HTTP ${response.code}" }
        val json = JSONObject(response.body?.string() ?: error("Empty response"))
        val access = json.getString("access_token")
        val refresh = json.getString("refresh_token")
        val expiresIn = json.getLong("expires_in")
        require(access.isNotBlank() && refresh.isNotBlank() && expiresIn > 0)
        return CodexTokens(
            access, refresh,
            System.currentTimeMillis() + expiresIn * 1000L,
            extractAccountId(access)
        )
    }
}

fun exchangeCode(clientId: String, login: PendingLogin, code: String): CodexTokens =
    requestTokens(FormBody.Builder()
        .add("grant_type", "authorization_code")
        .add("client_id", clientId)
        .add("code", code)
        .add("code_verifier", login.verifier)
        .add("redirect_uri", REDIRECT_URI)
        .build())
```

Invoke `exchangeCode` on an IO dispatcher or worker thread. Do not retry an already consumed authorization code blindly; start another authorization attempt if necessary. Leave certificate validation enabled and do not attach an HTTP body logger to these requests.

The relevant response fields are `access_token`, `refresh_token` and `expires_in` (seconds). Pi converts the relative expiry into an absolute Unix timestamp in milliseconds. Although the provider may return additional fields, Pi's legacy implementation does not use the ID token.

### 20.7 Extract the ChatGPT account identifier

Pi reads the JWT payload of the access token and extracts the `chatgpt_account_id` nested within the `https://api.openai.com/auth` claim. If that claim is missing, its login fails.

```kotlin
fun extractAccountId(accessToken: String): String {
    val parts = accessToken.split('.')
    require(parts.size == 3) { "Unexpected access token format" }
    val payload = android.util.Base64.decode(
        parts[1], android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP
    )
    val json = JSONObject(String(payload, Charsets.UTF_8))
    return json.getJSONObject("https://api.openai.com/auth")
        .getString("chatgpt_account_id")
        .also { require(it.isNotBlank()) }
}
```

JWT payload decoding is **not** cryptographic verification. This is equivalent to Pi's metadata extraction, not independent proof of identity. Do not use unverified JWT claims to authorize access to local or remote user resources.

### 20.8 Store and refresh credentials

Pi's logical credential record contains the following fields (illustrative placeholders):

```json
{
  "type": "oauth",
  "access": "ACCESS_TOKEN",
  "refresh": "REFRESH_TOKEN",
  "expires": 1796000000000,
  "accountId": "ACCOUNT_ID"
}
```

On Android, generate a non-exportable AES key in Android Keystore, encrypt the serialized record with AES-GCM using a fresh IV per write, and atomically save the ciphertext in app-private storage. Exclude credentials from Android backup and never log them.

Refresh via the **same** legacy token URL:

```http
POST /oauth/token HTTP/1.1
Host: auth.openai.com
Content-Type: application/x-www-form-urlencoded

grant_type=refresh_token&refresh_token=REFRESH_TOKEN&client_id=CLIENT_ID
```

```kotlin
fun refreshTokens(clientId: String, refreshToken: String): CodexTokens =
    requestTokens(FormBody.Builder()
        .add("grant_type", "refresh_token")
        .add("refresh_token", refreshToken)
        .add("client_id", clientId)
        .build())
```

For Android, refresh shortly before expiry (e.g. 60 seconds, an implementation recommendation rather than a Pi constant). Use a mutex so only one refresh occurs at a time, and recheck expiry after acquiring it. Save the replacement access and refresh tokens as one atomic update. For a revoked or invalid refresh token, prompt the user to authenticate again. For transient network failures, preserve the existing record and use bounded retry/backoff.

### 20.9 Android lifecycle and test checklist

- The listener starts before opening Custom Tabs and remains available while the browser is in front.
- Activity recreation does not create a second pending login or regenerate PKCE values. If the process dies, restart login unless the pending session was securely persisted and is still valid.
- Use an explicit timeout and cancellation; clean up the listener and pending secrets on completion, cancellation, or failure.
- A wrong state, missing code, duplicate callback, or unrelated path cannot trigger a token exchange.
- Test an unavailable port, user cancellation, expired code, browser switching, network loss, refresh rotation and revoked credentials.
- Never claim authenticated status until credential exchange and storage finish.
- Sign-out clears the local token record; local deletion alone does not revoke a provider-side authorization.

### 20.10 Upstream source references

- [Pi — openai-codex.ts](https://github.com/earendil-works/pi/blob/main/packages/ai/src/auth/oauth/openai-codex.ts): constants, `createAuthorizationFlow`, `loginOpenAICodex`, `exchangeAuthorizationCode`, `getAccountId`, `refreshAccessToken`.
- [Pi — pkce.ts](https://github.com/earendil-works/pi/blob/main/packages/ai/src/auth/oauth/pkce.ts): `generatePKCE`.
- [Pi — callback-server.ts](https://github.com/earendil-works/pi/blob/main/packages/ai/src/auth/oauth/callback-server.ts): `startOAuthCallbackServer`, `waitForCallbackOrManualInput`.
- [OpenAI Codex — login server](https://github.com/openai/codex/blob/main/codex-rs/login/src/server.rs): first-party CLI implementation for comparison.
- [RFC 7636 — PKCE](https://www.rfc-editor.org/rfc/rfc7636).
- [RFC 8252 — OAuth for native apps](https://www.rfc-editor.org/rfc/rfc8252).
- [Android — Keystore](https://developer.android.com/privacy-and-security/keystore).

**Verification status:** The Pi browser-flow source was inspected directly. The Kotlin snippets are original implementation guidance and have not been compiled or tested against a live OpenAI account on Android. The embedded HTTP server, persistence, and lifecycle coordinator remain integration work. Availability and authorization for a separate third-party app must be established with OpenAI; the public legacy client ID is not an entitlement.

## 21. Research provenance and limitations

| Recovered material | Coverage |
|---|---|
| Agent-modifiable Android apps, around 25 November | NSH/QuickJS, alternative products, Android sandbox limits |
| AppMama / NativeShell / Herdr discussions, 27–29 November | Own-template factory, immutable native host, editable TSX, no full on-device toolchain, Pi TUI exclusion |
| Cydonia / ACP discussion, 29 November | ACP adapters, artifact UI, terminal vs structured agent events |
| APK patch apps comparison, 29 November | Simple metadata edits and re-signing only; no LSPatch needed |
| Pi Dev OAuth Auth, 29 November | Historical authorization code + PKCE, Kotlin integration and caveats |
| Compare Client Server Architecture, 30 November | Codex app-server, Claude SDK, OpenCode ACP, Pi RPC, persistent supervisor |
| Rust Agent Harnesses, 30 November | Topic visible in recent chat history; complete separate conversation not recovered; existing Pi Rust candidates retained |
| Wayfinder discussions, 29 November–1 December | Optional artifact-oriented planning and linked investigation concept; not part of core factory |
| `android-agent-app-builder-research.md` | Original saved architecture and research brief, retained as §§1–15 |
| `pi-codex-auth-code-android.md` | Original saved OAuth guide, included in §20 |

Historical links and source statements have been preserved, not comprehensively re-verified on 1 December. The available conversation search did not establish an exhaustive export of every past chat. Exact links for some alternative projects and the full Rust harness conversation were not recovered. New workspace layout, backlog, acceptance tests and interface sketches are proposals to accelerate implementation, not previous user-approved choices. No source repository was cloned/built during this consolidation; no Android APK, runtime benchmark, live OAuth login or distribution-policy approval has been produced. Pin upstream revisions and verify technical claims through the spikes above before treating them as facts about the finished system.

Original architecture brief provenance (retained for transparency):


This brief consolidates the available recent conversation history and recovered details from discussions about AppMama, GPUI/NSH, Herdr, Pi/QuickJS/Rust/WASM, Cydonia/ACP and Android's native-code and packaging constraints. Public references were refreshed on 29 November 2026. Newly found references are labeled in section 11. The repository structure, host profiles, signing approach, capability model and prototype phases are synthesis/proposals, not decisions already made by the user. No APK was built, no repository was exhaustively audited, no Play eligibility was established, and no performance numbers were measured. Some earlier links and details could not be recovered; they are marked as such rather than invented.
