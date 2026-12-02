// The turn runner's own `fetch` for Pi's Codex requests: it owns the credentials, the 401 → refresh →
// resend rule and the stream watchdog, and remembers why a request failed so the runner can tell the UI
// (Pi reports every failure as one error string).
import type { ProviderAuth } from "@morph0/contracts";

/** Why the last request failed, as far as the wire saw. */
export type WireFailure =
  /** No byte (not even a keep-alive) for the watchdog's time. */
  | { kind: "stalled" }
  /** The ProviderAuth failed: signed out, a permanent or transient refresh failure. */
  | { kind: "auth"; error: unknown }
  /** ChatGPT rejected the session again after the one refresh. */
  | { kind: "unauthorized" }
  /** Any other non-2xx answer, with its body. */
  | { kind: "http"; status: number; body: string }
  /** The request never got an answer (offline, DNS, a dropped connection). */
  | { kind: "network"; message: string };

export type CodexWire = {
  fetch: typeof globalThis.fetch;
  /** The last request's failure, or null when it succeeded (or none was made). */
  failure(): WireFailure | null;
};

const ACCOUNT_CLAIM = "https://api.openai.com/auth";

/**
 * One turn's wire. Each request gets the current access token from `auth.getApiKey()` (whatever Pi put
 * in the headers is replaced). A 401 refreshes once per turn and resends; a second 401 is returned to Pi
 * as it came. Each request runs under a watchdog armed at the start and again on every body chunk: when
 * it fires the request is aborted and the failure is `stalled`.
 */
export function codexWire(options: { auth: ProviderAuth; fetch: typeof globalThis.fetch; stallTimeoutMs: number }): CodexWire {
  const { auth, stallTimeoutMs } = options;
  let refreshed = false;
  let failure: WireFailure | null = null;

  async function send(input: string | URL | Request, init: RequestInit, signal: AbortSignal | undefined): Promise<Response> {
    let key: string;
    try {
      key = await auth.getApiKey();
    } catch (error) {
      failure = { kind: "auth", error };
      throw error;
    }
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${key}`);
    const account = accountId(key);
    if (account) headers.set("chatgpt-account-id", account);
    else headers.delete("chatgpt-account-id");

    const watchdog = new Watchdog(stallTimeoutMs);
    const onAbort = () => watchdog.controller.abort(signal?.reason);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const release = () => {
      watchdog.stop();
      signal?.removeEventListener("abort", onAbort);
    };

    let response: Response;
    try {
      response = await options.fetch(input, { ...init, headers, signal: watchdog.controller.signal });
    } catch (error) {
      release();
      if (watchdog.fired) {
        failure = { kind: "stalled" };
        throw new Error("No reply from ChatGPT: the stream went silent");
      }
      if (!signal?.aborted) failure = { kind: "network", message: errorMessage(error) };
      throw error;
    }

    if (!response.ok) {
      release();
      const body = await response.text().catch(() => "");
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        try {
          await auth.refresh();
        } catch (error) {
          failure = { kind: "auth", error };
          return new Response(body, { status: response.status, headers: response.headers });
        }
        return send(input, init, signal);
      }
      failure = response.status === 401 ? { kind: "unauthorized" } : { kind: "http", status: response.status, body };
      return new Response(body, { status: response.status, headers: response.headers });
    }

    watchdog.arm();
    const reader = response.body!.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            release();
            controller.close();
            return;
          }
          watchdog.arm();
          controller.enqueue(value);
        } catch (error) {
          release();
          if (watchdog.fired) {
            failure = { kind: "stalled" };
            controller.error(new Error("No reply from ChatGPT: the stream went silent"));
          } else {
            if (!signal?.aborted) failure = { kind: "network", message: errorMessage(error) };
            controller.error(error);
          }
        }
      },
      cancel(reason) {
        release();
        return reader.cancel(reason).catch(() => {});
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  const fetch = (input: string | URL | Request, init: RequestInit = {}) => {
    failure = null;
    return send(input, init, init.signal ?? undefined);
  };

  return { fetch: fetch as typeof globalThis.fetch, failure: () => failure };
}

/** Aborts its controller when `arm` isn't called again within `ms`. */
class Watchdog {
  readonly controller = new AbortController();
  fired = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly ms: number) {
    this.arm();
  }

  arm() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.fired = true;
      this.controller.abort(new Error("stream watchdog"));
    }, this.ms);
  }

  stop() {
    clearTimeout(this.timer);
  }
}

/** The ChatGPT account id in a Codex access token (a JWT), or null when the token isn't one. */
function accountId(token: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
    const id = payload?.[ACCOUNT_CLAIM]?.chatgpt_account_id;
    return typeof id === "string" && id !== "" ? id : null;
  } catch {
    return null;
  }
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
