// `sensors` and `location` from the `morph0` module inside a Mini App view (#34), over the
// morph0.sensors.* / morph0.location.* host.calls and Kotlin's events. Kotlin is played by a fake that
// validates every request and reply (and every event it sends) against schemas/host-calls.json; NSH
// refusing an ungranted call is played as NSH rejects it.
import { describe, expect, test } from "nsh/test";
import { assertHostMessage } from "@morph0/contracts";
import { createFakeHost } from "@morph0/contracts/fakes";
import { bridgePrelude, startCapabilities, startDevices } from "../index";
import type { BridgeCall, BridgeRuntime } from "../index";

type Reply = { ok: true; value: unknown } | { ok: false; error: { code: string; capability: string; message: string } };
type Morph0 = {
  CapabilityError: new (...args: any[]) => Error & { code: string; capability: string };
  sensors: {
    watch(sensor: string, options: { hz?: number } | undefined, callback: (reading: any) => void): () => void;
    steps(): Promise<number>;
  };
  location: { current(options?: { precise?: boolean }): Promise<any>; watch(callback: (fix: any) => void): () => void };
};

const ok = (value: unknown = null): Reply => ({ ok: true, value });
const refused = (code: string, capability: string, message = `refused ${code}`): Reply => ({ ok: false, error: { code, capability, message } });
const settle = () => new Promise((r) => setTimeout(r, 0));
const fix = { latitude: 52.52, longitude: 13.405, accuracy: 12, altitude: null, timestamp: 1_700_000_000_000, precise: false };

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

/**
 * A Mini App view with the Bridge started: Kotlin answering with [answers] (by call name), sending
 * events with `emit` (schema-checked), the console, and the `morph0` module the linker hands out.
 */
function view(answers: Record<string, (data: any) => Reply | null | Promise<Reply>> = {}, options: { declared?: string[] } = {}) {
  const declared = options.declared ?? ["sensors", "location"];
  const host = createFakeHost({
    "morph0.sensors.watch": answers["morph0.sensors.watch"] ?? (() => ok()),
    "morph0.sensors.unwatch": () => null,
    "morph0.sensors.steps": answers["morph0.sensors.steps"] ?? (() => ok(4321)),
    "morph0.location.current": answers["morph0.location.current"] ?? (() => ok(fix)),
    "morph0.location.watch": answers["morph0.location.watch"] ?? (() => ok()),
    "morph0.location.unwatch": () => null,
  });
  const call: BridgeCall = async (name, data) => {
    const capability = name.startsWith("morph0.sensors.") ? "sensors" : "location";
    if (!declared.includes(capability)) {
      throw Object.assign(new Error(`nsh/host: \`${name}\` is not granted: add it to capabilities.host in nsh.json`), { code: "ERR_ACCESS_DENIED" });
    }
    return host.call(name, data as any);
  };
  const listeners = new Map<string, ((data: unknown) => void)[]>();
  const emit = (name: string, data: unknown) => {
    assertHostMessage(name, "data", data);
    for (const listener of listeners.get(name) ?? []) listener(data);
  };
  const logged: string[] = [];
  const scope = {} as { __morph0_bridge: BridgeRuntime };
  startCapabilities(scope, call, { error: (...args: unknown[]) => void logged.push(args.join(" ")) });
  startDevices(scope, call, (name, listener) => {
    listeners.set(name, [...(listeners.get(name) ?? []), listener]);
  });
  const morph0 = scope.__morph0_bridge.module as unknown as Morph0;
  const sent = (name: string) => host.calls().filter((c) => c.name === name).map((c) => c.data);
  return { morph0, emit, logged, sent };
}

describe("sensors.watch", () => {
  test("returns an unsubscribe at once; readings of its watch reach the callback", async () => {
    const v = view();
    const readings: unknown[] = [];
    const stop = v.morph0.sensors.watch("accelerometer", { hz: 20 }, (r) => readings.push(r));
    expect(typeof stop).toBe("function");
    await settle();
    expect(v.sent("morph0.sensors.watch")).toEqual([{ watchId: "s1", sensor: "accelerometer", hz: 20 }]);
    v.emit("morph0.sensors.reading", { watchId: "s1", reading: { x: 0.1, y: 9.8, z: 0, timestamp: 5 } });
    v.emit("morph0.sensors.reading", { watchId: "other", reading: { lux: 3, timestamp: 6 } });
    expect(readings).toEqual([{ x: 0.1, y: 9.8, z: 0, timestamp: 5 }]);
  });

  test("unsubscribe ends the watch in Kotlin once, and later readings are dropped", async () => {
    const v = view();
    const readings: unknown[] = [];
    const stop = v.morph0.sensors.watch("light", {}, (r) => readings.push(r));
    stop();
    stop();
    await settle();
    expect(v.sent("morph0.sensors.watch")).toEqual([{ watchId: "s1", sensor: "light" }]);
    expect(v.sent("morph0.sensors.unwatch")).toEqual([{ watchId: "s1" }]);
    v.emit("morph0.sensors.reading", { watchId: "s1", reading: { lux: 3, timestamp: 6 } });
    expect(readings).toEqual([]);
  });

  test("with no options, the callback may come second", async () => {
    const v = view();
    const readings: unknown[] = [];
    v.morph0.sensors.watch("gyroscope", ((r: unknown) => readings.push(r)) as any, undefined as any);
    await settle();
    expect(v.sent("morph0.sensors.watch")).toEqual([{ watchId: "s1", sensor: "gyroscope" }]);
    v.emit("morph0.sensors.reading", { watchId: "s1", reading: { x: 0, y: 0, z: 1, timestamp: 1 } });
    expect(readings.length).toBe(1);
  });

  test("a wrong sensor, rate or callback throws at once and sends nothing", async () => {
    const v = view();
    expect(() => v.morph0.sensors.watch("barometer", {}, () => {})).toThrow(/unknown sensor/);
    expect(() => v.morph0.sensors.watch("light", { hz: 500 }, () => {})).toThrow(/0.1 to 200/);
    expect(() => v.morph0.sensors.watch("light", {}, "nope" as any)).toThrow(/callback/);
    await settle();
    expect(v.sent("morph0.sensors.watch")).toEqual([]);
  });

  test("an undeclared or denied watch is a CapabilityError on the console, and its unsubscribe does nothing", async () => {
    const undeclared = view({}, { declared: ["location"] });
    const stop = undeclared.morph0.sensors.watch("light", {}, () => {});
    await settle();
    expect(undeclared.logged.length).toBe(1);
    expect(undeclared.logged[0]).toContain("CapabilityError (undeclared, sensors)");
    stop();
    await settle();
    expect(undeclared.sent("morph0.sensors.unwatch")).toEqual([]);

    const denied = view({ "morph0.sensors.watch": () => refused("denied", "sensors") });
    denied.morph0.sensors.watch("light", {}, () => {});
    await settle();
    expect(denied.logged).toEqual(["CapabilityError (denied, sensors): refused denied"]);
  });

  test("a watch Kotlin ends (revoked) is a CapabilityError on the console, and hears nothing more", async () => {
    const v = view();
    const readings: unknown[] = [];
    v.morph0.sensors.watch("accelerometer", {}, (r) => readings.push(r));
    await settle();
    v.emit("morph0.watch.ended", { watchId: "s1", error: { code: "revoked", capability: "sensors", message: "turned off" } });
    v.emit("morph0.sensors.reading", { watchId: "s1", reading: { x: 0, y: 0, z: 0, timestamp: 1 } });
    expect(readings).toEqual([]);
    expect(v.logged).toEqual(["CapabilityError (revoked, sensors): turned off"]);
    // An ended watch's unsubscribe sends nothing.
  });
});

describe("sensors.steps", () => {
  test("resolves the count since boot", async () => {
    expect(await view().morph0.sensors.steps()).toBe(4321);
  });

  test("Android refusing Physical activity throws CapabilityError os_denied", async () => {
    const v = view({ "morph0.sensors.steps": () => refused("os_denied", "sensors", "Android refused") });
    const e = await rejection(v.morph0.sensors.steps());
    expect(e instanceof v.morph0.CapabilityError).toBe(true);
    expect([e.name, e.code, e.capability]).toEqual(["CapabilityError", "os_denied", "sensors"]);
    expect(v.logged).toEqual(["CapabilityError (os_denied, sensors): Android refused"]);
  });
});

describe("location", () => {
  test("current asks a precise fix by default, or an approximate one", async () => {
    const v = view();
    expect(await v.morph0.location.current()).toEqual(fix);
    await v.morph0.location.current({ precise: false });
    await v.morph0.location.current({ precise: true });
    expect(v.sent("morph0.location.current")).toEqual([{ precise: true }, { precise: false }, { precise: true }]);
  });

  test("location turned off throws its clear CapabilityError", async () => {
    const v = view({ "morph0.location.current": () => refused("os_denied", "location", "Location is turned off on this device.") });
    const e = await rejection(v.morph0.location.current());
    expect([e.code, e.message]).toEqual(["os_denied", "Location is turned off on this device."]);
  });

  test("watch delivers fixes until unsubscribed", async () => {
    const v = view();
    const fixes: unknown[] = [];
    const stop = v.morph0.location.watch((f) => fixes.push(f));
    await settle();
    expect(v.sent("morph0.location.watch")).toEqual([{ watchId: "l1" }]);
    v.emit("morph0.location.fix", { watchId: "l1", fix });
    stop();
    v.emit("morph0.location.fix", { watchId: "l1", fix });
    await settle();
    expect(fixes).toEqual([fix]);
    expect(v.sent("morph0.location.unwatch")).toEqual([{ watchId: "l1" }]);
  });

  test("sensor and location watches never share an id", async () => {
    const v = view();
    v.morph0.sensors.watch("light", {}, () => {});
    v.morph0.location.watch(() => {});
    await settle();
    expect([...v.sent("morph0.sensors.watch"), ...v.sent("morph0.location.watch")].map((d: any) => d.watchId)).toEqual(["s1", "l2"]);
  });

  test("an undeclared current throws CapabilityError undeclared", async () => {
    const v = view({}, { declared: ["sensors"] });
    const e = await rejection(v.morph0.location.current());
    expect([e.code, e.capability]).toEqual(["undeclared", "location"]);
  });
});

describe("the morph0 module", () => {
  test("holds CapabilityError, sensors and location", () => {
    const v = view();
    expect(Object.keys(v.morph0).sort()).toEqual(["CapabilityError", "location", "sensors"]);
    expect(Object.isFrozen(v.morph0.sensors) && Object.isFrozen(v.morph0.location)).toBe(true);
  });

  test("the prelude starts sensors and location after fetch and freezes the module before localStorage", () => {
    const prelude = bridgePrelude();
    expect(prelude.indexOf("morph0.network.fetch")).toBeLessThan(prelude.indexOf("morph0.sensors.watch"));
    expect(prelude).toContain("(name, listener) => __morph0_host.on(name, listener));");
    expect(prelude.indexOf("morph0.sensors.watch")).toBeLessThan(prelude.indexOf("Object.freeze(globalThis.__morph0_bridge.module);"));
    expect(prelude.indexOf("Object.freeze(globalThis.__morph0_bridge.module);")).toBeLessThan(prelude.indexOf("morph0.storage.load"));
  });
});
