// The composer's attachment manager headless: a real Chat (createChat) under Conversation, with a picker
// that hands over two fixed files. Nothing is sent, so no model or store is behind it.
import { mount, View } from "nsh";
import { FakeConversationStore } from "@morph0/contracts/fakes";
import { userMessage } from "@morph0/turn-runner";
import type { TurnRunner } from "@morph0/contracts";
import { Conversation } from "../ui/Chat";
import { createChat, DEFAULT_CHOICE } from "../ui/chat-state";

const runner = { run: async () => {} } as unknown as TurnRunner;
const chat = createChat({ runner, userMessage, conversations: new FakeConversationStore(DEFAULT_CHOICE) });
const pick = async () => [
  { id: "a", name: "report.pdf", size: 2_400_000, mime: "application/pdf" },
  { id: "b", name: "data.csv", size: 812 },
];
mount(() => (
  <View class="flex-1 bg-background">
    <Conversation chat={chat} embedded pickFiles={pick} onClose={() => {}} onHistory={() => {}} onSignInAgain={() => {}} />
  </View>
));
