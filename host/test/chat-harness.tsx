// The Host UI with its real turn runner over the scripted Codex backend and a FakeProviderAuth, for
// Chat.test.tsx. The test sets the backend's replies in host.params, approves device codes with
// host.send("test.approve"), and reads what happened with host.send("test.stats") then app.storage().
// Conversations are the real store over files.* host.calls, so the test's files outlive a restart.
import { FakeAppStore, FakeBuilder, FakeProviderAuth, FakeRuntime, scriptedCodex } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";
import { createConversationStore } from "@morph0/conversations";
import { createHostFiles } from "@morph0/host-files";
import { createTurnRunner, userMessage } from "@morph0/turn-runner";
import type { CrashReport } from "@morph0/contracts";
import { effect, host, mount, Storage } from "nsh";
import { agentTurn } from "../agent";
import { createMiniAppView } from "../mini-app-view";
import { watchApps } from "../services";
import { chatStats } from "../ui/Chat";
import { DEFAULT_CHOICE } from "../ui/chat-state";
import { HostUI } from "../ui/HostUI";

type Params = { replies?: ScriptedReply[]; signedIn?: boolean; stallTimeoutMs?: number; failNextRefresh?: "permanent" | "transient"; agentTools?: boolean };
const params = (host.params ?? {}) as Params;

const codex = scriptedCodex(params.replies ?? []);
const auth = new FakeProviderAuth();
// No Mini Apps to start with: the chat is what's under test. With `agentTools`, the Agent's tools (#30)
// act on these fakes; what opened is recorded for test.stats.
const store = new FakeAppStore();
const { apps, changed } = watchApps(store);
const builder = new FakeBuilder();
const runtime = new FakeRuntime(store, builder);
const opened: string[] = [];
const open = runtime.open.bind(runtime);
runtime.open = (app, version) => (opened.push(`${app}:${version}`), open(app, version));
const files = createHostFiles((name, data) => host.call(name, data ?? null));
// No consent prompts either: the Bridge's calls answer as for a Mini App never asked.
const consent = { onRequest: () => () => {}, answer: async () => {}, grants: async () => ({}), set: async () => {}, forget: async () => {}, onOsDenied: () => () => {} };
// The shown Mini App (#31): Kotlin's runtime.action events come as host.send("runtime.action", …).
const view = createMiniAppView({ apps, runtime, on: (event, listener) => host.on(event, listener), forget: consent.forget });
const services = { apps, runtime: view.runtime, builder, appsChanged: changed, conversations: createConversationStore(files, { defaultChoice: DEFAULT_CHOICE }), consent, view };
const runner = createTurnRunner({ auth, fetch: codex.fetch, stallTimeoutMs: params.stallTimeoutMs ?? 400 });

host.on("test.approve", () => auth.approve());
// test.crash plays a shown Mini App crashing with the given report (the crash screen listens, #29/#32).
const crashListeners = new Set<(report: CrashReport) => void>();
const onCrash = runtime.onCrash.bind(runtime);
runtime.onCrash = (listener) => {
  crashListeners.add(listener);
  const off = onCrash(listener);
  return () => (crashListeners.delete(listener), off());
};
host.on("test.crash", (report) => {
  for (const listener of [...crashListeners]) listener(report as CrashReport);
});
host.on("test.stats", () => {
  const requests = codex.requests();
  const lastBody = requests.length > 0 ? JSON.stringify(requests[requests.length - 1].body) : "";
  Storage.setItem("stats", JSON.stringify({ ...chatStats, requests: requests.length, aborted: requests.filter((r) => r.aborted).length, lastBody, opened, apps: summaries, shown: view.shown() }));
});
// A Mini App kept once, with files and real data, before the test edits it (#31).
host.on("test.seed", async (data) => {
  const seed = data as { name: string; files: Record<string, string>; data?: Record<string, string>; draft?: Record<string, string> };
  const { id } = await apps.create({ name: seed.name, description: "Seeded.", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage"] });
  for (const [path, content] of Object.entries(seed.files)) await apps.writeFile(id, path, content);
  await apps.keep(id);
  for (const [key, value] of Object.entries(seed.data ?? {})) await store.writeData(id, "stable", key, value);
  for (const [path, content] of Object.entries(seed.draft ?? {})) await apps.writeFile(id, path, content);
  Storage.setItem("seeded", id);
});
/** The Mini Apps as they are after each change, for test.stats. */
let summaries: { id: string; hasStable: boolean; hasDraft: boolean }[] = [];
effect(() => {
  changed();
  void store.list().then((list) => (summaries = list.map((a) => ({ id: a.id, hasStable: a.hasStable, hasDraft: a.hasDraft }))));
});

(async () => {
  if (params.signedIn !== false) await auth.signIn(() => auth.approve());
  if (params.failNextRefresh) auth.failNextRefresh(params.failNextRefresh);
  mount(() => <HostUI auth={auth} services={services} shell={{ ping: async () => "harness", openCustomTab: async () => {}, turnService: (running) => host.call("shell.turnService", { running }).then(() => {}) }} agent={{ runner, userMessage, tools: params.agentTools ? (id, app) => agentTurn(services, id, app) : undefined }} />);
})();
