// `sms` from the `morph0` module inside a Mini App view (#35), over morph0.sms.query. Kotlin is played by
// a fake that validates every request and reply against schemas/host-calls.json; NSH refusing an
// ungranted call (the Mini App didn't declare "sms.read") is played as NSH rejects it.
import { describe, expect, test } from "nsh/test";
import { createFakeHost } from "@morph0/contracts/fakes";
import { bridgePrelude, startCapabilities, startSms } from "../index";
import type { BridgeCall, BridgeRuntime } from "../index";

type Scope = { __morph0_bridge: BridgeRuntime };
type SmsApi = { query(query?: Record<string, unknown>): Promise<{ id: string; from: string; date: number; body: string }[]> };
type Reply = { ok: true; value: unknown } | { ok: false; error: { code: string; capability: string; message: string } };

const INBOX = [
  { id: "14", from: "HDFCBK", date: 1_760_432_000_000, body: "Rs 1,200.00 debited at AMAZON" },
  { id: "11", from: "HDFCBK", date: 1_760_086_400_000, body: "Rs 250.00 debited at SWIGGY" },
];

/** A Mini App view with the Bridge started: Kotlin answers `morph0.sms.query` with [answer]. */
function view(answer: (request: Record<string, unknown>) => Reply | Promise<Reply> = () => ({ ok: true, value: INBOX }), options: { declared?: boolean } = {}) {
  const host = createFakeHost({ "morph0.sms.query": (request: Record<string, unknown>) => answer(request) });
  const call: BridgeCall = async (name, data) => {
    if (options.declared === false) {
      throw Object.assign(new Error(`nsh/host: \`${name}\` is not granted: add it to capabilities.host in nsh.json`), { code: "ERR_ACCESS_DENIED" });
    }
    return host.call(name, data as any);
  };
  const logged: string[] = [];
  const scope = {} as Scope;
  startCapabilities(scope, call, { error: (...args: unknown[]) => void logged.push(args.join(" ")) });
  startSms(scope);
  const sms = scope.__morph0_bridge.module.sms as SmsApi;
  const queries = () => host.calls().filter((c) => c.name === "morph0.sms.query").map((c) => c.data);
  return { scope, sms, logged, queries };
}

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("sms.query", () => {
  test("answers Kotlin's messages as they are: id, from, date, body, newest first", async () => {
    const v = view();
    expect(await v.sms.query()).toEqual(INBOX);
    expect(v.queries()).toEqual([{ limit: 100 }]);
  });

  test("passes the filters on; Dates become ms since epoch", async () => {
    const v = view();
    await v.sms.query({ from: "HDFCBK", since: new Date(1_760_000_000_000), until: 1_760_500_000_000, contains: "debited", limit: 5 });
    expect(v.queries()).toEqual([{ from: "HDFCBK", since: 1_760_000_000_000, until: 1_760_500_000_000, contains: "debited", limit: 5 }]);
  });

  test("leaves out filters that are undefined or null", async () => {
    const v = view();
    await v.sms.query({ from: undefined, since: null, contains: undefined });
    expect(v.queries()).toEqual([{ limit: 100 }]);
  });

  test("a bad filter is a TypeError or RangeError at once, nothing sent", async () => {
    const v = view();
    const cases: [Record<string, unknown>, string][] = [
      [{ limit: 0 }, "RangeError"],
      [{ limit: 1001 }, "RangeError"],
      [{ limit: 2.5 }, "RangeError"],
      [{ limit: "10" }, "TypeError"],
      [{ from: 5 }, "TypeError"],
      [{ contains: /x/ }, "TypeError"],
      [{ since: "yesterday" }, "TypeError"],
      [{ until: new Date(Number.NaN) }, "RangeError"],
      [{ since: Number.POSITIVE_INFINITY }, "RangeError"],
    ];
    for (const [query, name] of cases) {
      const e = await rejection(v.sms.query(query));
      expect([JSON.stringify(query), e.name]).toEqual([JSON.stringify(query), name]);
    }
    expect(v.queries()).toEqual([]);
  });

  test("undeclared sms.read throws CapabilityError('undeclared') at once, telling the Agent to declare it", async () => {
    const v = view(undefined, { declared: false });
    const e = await rejection(v.sms.query());
    expect([e.name, e.code, e.capability]).toEqual(["CapabilityError", "undeclared", "sms.read"]);
    expect(e.message).toContain('add "sms.read"');
    expect(e instanceof (v.scope.__morph0_bridge.module.CapabilityError as any)).toBe(true);
  });

  for (const code of ["denied", "revoked", "os_denied"]) {
    test(`Kotlin's ${code} is thrown as its CapabilityError and written to the console`, async () => {
      const message = `sms.read is ${code}.`;
      const v = view(() => ({ ok: false, error: { code, capability: "sms.read", message } }));
      const e = await rejection(v.sms.query({ limit: 3 }));
      expect([e.name, e.code, e.capability, e.message]).toEqual(["CapabilityError", code, "sms.read", message]);
      expect(v.logged).toEqual([`CapabilityError (${code}, sms.read): ${message}`]);
    });
  }

  test("sms is on the morph0 module, with no way to send or listen", () => {
    const v = view();
    expect(Object.keys(v.sms)).toEqual(["query"]);
    expect(Object.isFrozen(v.sms)).toBe(true);
  });
});

describe("bridgePrelude", () => {
  test("puts sms on the morph0 module before freezing it, and before the Mini App's code", () => {
    const prelude = bridgePrelude();
    expect(prelude).toContain("morph0.sms.query");
    expect(prelude.indexOf("morph0.sms.query")).toBeLessThan(prelude.indexOf("Object.freeze(globalThis.__morph0_bridge.module);"));
    expect(prelude.indexOf("Object.freeze(globalThis.__morph0_bridge.module);")).toBeLessThan(prelude.indexOf("morph0.storage.load"));
  });
});
