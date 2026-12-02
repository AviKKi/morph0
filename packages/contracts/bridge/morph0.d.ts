// The Bridge: everything Mini App code can reach beyond NSH itself (#8, spec "Bridge").
//
// Renderer-agnostic: NSH implements it over `host.call` (the `morph0.*` messages in
// schemas/host-calls.json); a future HTML/JS Renderer implements the same messages over `postMessage`.
// The Agent reads this file in its instructions.
//
// Capabilities a Mini App declares in app.json: "storage" (always granted), "network", "sms.read",
// "sensors", "location". The user grants each at its first use (Allow / Not now / Deny) and can revoke
// it in settings at any time. Every Bridge failure is a CapabilityError, also written to the console.

/** `localStorage`, as on the web: synchronous strings, scoped to this Mini App (a Draft gets its Draft data). */
interface Storage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  /** Throws `QuotaExceededError` past 5 MB of keys and values for this Mini App. */
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
}
declare var localStorage: Storage;

/** What `localStorage.setItem` throws past the 5 MB quota. `name` is "QuotaExceededError", as on the web. */
declare class QuotaExceededError extends Error {
  readonly name: "QuotaExceededError";
}

// `fetch` is the web standard (the Bridge's, over morph0.network.fetch; the whole response is read
// before it resolves, so there is no streaming). With "network" granted, any `https://` URL works; plain
// `http://` is blocked (a TypeError). Requests never carry the Host's credentials: no shared cookies, no
// added headers. Without "network" declared, or once the user says no, fetch throws a CapabilityError.

declare module "morph0" {
  export type CapabilityName = "storage" | "network" | "sms.read" | "sensors" | "location";

  /**
   * - `undeclared`: the Capability isn't in app.json. Thrown at once with no prompt: declare it.
   * - `denied`: the user chose Deny, or Not now for this run.
   * - `revoked`: turned off in settings while running. In-flight calls and watches end with it; the
   *   Mini App keeps running.
   * - `os_denied`: Android refused (including Android 15+ restricted settings for SMS).
   */
  export type CapabilityErrorCode = "undeclared" | "denied" | "revoked" | "os_denied";

  export class CapabilityError extends Error {
    readonly name: "CapabilityError";
    readonly code: CapabilityErrorCode;
    readonly capability: CapabilityName;
  }

  /** `sms.query` filters. Dates are ms since epoch or `Date`s. */
  export interface SmsQuery {
    /** Sender address or name, exact match. */
    from?: string;
    since?: number | Date;
    until?: number | Date;
    /** Case-insensitive substring of the body. */
    contains?: string;
    /** Default 100. */
    limit?: number;
  }

  export interface SmsMessage {
    id: string;
    from: string;
    /** ms since epoch */
    date: number;
    body: string;
  }

  /** Needs "sms.read". Inbox only, newest first. No sending, no listening for new messages. */
  export const sms: {
    query(query?: SmsQuery): Promise<SmsMessage[]>;
  };

  export type MotionSensor = "accelerometer" | "gyroscope";
  export type Sensor = MotionSensor | "light";

  /** Accelerometer in m/s², gyroscope in rad/s. `timestamp` is ms since epoch. */
  export interface MotionReading {
    x: number;
    y: number;
    z: number;
    timestamp: number;
  }
  export interface LightReading {
    lux: number;
    timestamp: number;
  }

  /**
   * Needs "sensors". Watches run only while the Mini App is on screen: they pause when it's hidden and
   * resume when it's back. Each `watch` returns its unsubscribe.
   */
  export const sensors: {
    watch(sensor: MotionSensor, options: { hz?: number }, callback: (reading: MotionReading) => void): () => void;
    watch(sensor: "light", options: { hz?: number }, callback: (reading: LightReading) => void): () => void;
    /** Steps counted since the device booted. Android asks for Physical activity after the user's Allow. */
    steps(): Promise<number>;
  };

  export interface LocationFix {
    latitude: number;
    longitude: number;
    /** Metres. */
    accuracy: number;
    altitude: number | null;
    /** ms since epoch */
    timestamp: number;
    /** False when the user granted only approximate location. */
    precise: boolean;
  }

  /** Needs "location". Foreground only; `watch` pauses while the Mini App is hidden. */
  export const location: {
    /** Asks for a precise fix by default; resolves an approximate one when that's all that's granted. */
    current(options?: { precise?: boolean }): Promise<LocationFix>;
    watch(callback: (fix: LocationFix) => void): () => void;
  };
}
