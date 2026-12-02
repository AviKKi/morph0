// A scripted auth.openai.com for auth's tests: the device-code endpoints and the token endpoint, as the
// #12 spike saw them on the emulator, played as a `fetch` on a fake clock.
import type { ProviderAuthWorld } from "@morph0/contracts/contract";
import { FakeTokenStore } from "@morph0/contracts/fakes";
import { createCodexAuth } from "../index";

export const USER_CODE_URL = "https://auth.openai.com/api/accounts/deviceauth/usercode";
export const DEVICE_TOKEN_URL = "https://auth.openai.com/api/accounts/deviceauth/token";
export const TOKEN_URL = "https://auth.openai.com/oauth/token";

export const ACCOUNT_ID = "acct-test-1";
/** `expires_in` of every token the backend issues: 10 days, as seen live. */
export const TOKEN_LIFETIME_S = 864_000;

/** Time that moves only when the code under test sleeps (or the test says so). */
export class FakeClock {
  constructor(public t: number = Date.now()) {}
  now = () => this.t;
  advance(ms: number) {
    this.t += ms;
  }
  sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const onAbort = () => reject(signal!.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      // A macrotask, so an abort from the code's own callbacks lands first.
      setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) return reject(signal.reason);
        this.t += ms;
        resolve();
      }, 0);
    });
}

export type Recorded = {
  url: string;
  method: string;
  /** Form fields (token endpoint) or JSON (deviceauth). */
  body: Record<string, unknown>;
  at: number;
  hasSignal: boolean;
};

type Reply = { status: number; body: unknown } | { error: string };

/** A JWT whose payload carries the ChatGPT account id, as Codex access tokens do. */
export function accessToken(n: number, accountId = ACCOUNT_ID) {
  const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: accountId }, n })}.sig`;
}

export class ScriptedOpenAI {
  readonly log: Recorded[] = [];
  /** `interval` (seconds) the usercode response gives. */
  interval = 5;
  /** `expires_at` the usercode response gives (any shape), or undefined to leave it out. */
  expiresAt: unknown = undefined;
  approved = false;
  expired = false;
  /** Answers for the next deviceauth/token polls, before the approved/expired/pending rule. */
  pollReplies: Reply[] = [];
  /** Answers for the next refresh requests, before minting a rotated pair. */
  refreshReplies: Reply[] = [];
  /** Refresh tokens the backend still accepts. */
  private valid = new Set<string>();
  private issued = 0;
  private gate: Promise<void> | null = null;

  constructor(readonly clock: FakeClock) {}

  fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const text = typeof init.body === "string" ? init.body : "";
    const body = url === TOKEN_URL ? Object.fromEntries(new URLSearchParams(text)) : text ? JSON.parse(text) : {};
    this.log.push({ url, method: init.method ?? "GET", body, at: this.clock.now(), hasSignal: init.signal != null });
    init.signal?.throwIfAborted();
    const reply = await this.answer(url, body);
    if ("error" in reply) throw new TypeError(reply.error);
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  requests(url: string) {
    return this.log.filter((r) => r.url === url);
  }

  refreshRequests() {
    return this.requests(TOKEN_URL).filter((r) => r.body.grant_type === "refresh_token");
  }

  hold(): () => void {
    let release!: () => void;
    this.gate = new Promise((resolve) => (release = resolve));
    return () => {
      this.gate = null;
      release();
    };
  }

  private async answer(url: string, body: Record<string, unknown>): Promise<Reply> {
    if (url === USER_CODE_URL) {
      const reply: Record<string, unknown> = { device_auth_id: "dev-auth-1", user_code: "ABCD-1234", interval: String(this.interval) };
      if (this.expiresAt !== undefined) reply.expires_at = this.expiresAt;
      return { status: 200, body: reply };
    }
    if (url === DEVICE_TOKEN_URL) {
      const scripted = this.pollReplies.shift();
      if (scripted) return scripted;
      if (this.expired) return { status: 403, body: { error: { code: "deviceauth_user_code_expired" } } };
      if (this.approved) return { status: 200, body: { authorization_code: "auth-code-1", code_verifier: "verifier-1" } };
      return { status: 403, body: { error: { code: "deviceauth_authorization_pending" } } };
    }
    if (url === TOKEN_URL && body.grant_type === "authorization_code") return { status: 200, body: this.mint() };
    if (url === TOKEN_URL && body.grant_type === "refresh_token") {
      if (this.gate) await this.gate;
      const scripted = this.refreshReplies.shift();
      if (scripted) return scripted;
      if (!this.valid.has(String(body.refresh_token))) return { status: 400, body: { error: "invalid_grant" } };
      this.valid.delete(String(body.refresh_token)); // rotation: the old one is spent
      return { status: 200, body: this.mint() };
    }
    return { status: 404, body: { error: "not_found" } };
  }

  private mint() {
    const n = ++this.issued;
    const refresh = `refresh-${n}`;
    this.valid.add(refresh);
    return { access_token: accessToken(n), refresh_token: refresh, id_token: "id", expires_in: TOKEN_LIFETIME_S, token_type: "Bearer" };
  }
}

/** The real ProviderAuth over the scripted backend, as the ProviderAuth contract's world. */
export function codexAuthWorld(): ProviderAuthWorld & { backend: ScriptedOpenAI; clock: FakeClock } {
  const clock = new FakeClock();
  const backend = new ScriptedOpenAI(clock);
  const store = new FakeTokenStore();
  const open = () => createCodexAuth({ store, fetch: backend.fetch, now: clock.now, sleep: clock.sleep });
  return {
    auth: open(),
    store,
    backend,
    clock,
    approve: () => void (backend.approved = true),
    expireCode: () => void (backend.expired = true),
    failNextRefresh: (kind) =>
      void backend.refreshReplies.push(kind === "permanent" ? { status: 400, body: { error: "invalid_grant" } } : { status: 503, body: { error: "unavailable" } }),
    holdRefreshes: () => backend.hold(),
    refreshRequests: () => backend.refreshRequests().length,
    expireSoon: () => clock.advance(TOKEN_LIFETIME_S * 1000 - 2 * 60 * 1000),
    reopen: open,
  };
}
