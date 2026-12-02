// `sensors` and `location` from the `morph0` module in a Mini App view (spec "Bridge", #34), over the
// morph0.sensors.* and morph0.location.* host.calls (packages/contracts/schemas/host-calls.json).
//
// - `sensors.watch(sensor, { hz }, callback)` and `location.watch(callback)` return their unsubscribe at
//   once. The watch starts in Kotlin after the user's consent; readings and fixes then come as events
//   (`morph0.sensors.reading`, `morph0.location.fix`) while the Mini App is on screen: Kotlin pauses
//   every watch while it's hidden. A watch has no caller to throw to, so a refusal (undeclared, denied,
//   os_denied) and a watch Kotlin ends (`morph0.watch.ended`: revoked, location turned off) are
//   `CapabilityError`s written to the console.
// - `sensors.steps()` and `location.current({ precise })` are promises: their `CapabilityError` throws.
//
// Like the Bridge's other parts, `startDevices` runs inside the Mini App's VM as its own source text
// (`bridgePrelude`): only its parameters and the VM's globals. It needs `startCapabilities` first, and
// puts `sensors` and `location` on its `morph0` module.

import type { BridgeCall } from "./capabilities";

/** `host.on` as the Bridge listens: Kotlin's events to this view. */
export type BridgeOn = (name: string, listener: (data: any) => void) => unknown;

/** Starts `sensors` and `location` on `scope`'s `morph0` module. [call] answers unwatch (no consent wait). */
export function startDevices(scope: object, call: BridgeCall, on: BridgeOn): void {
  type Bridge = {
    call(capability: string, name: string, data: unknown): Promise<unknown>;
    report(code: string, capability: string, message: string): Error;
    CapabilityError: new (...args: any[]) => Error;
    module: Record<string, unknown>;
  };
  const bridge = (scope as { __morph0_bridge: Bridge }).__morph0_bridge;
  const SENSORS = ["accelerometer", "gyroscope", "light"];

  /** Live watches by id (`s…` sensors, `l…` location): the callback, and its Capability. */
  const watches = new Map<string, { capability: string; callback: (value: unknown) => void }>();
  let next = 0;

  /** Starts a watch in Kotlin; returns its unsubscribe (idempotent; after a refusal it does nothing). */
  const startWatch = (capability: string, prefix: string, name: string, data: Record<string, unknown>, callback: (value: unknown) => void) => {
    const watchId = `${prefix}${++next}`;
    watches.set(watchId, { capability, callback });
    bridge.call(capability, name, { watchId, ...data }).catch((e) => {
      watches.delete(watchId);
      // A CapabilityError is on the console already; anything else (Kotlin rejecting) goes there too.
      if (!(e instanceof bridge.CapabilityError)) {
        try {
          console.error(`${capability} watch failed: ${e instanceof Error ? e.message : String(e)}`);
        } catch {}
      }
    });
    return () => {
      if (!watches.delete(watchId)) return;
      call(capability === "sensors" ? "morph0.sensors.unwatch" : "morph0.location.unwatch", { watchId }).catch(() => {});
    };
  };

  const deliver = (watchId: string, value: unknown) => {
    const watch = watches.get(watchId);
    if (watch) watch.callback(value);
  };
  on("morph0.sensors.reading", (data: { watchId: string; reading: unknown }) => deliver(data.watchId, data.reading));
  on("morph0.location.fix", (data: { watchId: string; fix: unknown }) => deliver(data.watchId, data.fix));
  on("morph0.watch.ended", (data: { watchId: string; error: { code: string; capability: string; message: string } }) => {
    if (!watches.delete(data.watchId)) return;
    bridge.report(data.error.code, data.error.capability, data.error.message);
  });

  const sensors = Object.freeze({
    watch(sensor: string, options: { hz?: number } | undefined, callback: (reading: unknown) => void): () => void {
      // `sensors.watch("light", callback)`, with no options, works too.
      if (typeof options === "function" && callback === undefined) {
        callback = options as unknown as (reading: unknown) => void;
        options = undefined;
      }
      if (!SENSORS.includes(sensor)) throw new TypeError(`sensors.watch: unknown sensor ${JSON.stringify(sensor)} (use "accelerometer", "gyroscope" or "light")`);
      if (typeof callback !== "function") throw new TypeError("sensors.watch(sensor, { hz }, callback): callback must be a function");
      const hz = options == null ? undefined : options.hz;
      if (hz !== undefined && (typeof hz !== "number" || !(hz >= 0.1 && hz <= 200))) {
        throw new RangeError(`sensors.watch: hz must be a number from 0.1 to 200 (got ${String(hz)})`);
      }
      return startWatch("sensors", "s", "morph0.sensors.watch", hz === undefined ? { sensor } : { sensor, hz }, callback);
    },
    async steps(): Promise<number> {
      return (await bridge.call("sensors", "morph0.sensors.steps", null)) as number;
    },
  });

  const location = Object.freeze({
    async current(options?: { precise?: boolean }): Promise<unknown> {
      const precise = !(options != null && options.precise === false);
      return bridge.call("location", "morph0.location.current", { precise });
    },
    watch(callback: (fix: unknown) => void): () => void {
      if (typeof callback !== "function") throw new TypeError("location.watch(callback): callback must be a function");
      return startWatch("location", "l", "morph0.location.watch", {}, callback);
    },
  });

  Object.defineProperty(bridge.module, "sensors", { value: sensors, enumerable: true });
  Object.defineProperty(bridge.module, "location", { value: location, enumerable: true });
}
