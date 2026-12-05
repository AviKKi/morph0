// The ConversationStore contract: persistence, titles, ordering, model choice and interrupted turns.
import { describe, expect, test } from "nsh/test";
import { MAX_TITLE_LENGTH, UNTITLED } from "../conversations";
import type { ConversationEntry, ConversationStore } from "../conversations";
import type { AttachmentRef } from "../attachments";
import type { ModelChoice } from "../turn";

export type ConversationStoreWorld = {
  /** A store over this world's storage; each call is a restart over the same storage. */
  open(): ConversationStore | Promise<ConversationStore>;
  /** What a Conversation gets before any choice was made. */
  defaultChoice: ModelChoice;
};

const user = (text: string): ConversationEntry => ({ type: "user", input: { text }, at: 1764633600000 });

/** An assistant message as Pi stores it, with the encrypted reasoning that must go back verbatim. */
const assistant: ConversationEntry = {
  type: "message",
  at: 1764633601000,
  message: {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Plan the chart.", thinkingSignature: '{"id":"rs_1","encrypted_content":"gAAAAB…==","summary":[]}' },
      { type: "text", text: "Here is your **budget tracker**." },
      { type: "toolCall", id: "call_1|fc_1", name: "write_file", arguments: { app: "budget-tracker", path: "App.tsx", content: "…" } },
    ],
    usage: { input: 50, output: 40, totalTokens: 90 },
    stopReason: "toolUse",
    timestamp: 1764633601000,
  },
};

/** A committed attachment as the log keeps it: a reference and metadata, never bytes. */
const REF: AttachmentRef = {
  id: "att-mabc12-x7k2p9",
  conversationId: "mabc10-abc123",
  displayName: "photo.png",
  mimeType: "image/png",
  sizeBytes: 1024,
  sha256: "a".repeat(64),
  workspacePath: "/inputs/photo.png",
  metadata: { width: 1200, height: 800 },
  state: "ready",
};

export function conversationStoreContract(name: string, makeWorld: () => ConversationStoreWorld | Promise<ConversationStoreWorld>) {
  async function setup() {
    const world = await makeWorld();
    return { world, store: await world.open() };
  }

  describe(`ConversationStore contract: ${name}`, () => {
    test("a new Conversation is untitled, unlinked, idle and uses the default choice", async () => {
      const { world, store } = await setup();
      expect(await store.list()).toEqual([]);
      const meta = await store.create();
      expect(meta).toMatchObject({ title: UNTITLED, app: null, choice: world.defaultChoice, turnInFlight: false });
      expect(meta.id.length > 0).toBe(true);
      expect(await store.list()).toEqual([meta]);
      expect(await store.read(meta.id)).toEqual([]);
      expect((await store.create({ app: "budget-tracker" })).app).toBe("budget-tracker");
    });

    test("entries come back exactly as appended, assistant items verbatim", async () => {
      const { store } = await setup();
      const { id } = await store.create();
      await store.append(id, [user("Build me a budget tracker")]);
      await store.append(id, [assistant, { type: "user", input: { text: "", crash: { app: "a", version: "stable", error: { message: "boom", stack: "App.tsx:3:5" }, console: [], at: 1 } }, at: 2 }]);
      expect(await store.read(id)).toEqual([
        user("Build me a budget tracker"),
        assistant,
        { type: "user", input: { text: "", crash: { app: "a", version: "stable", error: { message: "boom", stack: "App.tsx:3:5" }, console: [], at: 1 } }, at: 2 },
      ]);
    });

    test("the title comes from the first user message, on one line, cut to length", async () => {
      const { store } = await setup();
      const a = await store.create();
      await store.append(a.id, [user("  Build me\n  a budget   tracker  ")]);
      await store.append(a.id, [user("Now add a chart")]);
      expect((await store.get(a.id)).title).toBe("Build me a budget tracker");
      const b = await store.create();
      await store.append(b.id, [user("x".repeat(100))]);
      expect((await store.get(b.id)).title).toBe("x".repeat(MAX_TITLE_LENGTH - 1) + "…");
    });

    test("a message's attachment references come back verbatim; an attachment-only first message titles it by its first file", async () => {
      const { store } = await setup();
      const { id } = await store.create();
      const entry: ConversationEntry = { type: "user", input: { text: "", attachmentIds: [REF.id] }, attachments: [REF], at: 1764633600000 };
      await store.append(id, [entry]);
      expect(await store.read(id)).toEqual([entry]);
      expect((await store.get(id)).title).toBe("photo.png");
    });

    test("an entry logged before attachments reads back as it was: no attachments", async () => {
      const { store } = await setup();
      const { id } = await store.create();
      await store.append(id, [user("old")]);
      const [entry] = await store.read(id);
      expect(entry).toEqual(user("old"));
      expect(entry.type === "user" && (entry.input.attachmentIds ?? []).length === 0 && (entry.attachments ?? []).length === 0).toBe(true);
    });

    test("a rename sticks; later messages don't replace it", async () => {
      const { store } = await setup();
      const { id } = await store.create();
      await store.rename(id, "Budget");
      await store.append(id, [user("Build me a budget tracker")]);
      expect((await store.get(id)).title).toBe("Budget");
    });

    test("the most recently updated Conversation is listed first", async () => {
      const { store } = await setup();
      const a = await store.create();
      const b = await store.create();
      expect((await store.list()).map((c) => c.id)).toEqual([b.id, a.id]);
      await store.append(a.id, [user("hello")]);
      expect((await store.list()).map((c) => c.id)).toEqual([a.id, b.id]);
      const [first, second] = await store.list();
      expect(first.updatedAt > second.updatedAt).toBe(true);
    });

    test("truncate keeps the first entries (edit and resend, regenerate)", async () => {
      const { store } = await setup();
      const { id } = await store.create();
      await store.append(id, [user("one"), assistant, user("two"), assistant]);
      await store.truncate(id, 2);
      expect(await store.read(id)).toEqual([user("one"), assistant]);
      await store.append(id, [user("two, edited")]);
      expect(await store.read(id)).toEqual([user("one"), assistant, user("two, edited")]);
    });

    test("delete removes it", async () => {
      const { store } = await setup();
      const { id } = await store.create();
      await store.append(id, [user("bye")]);
      await store.delete(id);
      expect(await store.list()).toEqual([]);
      await expect(store.get(id)).rejects.toThrow();
      await expect(store.read(id)).rejects.toThrow();
    });

    test("model and effort are per Conversation; new ones inherit the last choice", async () => {
      const { world, store } = await setup();
      const a = await store.create();
      expect(await store.lastChoice()).toEqual(world.defaultChoice);
      const deep: ModelChoice = { model: world.defaultChoice.model, effort: "high" };
      await store.setChoice(a.id, deep);
      expect((await store.get(a.id)).choice).toEqual(deep);
      expect(await store.lastChoice()).toEqual(deep);
      expect((await store.create()).choice).toEqual(deep);
    });

    test("a turn in flight at a restart is still marked, so the chat can offer Continue?", async () => {
      const { world, store } = await setup();
      const a = await store.create();
      const b = await store.create();
      await store.setTurnInFlight(a.id, true);
      await store.setTurnInFlight(b.id, true);
      await store.setTurnInFlight(b.id, false, { app: "budget-tracker", failed: true });
      const restarted = await world.open();
      expect((await restarted.get(a.id)).turnInFlight).toBe(true);
      const completed = await restarted.get(b.id);
      expect(completed.turnInFlight).toBe(false);
      expect(completed.history).toEqual({ app: "budget-tracker", failed: true });
      expect(completed.app).toBe(null);
    });

    test("everything survives a restart", async () => {
      const { world, store } = await setup();
      const { id } = await store.create({ app: "budget-tracker" });
      await store.append(id, [user("Build me a budget tracker"), assistant]);
      await store.setChoice(id, { model: world.defaultChoice.model, effort: "low" });
      const restarted = await world.open();
      expect(await restarted.list()).toEqual(await store.list());
      expect(await restarted.read(id)).toEqual([user("Build me a budget tracker"), assistant]);
      expect((await restarted.lastChoice()).effort).toBe("low");
    });
  });
}
