// The auth seam (#12, #13): Codex device-code sign-in, refresh, and the Host-only token store.

/**
 * Host-only credential storage: one opaque string (auth's token JSON), which Kotlin encrypts with an
 * Android Keystore AES-256-GCM key and replaces atomically (`auth.tokens.*` host.calls). Never
 * reachable from a Mini App. Kotlin never parses or logs the value.
 */
export interface TokenStore {
  /** The saved string, or null when nothing is saved. */
  load(): Promise<string | null>;
  /** Replaces what's saved, all or nothing. */
  save(value: string): Promise<void>;
  /** Forgets it. Clearing an empty store is fine. */
  clear(): Promise<void>;
}

export type AuthState = "signedOut" | "signedIn";

/** A device code to show the user, who approves it at `verificationUri` (opened in a Custom Tab). */
export type DeviceCode = { userCode: string; verificationUri: string; /** ms since epoch */ expiresAt: number };

/**
 * Every auth failure. `permanent` means the session is gone for good (401, `invalid_grant`,
 * `refresh_token_expired|reused|invalidated`): the UI shows "Sign in again". Anything else is
 * transient: retry later.
 */
export class AuthError extends Error {
  readonly permanent: boolean;
  /** `code_expired`: the device code expired before the user approved it ("code expired, try again"). */
  readonly code: "code_expired" | null;
  constructor(message: string, permanent: boolean, code: "code_expired" | null = null) {
    super(message);
    this.name = "AuthError";
    this.permanent = permanent;
    this.code = code;
  }
}

/**
 * A provider's login, as the turn runner and the Host UI see it.
 *
 * - `getApiKey` returns a valid access token, refreshing first when < 5 minutes remain.
 * - `refresh` is single-flight (concurrent callers share one request) and is never cancelled: the
 *   refresh token rotates, and a cancelled refresh could lose the only valid one.
 * - A permanent refresh failure signs out (tokens cleared, state `signedOut`).
 * - `signOut` waits for an in-flight refresh, then clears the tokens. Conversations and Mini Apps stay.
 */
export interface ProviderAuth {
  readonly provider: "openai-codex";
  state(): Promise<AuthState>;
  /** Hears every state change. Returns the unsubscribe. */
  subscribe(listener: (state: AuthState) => void): () => void;
  /**
   * Device-code sign-in: `onCode` fires once with the code to show. Resolves once signed in. Rejects
   * with an `AuthError`: `code_expired` when the code expired unapproved (terminal: the user tries
   * again); or with the abort reason when `signal` aborts.
   */
  signIn(onCode: (code: DeviceCode) => void, signal?: AbortSignal): Promise<void>;
  /** Throws `AuthError` (permanent when signed out). */
  getApiKey(): Promise<string>;
  /** Forced refresh, e.g. after a 401. Throws `AuthError`. */
  refresh(): Promise<void>;
  signOut(): Promise<void>;
}

/** Refresh when fewer than this many ms of the access token remain. */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;
