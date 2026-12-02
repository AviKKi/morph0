// Every host.call message (schemas/host-calls.json): who sends it, who owns the Kotlin side, and the
// schema of its request and reply (calls) or data (events). Kotlin validates against the same file.
import schemas from "../schemas/host-calls.json";
import type { Json } from "./json";
import { validate } from "./schema";
import type { Schema } from "./schema";

export type HostMessagePart = "request" | "reply" | "data";

/** Which side's JS: the Host UI (`host`), a Mini App view (`miniapp`), or Kotlin (`kotlin`). */
export type HostMessageSide = "host" | "miniapp" | "kotlin";

export type HostMessage =
  | { kind: "call"; from: "host" | "miniapp"; owner: string; description: string; request: Schema; reply: Schema }
  | { kind: "event"; from: "kotlin"; to: "host" | "miniapp"; owner: string; description: string; data: Schema };

const messages = (schemas as unknown as { messages: Record<string, HostMessage> }).messages;

/** Every message name, sorted. */
export const HOST_MESSAGES: readonly string[] = Object.keys(messages).sort();

export function hostMessage(name: string): HostMessage & { to?: string } {
  const message = messages[name];
  if (!message) throw new Error(`unknown host.call message ${name}`);
  return message;
}

/** Every way `value` breaks the schema of `name`'s `part` (empty when it conforms). Throws for an unknown name or part. */
export function validateHostMessage(name: string, part: HostMessagePart, value: unknown): string[] {
  const message = hostMessage(name);
  const schema = (message as Record<string, unknown>)[part] as Schema | undefined;
  if (schema === undefined) throw new Error(`${name} is a${message.kind === "call" ? " call" : "n event"}: it has no ${part}`);
  return validate(schema, value, schemas as unknown as Schema);
}

/** Throws with every problem when `value` breaks the schema. */
export function assertHostMessage(name: string, part: HostMessagePart, value: unknown): void {
  const errors = validateHostMessage(name, part, value);
  if (errors.length > 0) throw new Error(`${name} ${part}: ${errors.join("; ")}`);
}

/**
 * `host.call` as the Host's TS components take it, so they can be tested without NSH's `host`:
 * production passes `(name, data) => host.call(name, data)`. Rejects with an Error when Kotlin rejects.
 */
export type HostCall = (name: string, data?: Json) => Promise<unknown>;

export type FakeHostHandler = (data: any) => unknown;

/** A `HostCall` played by handlers, validating both ways against the schemas. */
export type FakeHost = {
  call: HostCall;
  /** Every call so far, in order, with its data. */
  calls(): { name: string; data: Json | undefined }[];
};

/**
 * The Kotlin side, faked for TS component tests. Every request and every handler's reply is checked
 * against its schema, so neither the component nor the fake can drift from the contract. A handler
 * that throws rejects with only "<name> failed", as the android-shell router does; so does a call
 * nobody handles.
 */
export function createFakeHost(handlers: Record<string, FakeHostHandler>): FakeHost {
  const log: { name: string; data: Json | undefined }[] = [];
  return {
    async call(name, data) {
      const message = hostMessage(name);
      if (message.kind !== "call") throw new Error(`${name} is an event, not a call`);
      log.push({ name, data });
      const request = data === undefined ? null : data;
      assertHostMessage(name, "request", request);
      const handler = handlers[name];
      if (!handler) throw new Error(`${name} failed`);
      let reply: unknown;
      try {
        reply = await handler(request);
      } catch {
        throw new Error(`${name} failed`);
      }
      reply = reply === undefined ? null : reply;
      assertHostMessage(name, "reply", reply);
      return reply;
    },
    calls: () => log.map((c) => ({ ...c })),
  };
}
