// Deterministic launcher data for the debug-only injected screen.
import { mount, signal } from "nsh";
import { createNavStack, NavPage, NavStack } from "nsh/base";
import type { Services } from "../services";
import type { AppSummary } from "@morph0/contracts";
import { Home } from "../ui/Home";
import type { HomePage } from "../ui/Home";
import { Conversation } from "../ui/Chat";
import { DEFAULT_CHOICE } from "../ui/chat-state";
import type { Chat, ChatRow } from "../ui/chat-state";

const apps = [
  { id: "notes", name: "Little Notes", icon: { emoji: "📝", color: "#f5c86b" }, hasStable: true, hasDraft: false },
  { id: "garden", name: "Garden Log", icon: { emoji: "🌱", color: "#a8c9a0" }, hasStable: true, hasDraft: true },
  { id: "timer", name: "Focus Timer", icon: { emoji: "⏱️", color: "#dcd5e9" }, hasStable: true, hasDraft: false },
  { id: "pantry", name: "Pantry", icon: { emoji: "🍋", color: "#f4e4ad" }, hasStable: true, hasDraft: false },
  { id: "trips", name: "Trip List", icon: { emoji: "🗺️", color: "#c7d9dc" }, hasStable: true, hasDraft: false },
  { id: "budget", name: "Pocket Budget", icon: { emoji: "💰", color: "#f2a783" }, hasStable: false, hasDraft: true },
] as AppSummary[];
const changed = signal(0);
const services = { apps: { list: async () => apps }, runtime: { open: async () => {} }, appsChanged: changed } as unknown as Services;
const page = signal<HomePage>("apps");
const choice = signal(DEFAULT_CHOICE);
const rows = signal<ChatRow[]>([{ kind: "user", id: "u", text: "Make a focus timer.", at: 0, crash: null, attachments: [] }]);
const chat: Chat = {
  id: () => "fixture", title: () => rows().length ? "Focus timer" : "New conversation", rows,
  busy: () => false, history: () => ({ app: null, running: false, failed: false, interrupted: false }), send: () => {}, attachment: () => null, attach: () => {}, files: () => [], addFiles: () => {}, removeFile: () => {}, sendable: () => false, canAttach: () => false, pickFiles: async () => {}, retryFile: async () => {}, composerError: () => null, stop: () => {}, retry: () => {},
  regenerate: () => {}, edit: () => false, choice, setChoice: (value) => choice.set(value), app: () => null,
  usage: () => null, contextWindow: () => null, nearlyFull: () => false, saved: async () => {}, retitle: () => {},
};
const newChat = () => { rows.set([]); page.set("chats"); };
const nav = createNavStack(["home"]);
mount(() => (
  <NavStack state={nav} class="flex-1">
    {() => (
      <NavPage headerVisible={false} popOnBack={page() === "apps"} onBackPress={() => page.set("apps")} class="flex-1">
        <Home
          services={services}
          page={page()}
          onSelect={(next) => page.set(next)}
          onSettings={() => {}}
          onCreate={newChat}
          chat={<Conversation chat={chat} embedded onClose={() => page.set("apps")} onHistory={() => {}} onSignInAgain={() => {}} onNewConversation={newChat} />}
        />
      </NavPage>
    )}
  </NavStack>
));
