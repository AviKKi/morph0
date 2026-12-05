// Injected screen for checking the real drawer layout on Android.
import { colorScheme, mount, signal, Text, View } from "nsh";
import { createNavStack, NavPage, NavStack } from "nsh/base";
import type { AppSummary, ConversationMeta } from "@morph0/contracts";
import { ConversationDrawer } from "../ui/Conversations";
import { DEFAULT_CHOICE } from "../ui/chat-state";
import { PrimaryButton, SafeArea } from "../ui/parts";

const open = signal(true);
const current = signal<string | null>("theme");
const destination = signal("Focus timer");
const apps = [
  { id: "timer", name: "Focus Timer", icon: { emoji: "⏱️", color: "#dcd5e9" }, hasStable: true, hasDraft: true },
  { id: "garden", name: "Garden Log", icon: { emoji: "🌱", color: "#a8c9a0" }, hasStable: true, hasDraft: false },
  { id: "budget", name: "Pocket Budget", icon: { emoji: "💰", color: "#f2a783" }, hasStable: false, hasDraft: true },
] as AppSummary[];
const now = new Date();
const yesterday = new Date(now);
yesterday.setDate(yesterday.getDate() - 1);
function conversation(id: string, title: string, updatedAt: number, historyApp: string | null = null, failed = false): ConversationMeta {
  return { id, title, createdAt: updatedAt, updatedAt, app: null, choice: DEFAULT_CHOICE, turnInFlight: false, history: { app: historyApp, failed } };
}
const saved = signal([
  conversation("theme", "Give Focus Timer a paper theme", now.getTime(), "timer"),
  conversation("plants", "Track watering reminders", now.getTime() - 1, "garden"),
  conversation("undo", "Fix the undo button", now.getTime() - 2, "budget", true),
  conversation("initial", "Build a focus timer", yesterday.getTime(), "timer"),
  conversation("question", "Can Mini Apps share data?", yesterday.getTime() - 1),
]);
const nav = createNavStack(["history"]);
mount(() => (
  <NavStack state={nav} class="flex-1">
    {() => (
      <NavPage headerVisible={false} statusBar={{ foreground: colorScheme() === "dark" ? "light" : "dark" }} class="flex-1">
        <SafeArea>
          <View class="gap-4 px-4 pt-5">
            <Text class="font-display text-title text-foreground">{destination()}</Text>
            <PrimaryButton label="Show conversation history" onPress={() => open.set(true)} />
          </View>
          <ConversationDrawer
            conversations={{
              list: async () => saved(),
              rename: async (id, title) => saved.update((items) => items.map((value) => value.id === id ? { ...value, title } : value)),
              delete: async (id) => saved.update((items) => items.filter((value) => value.id !== id)),
            }}
            listApps={async () => apps}
            appsChanged={() => 0}
            history={(id) => id === "plants" ? { app: "garden", running: true, failed: false, interrupted: false } : undefined}
            current={current}
            open={open}
            onClose={() => open.set(false)}
            onOpen={(id) => { current.set(id); destination.set(saved().find((item) => item.id === id)?.title ?? "Chats"); open.set(false); }}
            onNew={() => { current.set(null); destination.set("New conversation"); open.set(false); }}
            onSettings={() => { destination.set("Settings"); open.set(false); }}
            onRenamed={() => {}}
            onDelete={() => {}}
          />
        </SafeArea>
      </NavPage>
    )}
  </NavStack>
));
