// The Host's components, wired over NSH's host channel to Kotlin (android-shell's files.*, the runtime's
// compiler.* and runtime.*; Mini App views reach the Bridge's morph0.* themselves). Made once, when the
// Host starts.
import { appInfo, host } from "nsh";
import { appPaths, createAppStore } from "@morph0/app-store";
import { bridgePrelude } from "@morph0/bridge";
import { createBuilder } from "@morph0/builder";
import type { AppStore, Capability, ConversationStore, HostCall, Runtime } from "@morph0/contracts";
import { createConversationStore } from "@morph0/conversations";
import { createHostFiles } from "@morph0/host-files";
import { createRuntime } from "@morph0/runtime";
import { DEFAULT_CHOICE } from "./ui/chat-state";

export type Services = { apps: AppStore; runtime: Runtime; conversations: ConversationStore; consent: Consent };

/** A Capability that asks before its first use (all but storage). */
export type PromptingCapability = Exclude<Capability, "storage">;
export const PROMPTING: readonly PromptingCapability[] = ["network", "sms.read", "sensors", "location"];
/** ask: the next call prompts (never asked, or Not now). */
export type GrantState = "ask" | "granted" | "denied";
export type ConsentAnswer = "allow" | "not_now" | "deny";
export type ConsentRequest = { requestId: string; app: string; capability: PromptingCapability };

/** Capability consent (#33), kept by the Bridge in Kotlin: the dialog's requests and answers, and the settings toggles. */
export type Consent = {
  /** A Mini App's first call of a Capability: the Host shows Allow / Not now / Deny. Returns the unsubscribe. */
  onRequest(listener: (request: ConsentRequest) => void): () => void;
  answer(requestId: string, answer: ConsentAnswer): Promise<void>;
  grants(app: string): Promise<Partial<Record<PromptingCapability, GrantState>>>;
  /** Takes effect at once: anything but granted ends the app's in-flight calls of it with revoked. */
  set(app: string, capability: PromptingCapability, state: GrantState): Promise<void>;
  /** Drops a deleted Mini App's consent. */
  forget(app: string): Promise<void>;
};

/** [Consent] over the Bridge's host.calls and Kotlin's events. */
export function createConsent(call: HostCall, on: (event: string, listener: (data: unknown) => void) => () => void): Consent {
  return {
    onRequest: (listener) => on("bridge.consent.request", (data) => listener(data as ConsentRequest)),
    answer: async (requestId, answer) => void (await call("bridge.consent.answer", { requestId, answer })),
    grants: async (app) => ((await call("bridge.grants.get", { app })) as { grants: Partial<Record<PromptingCapability, GrantState>> }).grants,
    set: async (app, capability, state) => void (await call("bridge.grants.set", { app, capability, state })),
    forget: async (app) => void (await call("bridge.forget", { app })),
  };
}

export function createServices(): Services {
  const call: HostCall = (name, data) => host.call(name, data ?? null);
  const files = createHostFiles(call);
  const apps = createAppStore(files);
  const builder = createBuilder(call);
  const info = appInfo();
  const runtime = createRuntime({
    call,
    on: (event, listener) => host.on(event, listener),
    apps,
    builder,
    files,
    layout: {
      bundleDir: (app, version) => appPaths(app).bundle(version),
      dataDir: (app, version) => appPaths(app).data(version),
      crashFile: (app, version) => appPaths(app).crash(version),
    },
    // A new Host (and so a new compiler) rebuilds every Mini App on its first open.
    buildTag: `host ${info.version ?? "?"} build ${info.build ?? "?"}`,
    // Before every Mini App's code: localStorage, loaded from the view's data (#28).
    prelude: bridgePrelude(),
  });
  // Conversations (#24): a JSONL log each, plus an index, beside the Mini Apps.
  const conversations = createConversationStore(files, { defaultChoice: DEFAULT_CHOICE });
  // Capability consent (#33): the dialog and the settings toggles.
  const consent = createConsent(call, (event, listener) => host.on(event, listener));
  return { apps, runtime, conversations, consent };
}
