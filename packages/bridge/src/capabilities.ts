// Capabilities and `fetch` in a Mini App view (spec "Bridge", #33).
//
// - `startCapabilities` puts the Bridge's shared JS in place: the `CapabilityError` class, and the one
//   way every Capability's call reaches Kotlin (`__morph0_bridge.call`). A call NSH refuses because the
//   view wasn't granted it means the Mini App didn't declare the Capability: `CapabilityError`
//   `undeclared`, thrown at once. A shaped failure from Kotlin (`{ ok: false, error }`) is thrown as its
//   `CapabilityError`. Every `CapabilityError` is also written to the Mini App's console, so the Agent
//   sees it in the logs.
// - `startFetch` replaces the view's `fetch` with the web's, over `morph0.network.fetch`: Kotlin asks
//   the user at the first call (the call waits), then makes the request with no cookie jar and no
//   header the Mini App didn't set. Plain `http://` (any scheme but https) is a TypeError, as blocked
//   mixed content is on the web; so is a network failure. An AbortSignal ends it with
//   `morph0.network.abort`. The whole response is read before it resolves: there is no streaming.
//
// Like `startLocalStorage`, both run inside the Mini App's VM as their own source text (`bridgePrelude`),
// so each is self-contained: only its parameters and the VM's globals. They meet on `scope.__morph0_bridge`.

/** `host.call` as the Bridge makes it: rejects with NSH's error (its `code`) when NSH refuses. */
export type BridgeCall = (name: string, data: unknown) => Promise<unknown>;

/** What `startCapabilities` puts on the scope (`__morph0_bridge`), for the Bridge's other parts. */
export type BridgeRuntime = {
  CapabilityError: new (code: string, capability: string, message: string) => Error & { code: string; capability: string };
  /** One Capability's call: its value, or the `CapabilityError` (written to the console too). */
  call(capability: string, name: string, data: unknown): Promise<unknown>;
  /** A `CapabilityError` that ends something with no caller to throw to (a watch): written to the console, and returned. */
  report(code: string, capability: string, message: string): Error;
  /**
   * The `morph0` module's exports (`import { sensors } from "morph0"`: the linker reads them here). Each
   * Bridge part adds its own; the prelude freezes it before any Mini App code runs.
   */
  module: Record<string, unknown>;
};

/** Starts the Bridge's shared JS on `scope` (a Mini App's `globalThis`). [log] is the view's console. */
export function startCapabilities(scope: object, call: BridgeCall, log: { error(...args: unknown[]): void }): void {
  class CapabilityError extends Error {
    readonly code: string;
    readonly capability: string;
    constructor(code: string, capability: string, message: string) {
      super(message);
      this.name = "CapabilityError";
      this.code = code;
      this.capability = capability;
    }
  }

  const report = (code: string, capability: string, message: string): Error => {
    const error = new CapabilityError(code, capability, message);
    try {
      log.error(`CapabilityError (${code}, ${capability}): ${message}`);
    } catch {}
    return error;
  };
  const fail = (code: string, capability: string, message: string): never => {
    throw report(code, capability, message);
  };

  const bridgeCall = async (capability: string, name: string, data: unknown): Promise<unknown> => {
    let reply: { ok: boolean; value?: unknown; error?: { code: string; capability: string; message: string } };
    try {
      reply = (await call(name, data)) as typeof reply;
    } catch (e) {
      // NSH refused the call: the view's grant (MiniAppGrants) holds only what app.json declares.
      if (e !== null && typeof e === "object" && (e as { code?: unknown }).code === "ERR_ACCESS_DENIED") {
        return fail(
          "undeclared",
          capability,
          `"${capability}" is not declared: add "${capability}" to this Mini App's capabilities in app.json, then call it again.`,
        );
      }
      throw e;
    }
    if (reply.ok) return reply.value;
    const error = reply.error!;
    return fail(error.code, error.capability, error.message);
  };

  const module: Record<string, unknown> = {};
  Object.defineProperty(module, "CapabilityError", { value: CapabilityError, enumerable: true });
  Object.defineProperty(scope, "__morph0_bridge", {
    value: Object.freeze({ CapabilityError, call: bridgeCall, report, module }),
    configurable: false,
    enumerable: false,
    writable: false,
  });
}

/** Replaces `fetch` on `scope` with the Bridge's. Needs `startCapabilities` first. */
export function startFetch(scope: object, abortCall: BridgeCall): void {
  const bridge = (scope as { __morph0_bridge: BridgeRuntime }).__morph0_bridge;
  type Value = { status: number; statusText: string; headers: Record<string, string>; body: string; url: string; redirected: boolean } | { networkError: string };
  let next = 0;

  const toBase64 = (bytes: Uint8Array): string => {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  };
  const fromBase64 = (text: string): Uint8Array => {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
  const abortError = (signal: AbortSignal): unknown => {
    if (signal.reason !== undefined) return signal.reason;
    const e = new Error("signal is aborted without reason");
    e.name = "AbortError";
    return e;
  };
  const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

  async function fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input as Request | string, init);
    const signal = (init && init.signal) || (input instanceof Request ? input.signal : undefined) || undefined;
    if (signal && signal.aborted) throw abortError(signal);
    const url = request.url;
    if (!/^https:\/\//i.test(url)) {
      throw new TypeError(`Failed to fetch ${url}: Mini Apps can fetch only https:// URLs (plain http is blocked)`);
    }
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    // fetch's default Accept, which the web sends too.
    if (headers.accept === undefined) headers.accept = "*/*";
    let body: string | undefined;
    if (request.method !== "GET" && request.method !== "HEAD") {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > 0) body = toBase64(bytes);
    }
    const requestId = `f${++next}`;
    const data: Record<string, unknown> = { requestId, url, method: request.method, headers };
    if (body !== undefined) data.body = body;

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        abortCall("morph0.network.abort", { requestId }).catch(() => {});
        reject(abortError(signal!));
      };
      if (signal) signal.addEventListener("abort", onAbort);
      const done = () => {
        if (settled) return false;
        settled = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        return true;
      };
      bridge.call("network", "morph0.network.fetch", data).then(
        (reply) => {
          if (!done()) return;
          const value = reply as Value;
          if ("networkError" in value) return reject(new TypeError(`Failed to fetch ${url}: ${value.networkError}`));
          if (value.status < 200) return reject(new TypeError(`Failed to fetch ${url}: an unexpected ${value.status} response`));
          try {
            const empty = value.status === 204 || value.status === 205 || value.status === 304;
            const response = new Response(empty ? null : fromBase64(value.body), { status: value.status, statusText: value.statusText, headers: value.headers });
            // What fetch's own responses say; a Response made by hand has neither.
            try {
              Object.defineProperty(response, "url", { value: value.url, enumerable: true });
              Object.defineProperty(response, "redirected", { value: value.redirected, enumerable: true });
            } catch {}
            resolve(response);
          } catch (e) {
            reject(new TypeError(`Failed to fetch ${url}: ${messageOf(e)}`));
          }
        },
        (e) => {
          if (!done()) return;
          if (e instanceof bridge.CapabilityError) reject(e);
          else reject(new TypeError(`Failed to fetch ${url}: ${messageOf(e)}`));
        },
      );
    });
  }

  Object.defineProperty(scope, "fetch", { value: fetch, writable: true, enumerable: true, configurable: true });
}
