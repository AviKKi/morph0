import { AuthError, REFRESH_MARGIN_MS } from "../auth";
import type { AuthState, DeviceCode, ProviderAuth, TokenStore } from "../auth";
import type { ProviderAuthWorld } from "../contract/provider-auth";
import { FakeTokenStore } from "./token-store";

type Tokens = { access: string; refresh: string; expires: number };

const TOKEN_LIFETIME_MS = 10 * 24 * 60 * 60 * 1000;
const CODE_LIFETIME_MS = 15 * 60 * 1000;

/**
 * ProviderAuth with no network: the "backend" is this object. A test approves the device code
 * (`approve`), fails refreshes (`failNextRefresh`), holds them (`holdRefreshes`) and counts them
 * (`refreshRequests`). Tokens live in the TokenStore as JSON, as the real auth's do.
 */
export class FakeProviderAuth implements ProviderAuth {
  readonly provider = "openai-codex" as const;
  refreshRequests = 0;
  private listeners = new Set<(state: AuthState) => void>();
  private inflight: Promise<void> | null = null;
  private approval: (() => void) | null = null;
  private approved = false;
  private nextFailure: "permanent" | "transient" | null = null;
  private gate: Promise<void> | null = null;
  private issued = 0;

  constructor(readonly store: TokenStore = new FakeTokenStore(), private readonly now: () => number = Date.now) {}

  async state(): Promise<AuthState> {
    return (await this.tokens()) ? "signedIn" : "signedOut";
  }

  subscribe(listener: (state: AuthState) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  async signIn(onCode: (code: DeviceCode) => void, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.approved = false;
    const approval = new Promise<void>((resolve, reject) => {
      this.approval = resolve;
      signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("Sign-in cancelled")), { once: true });
    });
    onCode({ userCode: `FAKE-${String(++this.issued).padStart(4, "0")}`, verificationUri: "https://auth.openai.com/codex/device", expiresAt: this.now() + CODE_LIFETIME_MS });
    if (this.approved) this.approval?.();
    try {
      await approval;
    } finally {
      this.approval = null;
    }
    await this.store.save(JSON.stringify(this.mint()));
    this.emit("signedIn");
  }

  /** The user approves the code on screen (also when called from inside `onCode`). */
  approve() {
    this.approved = true;
    this.approval?.();
  }

  failNextRefresh(kind: "permanent" | "transient") {
    this.nextFailure = kind;
  }

  holdRefreshes(): () => void {
    let release!: () => void;
    this.gate = new Promise((resolve) => (release = resolve));
    return () => {
      this.gate = null;
      release();
    };
  }

  /** The stored access token now has less than the refresh margin left. */
  async expireSoon() {
    const t = await this.tokens();
    if (t) await this.store.save(JSON.stringify({ ...t, expires: this.now() + REFRESH_MARGIN_MS / 2 }));
  }

  async getApiKey() {
    const t = await this.tokens();
    if (!t) throw new AuthError("Not signed in", true);
    if (t.expires - this.now() > REFRESH_MARGIN_MS) return t.access;
    await this.refresh();
    const fresh = await this.tokens();
    if (!fresh) throw new AuthError("Not signed in", true);
    return fresh.access;
  }

  refresh(): Promise<void> {
    this.inflight ??= this.doRefresh().finally(() => (this.inflight = null));
    return this.inflight;
  }

  async signOut() {
    await this.inflight?.catch(() => {});
    const was = await this.tokens();
    await this.store.clear();
    if (was) this.emit("signedOut");
  }

  private async doRefresh() {
    const current = await this.tokens();
    if (!current) throw new AuthError("Not signed in", true);
    this.refreshRequests++;
    if (this.gate) await this.gate;
    const failure = this.nextFailure;
    this.nextFailure = null;
    if (failure === "permanent") {
      await this.store.clear();
      this.emit("signedOut");
      throw new AuthError("refresh failed: HTTP 400 invalid_grant", true);
    }
    if (failure === "transient") throw new AuthError("refresh failed: HTTP 503", false);
    await this.store.save(JSON.stringify(this.mint()));
  }

  private mint(): Tokens {
    const n = ++this.issued;
    return { access: `fake-access-${n}`, refresh: `fake-refresh-${n}`, expires: this.now() + TOKEN_LIFETIME_MS };
  }

  private async tokens(): Promise<Tokens | null> {
    const saved = await this.store.load();
    return saved ? (JSON.parse(saved) as Tokens) : null;
  }

  private emit(state: AuthState) {
    for (const listener of [...this.listeners]) listener(state);
  }
}

/** A FakeProviderAuth as the ProviderAuth contract's world. */
export function fakeProviderAuthWorld(): ProviderAuthWorld {
  const store = new FakeTokenStore();
  const auth = new FakeProviderAuth(store);
  return {
    auth,
    store,
    approve: () => auth.approve(),
    failNextRefresh: (kind) => auth.failNextRefresh(kind),
    holdRefreshes: () => auth.holdRefreshes(),
    refreshRequests: () => auth.refreshRequests,
    expireSoon: () => auth.expireSoon(),
    reopen: () => new FakeProviderAuth(store),
  };
}
