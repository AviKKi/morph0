# Spike: the Codex SSE stream through NSH's Android HTTP layer

Ticket: [#18](https://github.com/AviKKi/morph0/issues/18). It reruns stage 2 of [#17](https://github.com/AviKKi/morph0/issues/17) ([`spikes/pi-on-nsh-quickjs`](https://github.com/AviKKi/morph0/blob/spike/pi-on-nsh-quickjs/spikes/pi-on-nsh-quickjs/FINDINGS.md)) on Android. Run on 2 December 2026, macOS arm64 host, emulator `Pixel_8_API_36.1_b` (`emulator-5556`, arm64, API 36). This branch is never merged.

## Answer

**Yes. The Codex SSE stream works through NSH's Android `HttpURLConnection` stack, with nothing extra beyond what desktop needed** (the `structuredClone` shim and `transport: "sse"`). All four checks passed on every run:

| # | Check | Result |
|---|---|---|
| 1 | Deltas arrive incrementally | **Yes.** A 2,500–2,800-char answer arrives as 546–602 deltas spread over the whole turn: the median delta lands half-way through, not at the end. The body comes in 255–267 chunks of about 520 bytes, about 35 ms apart, never one big buffer. |
| 2 | A long idle reasoning phase does not stall or time out | **Yes, but only because Codex sends keep-alives.** Turns of 96 s and 111 s at effort `high` (5,000–5,800 reasoning tokens) and 274 s at `xhigh` (15,000) completed. The longest silence on the wire was 5.1–5.2 s, because Codex sends an SSE comment `: keep-alive` after about 5 s without data. That matters: NSH's Android stack has a **60 s read timeout** (`setReadTimeout(60_000)`), and a local probe shows a stream that is silent for 60 s fails with `Network request failed: timeout`. |
| 3 | Abort mid-stream cancels promptly, and the next turn works | **Yes.** `agent.abort()` → Agent idle in 0.1–0.2 ms, both mid-text and during the silent reasoning phase. No body chunk reached JS after the abort. A local probe shows the socket really closes: the server saw the connection drop at the moment of the abort, not 30 s later. The next turn answered "OK" every time. |
| 4 | A tool call whose arguments stream in pieces | **Yes.** `get_weather` arguments arrived in 29–34 `toolcall_delta`s, the tool ran (`isError: false`), and the turn ended `toolUse,stop`. |

**What differs from desktop:** only latency (the emulator's network adds about 0.1–0.6 s to the first token) and the timeout model. Headless `nsh test` (ureq) has a 60 s **global** timeout per request, so on desktop-headless a Codex turn longer than 60 s fails even with keep-alives, while on Android it works. See [Timeouts](#timeouts-the-one-real-finding).

## Route

**`nsh test --target android`**, the preferred route. It works with the stock v0.7.2 release:

- CLI: `nsh 0.7.2 (0c29b5e)`, the `nsh-macos-arm64.tar.gz` release asset. Runtime: `nsh-android.tar.gz` from the same release (the CLI would fetch it itself as a component). Both sha256-checked. Neither is installed system-wide: they ran from a temp directory.
- `--target android --device emulator-5556` installs NSH's development host (`com.longbridge.nsh.host`, `DevActivity`) on the emulator and runs each test's app there, on the device's QuickJS and the device's network.
- **The device makes the requests, not the Mac.** In a test session the app's network is `ForwardNetwork` ([`nsh-testing/src/agent/forward.rs`](https://github.com/longbridge/nsh/blob/0c29b5e/crates/nsh-testing/src/agent/forward.rs), [`agent.rs` `set_up_engine`](https://github.com/longbridge/nsh/blob/0c29b5e/crates/nsh-testing/src/agent.rs)): each request is first shown to the test, and with `network: "live"` the test answers `Pass`. Then the host's own network makes it, which on Android is `Net.java`'s `HttpURLConnection` ([`nsh-platform-android/src/host.rs`](https://github.com/longbridge/nsh/blob/0c29b5e/crates/nsh-platform-android/src/host.rs) `network: Some(crate::net::network())`). The response head, body chunks and cancel go between the device's network and the app directly. The only extra cost is one round trip to the test before the request starts.
- No NshView harness was needed, so the `spikes/nsh-android` app was not used.

The token never touches the device's disk: `run.sh` reads it from `~/.pi/agent/auth.json` into the test process's env (`PI_SPIKE_TOKEN`, granted to the test by `nsh.json` `capabilities.process.env`), and the test hands it to the app as `host.params.token` (`open(entry, { host: { params } })`), which lives in memory. It is never logged, stored or refreshed. In a test session the app's `Storage`, where it writes its result, is the test's in-memory `MemoryStorage`, not the device's disk. After the runs, the dev host's data directory on the emulator was empty, and neither logcat nor any file in this directory contained the token.

## What ran

```
spikes/codex-stream-android/
  run.sh               bundle, start idle-server.mjs, run `nsh test --target android`, save out/
  idle-server.mjs      local SSE server for the read-timeout and abort probes (the emulator reaches it as 10.0.2.2)
  build.mjs, src/      the same Pi bundle as #17: pi-agent-core + pi-ai 1.7.0, openai-codex-responses only (148,794 bytes)
  app/
    android.test.tsx   four tests: stage 1, codex, reasoning, idle
    stage1.tsx         #17's scripted stage 1, unchanged (no network): passes on the device in about 1.5 s
    codex.tsx          checks 1, 3, 4: turns A–F on one Agent
    reasoning.tsx      check 2: one fresh Agent per effort level, a long reasoning prompt
    idle.tsx           the 60 s read-timeout probe and the abort-to-socket-close probe, against idle-server.mjs
    timing.ts          timedFetch: wraps NSH's fetch and timestamps every body chunk JS receives
    spike.ts, shims.ts #17's model/tool/recorder (now timestamping every delta) and the structuredClone shim
  results/             the result JSON of each run below (no secrets: prompts, timings, counts, answers)
```

Each turn is measured at two levels:

- **Deltas:** the Agent's `message_update` events. Every `*_delta` gets a timestamp in ms since `agent.prompt()` (`performance.now()`).
- **Wire:** `timedFetch` is passed to pi-ai as its `fetch`. It returns a `Response` whose body passes NSH's body through, and timestamps every chunk JS receives. On Android each chunk is one `InputStream.read` that `Net.java` forwards (up to 64 KiB). If the stack buffered the stream, it would show here as a few large chunks at the end. It also counts SSE `data:` lines and `:` comment lines per chunk.

Model `gpt-6-luna`, `transport: "sse"`, `getApiKey` with the Pi CLI's existing access token, as in #17.

Turns in `codex.tsx`, on one Agent with a running conversation:

- **A**: effort `high`, arithmetic, then a `get_weather` call (check 4).
- **B**: effort `low`, a story of about 500 words (check 1).
- **C**: effort `low`, a story of about 800 words, aborted after 30 text deltas (check 3). **D**: "Reply with just: OK".
- **E**: effort `high`, a hard counting question, aborted 4 s in, while the model is still reasoning silently (check 3). **F**: "Reply with just: OK".

## Results

Three runs of `codex.tsx` (results/`codex-run{1,2,3}.json`). Times are ms from `agent.prompt()`. "Head" is the time to the response head of the turn's first request.

| Turn | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| **A** first delta | 13,059 (thinking; 39 reasoning tokens) | 1,343 (the model skipped reasoning) | 5,931 (thinking; 37 reasoning tokens) |
| A tool-call argument pieces | 31 | 29 | 34 |
| A total, stop reasons | 17.6 s, `toolUse,stop` | 4.1 s, `toolUse,stop` | 12.3 s, `toolUse,stop` |
| **B** head / first delta | 1,251 / 1,490 | 658 / 1,337 | 450 / 917 |
| B deltas, chars | 602, 2,837 | 572, 2,685 | 546, 2,543 |
| B delta at 25 / 50 / 75 % / last | 4.2 / 6.9 / 9.6 / 12.3 s | 3.7 / 6.2 / 8.8 / 11.3 s | 3.2 / 5.7 / 8.2 / 10.6 s |
| B inter-delta gap p50 / p95 / max | 0.1 / 75 / 211 ms | 0 / 74 / 176 ms | 0.1 / 73 / 145 ms |
| B wire chunks; gap p50 / p95 / max | 267; 36 / 106 / 236 ms | 260; 35 / 104 / 678 ms | 255; 35 / 101 / 466 ms |
| B chunk size p50 / max; body | 522 / 8,186 B; 178 KB | 522 / 8,186 B; 170 KB | 522 / 8,186 B; 163 KB |
| **C** aborted after | 30 text deltas, 1.96 s | 30, 1.82 s | 30, 1.83 s |
| C abort → Agent idle; chunks after abort | 0.1 ms; 0 | 0.1 ms; 0 | 0.1 ms; 0 |
| **D** first delta, answer | 1,359, "OK" | 1,364, "OK" | 3,116 (head 3.1 s), "OK" |
| **E** aborted at 4 s, deltas before | 0 (still reasoning) | 0 | 0 |
| E abort → Agent idle; chunks after abort | 0.2 ms; 0 | 0.2 ms; 0 | 0.2 ms; 0 |
| **F** first delta, answer | 3,521, "OK" | 4,242, "OK" | 4,328, "OK" |

Notes:

- Inter-delta gaps of 0–0.1 ms are deltas that came in the same chunk: each ~520-byte chunk holds 2–3 SSE events. The SSE payload is large: about 300 bytes per delta event, so a 2.7 KB answer is a 170 KB body.
- B's deltas are spread evenly over the turn. Their median arrives at 52–56 % of the turn's length. With buffering, all of them would land in the last few ms.
- Run 1 used an earlier `timedFetch` that wrongly reported "the stream cannot be closed" when pi-ai cancelled the body after the terminal event. That was a bug in the wrapper only (fixed for runs 2 and 3), and the counts and times are unaffected.

### Check 2: long reasoning (results/`reasoning-*.json`)

The prompt asks for an 18-digit by 18-digit product, a modular power and a prime sum, by hand, each checked twice. One fresh Agent per effort, no tools.

| Effort | Turn | Reasoning tokens | First delta | Longest gap between SSE events | Longest silence on the wire | `: keep-alive` comments | Result |
|---|---|---|---|---|---|---|---|
| high (run 1) | 96.0 s | 5,059 | 8.0 s | 9.4 s | 5.07 s | 9 | `stop`, no errors |
| xhigh | 273.5 s | 15,020 | 9.7 s | 12.2 s | 5.17 s | 29 | `stop`, no errors |
| high (run 2) | 111.2 s | 5,804 | 8.2 s | 11.4 s | 5.09 s | 12 | `stop`, no errors |

- The gaps between real events (reasoning summary parts, output items) reach 9–12 s. The wire is never silent for more than about 5.2 s, because the backend sends `: keep-alive` after about 5 s without data. pi-ai's SSE parser skips comment lines, so the Agent never sees them.
- During a long `high`/`xhigh` turn, the user sees a reasoning summary part about every 5–12 s (`reasoning_summary_part.added`/`text.delta`, one delta per part). Before the first one, there are 8–10 s with nothing to show except `response.created`/`in_progress`/`output_item.added` (reasoning) at about 0.5–0.8 s.

### The read-timeout and abort probes (results/`idle-*.json`)

`idle.tsx` against `idle-server.mjs` on the Mac (no Codex):

| Probe | Android (`HttpURLConnection`) | Headless `nsh test` (ureq), for comparison |
|---|---|---|
| One event, then 75 s silent | **fails at 60.1–60.6 s**: `Network request failed: timeout` | fails at 60.0 s: `timeout: global` |
| One event, a `: ping` every 15 s, second event at 75 s | **completes**; pings arrive as their own chunks at 15.0 s intervals | **fails at 60.0 s**: `timeout: global`, despite the pings |
| Abort 3 s into a 30 s silence | fetch rejects 0–0.1 ms after `abort()`; the server sees the socket close at 2.94–2.96 s after it got the request, that is, at the abort (within the ~0.1 s request latency) | the same (closed at 3.005 s) |

## Timeouts (the one real finding)

- **Android: a 60 s idle (read) timeout.** `Net.java` sets `setReadTimeout(60_000)` and `setConnectTimeout(30_000)`. The read timeout restarts on every byte, so a stream survives any length as long as the server says something at least once a minute ([`Net.java`](https://github.com/longbridge/nsh/blob/0c29b5e/crates/nsh-platform-android/java/com/longbridge/nsh/Net.java)). Codex says something every ~5 s, so **Codex is safe**. Any other provider, proxy or MCP server whose SSE stream can go quiet for more than 60 s will fail on Android with `Network request failed: timeout`. JS cannot change this timeout: it is fixed in the runtime.
- **Headless `nsh test`: a 60 s global timeout per request** (`timeout_global(60 s)` in [`nsh-testing/src/headless/live.rs`](https://github.com/longbridge/nsh/blob/0c29b5e/crates/nsh-testing/src/headless/live.rs)). Any Codex turn longer than 60 s fails headless, keep-alives or not. The `high`/`xhigh` turns above (96–274 s) would fail in a headless CI run, though they pass on Android. (#17's headless turns were all under 18 s, so this didn't show.) Windows, Linux and GPUI hosts use `nsh-engine`'s ureq with `timeout_recv_response(60 s)` instead, which is not exercised here.
- **pi-ai has no stream idle timeout of its own on the SSE path.** `timeoutMs` only bounds the time to the response head. So a server that stalls while keeping the socket alive would hang the turn until the user aborts. That is unchanged from desktop.

## Differences from desktop (#17)

| | Desktop (#17) | Android (this spike) |
|---|---|---|
| HTTP stack | ureq (headless), NSURLSession (macOS) | `HttpURLConnection` via `Net.java` |
| First delta, no reasoning | 0.74–0.88 s | 0.92–1.49 s (emulator network; heads take 0.45–1.25 s) |
| First delta, effort `high` (A) | 5.3–10.9 s | 5.9–13.1 s (one run skipped reasoning: 1.3 s) |
| Tool-call argument pieces | 30–34 | 29–34 |
| Abort → Agent idle | 0–1 ms | 0.1–0.2 ms |
| Turn longer than 60 s | not tried; fails headless (60 s global timeout) | works (96–274 s) |
| Shims and patches | `structuredClone`, `transport: "sse"` | the same; nothing new |

Nothing in Pi or the bundle had to change for Android.

## How to rerun

```sh
cd spikes/codex-stream-android
# nsh v0.7.2 from https://github.com/longbridge/nsh/releases/tag/v0.7.2 (nsh-macos-arm64.tar.gz)
NSH=/path/to/nsh/bin/nsh DEVICE=emulator-5556 ./run.sh                 # all four tests, about 4 min
NSH=... DEVICE=... ./run.sh "codex"                                     # one test (nsh test --filter)
NSH=... DEVICE=... EFFORTS=high,xhigh ./run.sh "reasoning"             # adds the ~5 min xhigh turn
```

`run.sh` stops if the Pi CLI's token has expired. It never refreshes the token, because a refresh rotates it and signs the `pi` CLI out. Results go to `out/` (gitignored) as `RESULT <entry> <json>` lines. Without `--target android`, the same tests run headless on the Mac (the `reasoning` test then fails at 60 s, as above).

## Not verified

- **A physical phone, and mobile networks.** Everything ran on the emulator over the Mac's network. Carrier proxies or Wi-Fi to cellular handover may behave differently, and so may Doze or app backgrounding during a long turn (not tried; the dev host stayed in the foreground).
- **`NshView` embedded in our own app** (the Host's real setup). The test route uses NSH's dev host, whose network is the same `Net.java` `HttpURLConnection` as an `NshView`'s. The only difference is the test's `Pass` round trip before each request starts.
- **Socket close for Codex itself.** The prompt close after `abort()` was observed on the local server. For chatgpt.com, only the JS side was observed (no chunks after abort, Agent idle at once).
- **A >60 s silence from a real server.** Codex never goes quiet for that long, so the read timeout was only hit with the local probe.
- **The WebSocket transport.** Not used (`transport: "sse"`), as in #17.
