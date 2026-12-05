// Conversations over the Host's file storage: the ConversationStore contract, plus the on-disk layout
// (one append-only JSONL log per Conversation and an index) and what a crash mid-write leaves behind.
import { describe, expect, test } from "nsh/test";
import { conversationStoreContract } from "@morph0/contracts/contract";
import { FakeHostFiles } from "@morph0/contracts/fakes";
import type { ConversationEntry, ModelChoice } from "@morph0/contracts";
import { CONVERSATION_INDEX, conversationLog, createConversationStore } from "../index";

const defaultChoice: ModelChoice = { model: "gpt-6.2-sol", effort: "medium" };

conversationStoreContract("createConversationStore over HostFiles", () => {
  const backing = FakeHostFiles.backing();
  return { open: () => createConversationStore(new FakeHostFiles(backing), { defaultChoice }), defaultChoice };
});

const user = (text: string, at = 1764633600000): ConversationEntry => ({ type: "user", input: { text }, at });
const reply = (text: string): ConversationEntry => ({
  type: "message",
  at: 1764633601000,
  message: {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "", thinkingSignature: '{"id":"rs_1","encrypted_content":"gAAAAB…==","summary":[]}' },
      { type: "text", text },
    ],
    stopReason: "stop",
  },
});

function lines(text: string | null) {
  return (text ?? "").split("\n").filter((l) => l !== "");
}

describe("on disk", () => {
  test("each Conversation is one JSONL log, one line per entry, appended to and never rewritten", async () => {
    const files = new FakeHostFiles();
    const store = createConversationStore(files, { defaultChoice });
    const { id } = await store.create();
    const log = conversationLog(id);
    expect(log).toBe(`conversations/${id}.jsonl`);
    await store.append(id, [user("Build me a budget tracker")]);
    const first = await files.read(log);
    await store.append(id, [reply("Done."), user("Add a chart")]);
    const after = (await files.read(log))!;
    expect(after.startsWith(first!)).toBe(true);
    expect(lines(after).map((l) => JSON.parse(l))).toEqual([user("Build me a budget tracker"), reply("Done."), user("Add a chart")]);
  });

  test("the index holds each Conversation's title, updated time and linked Mini App", async () => {
    const files = new FakeHostFiles();
    const store = createConversationStore(files, { defaultChoice });
    const a = await store.create({ app: "budget-tracker" });
    await store.append(a.id, [user("Make the totals bold")]);
    const b = await store.create();
    await store.rename(b.id, "Scratch");
    const index = JSON.parse((await files.read(CONVERSATION_INDEX))!) as { conversations: Record<string, unknown>[] };
    const byId = Object.fromEntries(index.conversations.map((c) => [c.id, c]));
    expect(byId[a.id]).toMatchObject({ title: "Make the totals bold", app: "budget-tracker", updatedAt: (await store.get(a.id)).updatedAt });
    expect(byId[b.id]).toMatchObject({ title: "Scratch", app: null });
    // b has no messages yet, so no log.
    expect(await files.list("conversations")).toEqual([`${a.id}.jsonl`, "index.json"].sort());
  });

  test("delete removes the log and the index entry", async () => {
    const files = new FakeHostFiles();
    const store = createConversationStore(files, { defaultChoice });
    const keep = await store.create();
    const gone = await store.create();
    await store.append(gone.id, [user("bye")]);
    await store.delete(gone.id);
    expect(await files.exists(conversationLog(gone.id))).toBe(false);
    expect((await createConversationStore(files, { defaultChoice }).list()).map((c) => c.id)).toEqual([keep.id]);
  });

  test("a torn last line (killed mid-append) is dropped, and the next append starts on a clean line", async () => {
    const files = new FakeHostFiles();
    const { id } = await createConversationStore(files, { defaultChoice }).create();
    const store = createConversationStore(files, { defaultChoice });
    await store.append(id, [user("one"), reply("first")]);
    const log = conversationLog(id);
    // Android killed the Host halfway through writing the next line.
    await files.append(log, JSON.stringify(user("two")).slice(0, 20));

    const restarted = createConversationStore(files, { defaultChoice });
    expect(await restarted.read(id)).toEqual([user("one"), reply("first")]);
    await restarted.append(id, [user("two, again")]);
    expect(await restarted.read(id)).toEqual([user("one"), reply("first"), user("two, again")]);
    expect(await createConversationStore(files, { defaultChoice }).read(id)).toEqual([user("one"), reply("first"), user("two, again")]);
  });

  test("killed between writing the log and the index: the title still comes from the first message", async () => {
    const files = new FakeHostFiles();
    const { id } = await createConversationStore(files, { defaultChoice }).create();
    // The first message reached the log, but the index never heard of it.
    await files.append(conversationLog(id), JSON.stringify(user("Plan a trip")) + "\n");
    const restarted = createConversationStore(files, { defaultChoice });
    await restarted.append(id, [reply("Sure."), user("Make it cheaper")]);
    expect((await restarted.get(id)).title).toBe("Plan a trip");
  });

  test("a whole last line that isn't JSON is torn too", async () => {
    const files = new FakeHostFiles();
    const store = createConversationStore(files, { defaultChoice });
    const { id } = await store.create();
    await store.append(id, [user("one")]);
    await files.append(conversationLog(id), '{"type":"user","inp\n');
    expect(await createConversationStore(files, { defaultChoice }).read(id)).toEqual([user("one")]);
  });

  test("concurrent writes all land: appends, a rename and a new Conversation at once", async () => {
    const files = new FakeHostFiles();
    const store = createConversationStore(files, { defaultChoice });
    const { id } = await store.create();
    const [, , , other] = await Promise.all([
      store.append(id, [user("one")]),
      store.append(id, [reply("two")]),
      store.rename(id, "Renamed"),
      store.create({ app: "notes" }),
    ]);
    const restarted = createConversationStore(files, { defaultChoice });
    expect(await restarted.read(id)).toEqual([user("one"), reply("two")]);
    expect((await restarted.get(id)).title).toBe("Renamed");
    expect((await restarted.get(other.id)).app).toBe("notes");
  });

  test("an id that isn't a Conversation never reaches the files", async () => {
    const files = new FakeHostFiles();
    const store = createConversationStore(files, { defaultChoice });
    await expect(store.read("../apps/budget/app")).rejects.toThrow();
    await expect(store.append("index", [user("x")])).rejects.toThrow();
    expect(await files.list("conversations")).toEqual([]);
  });
});

describe("attachments in the log", () => {
  const ref = {
    id: "att-mabc12-x7k2p9", conversationId: "mabc10-abc123", displayName: "data.csv", mimeType: "text/csv", sizeBytes: 812,
    sha256: "b".repeat(64), workspacePath: "/inputs/data.csv", state: "ready",
  };

  test("a log written before attachments, with a torn last line, reads back unchanged", async () => {
    const files = new FakeHostFiles();
    const { id } = await createConversationStore(files, { defaultChoice }).create();
    const old = [
      '{"type":"user","input":{"text":"Build me a budget tracker"},"at":1764633600000}',
      JSON.stringify(reply("Done.")),
      '{"type":"user","input":{"text":"Add a ch',
    ].join("\n");
    await files.write(conversationLog(id), old);
    expect(await createConversationStore(files, { defaultChoice }).read(id)).toEqual([user("Build me a budget tracker"), reply("Done.")]);
  });

  test("malformed attachment fields are dropped with a warning; the rest of the entry is kept", async () => {
    const files = new FakeHostFiles();
    const { id } = await createConversationStore(files, { defaultChoice }).create();
    const lines = [
      { type: "user", input: { text: "a", attachmentIds: [ref.id] }, attachments: [ref, { ...ref, id: "att-other-1" }, { ...ref, workspacePath: "/data/x" }], at: 1 },
      { type: "user", input: { text: "b", attachmentIds: "nope" }, attachments: [ref], at: 2 },
      { type: "user", input: { text: "c" }, attachments: { not: "a list" }, at: 3 },
    ];
    await files.write(conversationLog(id), lines.map((l) => JSON.stringify(l) + "\n").join(""));
    const warned: unknown[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => void warned.push(args);
    try {
      expect(await createConversationStore(files, { defaultChoice }).read(id)).toEqual([
        { type: "user", input: { text: "a", attachmentIds: [ref.id] }, attachments: [ref], at: 1 },
        { type: "user", input: { text: "b", attachmentIds: [] }, attachments: [], at: 2 },
        { type: "user", input: { text: "c", attachmentIds: [] }, attachments: [], at: 3 },
      ] as ConversationEntry[]);
    } finally {
      console.warn = warn;
    }
    expect(warned.length >= 3).toBe(true);
  });

  test("delete calls onDelete once, after the log is gone; a failing onDelete doesn't fail the delete", async () => {
    const files = new FakeHostFiles();
    const deleted: { id: string; logGone: boolean }[] = [];
    const store = createConversationStore(files, {
      defaultChoice,
      onDelete: async (id) => void deleted.push({ id, logGone: !(await files.exists(conversationLog(id))) }),
    });
    const { id } = await store.create();
    await store.append(id, [user("bye")]);
    await store.delete(id);
    expect(deleted).toEqual([{ id, logGone: true }]);

    const warn = console.warn;
    console.warn = () => {};
    try {
      const failing = createConversationStore(files, { defaultChoice, onDelete: async () => { throw new Error("native"); } });
      const other = await failing.create();
      await failing.delete(other.id);
      expect(await failing.list()).toEqual([]);
    } finally {
      console.warn = warn;
    }
  });
});
