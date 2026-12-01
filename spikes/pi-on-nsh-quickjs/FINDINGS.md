# Spike: Pi agent core on NSH QuickJS (desktop)

Ticket: [#17](https://github.com/AviKKi/morph0/issues/17). Run on 2 December 2026, macOS arm64. This branch is never merged.

## Answer

**Yes, it works end to end with no patch to Pi and one shim.** `pi-agent-core` + `pi-ai` 1.7.0 (`openai-codex-responses` API only), bundled into one 149 KB ES module, ran inside NSH's QuickJS against the real ChatGPT/Codex backend over SSE. It did:

- a reasoning turn with one tool call whose arguments streamed in 30 to 34 pieces, the tool result, then the answer;
- a long answer (about 2,700 characters in about 600 deltas);
- a turn aborted mid-stream, after which the next turn worked.

The one shim is `structuredClone`. NSH's QuickJS has no `structuredClone`, and pi-ai's `validateToolArguments` calls it on every tool call. Without the shim the tool call comes back as `isError: true` and the model never sees the weather. The shim is a JSON round trip ([`app/shims.ts`](app/shims.ts)), which is exact for tool-call arguments because they are parsed JSON.

**Caveat: desktop is not Android.** NSH's `fetch` is the same JS-side code on every platform, but it rides on a different HTTP stack per platform. These runs used ureq (headless) and NSURLSession (macOS). Android uses `HttpURLConnection`, which none of these runs touched. See [Is desktop `fetch` the same as Android's?](#is-desktop-fetch-the-same-as-androids).

## What ran

| | |
|---|---|
| Pi | `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai` **1.7.0** from npm. This is the version of `packages/*` at `earendil-works/pi@8a2fe6a`, the commit [the harness research](https://github.com/AviKKi/morph0/blob/research/agent-harness/docs/research/agent-harness.md) read. |
| Bundle | [`build.mjs`](build.mjs) runs esbuild (`platform: "neutral"`, ESM, minified) over [`src/pi-entry.js`](src/pi-entry.js) and writes `app/pi.bundle.js`: **148,794 bytes from 102 inputs**. It has no static imports. Its one external is a `require("node:fs")` in Bun-only code that never runs. |
| NSH | Two builds. **Release v0.7.2** (`nsh 0.7.2 (0c29b5e)`, the `nsh-macos-arm64.tar.gz` release asset, sha256 checked). **Source at the pinned `longbridge/nsh@e7f83a9`**, built with `cargo build --release -p nsh-cli` (and `-p nsh-macos-host` for `--target macos`). Note that the v0.7.2 tag (`0c29b5e`) and `e7f83a9` have diverged: `e7f83a9` is 529 commits ahead and 25 behind. |
| Runner | `nsh test` ([`app/spike.test.tsx`](app/spike.test.tsx)). Each stage is its own app entry ([`app/stage1.tsx`](app/stage1.tsx), [`app/stage2.tsx`](app/stage2.tsx)) running in a fresh NSH engine. The app writes its result to `Storage`, and the test prints it. Two ways to run it: **headless** (the real engine and QuickJS, no window), and **`--target macos`**, where the app runs in NSH's AppKit development host in a real window. |
| Model | `gpt-6-luna`, the cheapest model in Pi's Codex catalog. Reasoning effort `high` for the tool turn and `low` after that. |
| Auth | The Pi CLI's existing `openai-codex` access token, passed as env var `PI_SPIKE_TOKEN`. The app declares it in `nsh.json` `capabilities.process.env`. The streamFn calls pi-ai's `openai-codex-responses` API module directly with `getApiKey`, bypassing `Models` and provider OAuth, so no refresh can ever run. The token is never logged. |

How to run it:

```sh
npm ci && npm run bundle
nsh test app/spike.test.tsx --filter "stage 1"          # no network, no token
PI_SPIKE_TOKEN="$(jq -r '."openai-codex".access' ~/.pi/agent/auth.json)" \
  nsh test app/spike.test.tsx [--target macos]           # both stages
```

## Stage 1: scripted stream, no network

A scripted `fetch` (passed to pi-ai through its `fetch` option) answers each Codex request with a real SSE byte stream. It is built from NSH's own `ReadableStream`, `TextEncoder` and `Response`, and sent 37 bytes at a time, so events are cut mid-line. pi-ai's real Codex SSE parser and the full Agent loop consume it:

- Turn 1 streams reasoning (3 summary deltas), text (2 deltas), and a `get_weather` call whose arguments arrive in 6 pieces.
- The Agent validates the arguments, runs the tool and sends the result back.
- Turn 2 streams the final answer.

The script also checks the requests Pi sent:

- `chatgpt-account-id` is taken from the (fake) JWT with NSH's `atob`;
- `store: false`, `accept: text/event-stream`, and `reasoning: {effort, summary: "auto"}` are set;
- the second request replays the encrypted `reasoning` item, the `function_call` and the `function_call_output`.

| NSH | Result |
|---|---|
| v0.7.2 headless | pass (about 300 ms) |
| v0.7.2 `--target macos` | pass |
| e7f83a9 headless | pass |
| e7f83a9 `--target macos` | pass |
| v0.7.2 headless, **without** the `structuredClone` shim | **fail**: the tool result is `isError: true` |

## Stage 2: real Codex SSE

One Agent with `transport: "sse"` and a running conversation. Times are measured in the app, from `agent.prompt()` to the first streamed delta of any kind (thinking, text or tool-call arguments):

| NSH (HTTP stack) | A: reasoning + tool call | B: long answer | C: abort mid-stream | D: after abort |
|---|---|---|---|---|
| v0.7.2 headless (ureq) | first delta 7.8 s (thinking); args in 31 pieces; 9.7 s total | first delta 0.88 s; 2,698 chars in 595 deltas; 11.7 s | aborted after 30 text deltas; `stopReason: "aborted"`; idle ≤1 ms after `abort()` | "OK", first delta 1.17 s |
| v0.7.2 `--target macos` (NSURLSession) | first delta 5.7 s (thinking); args in 34 pieces; 7.8 s total | first delta 0.86 s; 2,838 chars in 610 deltas; 11.8 s | aborted; idle 1 ms after `abort()` | "OK", first delta 1.15 s |
| e7f83a9 headless (ureq) | first delta 10.9 s (thinking); args in 31 pieces; 14.5 s total | first delta 0.74 s; 2,664 chars in 563 deltas; 10.9 s | aborted; idle 0 ms after `abort()` | "OK", first delta 1.38 s |
| e7f83a9 `--target macos` (NSURLSession) | first delta 5.3 s (thinking); args in 30 pieces; 8.3 s total | first delta 0.85 s; 2,971 chars in 624 deltas; 12.1 s | aborted; idle 1 ms after `abort()` | "OK", first delta 0.88 s |

Notes:

- **Latency to first token is about 0.7 to 1.4 s** when the model does not reason. In turn A, the first delta is the reasoning summary, after 34 to 59 reasoning tokens at effort `high`. With effort `low` on an easy prompt, `gpt-6-luna` skipped reasoning entirely: no reasoning item came back, and the first delta (tool arguments) arrived at 1.1 to 1.4 s.
- Raw Codex events seen in turn A: `response.created`, `in_progress`, `output_item.added/done` (`reasoning`, `function_call`, `message`), `reasoning_summary_part.added/done`, `reasoning_summary_text.delta/done`, `function_call_arguments.delta/done`, `output_text.delta/done`, `content_part.added/done`, `response.metadata` and `response.completed`. pi-ai handled all of them without changes. `response.metadata` is not in [the Codex API research](https://github.com/AviKKi/morph0/blob/research/codex-inference-api/docs/research/chatgpt-codex-inference-api.md) list, and pi-ai ignores it.
- The second request of turn A replayed the encrypted reasoning, and the backend accepted it. So did every later turn, which replayed the whole history, the aborted partial message included.
- On abort, the Agent settles at once: pi-ai rejects with "Request was aborted" and the message gets `stopReason: "aborted"`. On the network side, NSH turns the aborted signal into a `FetchOp::Cancel`. Each stack then drops the request: ureq shuts the socket, NSURLSession cancels the task, and Android calls `HttpURLConnection.disconnect()` (sources below). I did not observe the socket close from JS.
- Pi in NSH takes its non-Node paths. NSH has no `process.versions`, so pi-ai sends the body uncompressed (no zstd) and skips the Node and Bun branches. The `WebSocket` transport was not used (`transport: "sse"`).

## Shims and patches

| Item | Needed? | Why |
|---|---|---|
| `structuredClone` polyfill | **Yes** | NSH QuickJS has no `structuredClone` (none in `crates/nsh-js` at e7f83a9). pi-ai 1.7.0 calls it in `validateToolArguments` and when compiling a tool schema. |
| `transport: "sse"` | Yes, config only | NSH's `WebSocket(url, protocols)` cannot send the `Authorization` header (see the harness research). |
| Bypass `Models`/provider auth: call the `openai-codex-responses` API module with `getApiKey` | Spike choice | Keeps pi-ai's Node-only OAuth flow out of the bundle, and keeps refresh out of the spike. The Host will want its own `OAuthAuth` or `getApiKey` anyway. |
| Patches to Pi source | **None** | Compare taskmaster's `@earendil-works+pi-ai+0.74.2.patch` for React Native. (1) It stubbed `env-api-keys` and `_os` dynamic `import()`s: 1.7.0 guards them behind `process.versions`, and NSH has none. (2) It added a buffered-SSE fallback because RN `fetch` has no `response.body`: NSH's `fetch` streams `response.body` natively. (3) It removed the Bun WebSocket proxy branch: guarded, so it never runs. |
| `atob`, `TextDecoder`/`TextEncoder`, `ReadableStream`, `Response`/`Headers`, `AbortController`/`AbortSignal.timeout`, `crypto.getRandomValues`, `performance`, timers | Not needed | NSH provides all of them. |

## Is desktop `fetch` the same as Android's?

**The JS half is the same. The HTTP stack is not.** Sources at `longbridge/nsh@e7f83a9`:

- **Shared on every platform:** `Headers`, `Request`, `Response`, the streamed body (paused when 1 MiB waits unread), and abort to `FetchOp::Cancel`. All of it is one implementation in [`crates/nsh-js/src/web/fetch.rs`](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-js/src/web/fetch.rs#L1-L36), which hands requests to "the platform's network stack". So these runs exercised Android's JS-side `fetch`, SSE parsing on `response.body`, and abort plumbing.
- **macOS** (`--target macos`): NSURLSession ([`nsh-platform-macos/src/net.rs` L1-L8](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-platform-macos/src/net.rs#L1-L8)), wired in at [`app.rs` L464](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-platform-macos/src/app.rs#L464). Under `nsh test --target macos`, a `"live"` request is passed through to that same host network ([`nsh-testing/src/agent/forward.rs` L1-L4](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-testing/src/agent/forward.rs#L1-L4)).
- **Headless `nsh test`:** ureq ([`nsh-testing/src/headless/live.rs` L1-L7](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-testing/src/headless/live.rs#L1-L7), [`run.rs` L654-L656](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-testing/src/run.rs#L654-L656)). Windows, Linux and GPUI use a similar ureq stack ([`nsh-engine/src/net.rs` L1-L4](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-engine/src/net.rs#L1-L4)).
- **Android:** `HttpURLConnection` through `Net.java` ([`nsh-platform-android/src/net.rs` L1-L4](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-platform-android/src/net.rs#L1-L4), [`host.rs` L245](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-platform-android/src/host.rs#L245)). Its read loop hands JS whatever `InputStream.read` returns, up to 64 KiB at a time ([`Net.java` L146-L152](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-platform-android/java/com/longbridge/nsh/Net.java#L146-L152)), and abort calls `disconnect()` ([L63-L69](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-platform-android/java/com/longbridge/nsh/Net.java#L63-L69)). Inference: SSE events should arrive as the server flushes them. Not run here.

So what is left unproven for Android is only the transport:

- that `HttpURLConnection` delivers SSE incrementally, rather than buffering it;
- that it does not stall when a long stream goes idle;
- that `disconnect()` cancels promptly.

That is one `nsh test --target android` run of this same test file. This spike did not do it, because the emulator was in use.

## Verdict on the harness choice (#5)

Pi's TS core on NSH QuickJS holds up. The research's main risk was "no one has shown that pi-ai's Codex SSE path works on NSH's fetch". It is now shown for the whole JS side, and for two of NSH's three HTTP stacks:

- long streamed responses;
- tool-call arguments in fragments;
- encrypted-reasoning replay;
- abort and recovery.

It needed one shim and zero patches. That is less than React Native needed (taskmaster patches three things). Keep the decision.

What changes downstream:

- The Host's agent bundle must load a `structuredClone` polyfill before Pi. Add it to the list of five pieces in the harness research.
- Use `transport: "sse"`.
- Give pi-ai the token through `getApiKey` and a Host-owned `OAuthAuth`/refresh, as the research recommends. The spike shows that pi-ai's Codex API module works with an explicit key and no `Models`/credential store.
- Before relying on it, run `nsh test --target android` on this test file (stage 2) once the emulator is free.
