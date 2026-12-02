// The Host UI with its real turn runner over the scripted Codex backend and a FakeProviderAuth, for
// Chat.test.tsx. The test sets the backend's replies in host.params, approves device codes with
// host.send("test.approve"), and reads what happened with host.send("test.stats") then app.storage().
// Conversations are the real store over files.* host.calls, so the test's files outlive a restart.
import { FakeAppStore, FakeProviderAuth, FakeRuntime, scriptedCodex } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";
import { createConversationStore } from "@morph0/conversations";
import { createHostFiles } from "@morph0/host-files";
import { createTurnRunner, userMessage } from "@morph0/turn-runner";
import { host, mount, Storage } from "nsh";
import { chatStats } from "../ui/Chat";
import { DEFAULT_CHOICE } from "../ui/chat-state";
import { HostUI } from "../ui/HostUI";

type Params = { replies?: ScriptedReply[]; signedIn?: boolean; stallTimeoutMs?: number; failNextRefresh?: "permanent" | "transient" };
const params = (host.params ?? {}) as Params;

const codex = scriptedCodex(params.replies ?? []);
const auth = new FakeProviderAuth();
// No Mini Apps: the launcher is empty, the chat is what's under test.
const apps = new FakeAppStore();
const files = createHostFiles((name, data) => host.call(name, data ?? null));
// No consent prompts either: the Bridge's calls answer as for a Mini App never asked.
const consent = { onRequest: () => () => {}, answer: async () => {}, grants: async () => ({}), set: async () => {}, forget: async () => {} };
const services = { apps, runtime: new FakeRuntime(apps), conversations: createConversationStore(files, { defaultChoice: DEFAULT_CHOICE }), consent };
const runner = createTurnRunner({ auth, fetch: codex.fetch, stallTimeoutMs: params.stallTimeoutMs ?? 400 });

host.on("test.approve", () => auth.approve());
host.on("test.stats", () => {
  const requests = codex.requests();
  const lastBody = requests.length > 0 ? JSON.stringify(requests[requests.length - 1].body) : "";
  Storage.setItem("stats", JSON.stringify({ ...chatStats, requests: requests.length, aborted: requests.filter((r) => r.aborted).length, lastBody }));
});

(async () => {
  if (params.signedIn !== false) await auth.signIn(() => auth.approve());
  if (params.failNextRefresh) auth.failNextRefresh(params.failNextRefresh);
  mount(() => <HostUI auth={auth} services={services} shell={{ ping: async () => "harness", openCustomTab: async () => {}, turnService: (running) => host.call("shell.turnService", { running }).then(() => {}) }} agent={{ runner, userMessage }} />);
})();
