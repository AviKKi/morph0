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
const services = { apps, runtime, builder, appsChanged: changed, conversations: createConversationStore(files, { defaultChoice: DEFAULT_CHOICE }), consent };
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
  Storage.setItem("stats", JSON.stringify({ ...chatStats, requests: requests.length, aborted: requests.filter((r) => r.aborted).length, lastBody, opened, apps: summaries }));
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
  mount(() => <HostUI auth={auth} services={services} shell={{ ping: async () => "harness", openCustomTab: async () => {}, turnService: (running) => host.call("shell.turnService", { running }).then(() => {}) }} agent={{ runner, userMessage, tools: params.agentTools ? (id) => agentTurn(services, id) : undefined }} />);
})();
