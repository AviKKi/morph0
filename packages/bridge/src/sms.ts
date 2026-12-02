// `sms` from the `morph0` module in a Mini App view (spec "Bridge", #35), over morph0.sms.query
// (packages/contracts/schemas/host-calls.json).
//
// `sms.query({ from?, since?, until?, contains?, limit = 100 })` answers `[{ id, from, date, body }]`, the
// inbox only, newest first. Kotlin asks the user at the first call (the call waits), then checks Android's
// READ_SMS: refused (Android 15+ restricted settings for a sideloaded Host), it's `os_denied` and the Host
// shows its onboarding. There is no sending and no listening for new messages.
//
// Like the Bridge's other parts, `startSms` runs inside the Mini App's VM as its own source text
// (`bridgePrelude`): only its parameter and the VM's globals. It needs `startCapabilities` first.

/** Puts `sms` on `scope`'s `morph0` module. */
export function startSms(scope: object): void {
  type Bridge = { call(capability: string, name: string, data: unknown): Promise<unknown>; module: Record<string, unknown> };
  const bridge = (scope as { __morph0_bridge: Bridge }).__morph0_bridge;

  const text = (key: string, value: unknown): string | undefined => {
    if (value == null) return undefined;
    if (typeof value !== "string") throw new TypeError(`sms.query: ${key} must be a string`);
    return value;
  };
  const date = (key: string, value: unknown): number | undefined => {
    if (value == null) return undefined;
    const ms = value instanceof Date ? value.getTime() : value;
    if (typeof ms !== "number") throw new TypeError(`sms.query: ${key} must be a Date or ms since epoch`);
    if (!Number.isFinite(ms)) throw new RangeError(`sms.query: ${key} is not a valid date`);
    return ms;
  };

  const sms = Object.freeze({
    async query(query?: { from?: string; since?: number | Date; until?: number | Date; contains?: string; limit?: number }): Promise<unknown> {
      const q = (query ?? {}) as Record<string, unknown>;
      const limit = q.limit == null ? 100 : q.limit;
      if (typeof limit !== "number") throw new TypeError("sms.query: limit must be a number");
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError(`sms.query: limit must be a whole number from 1 to 1000 (got ${limit})`);
      const data: Record<string, unknown> = {};
      const from = text("from", q.from);
      const since = date("since", q.since);
      const until = date("until", q.until);
      const contains = text("contains", q.contains);
      if (from !== undefined) data.from = from;
      if (since !== undefined) data.since = since;
      if (until !== undefined) data.until = until;
      if (contains !== undefined) data.contains = contains;
      data.limit = limit;
      return bridge.call("sms.read", "morph0.sms.query", data);
    },
  });

  Object.defineProperty(bridge.module, "sms", { value: sms, enumerable: true });
}
