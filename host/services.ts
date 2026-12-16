// The Host's components, wired over NSH's host channel to Kotlin (android-shell's files.*, the runtime's
// compiler.* and runtime.*; Mini App views reach the Bridge's morph0.* themselves). Made once, when the
// Host starts.
import { appInfo, host, signal } from "nsh";
import { appPaths, createAppStore } from "@morph0/app-store";
import { bridgePrelude } from "@morph0/bridge";
import { createBuilder } from "@morph0/builder";
import type { AppData, AppStore, Artifacts, Attachments, Builder, Capability, ConversationStore, Execution, HostCall, Runtime } from "@morph0/contracts";
import { createConversationStore } from "@morph0/conversations";
import { createHostFiles } from "@morph0/host-files";
import { createRuntime } from "@morph0/runtime";
import { createAppData } from "./app-data";
import { createArtifacts } from "./artifacts";
import { createAttachments } from "./attachments";
import { createExecution } from "./execution";
import { createMiniAppView } from "./mini-app-view";
import type { MiniAppView } from "./mini-app-view";
import { DEFAULT_CHOICE } from "./ui/chat-state";

export type Services = {
  apps: AppStore;
  preview?: (app: string, version: "draft" | "stable") => Promise<string | null>;
  runtime: Runtime;
  conversations: ConversationStore;
  /** The Builder the runtime uses; the Agent's write_file/edit_file compile with it too (#30). */
  builder: Builder;
  /** Changes after every change to a Mini App (the Agent's or the user's): the launcher reads it. */
  appsChanged: () => number;
  consent: Consent;
  /** The shown Mini App, its "Edit with chat", and the user's Keep / Discard / reset Draft data / Try Draft (#31). */
  view: MiniAppView;
  /** The composer's attached files (C1), kept by Kotlin. Without it, the composer takes none. */
  attachments?: Attachments;
  /** execute_python's sandbox (A2), in Kotlin. Without it, the tool says Python is unavailable. */
  execution?: Execution;
  /** Snapshots of what execute_python published (C3), in Kotlin: the chat's artifact cards and list_artifacts. */
  artifacts?: Artifacts;
  /** Bumps `appsChanged` for a change made outside the AppStore (execute_python's Draft commit, in Kotlin). */
  touchApps?: () => void;
  /** Mini Apps' own files and databases (#60), in Kotlin: app_files and app_sql. */
  appData?: AppData;
};

/**
 * The AppStore, telling `changed` after each call that changes a Mini App, whoever made it (the Agent's
 * tools, Keep, the launcher), so the launcher and the chat's Mini App cards show it.
 */
export function watchApps(store: AppStore): { apps: AppStore; changed: () => number; touch: () => void } {
  const version = signal(0);
  const bump = <A extends unknown[], R>(f: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    try {
      return await f(...args);
    } finally {
      version.update((v) => v + 1);
    }
  };
  const apps: AppStore = {
    list: () => store.list(),
    get: (id) => store.get(id),
    create: bump((app) => store.create(app)),
    updateInfo: bump((id, patch) => store.updateInfo(id, patch)),
    listFiles: (id, version) => store.listFiles(id, version),
    readFile: (id, version, path) => store.readFile(id, version, path),
    writeFile: bump((id, path, content) => store.writeFile(id, path, content)),
    deleteFile: bump((id, path) => store.deleteFile(id, path)),
    keep: bump((id) => store.keep(id)),
    discard: bump((id) => store.discard(id)),
    resetDraftData: bump((id) => store.resetDraftData(id)),
    deleteApp: bump((id) => store.deleteApp(id)),
    readData: (id, version, key) => store.readData(id, version, key),
    readLogs: (id, version, lines) => store.readLogs(id, version, lines),
    appendLogs: (id, version, lines) => store.appendLogs(id, version, lines),
    lockForEdit: (id, owner) => store.lockForEdit(id, owner),
  };
  return { apps, changed: version, touch: () => version.update((v) => v + 1) };
}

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
  /** Android refused a granted Capability (`bridge.osDenied`): for sms.read, the Host's onboarding (#35). Returns the unsubscribe. */
  onOsDenied(listener: (denied: { app: string; capability: PromptingCapability }) => void): () => void;
};

/** [Consent] over the Bridge's host.calls and Kotlin's events. */
export function createConsent(call: HostCall, on: (event: string, listener: (data: unknown) => void) => () => void): Consent {
  return {
    onRequest: (listener) => on("bridge.consent.request", (data) => listener(data as ConsentRequest)),
    answer: async (requestId, answer) => void (await call("bridge.consent.answer", { requestId, answer })),
    grants: async (app) => ((await call("bridge.grants.get", { app })) as { grants: Partial<Record<PromptingCapability, GrantState>> }).grants,
    set: async (app, capability, state) => void (await call("bridge.grants.set", { app, capability, state })),
    forget: async (app) => void (await call("bridge.forget", { app })),
    onOsDenied: (listener) => on("bridge.osDenied", (data) => listener(data as { app: string; capability: PromptingCapability })),
  };
}

export function createServices(): Services {
  const call: HostCall = (name, data) => host.call(name, data ?? null);
  const files = createHostFiles(call);
  const { apps, changed, touch } = watchApps(createAppStore(files));
  const builder = createBuilder(call);
  const info = appInfo();
  const runtimeCore = createRuntime({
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
  // The composer's attachments (C1), kept by Kotlin outside the Host's files.
  // A pick waits for the user to close the system picker: no host.call timeout.
  const attachments = createAttachments(
    call,
    (event, listener) => host.on(event, listener),
    (name, data) => host.call(name, data ?? null, { timeout: 0 }),
    (name, data) => host.call(name, data ?? null, { timeout: 60_000 }),
  );
  // execute_python (A2): a run answers when it ends, up to 120 s: no host.call timeout.
  const execution = createExecution(call, (name, data) => host.call(name, data ?? null, { timeout: 0 }));
  // Artifacts (C3): Save… and Share wait for the user in the system's UI (no timeout); previews render like attachments'.
  const artifacts = createArtifacts(call, (name, data) => host.call(name, data ?? null, { timeout: 0 }), (name, data) => host.call(name, data ?? null, { timeout: 60_000 }));
  // app_files and app_sql (#60): queued behind the Mini Apps' own storage calls, so no host.call timeout.
  const appData = createAppData((name, data) => host.call(name, data ?? null, { timeout: 0 }));
  // Conversations (#24): a JSONL log each, plus an index, beside the Mini Apps. Deleting one deletes its
  // attachments and its Python working files, outputs and artifacts.
  const conversations = createConversationStore(files, {
    defaultChoice: DEFAULT_CHOICE,
    onDelete: async (id) => void (await Promise.all([attachments.deleteConversation(id), execution.deleteConversation(id)])),
  });
  // Capability consent (#33): the dialog and the settings toggles.
  const consent = createConsent(call, (event, listener) => host.on(event, listener));
  // Every open goes through the view (#31), so the Draft strip knows what is shown.
  const view = createMiniAppView({ apps, runtime: runtimeCore, on: (event, listener) => host.on(event, listener), forget: (app) => consent.forget(app) });
  return { apps, preview: (app, version) => files.read(`${appPaths(app).bundle(version)}/preview.txt`), runtime: view.runtime, conversations, consent, builder, appsChanged: changed, view, attachments, execution, artifacts, touchApps: touch, appData };
}

/**
 * At startup: the files of Conversations deleted while their own delete didn't finish go (attachments, and
 * the working files, outputs and artifacts), with anything still staged. Never throws.
 */
export async function pruneDeleted(services: Pick<Services, "conversations" | "attachments" | "artifacts">): Promise<void> {
  let ids: string[];
  try {
    ids = (await services.conversations.list()).map((c) => c.id);
  } catch (error) {
    console.warn(`Couldn't list Conversations to prune: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const prunes: [string, (() => Promise<number>) | undefined][] = [
    ["attachments", services.attachments && (() => services.attachments!.prune(ids))],
    ["artifacts", services.artifacts && (() => services.artifacts!.prune(ids))],
  ];
  for (const [what, prune] of prunes) {
    try {
      await prune?.();
    } catch (error) {
      console.warn(`Couldn't prune ${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
