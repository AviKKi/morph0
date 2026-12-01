# Agent harness: Pi TS core on QuickJS vs Rust port vs custom loop

Research for issue #5. Question: which harness should run the **Agent** on the device? The options are Pi's TypeScript core (`pi-agent-core` + `pi-ai`) running in NSH's QuickJS, an embedded Rust port (`yannelli/pi-rust`, `jefby/pi_rust`), or a small custom loop. The Agent talks to ChatGPT through Pi's `openai-codex` provider.

## Sources and pins

- **Pi** (upstream, TypeScript): [`earendil-works/pi@8a2fe6a`](https://github.com/earendil-works/pi/tree/8a2fe6a6d6a86f1524079755e3698d012176e841) (`main`, 2026-12-01). The packages are at version `1.7.0`.
- **pi-rust**: [`yannelli/pi-rust@01fd28b`](https://github.com/yannelli/pi-rust/tree/01fd28bbe4e187020dda193d9470ffc3337ea912) (`main`, 2026-11-25, version `0.12.40`).
- **pi_rust**: [`jefby/pi_rust@ef941b7`](https://github.com/jefby/pi_rust/tree/ef941b76fc47be672f2d79a4471fd531f76b8d62) (`main`, 2026-09-15).
- **NSH**, for the QuickJS side: [`longbridge/nsh@e7f83a9`](https://github.com/longbridge/nsh/tree/e7f83a901887636e0f6c17b1b2dbec3666a8ad97) (`main`, 2026-12-01).
- Background: §6 of [`docs/self-mutating-android-nativeshell-herdr-research.md`](../self-mutating-android-nativeshell-herdr-research.md).

**Verified** means I read it in source or docs at the pinned commit, or measured it myself (the bundle experiment below). **Inference** means I reasoned from what I read but did not run it on Android. Nothing in this note has been run on a phone.

## Answer

**Use Pi's TS core (`pi-agent-core` + `pi-ai` with only the `openai-codex` provider), pre-bundled into one ES module that runs in the Host's NSH QuickJS VM.** Pi's maintainers already built these two packages to run in browsers, with no Node, and NSH's QuickJS supplies the browser APIs they use: streaming `fetch`, Web Streams, `TextDecoder`, `AbortController` and `crypto`. Morph0 then has to supply five small pieces:

1. Codex OAuth login and refresh. Pi's versions are Node-only.
2. The SSE transport, because NSH's `WebSocket` cannot send auth headers.
3. A Conversation store. `pi-agent-core` keeps state in memory only.
4. Agent tools, written as `AgentTool` objects that call the Bridge.
5. A `structuredClone` polyfill, if NSH lacks one.

The Rust ports lose on fit, not on quality. pi-rust has a complete Codex provider and a real embedding crate (`pi-embedded`). But nobody has built it for Android. Its C ABI only wires up `openai-completions`. It has one maintainer. It would also put the Agent behind a native seam, away from the TSX chat UI that has to render its events. jefby/pi_rust has no Codex provider and no OAuth at all.

A custom loop saves little. The loop itself is about 950 lines. The hard part is the Codex provider, and a custom loop would still have to reuse or rewrite it.

**Main risk:** no one has shown that pi-ai's Codex SSE path works on NSH's Android `fetch`. That path is a long-lived streamed response over `HttpURLConnection`, with aborts and with tool-call deltas that arrive in fragments. Upstream also changes very fast. Pin a commit and vendor the bundle. A one-day spike settles the first risk (see [Next step](#next-step)).

## Comparison

| | Pi TS core on NSH QuickJS | yannelli/pi-rust (`pi-embedded`) | jefby/pi_rust | Custom loop |
|---|---|---|---|---|
| Node/OS needs | None on the request path. Node-only code sits behind `process.versions.node` guards and variable-specifier imports (verified) | None. Native Rust: tokio, reqwest+rustls, tokio-tungstenite, ring (verified) | Native Rust: tokio, reqwest+rustls (verified) | Whatever you write |
| Android arm64 | Runs in the Host's existing VM; NSH provides the web APIs it uses (verified); not run on Android (inference) | Not built for Android: CI builds only `pi-env-daemon` for `aarch64-linux-android` (verified). Deps are Android-friendly (inference) | No Android mention; deps are Android-friendly (inference) | Yes |
| `openai-codex`: streaming / tools / reasoning | Yes / yes / yes, incl. encrypted reasoning and SSE fallback (verified) | Yes / yes / yes, a port of the same code (verified) | No Codex provider; Codex OAuth is an open roadmap item (verified) | Must be rewritten or borrowed from pi-ai |
| Custom tools | `AgentTool` objects with a JSON-schema `parameters` and `execute()`; `beforeToolCall`/`afterToolCall` hooks (verified) | `EmbeddedTool` trait / `FnTool` in Rust, or host calls over the C ABI (verified) | `AgentTool` trait plus `PermissionPolicy` (verified) | Own design |
| Session persistence | None in `pi-agent-core`; the Host supplies it through `prepareRequest`/events. The CLI's `SessionManager` needs Node `fs`/`readline`, so it cannot be reused (verified) | `SessionStore` trait with `FileSessionStore` and `MemorySessionStore` (verified) | Only in the CLI crate (verified) | Own design |
| Size | 169 KB minified / 52 KB gzip for agent-core + pi-ai + pi-schema + Codex provider, model catalog excluded (measured) | About 65k Rust LOC for pi-ai + pi-agent + pi-embedded + schema + telemetry, all providers compiled in; binary size not measured | About 4k LOC for pi-ai + pi-agent | Smallest, until Codex is added |
| Maintenance | Upstream: 9,760 commits, 2,193 in Nov 2026, several core authors (verified) | 1,770 commits since 2026-10-12, 1,665 by one author; daily parity checks against upstream (verified) | 65 commits, last on 2026-09-15 (verified) | Yours |

## Pi TS core (`pi-agent-core` + `pi-ai`)

### Dependency graph (verified)

- `pi-agent-core` depends only on `pi-ai` and `pi-schema` ([package.json](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/agent/package.json)). Its source is 2,549 lines, and its only runtime globals are `fetch` (in `proxy.ts`) and `AbortController`. The default stream function is injected ([`stream-fn.ts`](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/agent/src/stream-fn.ts)).
- `pi-ai` lists the vendor SDKs (`openai`, `@anthropic-ai/sdk`, `@google/genai`, AWS) as dependencies ([package.json](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/package.json)). The Codex API imports `openai` only as `import type`, which compiles away ([`openai-codex-responses.ts` L1-L39](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L1-L39)). `pi-schema` and `pi-telemetry` have no dependencies.
- The pi-ai README says browsers are supported. The core entry point and provider factories are side-effect free, and the OAuth login flows are "Node-only … lazy-loaded behind bundler-opaque imports" ([README L1765-L1790](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/README.md#L1765-L1790)).

### Node API usage on the Codex request path (verified)

- Request: `(options.fetch ?? globalThis.fetch)` ([L419](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L419)). The stream is read with `response.body.getReader()` ([L834](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L834)) and decoded with `TextDecoder` ([`sse.ts`](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/utils/sse.ts)). IDs come from `crypto.getRandomValues` ([`uuid.ts`](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/utils/uuid.ts)).
- zstd body compression is used only when `process.versions.node` or `process.versions.bun` exists. Otherwise the body goes out uncompressed ([L207-L228](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L207-L228)).
- Transport is `"auto"` by default: WebSocket first, with SSE fallback ([L313-L320](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L313-L320)). The WebSocket constructor is `globalThis.WebSocket`, called as `new WebSocket(url, { headers })` ([L1014-L1036](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L1014-L1036), [L1116](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L1116)).
- Reasoning: the request asks for `reasoning.encrypted_content` and sends `reasoning: {effort, summary}` ([L599-L628](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L599-L628)). `response.reasoning_summary_text.delta` maps to `thinking_delta`, and `response.function_call_arguments.delta` maps to `toolcall_delta` ([`openai-responses-shared.ts` L720-L770](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-responses-shared.ts#L720-L770)).
- OAuth: the provider loads its flow through a variable-specifier `import()` that bundlers can't follow ([`load.ts` L12-L44](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/load.ts#L12-L44)). That flow module imports `node:http` for the localhost callback server ([`callback-server.ts` L8](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/callback-server.ts#L8)) and gets `randomBytes` from `node:crypto` ([`openai-codex.ts` L9-L14](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L9-L14)). Token refresh is a plain `fetch` to `auth.openai.com/oauth/token`. A device-code login also exists ([L19-L33](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L19-L33), [L405-L438](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L405-L438)).
- The provider factory is three public pieces: `createProvider({ id: "openai-codex", baseUrl: "https://chatgpt.com/backend-api", auth: { oauth }, models, api: openAICodexResponsesApi() })` ([`providers/openai-codex.ts`](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/providers/openai-codex.ts)). The Host can build the same provider with its own `oauth`, whose `refresh` is that plain `fetch` and whose login runs natively (§20 of the background doc).

### Bundle experiment (measured)

I bundled `Agent` + `createModels` + `openaiCodexProvider` + one `AgentTool` straight from the pinned sources with esbuild (`platform: "neutral"`, ESM, minified, `node:*` external, the generated model-catalog JSON stubbed because it is not in git).

- The result is one file, **169,150 bytes, 51,918 bytes gzipped**, built from 105 input modules.
- It has **no static imports**. The only `node:` references are guarded calls: `node:fs/promises` in `fileExists`, and a Bun-only `/proc/self/environ` read. Neither runs when `process.versions.node` and `process.versions.bun` are absent.
- These globals appear in the bundle: `fetch`, `AbortController`/`AbortSignal`, `TextDecoder`/`TextEncoder`, `crypto.getRandomValues`, `performance.now`/`timeOrigin`, `structuredClone` (only in the in-memory credential/model stores), and `WebSocket` (only when `transport` is not `"sse"`).

### What NSH's QuickJS provides (verified)

- NSH's QuickJS has these as native globals: `EventTarget`, `AbortController`, `URL`, `TextEncoder`/`TextDecoder`, `Blob`, Web Streams, and `fetch` with `Headers`/`Request`/`Response` ([`nsh-js/src/web/mod.rs` L1-L5](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-js/src/web/mod.rs#L1-L5)).
- `fetch` streams response bodies chunk by chunk. On Android it runs on `HttpURLConnection` and goes through the app's network capability check ([networking.md L10](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/networking.md#L10), [L344-L366](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/networking.md#L344-L366)). The NSH docs show SSE parsing on that stream ([L195-L215](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/networking.md#L195-L215)), and an app may set `Authorization` headers ([L387](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/networking.md#L387)).
- The global `crypto` includes `getRandomValues` and `subtle` ([`standard/declarations.rs` L346](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-js/src/standard/declarations.rs#L346)). `performance` is a global ([`clock.rs`](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-js/src/clock.rs)). The Node-like modules are `buffer, console, crypto, fs/promises, net, os, path, process, url, websocket, zlib` ([`nsh-core/src/js/mod.rs` L29-L41](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-core/src/js/mod.rs#L29-L41)). There is no `http`, so Pi's callback server can't load.
- NSH's `WebSocket` constructor is `(url, protocols?)`, with no headers option ([`web/websocket.rs` L342](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-js/src/web/websocket.rs#L342)). **So run Codex with `transport: "sse"`.** Inference: under `"auto"`, the headerless socket would fail auth and fall back to SSE anyway, after a wasted round trip.
- Inference: I found no `process.versions` and no `structuredClone` in NSH's sources. So pi-ai takes its non-Node paths, and `structuredClone` may need a one-line polyfill.

### Tools and persistence (verified)

- A tool is `{ name, label, description, parameters, executionMode?, execute(toolCallId, params, signal, onUpdate) }`. It can return `terminate: true` ([agent README L456-L490](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/agent/README.md#L456-L490)). Two hooks gate it: `beforeToolCall` can block a call, and `afterToolCall` can rewrite the result. Those hooks are where **Capability** prompts and **Draft**/**Stable** approval fit.
- Persistence is the Host's job. `prepareRequest` loads canonical context, and `finishTurn` runs once a turn is final ([README L124-L131](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/agent/README.md#L124-L131)). The CLI's JSONL `SessionManager` imports `fs`, `readline` and `string_decoder` ([`session-manager.ts` L14-L31](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/session-manager.ts#L14-L31)), so it can't be reused. `pi-durable` has a pluggable `Storage` (memory, SQLite, JSONL). It is marked experimental and pulls in `chord`, `codemode` and an image wasm ([README L1-L5, L117-L122](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/durable/README.md#L117-L122)), so I'd skip it for v1 (inference).

### Upstream status of `openai-codex` (verified)

The pi-ai README now says: "**OpenAI Codex**: Superseded by Sign in with ChatGPT on the OpenAI provider" ([L1964](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/README.md#L1964)). It also lists "OpenAI (Sign in with ChatGPT: uses the ChatGPT subscription with the OpenAI API)" as a separate OAuth provider ([L1881-L1883](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/README.md#L1881-L1883)). The `openai-codex` provider is still in the source and still works. But upstream is moving away from it.

## yannelli/pi-rust

- It is a "drop-in Rust port … built for 1:1 parity with pi" ([README L9](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/README.md#L9)). It has its own QuickJS with Node built-ins for running *extensions* ([L115-L121](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/README.md#L115-L121)). That QuickJS is a separate VM from NSH's, and `pi-embedded` does not depend on it.
- `pi-embedded` is "In-process pi sessions for native and Rust applications" ([lib.rs L1-L3](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/crates/pi-embedded/src/lib.rs#L1-L3)). It builds as an `rlib` and a `staticlib` with a C ABI ([Cargo.toml L17-L20](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/crates/pi-embedded/Cargo.toml#L17-L20)). It exports host traits: `SessionStore`, `CredentialStore`, `NetworkAdapter` and `EmbeddedTool` ([host.rs L24-L99](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/crates/pi-embedded/src/host.rs#L24-L99)), plus `FileSessionStore` ([fs_store.rs](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/crates/pi-embedded/src/fs_store.rs)). Upstream never had this package: "upstream main never had packages/embedded" ([parity allowlist L603-L604](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/docs/parity/allowlist.json#L603-L604)).
- The native/C-ABI bridge wires up `create_openai_stream`, which handles only `openai-completions` ([native.rs L129](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/crates/pi-embedded/src/native.rs#L129)). To get Codex you write Rust that passes `pi_ai::stream` to `EmbeddedHost::new(store, stream)` ([host.rs L237](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/crates/pi-embedded/src/host.rs#L237)).
- Codex: WebSocket with SSE fallback ([openai_codex.rs L1-L2](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/crates/pi-ai/src/providers/openai_codex.rs#L1-L2)), encrypted reasoning, tools, reasoning effort/summary, and zstd ([request.rs L212-L253](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/crates/pi-ai/src/providers/openai_codex/request.rs#L212-L253)).
- Android: the release workflow sets up the NDK, but only for `cargo build -p pi-env-daemon` on `aarch64-linux-android` ([release.yml L251-L288](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/.github/workflows/release.yml#L251-L288)). Its deps use pure-Rust TLS: reqwest with `rustls-tls`, and tokio-tungstenite with rustls ([Cargo.toml L47-L54](https://github.com/yannelli/pi-rust/blob/01fd28bbe4e187020dda193d9470ffc3337ea912/Cargo.toml#L47-L54)). That points to an Android build being feasible, but I did not run it (inference). `pi-ai` compiles every provider in, including ACP process spawning, and has no feature flags.
- Maintenance: 1,665 of 1,770 commits are by one author, all since 2026-10-12. There were no commits in the week before the pin.
- Fit (inference): the chat UI is TSX on NSH (ADR 0001). A Rust Agent would have to send every event over an NSH `#[module]` or Bridge into TSX. Tools that touch Mini App code would also cross back. It adds a second network stack (reqwest+rustls) next to NSH's platform `fetch`, and it adds Rust ↔ JS marshalling for every streamed delta.

## jefby/pi_rust

- It ports Anthropic Messages, OpenAI Chat Completions, OpenAI Responses and Google, with no Codex provider ([README L30](https://github.com/jefby/pi_rust/blob/ef941b76fc47be672f2d79a4471fd531f76b8d62/README.md#L30), [`providers/`](https://github.com/jefby/pi_rust/tree/ef941b76fc47be672f2d79a4471fd531f76b8d62/crates/pi-ai/src/providers)). "OAuth flows for Copilot, Codex" is still unchecked on the roadmap ([ROADMAP.md L88](https://github.com/jefby/pi_rust/blob/ef941b76fc47be672f2d79a4471fd531f76b8d62/ROADMAP.md#L88)).
- It is small (about 2.5k LOC in pi-ai, 1.6k in pi-agent) and uses rustls ([Cargo.toml L20](https://github.com/jefby/pi_rust/blob/ef941b76fc47be672f2d79a4471fd531f76b8d62/Cargo.toml#L20)). Session persistence exists only in the CLI crate. The README badges point at `nktkt/pi`. It has 65 commits, the last on 2026-09-15.
- Verdict: not a candidate. It would need the whole Codex provider written for it.

## Custom loop

The loop is the easy part: [`agent-loop.ts`](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/agent/src/agent-loop.ts) is 952 lines, with parallel tools, steering and hooks. Codex is the hard part: `openai-codex-responses.ts` (1,726 lines) plus `openai-responses-shared.ts` (963). Those handle account headers, prompt-cache keys, encrypted reasoning replay, the WebSocket/SSE fallback and streaming tool-argument JSON. A custom loop over pi-ai's `models.streamSimple` is a fine **fallback** if `pi-agent-core`'s API churns too much. A loop that also writes its own Codex client throws away the main thing worth reusing (inference).

## Recommendation

1. Vendor a pinned, pre-bundled ES module of `pi-agent-core` + `pi-ai` (Codex provider only) into the Host, and run the Agent in the Host's QuickJS VM.
2. Build the `openai-codex` provider with `createProvider`, keeping Pi's API, models and `baseUrl`, but with a Host-owned `oauth`. Login runs natively, by browser authorization code (§20) or device code. `refresh` is a `fetch` to the token URL. Tokens stay in a Host `CredentialStore` backed by the Android Keystore.
3. Pass `transport: "sse"`. Grant the Host network capability for `chatgpt.com` and `auth.openai.com`.
4. Write a small Conversation store for `AgentMessage[]`, persisted on `finishTurn` and loaded in `prepareRequest`. Put each Mini App tool in an `AgentTool` that calls the Bridge, and gate the tools with `beforeToolCall`.

**Main risk:** the Codex SSE stream on NSH Android `fetch` has not been proven. That means long responses, abort mid-stream, and fragmented tool-call deltas. Secondary risks: very fast upstream churn (pin and re-sync on purpose), and upstream calling `openai-codex` "superseded".

### Next step

A one-day spike to settle the main risk. In `nsh dev` on an Android device, run the bundle with a hand-pasted access token and `transport: "sse"`. Stream one reasoning turn with one tool call, then abort a second turn mid-stream.
