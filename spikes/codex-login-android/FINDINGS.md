# Spike: ChatGPT login and a streamed tool-call reply on the emulator

Ticket: [#12](https://github.com/AviKKi/morph0/issues/12), with the login decided in [#13](https://github.com/AviKKi/morph0/issues/13). Run on 2 December 2026 on the `Pixel_8_API_36.1` arm64 emulator (`emulator-5558`). Builds on [`spikes/nsh-android`](../nsh-android/FINDINGS.md) (#6) and `spikes/pi-on-nsh-quickjs` on branch `spike/pi-on-nsh-quickjs` (#17). This is throwaway code; the branch is never merged.

## Answer

**Yes, all of it works on Android, first run, with no patch to Pi or NSH.**

- **Login:** the Codex device-code flow runs in the Host's TypeScript inside NSH QuickJS, using NSH's `fetch` on Android's `HttpURLConnection` stack. The user approved the code in a browser on the Mac (not the emulator). The tokens went into a Host-only native store, encrypted with an Android Keystore key. This is real AES-GCM encryption, not a stub.
- **Streaming:** `pi-agent-core` + `pi-ai` 1.7.0 streamed real Codex replies over SSE, taking the token from `getApiKey`. That covered:
  - a reasoning turn whose tool-call arguments arrived in 34 pieces
  - a 2,833-character answer
  - a turn aborted mid-stream, then a working turn after it
- **Refresh:** one `grant_type=refresh_token` refresh rotated the refresh token. The rotated pair was saved, and it served a request in the same process and again after a process restart.

That closes the transport gap #17 left open. On Android, `HttpURLConnection` delivers SSE as events arrive (no buffering), and abort works.

One bug fell out of the port, now fixed: **an expired device code answers `403 deviceauth_user_code_expired`**, and taskmaster's rule "403 means pending" swallows it (details below).

## What was built

```
spikes/codex-login-android/
  build.sh                 nsh.aar v0.7.2 + compiler .so (as #6) + Host TS bundle + APK
  build.mjs                esbuild: host/src/entry.ts + Pi -> one IIFE (assets/host/host.js, 159 KB, generated)
  host/src/codex-auth.ts   ProviderAuth for Codex: device-code login, single-flight refresh, token store seam
  host/src/spike.ts        the checks: login if needed, turns A-D, one refresh, a turn on the refreshed tokens
  host/src/shims.ts        structuredClone polyfill (from #17)
  android/…/assets/tsx/Host.tsx      the Host screen (code, status), compiled on device
  android/…/MainActivity.kt          one NshView; host.call handlers auth.tokens.{load,save,clear}, spike.*
  android/…/TokenStore.kt            Keystore AES-256-GCM, files/auth/codex.bin, atomic replace
  results/                 the run's results (counts, timings, booleans only) and the scrubbed logcat
```

**How the Host TS reaches NSH:**
- `MainActivity` compiles `Host.tsx` on device (`libmorph0_compiler.so`, as in #6) and **prepends** `host.js`, the esbuild IIFE that holds codex-auth, the spike and Pi.
- The result is a single `bundle.js` for `loadBundleFile`. Import declarations are hoisted, so the IIFE runs first and `Host.tsx` finds `globalThis.__morph0`.
- This is a spike shortcut. A real Host would ship one prebuilt bundle (see #15/#11).

**Grants:**
- `capabilities.json` and `setGrantedCapabilities`: `{"host":["auth.*","spike.*"],"network":{"hosts":["auth.openai.com","chatgpt.com"]}}`
- The manifest needs `android.permission.INTERNET`, which the #6 harness lacked.
- `allowBackup="false"`, so the token file is never backed up.

## Results

The model was `gpt-6-luna` (Pi's cheapest Codex model). Reasoning effort was `high` for turn A and `low` afterwards. Times are measured in JS. Full data: [`results/full-run.json`](results/full-run.json) and [`results/verify-run.json`](results/verify-run.json).

### Login round trip

| Step | Result |
|---|---|
| `POST /api/accounts/deviceauth/usercode` | 493 ms. The response keys are `device_auth_id`, `user_code`, `interval` (5 s) and `expires_at`. |
| Code shown | On the emulator screen, in logcat, in a Mac notification, and in the browser at `auth.openai.com/codex/device` |
| Code 1 | Expired unapproved after 15 min. Then a new code was requested automatically. |
| Code 2 | Approved by the user 381 s after it was shown |
| Polls | 240 polls at the 5 s interval in total: 237 × `403 deviceauth_authorization_pending`, 2 × `403 deviceauth_user_code_expired`, 0 × `slow_down` |
| `POST /oauth/token` exchange (`authorization_code` + `code_verifier`, `redirect_uri=…/deviceauth/callback`) | 937 ms |
| Native store save (Keystore AES-GCM) | 15.3 ms on the first save, which includes key generation; 1.8 ms later. Load: 0.1–7 ms. |
| Machine time, excluding waiting for the human | about 1.5 s (usercode + one successful poll + exchange + save) |

### Streaming on Android `HttpURLConnection`

| Turn | Result |
|---|---|
| **A: reasoning + tool call** | First delta at 8.3 s (`thinking_delta`). Tool-call arguments arrived in **34 pieces**. `get_weather({city:"Paris"})` ran with `isError: false`. Stop reasons: `toolUse,stop`. The answer was correct (692, so Paris). 12.0 s total. |
| **B: long answer** | First delta at **1.57 s**. 2,833 chars in 610 text deltas, 12.3 s total. |
| **C: abort mid-stream** | First delta at 2.04 s. `agent.abort()` was called after 30 text deltas. `stopReason: "aborted"`, error "Request was aborted". **Abort to settled: 0 ms** (both to the `prompt()` promise returning and to `waitForIdle`). |
| **D: after abort** | "OK", first delta at 1.47 s. The aborted partial was replayed in the history, and the backend accepted it. |

### Refresh (done once)

| Check | Result |
|---|---|
| Two concurrent `refresh()` callers | The same promise (**single-flight**), so one network request |
| Refresh latency | **676 ms** |
| Refresh token rotated | **yes** |
| Rotated pair persisted | **yes**. The store's refresh and access tokens differ from before; `accountId` is unchanged. |
| Request on the rotated tokens | A fresh `ProviderAuth` read only from the store: "OK", first delta at 1.56 s |
| After a process restart (`--es mode verify`) | Tokens read from the Keystore-encrypted file: "OK", first delta at 1.38 s |
| New access-token lifetime | `expires_in` = **864,000 s (10 days)** |

The refresh call passes no `AbortSignal`, and `signOut()` waits for an in-flight refresh. **A refresh is never cancelled.**

## Bug found: expired device codes

Codex answers a dead user code with **`403 {"error":{"code":"deviceauth_user_code_expired"}}`**. taskmaster's `pollCodexDeviceAuth` (and the first version of this port) checks "403/404 means pending" before it looks at the code, so it keeps polling a dead code until its own 15-minute deadline. In this run the server and client deadlines nearly coincided, so only 2 polls were wasted. With a shorter server expiry, the UI would show a dead code for minutes.

[`codex-auth.ts`](host/src/codex-auth.ts) now checks `deviceauth_user_code_expired` first, then issues a new code, up to 3. This fix is typechecked and deployed, but **not re-run live**: it would need another 15-minute expiry. The usercode response also carries `expires_at`. A real Host should use it, and count down on screen, instead of a fixed 15 minutes.

## The `ProviderAuth` shape that fell out

```ts
type Tokens = { access: string; refresh: string; expires: number; accountId: string };

interface TokenStore {            // Host-only native store, over host.call("auth.tokens.*"); Kotlin sees an opaque string
  load(): Promise<Tokens | null>;
  save(t: Tokens): Promise<void>; // atomic replace: a rotated refresh token is never half-written
  clear(): Promise<void>;
}

interface ProviderAuth {
  readonly provider: "openai-codex";
  state(): Promise<"signedOut" | "signedIn">;
  signIn(onCode: (c: { userCode: string; verificationUri: string; issuedAt: number }) => void,
         signal?: AbortSignal): Promise<SignInStats>;   // onCode fires again for each replacement code
  getApiKey(): Promise<string>;  // Pi's getApiKey; refreshes first if < 5 min remain
  refresh(): Promise<{ ms: number; rotated: boolean; expiresInS: number }>; // single-flight, never cancelled; use after a 401
  signOut(): Promise<void>;      // waits for an in-flight refresh, then clears the store
}
// Errors: AuthError { permanent: boolean }. Permanent means "Sign in again":
// 401, invalid_grant, refresh_token_expired|reused|invalidated.
```

Notes on the shape:

- Pi calls `getApiKey(provider)` **before each LLM request** of a turn (`agent-loop.js`), so proactive refresh needs no extra hook.
- **Pi does not retry on 401.** The rule "refresh once on a 401, then resend" (#13) has to live in the Host's turn runner (or a wrapping `streamFn`). This spike did not exercise it.
- The Agent never sees the refresh token. Pi gets only the access token, and reads `chatgpt-account-id` from its JWT itself.

## Caveats and what is unverified

- **The rotated *refresh* token itself was not used.** That would need a second refresh, and the ticket asked for exactly one. What was verified: rotation happened, the new pair was persisted, and the new access token works, including after a restart.
- **The expired-code fix was not re-run live** (see above).
- **The 401 path and the permanent-failure path** ("Sign in again", mid-turn sign-out) were not exercised.
- **Network-side cancel on abort:** JS settled in 0 ms. NSH's Android `Net.java` calls `HttpURLConnection.disconnect()` (per #17's source reading), but socket close was not observed.
- **Emulator only.** No physical phone was used, and the app was not backgrounded during login. Device-code login needs no local server, so backgrounding should not matter, but that was not tested.
- **Keystore:** this is a software-backed Keystore on the emulator. No StrongBox or user-authentication binding is set. The key is lost on uninstall, which is fine because the tokens go with it.
- **The client id** is borrowed from Codex/Pi (`app_EMoamEEZ73f0CkXaXp7hrann`), an accepted risk per #13.
- **The "prepend an IIFE to the compiled module" trick** is a spike shortcut. It relies on the hoisting of ESM import declarations in QuickJS module evaluation.
- **NSH pin:** stock `nsh.aar` v0.7.2 (`0c29b5e`, sha256 `45d1b83b…0d0b`). The compiler `.so` was copied from the #6 build (same recipe and tag) rather than rebuilt. `build.sh` rebuilds it if it is absent.

## How to rerun

```sh
cd spikes/codex-login-android
./build.sh                                   # needs node 24, JDK 17, Android SDK/NDK; Rust only if the compiler .so is absent
export ANDROID_SERIAL=emulator-5558
adb install -r android/app/build/outputs/apk/release/app-release.apk
adb logcat -c; adb logcat -s morph0 &        # LOGIN_CODE, SPIKE_LOG, SPIKE_RESULT; never tokens
adb shell am start -n dev.morph0.codexlogin/dev.morph0.spike.MainActivity --es mode full
#   enter the LOGIN_CODE at https://auth.openai.com/codex/device in any browser
adb shell am start -S -n dev.morph0.codexlogin/dev.morph0.spike.MainActivity --es mode verify   # restart, stored tokens only
# modes: full | turns | refresh | verify;  add --ez signOut true to wipe the stored tokens first
```
