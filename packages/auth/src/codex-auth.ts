// Codex (ChatGPT) device-code sign-in and refresh, in the Host's TS on NSH `fetch`. Ported from the #12
// spike (spike/codex-login-android: host/src/codex-auth.ts), itself from taskmaster's settings-store.ts,
// with the rules decided in #13. Tokens never leave this module except to the TokenStore and getApiKey;
// nothing here logs them.
import { AuthError, REFRESH_MARGIN_MS } from "@morph0/contracts";
import type { AuthState, DeviceCode, ProviderAuth, TokenStore } from "@morph0/contracts";

/** What the TokenStore holds, as JSON. */
type Tokens = { access: string; refresh: string; /** ms since epoch */ expires: number; accountId: string };

export type CodexAuthOptions = {
  store: TokenStore;
  /** NSH's `fetch` in the Host; a scripted one in tests. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  /** Waits between polls; rejects with the signal's reason when it aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"; // Codex/Pi's public client id: accepted risk (#13)
const AUTH = "https://auth.openai.com";
const USER_CODE_URL = `${AUTH}/api/accounts/deviceauth/usercode`;
const DEVICE_TOKEN_URL = `${AUTH}/api/accounts/deviceauth/token`;
const TOKEN_URL = `${AUTH}/oauth/token`;
const REDIRECT_URI = `${AUTH}/deviceauth/callback`;
const VERIFICATION_URI = `${AUTH}/codex/device`;

/** The client's own limit on one device code, whatever the server says. */
export const CODE_TIMEOUT_MS = 15 * 60 * 1000;
/** `slow_down` adds this to the poll interval (RFC 8628 §3.5). */
const SLOW_DOWN_MS = 5000;
const PERMANENT_CODES = ["invalid_grant", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"];

export function createCodexAuth(options: CodexAuthOptions): ProviderAuth {
  const { store } = options;
  const fetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const listeners = new Set<(state: AuthState) => void>();
  /** undefined until the store was read once. */
  let cached: Tokens | null | undefined;
  let inflight: Promise<void> | null = null;

  async function tokens(): Promise<Tokens | null> {
    if (cached === undefined) cached = parseTokens(await store.load());
    return cached;
  }

  async function persist(next: Tokens) {
    await store.save(JSON.stringify(next));
    cached = next;
  }

  async function forget() {
    const had = (await tokens()) !== null;
    await store.clear();
    cached = null;
    if (had) emit("signedOut");
  }

  function emit(state: AuthState) {
    for (const listener of [...listeners]) listener(state);
  }

  function refresh(): Promise<void> {
    // Single-flight: concurrent callers share one request. Never cancelled (no signal): the refresh
    // token rotates, so a cancelled refresh could lose the only valid one.
    inflight ??= doRefresh().finally(() => (inflight = null));
    return inflight;
  }

  async function doRefresh() {
    const current = await tokens();
    if (!current) throw new AuthError("Not signed in", true);
    let response: Response;
    try {
      response = await fetch(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form({ grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: current.refresh }),
      });
    } catch {
      throw new AuthError("refresh failed: network error", false);
    }
    const json = parseJson(await response.text().catch(() => ""));
    if (!response.ok) {
      const code = errorCode(json);
      const permanent = response.status === 401 || (code !== null && PERMANENT_CODES.includes(code));
      if (permanent) await forget(); // "Sign in again": the stale tokens are useless
      throw new AuthError(`refresh failed: HTTP ${response.status}${code ? ` ${code}` : ""}`, permanent);
    }
    const next = tokensFrom(json, now(), current);
    if (!next) throw new AuthError("refresh failed: malformed token response", false);
    await persist(next);
  }

  async function poll(device: Device, deadline: number, signal?: AbortSignal): Promise<{ code: string; verifier: string }> {
    let interval = device.intervalMs;
    for (;;) {
      if (now() + interval > deadline) throw codeExpired();
      await sleep(interval, signal);
      let response: Response;
      try {
        response = await fetch(DEVICE_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ device_auth_id: device.id, user_code: device.userCode }),
          signal,
        });
      } catch (error) {
        signal?.throwIfAborted();
        continue; // a network blip mid-wait: keep polling until the deadline
      }
      const json = parseJson(await response.text().catch(() => ""));
      if (response.ok && isObject(json) && typeof json.authorization_code === "string" && typeof json.code_verifier === "string") {
        return { code: json.authorization_code, verifier: json.code_verifier };
      }
      const code = errorCode(json);
      // Before the "403/404 is pending" rule: a dead code answers 403 deviceauth_user_code_expired (#12).
      if (code === "deviceauth_user_code_expired" || code === "expired_token") throw codeExpired();
      if (code === "slow_down") {
        interval += SLOW_DOWN_MS;
        continue;
      }
      if (response.status === 403 || response.status === 404 || code === "deviceauth_authorization_pending" || code === "authorization_pending") continue;
      if (response.status >= 500) continue;
      throw new AuthError(`sign-in failed: HTTP ${response.status}${code ? ` ${code}` : ""}`, false);
    }
  }

  return {
    provider: "openai-codex",

    async state() {
      return (await tokens()) ? "signedIn" : "signedOut";
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    async signIn(onCode, signal) {
      signal?.throwIfAborted();
      const device = await requestCode(fetch, signal);
      // The server's expiry when it gives one, never past the client's own 15-minute limit.
      const limit = now() + CODE_TIMEOUT_MS;
      const deadline = device.expiresAt !== null && device.expiresAt > now() ? Math.min(device.expiresAt, limit) : limit;
      onCode({ userCode: device.userCode, verificationUri: VERIFICATION_URI, expiresAt: deadline } satisfies DeviceCode);
      const grant = await poll(device, deadline, signal);
      let response: Response;
      try {
        response = await fetch(TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form({ grant_type: "authorization_code", client_id: CLIENT_ID, code: grant.code, code_verifier: grant.verifier, redirect_uri: REDIRECT_URI }),
          signal,
        });
      } catch (error) {
        signal?.throwIfAborted();
        throw new AuthError("sign-in failed: network error", false);
      }
      const json = parseJson(await response.text().catch(() => ""));
      const next = response.ok ? tokensFrom(json, now(), null) : null;
      if (!next) throw new AuthError(`sign-in failed: HTTP ${response.status}${errorCode(json) ? ` ${errorCode(json)}` : ""}`, false);
      signal?.throwIfAborted();
      await persist(next);
      emit("signedIn");
    },

    async getApiKey() {
      const t = await tokens();
      if (!t) throw new AuthError("Not signed in", true);
      if (t.expires - now() > REFRESH_MARGIN_MS) return t.access;
      try {
        await refresh();
      } catch (error) {
        // A transient failure while the token still works: use it, and try again next call.
        const still = await tokens();
        if (error instanceof AuthError && !error.permanent && still && still.expires > now()) return still.access;
        throw error;
      }
      const fresh = await tokens();
      if (!fresh) throw new AuthError("Not signed in", true);
      return fresh.access;
    },

    refresh,

    async signOut() {
      await inflight?.catch(() => {}); // never interrupt a rotation
      await forget();
    },
  };
}

type Device = { id: string; userCode: string; intervalMs: number; /** ms since epoch, from `expires_at` */ expiresAt: number | null };

async function requestCode(fetch: typeof globalThis.fetch, signal?: AbortSignal): Promise<Device> {
  let response: Response;
  try {
    response = await fetch(USER_CODE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: CLIENT_ID }),
      signal,
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw new AuthError("couldn't get a sign-in code: network error", false);
  }
  const json = parseJson(await response.text().catch(() => ""));
  if (!response.ok || !isObject(json) || typeof json.device_auth_id !== "string" || typeof json.user_code !== "string") {
    throw new AuthError(`couldn't get a sign-in code: HTTP ${response.status}${errorCode(json) ? ` ${errorCode(json)}` : ""}`, false);
  }
  const interval = Number(json.interval);
  return {
    id: json.device_auth_id,
    userCode: json.user_code,
    intervalMs: Math.max(1, Number.isFinite(interval) ? interval : 5) * 1000,
    expiresAt: timeOf(json.expires_at),
  };
}

/** `expires_at` as ms since epoch: an ISO date, or epoch seconds (or ms). Null when absent or unreadable. */
function timeOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string" && value.trim() !== "") {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return timeOf(asNumber);
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function codeExpired() {
  return new AuthError("The code expired before it was approved", false, "code_expired");
}

/** Tokens from a token-endpoint answer. A refresh may leave out the refresh token or account: keep `previous`'s. */
function tokensFrom(json: unknown, at: number, previous: Tokens | null): Tokens | null {
  if (!isObject(json) || typeof json.access_token !== "string" || typeof json.expires_in !== "number") return null;
  const refresh = typeof json.refresh_token === "string" ? json.refresh_token : previous?.refresh;
  const accountId = accountIdOf(json.access_token) ?? previous?.accountId;
  if (!refresh || !accountId) return null;
  return { access: json.access_token, refresh, expires: at + json.expires_in * 1000, accountId };
}

function parseTokens(saved: string | null): Tokens | null {
  if (!saved) return null;
  const t = parseJson(saved);
  if (!isObject(t) || typeof t.access !== "string" || typeof t.refresh !== "string" || typeof t.expires !== "number") return null;
  return { access: t.access, refresh: t.refresh, expires: t.expires, accountId: typeof t.accountId === "string" ? t.accountId : "" };
}

/** The ChatGPT account id in a Codex access token's JWT payload. */
function accountIdOf(accessToken: string): string | null {
  try {
    const part = accessToken.split(".")[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    const id = JSON.parse(atob(b64))?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

function form(fields: Record<string, string>) {
  return Object.entries(fields)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

function errorCode(json: unknown): string | null {
  if (!isObject(json)) return null;
  const e = json.error;
  if (isObject(e) && typeof e.code === "string") return e.code;
  if (typeof e === "string") return e;
  return null;
}

function isObject(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function defaultSleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
