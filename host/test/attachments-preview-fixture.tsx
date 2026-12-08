// Spec §8.2 `attachments-compose`: the composer with a ready PNG (1200×800), a CSV importing at 40%, a ready
// PDF (12 pages) and a failed file, under a sent message with three file chips. Loaded on a debug build
// with `morph0-debug://attachments-fixture` (MainActivity) for a screenshot.
import { mount, signal, View } from "nsh";
import type { AttachmentRef, PendingAttachment } from "@morph0/contracts";
import { Conversation } from "../ui/Chat";
import type { Chat, ChatRow, ReplyRow } from "../ui/chat-state";
import { DEFAULT_CHOICE } from "../ui/chat-state";

const sha = "f".repeat(64);
const sent: AttachmentRef[] = [
  { id: "att-s1-a", conversationId: "fixture-1", displayName: "receipt.png", mimeType: "image/png", sizeBytes: 482_000, sha256: sha, workspacePath: "/inputs/receipt.png", metadata: { width: 1080, height: 1920 }, state: "ready" },
  { id: "att-s2-b", conversationId: "fixture-1", displayName: "march.csv", mimeType: "text/csv", sizeBytes: 12_400, sha256: sha, workspacePath: "/inputs/march.csv", metadata: { columns: ["date", "amount"] }, state: "ready" },
  { id: "att-s3-c", conversationId: "fixture-1", displayName: "statement.pdf", mimeType: "application/pdf", sizeBytes: 1_900_000, sha256: sha, workspacePath: "/inputs/statement.pdf", metadata: { pageCount: 4 }, state: "ready" },
];
const pending: PendingAttachment[] = [
  { id: "att-p1-a", displayName: "photo.png", mimeType: "image/png", sizeBytes: 2_100_000, copiedBytes: 2_100_000, state: "ready", sha256: sha, metadata: { width: 1200, height: 800 } },
  { id: "att-p2-b", displayName: "transactions.csv", mimeType: "text/csv", sizeBytes: 5_000_000, copiedBytes: 2_000_000, state: "importing" },
  { id: "att-p3-c", displayName: "contract.pdf", mimeType: "application/pdf", sizeBytes: 840_000, copiedBytes: 840_000, state: "ready", sha256: sha, metadata: { pageCount: 12 } },
  { id: "att-p4-d", displayName: "fake.png", mimeType: "image/png", sizeBytes: 100, copiedBytes: 0, state: "failed", error: { code: "type_mismatch", message: "The file's contents don't match its type." } },
];
const reply: ReplyRow = {
  kind: "reply", id: "r", phase: signal("done"), thinking: signal(""), thinkingOpen: signal(false),
  text: signal("I can see the three files. Reading their contents comes next."), ending: signal(null), tools: signal([]), apps: signal([]), artifacts: signal([]),
};
const rows: ChatRow[] = [{ kind: "user", id: "u", text: "Here are my March statements.", at: 0, crash: null, attachments: sent }, reply];
const files = signal<readonly PendingAttachment[]>(pending);
const choice = signal(DEFAULT_CHOICE);
const chat: Chat = {
  id: () => "fixture-1", title: () => "March statements", rows: () => rows, busy: () => false,
  history: () => ({ app: null, running: false, failed: false, interrupted: false }), send: () => {}, sendable: () => false,
  attachment: () => null, attach: () => {}, files, addFiles: () => {}, removeFile: (id) => files.set(files().filter((f) => f.id !== id)),
  canAttach: () => true, pickFiles: async () => {}, retryFile: async () => {}, composerError: () => null,
  stop: () => {}, retry: () => {}, regenerate: () => {}, edit: () => false, choice, setChoice: (c) => choice.set(c), app: () => null,
  usage: () => null, contextWindow: () => null, nearlyFull: () => false, saved: async () => {}, retitle: () => {},
};
mount(() => (
  <View class="flex-1 bg-background pt-[env(safe-area-inset-top)]">
    <Conversation chat={chat} embedded onClose={() => {}} onHistory={() => {}} onSignInAgain={() => {}} />
  </View>
));
