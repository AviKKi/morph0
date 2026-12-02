// The chat's controls (#25) at the Chat seam: Regenerate, edit-and-resend, the model choice, the thinking
// summary and token use, with the real turn runner over scripted Codex SSE and the fake ConversationStore.
import { describe, expect, test } from "nsh/test";
import { codexReplies, FakeConversationStore, FakeProviderAuth, scriptedCodex } from "@morph0/contracts/fakes";
import type { CodexEvent, ScriptedReply } from "@morph0/contracts/fakes";
import type { ConversationStore, Json } from "@morph0/contracts";
import { createTurnRunner, userMessage } from "@morph0/turn-runner";
import { createChat, createChats, DEFAULT_CHOICE, openChat } from "./chat-state";
import type { Chat, ChatRow, ReplyRow } from "./chat-state";

async function world(replies: ScriptedReply[], conversations: ConversationStore = new FakeConversationStore(DEFAULT_CHOICE)) {
  const auth = new FakeProviderAuth();
  await auth.signIn(() => auth.approve());
  const codex = scriptedCodex(replies);
  const deps = { runner: createTurnRunner({ auth, fetch: codex.fetch, stallTimeoutMs: 300 }), userMessage, conversations };
  return { deps, codex, conversations, lastBody: () => JSON.stringify(codex.requests()[codex.requests().length - 1].body) };
}

async function until(check: () => boolean, what = "the condition") {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Waits for the turn in flight to end and its writes to land. */
async function settled(chat: Chat) {
  await until(() => !chat.busy(), "the turn to end");
  await chat.saved();
}

/** What the chat shows: each user message, and each reply's text. */
const shown = (chat: Chat) => chat.rows().map((r: ChatRow) => (r.kind === "user" ? `user: ${r.text}` : `reply: ${r.text()}`));

/** The texts in a Conversation's log, user messages and replies alike. */
async function logOf(conversations: ConversationStore, id: string) {
  return (await conversations.read(id)).map((e) => {
    if (e.type === "user") return `user: ${e.input.text}`;
    const content = (e.message as { content?: { type: string; text?: string }[] }).content ?? [];
    return `reply: ${content.filter((c) => c.type === "text").map((c) => c.text).join("")}`;
  });
}

/** A reply whose model call reports `inputTokens` of Conversation (and 100 output tokens). */
function withUsage(reply: ScriptedReply, inputTokens: number): ScriptedReply {
  const stream = reply as Extract<ScriptedReply, { kind: "stream" }>;
  const events = stream.events.map((e): CodexEvent =>
    e.type === "response.completed"
      ? { ...e, response: { ...(e.response as object), usage: { input_tokens: inputTokens, output_tokens: 100, total_tokens: inputTokens + 100 } } as Json }
      : e,
  );
  return { ...stream, events };
}

describe("Regenerate", () => {
  test("replaces the last reply: the Conversation keeps the question, asks it again and saves only the new answer", async () => {
    const w = await world([codexReplies.text("First answer.", { id: "1" }), codexReplies.text("Second answer.", { id: "2" })]);
    const chat = createChat(w.deps);
    chat.send("Question");
    await settled(chat);
    chat.regenerate();
    expect(chat.busy()).toBe(true);
    await settled(chat);
    expect(shown(chat)).toEqual(["user: Question", "reply: Second answer."]);
    expect(await logOf(w.conversations, chat.id()!)).toEqual(["user: Question", "reply: Second answer."]);
    // The replaced answer isn't sent back; the question goes once.
    expect(w.lastBody().includes("First answer.")).toBe(false);
    expect(w.lastBody().split("Question").length - 1).toBe(1);
  });

  test("works on a Conversation reopened from the store, and after a stopped reply", async () => {
    const w = await world([codexReplies.text("Old.", { id: "1" }), codexReplies.long(400, { id: "2" }), codexReplies.text("New.", { id: "3" })]);
    const first = createChat(w.deps);
    first.send("Earlier");
    await settled(first);
    first.send("Later");
    await until(() => (first.rows()[3] as ReplyRow | undefined)?.text().includes("word3") ?? false, "the long reply");
    first.stop();
    await settled(first);
    const chat = await openChat(w.deps, first.id()!);
    chat.regenerate();
    await settled(chat);
    expect(shown(chat)).toEqual(["user: Earlier", "reply: Old.", "user: Later", "reply: New."]);
    expect(await logOf(w.conversations, chat.id()!)).toEqual(["user: Earlier", "reply: Old.", "user: Later", "reply: New."]);
  });

  test("is ignored while a turn is in flight", async () => {
    const w = await world([codexReplies.long(200, { id: "1" })]);
    const chat = createChat(w.deps);
    chat.send("Long");
    chat.regenerate();
    await settled(chat);
    expect(w.codex.requests().length).toBe(1);
  });
});

describe("edit-and-resend", () => {
  test("truncates after the edited message and resends it: later messages and replies go, from the chat and the store", async () => {
    const w = await world([codexReplies.text("A1.", { id: "1" }), codexReplies.text("A2.", { id: "2" }), codexReplies.text("A3.", { id: "3" })]);
    const chat = createChat(w.deps);
    chat.send("Q1");
    await settled(chat);
    chat.send("Q2");
    await settled(chat);
    const q1 = chat.rows()[0];
    chat.edit(q1.id, "  Q1 edited ");
    await settled(chat);
    expect(shown(chat)).toEqual(["user: Q1 edited", "reply: A3."]);
    expect(await logOf(w.conversations, chat.id()!)).toEqual(["user: Q1 edited", "reply: A3."]);
    const body = w.lastBody();
    for (const gone of ["A1.", "Q2", "A2."]) expect(body.includes(gone)).toBe(false);
    expect(body).toContain("Q1 edited");
  });

  test("editing a later message keeps everything before it", async () => {
    const w = await world([codexReplies.text("A1.", { id: "1" }), codexReplies.text("A2.", { id: "2" }), codexReplies.text("A2b.", { id: "3" })]);
    const chat = createChat(w.deps);
    chat.send("Q1");
    await settled(chat);
    chat.send("Q2");
    await settled(chat);
    chat.edit(chat.rows()[2].id, "Q2b");
    await settled(chat);
    expect(await logOf(w.conversations, chat.id()!)).toEqual(["user: Q1", "reply: A1.", "user: Q2b", "reply: A2b."]);
    expect(w.lastBody()).toContain("A1.");
    expect(w.lastBody().includes("A2.")).toBe(false);
  });

  test("a blank edit, an unknown row, or an edit while busy does nothing", async () => {
    const w = await world([codexReplies.text("A1.", { id: "1" }), codexReplies.long(200, { id: "2" })]);
    const chat = createChat(w.deps);
    chat.send("Q1");
    await settled(chat);
    chat.edit(chat.rows()[0].id, "   ");
    chat.edit("nope", "Hello");
    chat.send("Q2");
    chat.edit(chat.rows()[0].id, "Q1 edited");
    await settled(chat);
    expect(w.codex.requests().length).toBe(2);
    expect(shown(chat)[0]).toBe("user: Q1");
  });
});

describe("the model choice", () => {
  test("defaults to the newest Codex model at effort medium, and is what the turn asks for", async () => {
    const w = await world([codexReplies.text("Hi.")]);
    const chat = createChat(w.deps);
    await chat.saved();
    expect(chat.choice()).toEqual({ model: "gpt-6.2-sol", effort: "medium" });
    expect(DEFAULT_CHOICE).toEqual({ model: "gpt-6.2-sol", effort: "medium" });
    chat.send("Hello");
    await settled(chat);
    expect(w.codex.requests()[0].body).toMatchObject({ model: "gpt-6.2-sol", reasoning: { effort: "medium" } });
  });

  test("is kept per Conversation; a new Conversation inherits the last choice", async () => {
    const w = await world([codexReplies.text("One.", { id: "1" }), codexReplies.text("Two.", { id: "2" }), codexReplies.text("Three.", { id: "3" })]);
    const first = createChat(w.deps);
    first.send("First");
    await settled(first);
    first.setChoice({ model: "gpt-6-luna", effort: "high" });
    expect(first.choice()).toEqual({ model: "gpt-6-luna", effort: "high" });
    first.send("Again");
    await settled(first);
    expect(w.codex.requests()[1].body).toMatchObject({ model: "gpt-6-luna", reasoning: { effort: "high" } });
    expect((await w.conversations.get(first.id()!)).choice).toEqual({ model: "gpt-6-luna", effort: "high" });

    // A new Conversation shows the last choice before its first message, and uses it.
    const second = createChat(w.deps);
    await until(() => second.choice().model === "gpt-6-luna", "the inherited choice");
    expect(second.choice()).toEqual({ model: "gpt-6-luna", effort: "high" });
    second.send("New one");
    await settled(second);
    expect(w.codex.requests()[2].body).toMatchObject({ model: "gpt-6-luna", reasoning: { effort: "high" } });

    // Reopened, the first keeps its own.
    first.setChoice({ model: "gpt-6.1-terra", effort: "low" });
    await first.saved();
    expect((await openChat(w.deps, first.id()!)).choice()).toEqual({ model: "gpt-6.1-terra", effort: "low" });
    expect((await w.conversations.get(second.id()!)).choice).toEqual({ model: "gpt-6-luna", effort: "high" });
  });

  test("a choice made before a new Conversation's first message is its choice, and the last one", async () => {
    const w = await world([codexReplies.text("Hi.")]);
    const chat = createChat(w.deps);
    chat.setChoice({ model: "gpt-5.6-terra", effort: "xhigh" });
    // Choosing a model alone doesn't make a Conversation.
    await chat.saved();
    expect(await w.conversations.list()).toEqual([]);
    chat.send("Hello");
    await settled(chat);
    expect(w.codex.requests()[0].body).toMatchObject({ model: "gpt-5.6-terra", reasoning: { effort: "xhigh" } });
    expect((await w.conversations.get(chat.id()!)).choice).toEqual({ model: "gpt-5.6-terra", effort: "xhigh" });
    expect(await w.conversations.lastChoice()).toEqual({ model: "gpt-5.6-terra", effort: "xhigh" });
  });
  test("a choice made while the first message is still creating the Conversation is the one its turn uses", async () => {
    const w = await world([codexReplies.text("Hi.")]);
    const chat = createChat(w.deps);
    chat.send("Hello");
    chat.setChoice({ model: "gpt-6-luna", effort: "low" });
    await settled(chat);
    expect(chat.choice()).toEqual({ model: "gpt-6-luna", effort: "low" });
    expect(w.codex.requests()[0].body).toMatchObject({ model: "gpt-6-luna", reasoning: { effort: "low" } });
    expect((await w.conversations.get(chat.id()!)).choice).toEqual({ model: "gpt-6-luna", effort: "low" });
  });
});

describe("the thinking summary", () => {
  test("is open while the reply is coming, and collapses once it finishes; it can be opened again", async () => {
    const reasoning: ScriptedReply = { ...(codexReplies.reasoning("Weigh both options.", "Pick B.") as Extract<ScriptedReply, { kind: "stream" }>), delayMs: 10 };
    const w = await world([reasoning]);
    const chat = createChat(w.deps);
    chat.send("A or B?");
    await until(() => chat.rows().length === 2);
    const reply = chat.rows()[1] as ReplyRow;
    await until(() => reply.thinking().includes("Weigh"), "the summary");
    expect(reply.thinkingOpen()).toBe(true);
    await settled(chat);
    expect(reply.thinking()).toBe("Weigh both options.");
    expect(reply.thinkingOpen()).toBe(false);
    reply.thinkingOpen.set(true);
    expect(reply.thinkingOpen()).toBe(true);
  });

  test("a reopened Conversation shows each reply's summary, collapsed", async () => {
    const w = await world([codexReplies.reasoning("Think it over.", "Answer.")]);
    const first = createChat(w.deps);
    first.send("Q");
    await settled(first);
    const reply = (await openChat(w.deps, first.id()!)).rows()[1] as ReplyRow;
    expect(reply.thinking()).toBe("Think it over.");
    expect(reply.thinkingOpen()).toBe(false);
  });
});

describe("token use", () => {
  test("is the last model call's tokens, kept across a reopen, and back to what's left after Regenerate truncates", async () => {
    const w = await world([withUsage(codexReplies.text("One.", { id: "1" }), 1_000), withUsage(codexReplies.text("Two.", { id: "2" }), 5_000), withUsage(codexReplies.text("Two again.", { id: "3" }), 5_500)]);
    const chat = createChat(w.deps);
    expect(chat.usage()).toBe(null);
    chat.send("Q1");
    await settled(chat);
    expect(chat.usage()).toEqual({ inputTokens: 1_000, outputTokens: 100, totalTokens: 1_100 });
    chat.send("Q2");
    await settled(chat);
    expect(chat.usage()?.totalTokens).toBe(5_100);
    expect((await openChat(w.deps, chat.id()!)).usage()?.totalTokens).toBe(5_100);
    chat.regenerate();
    // The replaced reply's use is gone with it.
    expect(chat.usage()?.totalTokens).toBe(1_100);
    await settled(chat);
    expect(chat.usage()?.totalTokens).toBe(5_600);
  });

  test("past 80% of the model's context window the chat is nearly full; a new Conversation goes to the same Mini App", async () => {
    const store = new FakeConversationStore(DEFAULT_CHOICE);
    const w = await world([withUsage(codexReplies.text("Short.", { id: "1" }), 390_000), withUsage(codexReplies.text("Long.", { id: "2" }), 410_000), codexReplies.text("Fresh.", { id: "3" })], store);
    const linked = await store.create({ app: "budget" });
    const chats = createChats(w.deps);
    const chat = await chats.resume(linked.id);
    expect(chat.app()).toBe("budget");
    chat.send("Q1");
    await settled(chat);
    // gpt-6.2-sol has 500k: 390.1k is 78%.
    expect(chat.contextWindow()).toBe(500_000);
    expect(chat.nearlyFull()).toBe(false);
    chat.send("Q2");
    await settled(chat);
    expect(chat.nearlyFull()).toBe(true);

    const next = chats.startNew({ app: chat.app() });
    expect(chats.current()).toBe(next);
    expect(next.rows()).toEqual([]);
    expect(next.app()).toBe("budget");
    expect(next.usage()).toBe(null);
    await next.saved();
    // Made with its first message, linked to the Mini App.
    expect((await store.list()).length).toBe(1);
    next.send("Q3");
    await settled(next);
    expect((await store.get(next.id()!)).app).toBe("budget");
    expect(w.lastBody().includes("Q1")).toBe(false);
  });

  test("a smaller context window fills sooner: the same use on gpt-6-luna (272k) is nearly full", async () => {
    const w = await world([withUsage(codexReplies.text("Hi.", { id: "1" }), 230_000)]);
    const chat = createChat(w.deps);
    chat.setChoice({ model: "gpt-6-luna", effort: "medium" });
    chat.send("Q");
    await settled(chat);
    expect(chat.contextWindow()).toBe(272_000);
    expect(chat.nearlyFull()).toBe(true);
  });
});
