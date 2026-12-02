// Capabilities and fetch inside a Mini App view (#33), over the morph0.network.* host.calls. Kotlin is
// played by a fake that validates every request and reply against schemas/host-calls.json; NSH refusing
// an ungranted call (the Mini App didn't declare the Capability) is played as NSH rejects it. Request,
// Response, AbortController and atob/btoa are NSH's own: the tests run in its VM.
import { describe, expect, test } from "nsh/test";
import { CAPABILITY_ERROR_CODES } from "@morph0/contracts";
import { createFakeHost } from "@morph0/contracts/fakes";
import { bridgePrelude, startCapabilities, startFetch } from "../index";
import type { BridgeCall, BridgeRuntime } from "../index";

type Scope = { fetch: typeof fetch; __morph0_bridge: BridgeRuntime };
type FetchRequest = { requestId: string; url: string; method: string; headers: Record<string, string>; body?: string };
type Reply = { ok: true; value: unknown } | { ok: false; error: { code: string; capability: string; message: string } };

const decode = (base64: string) => new TextDecoder().decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
const encode = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

function response(body: string, extra: Partial<{ status: number; statusText: string; headers: Record<string, string>; url: string; redirected: boolean }> = {}) {
  return { ok: true, value: { status: 200, statusText: "OK", headers: {}, body: encode(body), url: "https://api.example.com/", redirected: false, ...extra } } as Reply;
}

/**
 * A Mini App view: its scope with the Bridge started, Kotlin answering `morph0.network.fetch` with
 * [answer] (which may wait), the console it writes to, and every call Kotlin saw.
 */
function view(answer: (request: FetchRequest) => Reply | Promise<Reply> = () => response("hi"), options: { declared?: boolean } = {}) {
  const host = createFakeHost({
    "morph0.network.fetch": (request: FetchRequest) => answer(request),
    "morph0.network.abort": () => null,
    "morph0.sms.query": () => ({ ok: false, error: { code: "denied", capability: "sms.read", message: "The user denied it." } }),
  });
  // NSH refuses a call the view's grant doesn't hold before Kotlin hears of it.
  const call: BridgeCall = async (name, data) => {
    if (options.declared === false && name.startsWith("morph0.network.")) {
      throw Object.assign(new Error(`nsh/host: \`${name}\` is not granted: add it to capabilities.host in nsh.json`), { code: "ERR_ACCESS_DENIED" });
    }
    return host.call(name, data as any);
  };
  const logged: string[] = [];
  const scope = {} as Scope;
  startCapabilities(scope, call, { error: (...args: unknown[]) => void logged.push(args.join(" ")) });
  startFetch(scope, call);
  const fetches = () => host.calls().filter((c) => c.name === "morph0.network.fetch").map((c) => c.data as FetchRequest);
  const aborts = () => host.calls().filter((c) => c.name === "morph0.network.abort").map((c) => c.data);
  return { scope, fetch: scope.fetch, logged, fetches, aborts };
}

/** A Kotlin answer the test gives later: the consent dialog still up, or the request in flight. */
function later() {
  let give!: (reply: Reply) => void;
  const reply = new Promise<Reply>((resolve) => (give = resolve));
  return { answer: () => reply, give };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("fetch: https once granted", () => {
  test("a GET answers a real Response: status, headers, body, final URL", async () => {
    const v = view(() => response(`{"eur":1.1}`, { headers: { "content-type": "application/json" }, url: "https://api.example.com/v2/rates", redirected: true }));
    const r = await v.fetch("https://api.example.com/rates?base=EUR");
    expect(r instanceof Response).toBe(true);
    expect([r.status, r.ok, r.statusText]).toEqual([200, true, "OK"]);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(await r.json()).toEqual({ eur: 1.1 });
    expect([r.url, r.redirected]).toEqual(["https://api.example.com/v2/rates", true]);
    expect(v.fetches()).toEqual([{ requestId: "f1", url: "https://api.example.com/rates?base=EUR", method: "GET", headers: { accept: "*/*" } }]);
  });

  test("a POST sends its body (base64) and only the Mini App's own headers", async () => {
    const v = view(() => response("", { status: 201, statusText: "Created" }));
    const r = await v.fetch("https://api.example.com/items", { method: "post", headers: { "Content-Type": "application/json", "X-Key": "k1" }, body: JSON.stringify({ a: "é" }) });
    expect(r.status).toBe(201);
    const sent = v.fetches()[0];
    expect(sent.method).toBe("POST");
    expect(sent.headers).toEqual({ "content-type": "application/json", "x-key": "k1", accept: "*/*" });
    expect(decode(sent.body!)).toBe(`{"a":"é"}`);
  });

  test("an error status is a Response, as on the web; 204 has no body", async () => {
    const v = view((req) => (req.url.endsWith("/missing") ? response("nope", { status: 404, statusText: "Not Found" }) : response("", { status: 204 })));
    const missing = await v.fetch("https://api.example.com/missing");
    expect([missing.status, missing.ok, await missing.text()]).toEqual([404, false, "nope"]);
    const empty = await v.fetch("https://api.example.com/empty", { method: "DELETE" });
    expect([empty.status, empty.body]).toEqual([204, null]);
  });

  test("a Request object works as the input", async () => {
    const v = view();
    await v.fetch(new Request("https://api.example.com/x", { method: "PUT", body: "data", headers: { accept: "text/plain" } }));
    expect(v.fetches()[0]).toEqual({ requestId: "f1", url: "https://api.example.com/x", method: "PUT", headers: { accept: "text/plain", "content-type": "text/plain;charset=UTF-8" }, body: encode("data") });
  });

  test("plain http, and any other scheme, is a TypeError and nothing is sent", async () => {
    const v = view();
    const http = await rejection(v.fetch("http://api.example.com/rates"));
    expect(http instanceof TypeError).toBe(true);
    expect(http.message).toContain("plain http is blocked");
    expect((await rejection(v.fetch("ws://api.example.com/"))) instanceof TypeError).toBe(true);
    expect(v.fetches()).toEqual([]);
    expect(v.logged).toEqual([]);
  });

  test("the call waits for the user's answer (Kotlin's consent dialog) before it resolves", async () => {
    const consent = later();
    const v = view(consent.answer);
    let done = false;
    const pending = v.fetch("https://api.example.com/").then((r) => ((done = true), r));
    await settle();
    expect(done).toBe(false);
    consent.give(response("allowed"));
    expect(await (await pending).text()).toBe("allowed");
  });

  test("a network failure is fetch's TypeError, not a CapabilityError", async () => {
    const v = view(() => ({ ok: true, value: { networkError: "Unable to resolve host api.example.com" } }));
    const e = await rejection(v.fetch("https://api.example.com/"));
    expect(e instanceof TypeError).toBe(true);
    expect(e.message).toBe("Failed to fetch https://api.example.com/: Unable to resolve host api.example.com");
    expect(v.logged).toEqual([]);
  });
});

describe("fetch: CapabilityErrors", () => {
  test("undeclared network throws CapabilityError('undeclared') at once, telling the Agent to declare it, and logs it", async () => {
    const v = view(undefined, { declared: false });
    const e = await rejection(v.fetch("https://api.example.com/"));
    expect(e instanceof v.scope.__morph0_bridge.CapabilityError).toBe(true);
    expect([e.name, e.code, e.capability]).toEqual(["CapabilityError", "undeclared", "network"]);
    expect(e.message).toBe(`"network" is not declared: add "network" to this Mini App's capabilities in app.json, then call it again.`);
    expect(v.logged).toEqual([`CapabilityError (undeclared, network): ${e.message}`]);
  });

  for (const code of CAPABILITY_ERROR_CODES) {
    test(`Kotlin's ${code} is thrown as its CapabilityError and written to the console`, async () => {
      const message = `network said ${code}`;
      const v = view(() => ({ ok: false, error: { code, capability: "network", message } }));
      const e = await rejection(v.fetch("https://api.example.com/"));
      expect([e.name, e.code, e.capability, e.message]).toEqual(["CapabilityError", code, "network", message]);
      expect(e instanceof Error).toBe(true);
      expect(v.logged).toEqual([`CapabilityError (${code}, network): ${message}`]);
    });
  }

  test("a fetch revoked in flight rejects revoked; the Mini App's next fetch still runs its course", async () => {
    const inFlight = later();
    let first = true;
    const v = view(() => (first ? ((first = false), inFlight.answer()) : { ok: false, error: { code: "denied", capability: "network", message: "off" } }));
    const pending = rejection(v.fetch("https://api.example.com/slow"));
    await settle();
    inFlight.give({ ok: false, error: { code: "revoked", capability: "network", message: "turned off" } });
    expect((await pending).code).toBe("revoked");
    expect((await rejection(v.fetch("https://api.example.com/again"))).code).toBe("denied");
  });

  test("every Capability's call shares the same path (the framework sms, sensors and location reuse)", async () => {
    const v = view();
    const e = await rejection(v.scope.__morph0_bridge.call("sms.read", "morph0.sms.query", { limit: 1 }));
    expect([e.name, e.code, e.capability]).toEqual(["CapabilityError", "denied", "sms.read"]);
    expect(v.logged).toEqual(["CapabilityError (denied, sms.read): The user denied it."]);
  });
});

describe("fetch: abort", () => {
  test("aborting a fetch in flight rejects with the signal's reason and tells Kotlin; a late reply is ignored", async () => {
    const reply = later();
    const v = view(reply.answer);
    const controller = new AbortController();
    const pending = rejection(v.fetch("https://api.example.com/", { signal: controller.signal }));
    await settle();
    controller.abort();
    const e = await pending;
    expect(e.name).toBe("AbortError");
    await settle();
    expect(v.aborts()).toEqual([{ requestId: "f1" }]);
    reply.give(response("late"));
    await settle();
  });

  test("an already aborted signal rejects before anything is sent", async () => {
    const v = view();
    const e = await rejection(v.fetch("https://api.example.com/", { signal: AbortSignal.abort() }));
    expect(e.name).toBe("AbortError");
    expect(v.fetches()).toEqual([]);
  });
});

describe("bridgePrelude", () => {
  test("starts the Capabilities and fetch before localStorage, fetch's calls without a timeout", () => {
    const prelude = bridgePrelude();
    const lines = prelude.split("\n");
    expect(lines[0]).toBe('import { host as __morph0_host } from "nsh";');
    expect(prelude.indexOf("ERR_ACCESS_DENIED")).toBeLessThan(prelude.indexOf("morph0.network.fetch"));
    expect(prelude.indexOf("morph0.network.fetch")).toBeLessThan(prelude.indexOf("morph0.storage.load"));
    expect(prelude).toContain("(globalThis, (name, data) => __morph0_host.call(name, data, { timeout: 0 }), console);");
    expect(prelude).not.toContain("[native code]");
  });
});
