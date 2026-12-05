// The composer's attachments headless: a real Chat (createChat) under Conversation, with FakeAttachments as
// Kotlin's attachment store, a fake ConversationStore and a runner that answers every turn at once.
// Each pick hands over the next scripted files: report.pdf (importing, 40% once picked), data.csv (ready),
// fake.png (failed: type mismatch). The test ends imports with host.send("test.finish"); with
// host.params.attachments false the chat has no attachment store.
import { host, mount, View } from "nsh";
import { FakeAttachments, FakeConversationStore } from "@morph0/contracts/fakes";
import { userMessage } from "@morph0/turn-runner";
import type { PendingAttachment, TurnOutcome, TurnRunner } from "@morph0/contracts";
import { Conversation } from "../ui/Chat";
import { createChat, DEFAULT_CHOICE } from "../ui/chat-state";

const params = (host.params ?? {}) as { attachments?: boolean };

const runner: TurnRunner = {
  async run(_request, onEvent) {
    onEvent({ type: "turn_start" });
    onEvent({ type: "text_delta", delta: "Got them." });
    const outcome: TurnOutcome = { status: "completed", messages: [{ role: "assistant", content: [{ type: "text", text: "Got them." }], stopReason: "stop" }], error: null, usage: null };
    onEvent({ type: "turn_end", outcome });
    return outcome;
  },
};

const attachments = new FakeAttachments();
const picked: PendingAttachment[] = [
  { id: "att-a-1", displayName: "report.pdf", mimeType: "application/pdf", sizeBytes: 2_400_000, copiedBytes: 0, state: "importing" },
  { id: "att-b-1", displayName: "data.csv", mimeType: "text/csv", sizeBytes: 812, copiedBytes: 812, state: "ready", sha256: "b".repeat(64), metadata: { columns: ["date", "amount"] } },
  { id: "att-c-1", displayName: "fake.png", mimeType: "image/png", sizeBytes: 100, copiedBytes: 0, state: "failed", error: { code: "type_mismatch", message: "The file's contents don't match its type." } },
];
for (let i = 0; i < 5; i++) attachments.nextPick.push(picked.map((f) => ({ ...f })));
const pick = attachments.pick.bind(attachments);
attachments.pick = async (options) => {
  const files = await pick(options);
  setTimeout(() => attachments.emit({ ...picked[0], copiedBytes: 960_000 }), 0);
  return files;
};
host.on("test.finish", () => attachments.ready("att-a-1", { metadata: { pageCount: 12 } }));

const chat = createChat({ runner, userMessage, conversations: new FakeConversationStore(DEFAULT_CHOICE), ...(params.attachments === false ? {} : { attachments }) });
mount(() => (
  <View class="flex-1 bg-background">
    <Conversation chat={chat} embedded onClose={() => {}} onHistory={() => {}} onSignInAgain={() => {}} />
  </View>
));
