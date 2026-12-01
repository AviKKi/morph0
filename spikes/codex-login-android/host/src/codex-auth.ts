// Codex (ChatGPT) device-code login and refresh, in the Host's TypeScript on
// NSH QuickJS `fetch`. Ported from taskmaster's settings-store.ts
// (startCodexDeviceAuth / pollCodexDeviceAuth / exchangeCodexAuthorizationCode /
// refreshCodexAccessToken), plus the refresh rules decided in #13.
// Tokens never leave this module except to the TokenStore and getApiKey().

export type Tokens = { access: string; refresh: string; expires: number; accountId: string };

/** Host-only native credential store (Kotlin, via host.call). Opaque JSON string in, out. */
export interface TokenStore {
  load(): Promise<Tokens | null>;
  save(tokens: Tokens): Promise<void>;
  clear(): Promise<void>;
}

export type DeviceCode = { userCode: string; verificationUri: string; issuedAt: number };

export type AuthState = "signedOut" | "signedIn";

/** What the Agent and the Host UI see of a provider's login. */
export interface ProviderAuth {
  readonly provider: "openai-codex";
  state(): Promise<AuthState>;
  /** Device-code sign-in. `onCode` fires per user code (a new one if the last expired). */
  signIn(onCode: (code: DeviceCode) => void, signal?: AbortSignal): Promise<SignInStats>;
  /** Pi's getApiKey: a valid access token, refreshed first when < 5 min remain. */
  getApiKey(): Promise<string>;
  /** Forced refresh (e.g. after a 401). Single-flight, never cancelled. */
  refresh(): Promise<RefreshStats>;
  signOut(): Promise<void>;
}

export type SignInStats = {
  codesIssued: number;
  usercodeMs: number;
  usercodeResponseKeys: string[];
  intervalSeconds: number;
  polls: number;
  slowDowns: number;
  pendingStatuses: Record<string, number>;
  approvedAfterMs: number; // from the (last) code being shown to the token endpoint answering
  exchangeMs: number;
  totalMs: number;
};

export type RefreshStats = { ms: number; rotated: boolean; expiresInS: number };

export class AuthError extends Error {
  constructor(message: string, readonly permanent: boolean) {
    super(message);
  }
}

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"; // Codex/Pi's public client id (accepted risk, #13)
const AUTH = "https://auth.openai.com";
const USER_CODE_URL = `${AUTH}/api/accounts/deviceauth/usercode`;
const DEVICE_TOKEN_URL = `${AUTH}/api/accounts/deviceauth/token`;
const TOKEN_URL = `${AUTH}/oauth/token`;
const REDIRECT_URI = `${AUTH}/deviceauth/callback`;
export const VERIFICATION_URI = `${AUTH}/codex/device`;
const CODE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_CODES = 3;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export function createCodexAuth(store: TokenStore, now: () => number = Date.now): ProviderAuth {
  let cached: Tokens | null | undefined;
  let inflight: Promise<RefreshStats> | null = null;

  async function tokens() {
    if (cached === undefined) cached = await store.load();
    return cached;
  }

  async function persist(t: Tokens) {
    await store.save(t);
    cached = t;
  }

  function refresh(): Promise<RefreshStats> {
    // Single-flight: concurrent callers share one request. No AbortSignal is
    // passed on purpose: the refresh token rotates, so a cancelled refresh can
    // lose the only valid token.
    if (inflight) return inflight;
    inflight = (async () => {
      const current = await tokens();
      if (!current) throw new AuthError("Not signed in", true);
      const t0 = now();
      const response = await fetch(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form({ grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: current.refresh }),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const code = errorCode(parseJson(text));
        const permanent =
          response.status === 401 ||
          ["invalid_grant", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"].includes(
            String(code),
          );
        if (permanent) cached = null; // "Sign in again"; the stale tokens are useless
        throw new AuthError(`refresh failed: HTTP ${response.status} ${code ?? ""}`.trim(), permanent);
      }
      const next = await tokensFrom(response, "refresh", now);
      await persist(next);
      return { ms: now() - t0, rotated: next.refresh !== current.refresh, expiresInS: Math.round((next.expires - now()) / 1000) };
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  return {
    provider: "openai-codex",
    async state() {
      return (await tokens()) ? "signedIn" : "signedOut";
    },
    async signIn(onCode, signal) {
      const t0 = now();
      const stats: SignInStats = {
        codesIssued: 0, usercodeMs: 0, usercodeResponseKeys: [], intervalSeconds: 0, polls: 0, slowDowns: 0,
        pendingStatuses: {}, approvedAfterMs: 0, exchangeMs: 0, totalMs: 0,
      };
      for (let attempt = 0; attempt < MAX_CODES; attempt++) {
        const u0 = now();
        const device = await startDeviceAuth(signal);
        stats.codesIssued++;
        stats.usercodeMs = now() - u0;
        stats.usercodeResponseKeys = device.keys;
        stats.intervalSeconds = device.intervalSeconds;
        const shownAt = now();
        onCode({ userCode: device.userCode, verificationUri: VERIFICATION_URI, issuedAt: shownAt });
        const auth = await pollDeviceAuth(device, stats, signal);
        if (!auth) continue; // this code expired; issue a new one
        stats.approvedAfterMs = now() - shownAt;
        const e0 = now();
        const response = await fetch(TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form({
            grant_type: "authorization_code",
            client_id: CLIENT_ID,
            code: auth.authorizationCode,
            code_verifier: auth.codeVerifier,
            redirect_uri: REDIRECT_URI,
          }),
          signal,
        });
        const t = await tokensFrom(response, "exchange", now);
        stats.exchangeMs = now() - e0;
        await persist(t);
        stats.totalMs = now() - t0;
        return stats;
      }
      throw new AuthError(`device code expired ${MAX_CODES} times without approval`, false);
    },
    async getApiKey() {
      const t = await tokens();
      if (!t) throw new AuthError("Not signed in", true);
      if (t.expires - now() > REFRESH_MARGIN_MS) return t.access;
      await refresh();
      return (await tokens())!.access;
    },
    refresh,
    async signOut() {
      await inflight?.catch(() => {}); // never interrupt a rotation
      await store.clear();
      cached = null;
    },
  };
}

type Device = { deviceAuthId: string; userCode: string; intervalSeconds: number; keys: string[] };

async function startDeviceAuth(signal?: AbortSignal): Promise<Device> {
  const response = await fetch(USER_CODE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: CLIENT_ID }),
    signal,
  });
  const text = await response.text();
  const json = parseJson(text);
  if (
    !response.ok ||
    !isObject(json) ||
    typeof json.device_auth_id !== "string" ||
    typeof json.user_code !== "string" ||
    !Number.isFinite(Number(json.interval))
  ) {
    throw new AuthError(`usercode failed: HTTP ${response.status} ${errorCode(json) ?? ""}`.trim(), false);
  }
  return {
    deviceAuthId: json.device_auth_id,
    userCode: json.user_code,
    intervalSeconds: Math.max(1, Number(json.interval)),
    keys: Object.keys(json),
  };
}

/** The authorization code, or null when this user code timed out unapproved. */
async function pollDeviceAuth(device: Device, stats: SignInStats, signal?: AbortSignal) {
  const deadline = Date.now() + CODE_TIMEOUT_MS;
  let delayMs = device.intervalSeconds * 1000;
  while (Date.now() < deadline) {
    await wait(delayMs, signal);
    stats.polls++;
    const response = await fetch(DEVICE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_auth_id: device.deviceAuthId, user_code: device.userCode }),
      signal,
    });
    const text = await response.text();
    const json = parseJson(text);
    if (response.ok && isObject(json) && typeof json.authorization_code === "string" && typeof json.code_verifier === "string") {
      return { authorizationCode: json.authorization_code, codeVerifier: json.code_verifier };
    }
    const code = errorCode(json);
    const key = `${response.status}${code ? ":" + code : ""}`;
    stats.pendingStatuses[key] = (stats.pendingStatuses[key] ?? 0) + 1;
    // Seen on the emulator: an expired code answers 403 deviceauth_user_code_expired,
    // so check it before the generic 403/404 = pending rule (taskmaster misses this
    // and keeps polling a dead code until its own 15-min deadline).
    if (code === "deviceauth_user_code_expired" || code === "expired_token") return null;
    if (response.status === 403 || response.status === 404 || code === "deviceauth_authorization_pending") continue;
    if (code === "slow_down") {
      stats.slowDowns++;
      delayMs += 5000;
      continue;
    }
    throw new AuthError(`device auth failed: HTTP ${key}`, false);
  }
  return null;
}

async function tokensFrom(response: Response, op: string, now: () => number): Promise<Tokens> {
  const json = parseJson(await response.text());
  if (
    !response.ok ||
    !isObject(json) ||
    typeof json.access_token !== "string" ||
    typeof json.refresh_token !== "string" ||
    typeof json.expires_in !== "number"
  ) {
    throw new AuthError(`token ${op} failed: HTTP ${response.status} ${errorCode(json) ?? ""}`.trim(), response.status === 401);
  }
  const accountId = accountIdOf(json.access_token);
  if (!accountId) throw new AuthError(`token ${op}: no chatgpt_account_id in access token`, false);
  return { access: json.access_token, refresh: json.refresh_token, expires: now() + json.expires_in * 1000, accountId };
}

export function accountIdOf(accessToken: string): string | null {
  try {
    const part = accessToken.split(".")[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    const payload = JSON.parse(atob(b64));
    const id = payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

function form(fields: Record<string, string>) {
  // Avoids relying on URLSearchParams#toString; plain RFC 3986 encoding.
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

function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("Login cancelled"));
    }, { once: true });
  });
}
