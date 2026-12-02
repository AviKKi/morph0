// The Bridge's runtime pieces the `morph0` module implementation shares with tests. The API Mini Apps
// see is bridge/morph0.d.ts; the wire is the `morph0.*` messages in schemas/host-calls.json.
import type { Capability } from "./apps";

export type CapabilityErrorCode = "undeclared" | "denied" | "revoked" | "os_denied";
export const CAPABILITY_ERROR_CODES: readonly CapabilityErrorCode[] = ["undeclared", "denied", "revoked", "os_denied"];

/** The error every Bridge failure throws in a Mini App (`import { CapabilityError } from "morph0"`). */
export class CapabilityError extends Error {
  readonly code: CapabilityErrorCode;
  readonly capability: Capability;
  constructor(code: CapabilityErrorCode, capability: Capability, message: string) {
    super(message);
    this.name = "CapabilityError";
    this.code = code;
    this.capability = capability;
  }
}

/** How Kotlin answers every `morph0.*` call: deliberately shaped JSON, never an exception's text. */
export type BridgeReply<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: CapabilityErrorCode; capability: Capability; message: string } };

/** Unwraps a Bridge reply: its value, or the CapabilityError it carries. */
export function unwrapBridgeReply<T>(reply: BridgeReply<T>): T {
  if (reply.ok) return reply.value;
  throw new CapabilityError(reply.error.code, reply.error.capability, reply.error.message);
}
