// The Host's components, wired over NSH's host channel to Kotlin (android-shell's files.*, the runtime's
// compiler.* and runtime.*; Mini App views reach the Bridge's morph0.* themselves). Made once, when the
// Host starts.
import { appInfo, host } from "nsh";
import { appPaths, createAppStore } from "@morph0/app-store";
import { bridgePrelude } from "@morph0/bridge";
import { createBuilder } from "@morph0/builder";
import type { AppStore, ConversationStore, HostCall, Runtime } from "@morph0/contracts";
import { createConversationStore } from "@morph0/conversations";
import { createHostFiles } from "@morph0/host-files";
import { createRuntime } from "@morph0/runtime";
import { DEFAULT_CHOICE } from "./ui/chat-state";

export type Services = { apps: AppStore; runtime: Runtime; conversations: ConversationStore };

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
      // Beside the version's log (apps/<id>/logs/), so it goes with the Mini App.
      crashFile: (app, version) => appPaths(app).logs(version).replace(/\.log$/, ".crash.json"),
    },
    // A new Host (and so a new compiler) rebuilds every Mini App on its first open.
    buildTag: `host ${info.version ?? "?"} build ${info.build ?? "?"}`,
    // Before every Mini App's code: localStorage, loaded from the view's data (#28).
    prelude: bridgePrelude(),
  });
  // Conversations (#24): a JSONL log each, plus an index, beside the Mini Apps.
  const conversations = createConversationStore(files, { defaultChoice: DEFAULT_CHOICE });
  return { apps, runtime, conversations };
}
