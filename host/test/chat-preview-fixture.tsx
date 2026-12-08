// Debug-only screen fixture, built and injected independently of the production Host bundle.
import { host, mount, signal, Text, View } from "nsh";
import { createHostFiles } from "@morph0/host-files";
import { ChatCard } from "../ui/Chat";
import { DEFAULT_CHOICE } from "../ui/chat-state";
import type { Chat, ChatRow, ReplyRow, ToolRow } from "../ui/chat-state";
import type { AppSummary } from "@morph0/contracts";

const tools = ["Read `App.tsx`", "Updated `App.tsx`", "Built and ran: no errors"].map((text, i): ToolRow => ({
  id: `tool-${i}`, card: signal({ app: "budget", text, problem: false }), running: signal(false),
}));
const reply: ReplyRow = {
  kind: "reply", id: "r", phase: signal("done"), thinking: signal("Checked that the draft renders."),
  thinkingOpen: signal(false), text: signal("Your spending tracker is ready to preview."), ending: signal(null),
  tools: signal(tools), apps: signal(["budget"]), artifacts: signal([]),
};
const rows: ChatRow[] = [{ kind: "user", id: "u", text: "Build a spending tracker", at: 0, crash: null, attachments: [] }, reply];
const choice = signal(DEFAULT_CHOICE);
const chat: Chat = { id: () => "fixture", title: () => "Spending tracker", rows: () => rows, busy: () => false, history: () => ({ app: null, running: false, failed: false, interrupted: false }), send: () => {}, attachment: () => null, attach: () => {}, files: () => [], addFiles: () => {}, removeFile: () => {}, sendable: () => false, canAttach: () => false, pickFiles: async () => {}, retryFile: async () => {}, composerError: () => null, stop: () => {}, retry: () => {}, regenerate: () => {}, edit: () => false, choice, setChoice: (c) => choice.set(c), app: () => "budget", usage: () => ({ inputTokens: 1200, outputTokens: 300, totalTokens: 1500 }), contextWindow: () => 100000, nearlyFull: () => false, saved: async () => {}, retitle: () => {} };
const preview = signal<string | null>(null);
const files = createHostFiles((name, data) => host.call(name, data ?? null));
void host.call("runtime.runHidden", { app: "fixture", version: "draft", bundleDir: "fixture/build", dataDir: "fixture/data", capabilities: [], durationMs: 3000 }).then(async () => preview.set(await files.read("fixture/build/preview.txt")));
const app = { id: "budget", name: "Spending tracker", hasDraft: true, hasStable: false, icon: { emoji: "💰", color: "#ff8204" } } as AppSummary;
mount(() => <View class="flex-1 bg-background"><Text>Fixture</Text><ChatCard chat={chat} open={() => true} onClose={() => {}} onHistory={() => {}} onSignInAgain={() => {}} miniApps={{ get: async () => app, preview: async () => preview(), open: async () => {}, keep: async () => {}, discard: async () => {}, changed: () => preview() ? 1 : 0 }} /></View>);
