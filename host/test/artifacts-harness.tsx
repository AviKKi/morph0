// Artifact cards headless (C3): a finished reply with the files its Python run published (CSV, PNG, Markdown,
// HTML, a binary), one from before artifacts and one whose snapshot is gone, under Conversation with
// FakeArtifacts as Kotlin's artifact store. host.params: `hold` makes Save… wait in "the system UI" until
// host.send("test.release"); `exportResult`/`shareResult` script the answers. host.send("test.stats") writes
// every call the cards made to Storage "stats".
import { host, mount, signal, Storage, View } from "nsh";
import { FakeArtifacts } from "@morph0/contracts/fakes";
import type { ArtifactCardRef } from "@morph0/agent-tools";
import type { ExportResult, ShareResult } from "@morph0/contracts";
import { Conversation } from "../ui/Chat";
import type { ArtifactActions } from "../ui/Chat";
import type { Chat, ChatRow, ReplyRow } from "../ui/chat-state";
import { DEFAULT_CHOICE } from "../ui/chat-state";

const params = (host.params ?? {}) as { hold?: boolean; exportResult?: ExportResult; shareResult?: ShareResult };
const conversationId = "fixture-1";
const artifacts = new FakeArtifacts();
const files: [string, number, string][] = [
  ["art-h1-csv", 1229, "date,amount\n2026-03-01,12\n2026-03-02,7\n"],
  ["art-h2-png", 2048, ""],
  ["art-h3-md", 512, "# March\nTotal: 19\n"],
  ["art-h4-html", 300, "<script>alert(1)</script>\n<b>bold</b>"],
  ["art-h5-bin", 4, ""],
];
const names: Record<string, string> = { "art-h1-csv": "report.csv", "art-h2-png": "chart.png", "art-h3-md": "notes.md", "art-h4-html": "page.html", "art-h5-bin": "blob.bin" };
const cards: ArtifactCardRef[] = files.map(([id, size, contents]) => {
  const out = artifacts.record(conversationId, { path: `/outputs/${names[id]}`, sizeBytes: size, artifactId: id }, contents);
  return { id, name: out.name!, path: out.path, mimeType: out.mimeType!, sizeBytes: size };
});
cards.push({ id: null, name: "old.csv", path: "/outputs/old.csv", mimeType: null, sizeBytes: 40 });
cards.push({ id: "art-h6-gone", name: "gone.csv", path: "/outputs/gone.csv", mimeType: "text/csv", sizeBytes: 9 });

let release: () => void = () => {};
artifacts.onExport = () => (params.hold ? new Promise<void>((resolve) => (release = resolve)) : undefined);
host.on("test.release", () => release());
if (params.exportResult) artifacts.nextExport = params.exportResult;
if (params.shareResult) artifacts.nextShare = params.shareResult;

/** Every call the cards make, by name: only these three exist, so nothing can open a file. */
const calls: string[] = [];
const actions: ArtifactActions = {
  preview: (c, id) => (calls.push(`preview ${id}`), artifacts.preview(c, id)),
  export: async (c, id) => {
    calls.push(`export ${id}`);
    const result = await artifacts.export(c, id);
    if (params.exportResult) artifacts.nextExport = params.exportResult;
    return result;
  },
  share: (c, id) => (calls.push(`share ${id}`), artifacts.share(c, id)),
};
host.on("test.stats", () => Storage.setItem("stats", JSON.stringify({ calls })));

const reply: ReplyRow = {
  kind: "reply", id: "r", phase: signal("done"), thinking: signal(""), thinkingOpen: signal(false),
  text: signal("Here is the March report."), ending: signal(null), tools: signal([]), apps: signal([]), artifacts: signal(cards),
};
const rows: ChatRow[] = [{ kind: "user", id: "u", text: "Make a report", at: 0, crash: null, attachments: [] }, reply];
const choice = signal(DEFAULT_CHOICE);
const chat: Chat = {
  id: () => conversationId, title: () => "March report", rows: () => rows, busy: () => false,
  history: () => ({ app: null, running: false, failed: false, interrupted: false }), send: () => {}, sendable: () => false,
  attachment: () => null, attach: () => {}, files: () => [], addFiles: () => {}, removeFile: () => {},
  canAttach: () => false, pickFiles: async () => {}, retryFile: async () => {}, composerError: () => null,
  stop: () => {}, retry: () => {}, regenerate: () => {}, edit: () => false, choice, setChoice: (c) => choice.set(c), app: () => null,
  usage: () => null, contextWindow: () => null, nearlyFull: () => false, saved: async () => {}, retitle: () => {},
};
mount(() => (
  <View class="flex-1 bg-background pt-[env(safe-area-inset-top)]">
    <Conversation chat={chat} embedded onClose={() => {}} onHistory={() => {}} onSignInAgain={() => {}} artifacts={actions} />
  </View>
));
