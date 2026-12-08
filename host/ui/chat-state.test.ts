// The chat's controls (#25) at the Chat seam: Regenerate, edit-and-resend, the model choice, the thinking
// summary and token use, with the real turn runner over scripted Codex SSE and the fake ConversationStore.
import { describe, expect, test } from "nsh/test";
import { codexReplies, FakeAppStore, FakeArtifacts, FakeAttachments, FakeBuilder, FakeConversationStore, FakeExecution, FakeProviderAuth, FakeRuntime, scriptedCodex } from "@morph0/contracts/fakes";
import type { CodexEvent, ScriptedReply } from "@morph0/contracts/fakes";
import type { AgentTool, ConversationStore, CrashReport, Json, PendingAttachment } from "@morph0/contracts";
import { createAgentTools } from "@morph0/agent-tools";
import { createTurnRunner } from "@morph0/turn-runner";
import { createChat, createChats, DEFAULT_CHOICE, FIX_CRASH_TEXT, openChat } from "./chat-state";
import type { Chat, ChatRow, ReplyRow, TurnTools } from "./chat-state";

async function world(replies: ScriptedReply[], conversations: ConversationStore = new FakeConversationStore(DEFAULT_CHOICE)) {
  const auth = new FakeProviderAuth();
  await auth.signIn(() => auth.approve());
  const codex = scriptedCodex(replies);
  const deps = { runner: createTurnRunner({ auth, fetch: codex.fetch, stallTimeoutMs: 300 }), conversations };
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

/** The Agent's real tools over fake Mini Apps, as the Host gives a turn (host/agent.ts). */
function agentTools(artifacts: FakeArtifacts | null = null) {
  const apps = new FakeAppStore();
  const builder = new FakeBuilder();
  const runtime = new FakeRuntime(apps, builder);
  const execution = new FakeExecution(apps, artifacts);
  const tools = (conversationId: string): TurnTools => {
    const agent = createAgentTools({ apps, builder, runtime, writeData: (update) => apps.updateData(update), conversationId, confirmDiscard: async () => true, execution });
    return { tools: Object.values(agent.tools) as AgentTool[], systemPrompt: "test", done: () => agent.releaseLocks(), unrun: () => agent.unrun(), autoRun: (s) => agent.autoRun(s) };
  };
  return { apps, runtime, execution, tools };
}

const BROKEN = `import { mount, Text } from "nsh";\nthrow new Error("boom-marker");\nmount(() => <Text>x</Text>);\n`;
const create = codexReplies.toolCall({ name: "create_app", args: { name: "Broken", description: "x", icon: { emoji: "💥", color: "#aa2222" }, capabilities: ["storage"] }, callId: "c0" }, { id: "0" });
const write = codexReplies.toolCall({ name: "write_file", args: { app: "broken", path: "App.tsx", content: BROKEN }, callId: "c1" }, { id: "1" });
const cards = (chat: Chat) => (chat.rows()[chat.rows().length - 1] as ReplyRow).tools().map((t) => t.card());

describe("the turn-end auto-run", () => {
  test("a turn that changed files without run_draft ends with the Host running the Draft: a card, a Host note the Agent reads next turn", async () => {
    const agent = agentTools();
    agent.runtime.scriptView("broken", { throws: { message: "Error: boom", marker: "boom-marker" } });
    const w = await world([create, write, codexReplies.text("Done: it's ready.", { id: "2" }), codexReplies.text("Fixing it.", { id: "3" })]);
    const chat = createChat({ ...w.deps, tools: agent.tools });
    chat.send("Build me something");
    await settled(chat);
    const last = cards(chat)[cards(chat).length - 1];
    expect(last).toEqual({ text: "Ran the Draft at the end of the turn: Error: boom", problem: true, app: "broken" });
    expect((chat.rows()[1] as ReplyRow).apps()).toEqual(["broken"]);

    // Kept as a Host note after the turn's messages; the next turn sends it to the model.
    const log = await w.conversations.read(chat.id()!);
    const note = log[log.length - 1] as unknown as { type: "message"; message: { role: string; content: { text: string }[] } };
    expect(note.message.role).toBe("user");
    expect(note.message.content[0].text).toContain("the Host ran its Draft when the turn ended");
    expect(note.message.content[0].text).toContain("Error: boom");
    chat.send("Why is it broken?");
    await settled(chat);
    expect(w.lastBody()).toContain("[Morph0 Host]");

    // Reopened: the auto-run's card is still there, on the reply it ended.
    const reopened = await openChat({ ...w.deps, tools: agent.tools }, chat.id()!);
    const firstReply = reopened.rows()[1] as ReplyRow;
    expect(firstReply.tools().map((t) => t.card().text)).toEqual(["Created **Broken**", "Wrote `App.tsx`", "Ran the Draft at the end of the turn: Error: boom"]);
    expect(reopened.rows().length).toBe(4);
  });

  test("no auto-run when the turn ran the Draft itself, changed nothing, or was stopped", async () => {
    const agent = agentTools();
    const run = codexReplies.toolCall({ name: "run_draft", args: { app: "broken" }, callId: "c2" }, { id: "2" });
    const w = await world([create, write, run, codexReplies.text("It runs.", { id: "3" }), codexReplies.text("Hi.", { id: "4" })]);
    const chat = createChat({ ...w.deps, tools: agent.tools });
    chat.send("Build it and run it");
    await settled(chat);
    expect(cards(chat).map((c) => c.text)).toEqual(["Created **Broken**", "Wrote `App.tsx`", "Built and ran: no errors"]);
    chat.send("Hello");
    await settled(chat);
    expect(cards(chat)).toEqual([]);
    expect((await w.conversations.read(chat.id()!)).some((e) => e.type === "message" && JSON.stringify(e.message).includes("[Morph0 Host]"))).toBe(false);

    const stopped = agentTools();
    const s = await world([create, write, codexReplies.silent()]);
    const chat2 = createChat({ ...s.deps, tools: stopped.tools });
    chat2.send("Build");
    await until(() => (chat2.rows()[1] as ReplyRow | undefined)?.tools().length === 2 && !(chat2.rows()[1] as ReplyRow).tools()[1].running(), "the write");
    chat2.stop();
    await settled(chat2);
    expect(cards(chat2).some((c) => c.text.includes("end of the turn"))).toBe(false);
  });
});

describe("execute_python in chat", () => {
  const budget = { name: "Budget", description: "x", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage" as const] };
  const python = codexReplies.toolCall({ name: "execute_python", args: { app: "budget", code: "rewrite()" }, callId: "p1" }, { id: "1" });

  test("a run that committed to a Draft shows its Mini App card, and a reopened Conversation shows the same card", async () => {
    const agent = agentTools();
    await agent.apps.create(budget);
    agent.execution.script.push({ files: { "lib/data.ts": "export const d = 1;\n" }, outputs: [{ path: "/outputs/report.csv", sizeBytes: 3 }] });
    const w = await world([python, codexReplies.text("Done.", { id: "2" })]);
    const chat = createChat({ ...w.deps, tools: agent.tools });
    chat.send("Add the data file");
    await settled(chat);
    const live = cards(chat)[0];
    expect(live).toMatchObject({ text: "Ran Python: exit 0, 1 Draft file changed, 1 output (`report.csv`)", problem: false, app: "budget" });
    expect((chat.rows()[1] as ReplyRow).apps()).toEqual(["budget"]);
    expect(agent.execution.requests[0].conversationId).toBe(chat.id()!);
    const reopened = await openChat({ ...w.deps, tools: agent.tools }, chat.id()!);
    expect((reopened.rows()[1] as ReplyRow).tools()[0].card()).toEqual(live);
  });

  test("a failed run shows a problem card and no Mini App card", async () => {
    const agent = agentTools();
    await agent.apps.create(budget);
    agent.execution.script.push({ status: "error", exitCode: 1, stderr: "Traceback", files: { "App.tsx": "x" } });
    const w = await world([python, codexReplies.text("It failed.", { id: "2" })]);
    const chat = createChat({ ...w.deps, tools: agent.tools });
    chat.send("Try it");
    await settled(chat);
    expect(cards(chat)).toEqual([{ text: "Ran Python: exit 1", problem: true, app: null }]);
    expect((chat.rows()[1] as ReplyRow).apps()).toEqual([]);
  });
});

describe("artifact cards", () => {
  const py = (code: string, id: string) => codexReplies.toolCall({ name: "execute_python", args: { code }, callId: `p${id}` }, { id: `py${id}` });
  const twice = [py("one()", "1"), py("two()", "2"), codexReplies.text("Made them.", { id: "t1" })];
  const ids = (row: ChatRow) => (row as ReplyRow).artifacts().map((a) => `${a.name}:${a.id === null ? "legacy" : a.sizeBytes}`);

  async function made(replies: ScriptedReply[], runs: object[]) {
    const artifacts = new FakeArtifacts();
    const agent = agentTools(artifacts);
    agent.execution.script.push(...(runs as never[]));
    const w = await world(replies);
    const deps = { ...w.deps, tools: agent.tools, artifacts };
    return { artifacts, agent, w, deps };
  }

  test("the files a turn's runs published are its reply's cards once it ends: the last per path, in first-seen order", async () => {
    const { w, deps } = await made(twice, [
      { outputs: [{ path: "/outputs/report.csv", sizeBytes: 10 }, { path: "/outputs/chart.png", sizeBytes: 64 }] },
      { outputs: [{ path: "/outputs/report.csv", sizeBytes: 12 }] },
    ]);
    const chat = createChat(deps);
    chat.send("Make a report");
    await until(() => (chat.rows()[1] as ReplyRow | undefined)?.tools().length === 2, "both runs");
    // Not before the turn ends (as Mini App cards).
    expect((chat.rows()[1] as ReplyRow).phase() === "done" || (chat.rows()[1] as ReplyRow).artifacts().length === 0).toBe(true);
    await settled(chat);
    expect(ids(chat.rows()[1])).toEqual(["report.csv:12", "chart.png:64"]);

    // Reopened: rebuilt from the logged tool results, the same cards.
    const reopened = await openChat(deps, chat.id()!);
    expect((reopened.rows()[1] as ReplyRow).artifacts()).toEqual((chat.rows()[1] as ReplyRow).artifacts());
    expect(w.codex.requests().length).toBe(3);
  });

  test("two replies keep their own cards; a failed run and a plain reply have none; a legacy log gives metadata-only cards", async () => {
    const { deps } = await made([py("one()", "1"), codexReplies.text("One.", { id: "a" }), py("two()", "2"), codexReplies.text("Two.", { id: "b" }), py("bad()", "3"), codexReplies.text("Failed.", { id: "c" }), codexReplies.text("Hi.", { id: "d" })], [
      { outputs: [{ path: "/outputs/report.csv", sizeBytes: 10 }] },
      { outputs: [{ path: "/outputs/report.csv", sizeBytes: 20 }] },
      { status: "error", exitCode: 1, outputs: [{ path: "/outputs/x.csv", sizeBytes: 1 }] },
    ]);
    const chat = createChat(deps);
    for (const text of ["First", "Second", "Third", "Hello"]) {
      chat.send(text);
      await settled(chat);
    }
    expect([1, 3, 5, 7].map((i) => ids(chat.rows()[i]))).toEqual([["report.csv:10"], ["report.csv:20"], [], []]);
    const first = (chat.rows()[1] as ReplyRow).artifacts()[0].id;
    const second = (chat.rows()[3] as ReplyRow).artifacts()[0].id;
    expect(first === second).toBe(false);

    // A log written before artifacts (A2): the output has no artifactId.
    const store = new FakeConversationStore(DEFAULT_CHOICE);
    const meta = await store.create({});
    await store.append(meta.id, [
      { type: "user", input: { text: "Old" }, at: 1 },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "p1", name: "execute_python", arguments: { code: "x" } }], stopReason: "toolUse" }, at: 2 },
      { type: "message", message: { role: "toolResult", toolCallId: "p1", toolName: "execute_python", content: [{ type: "text", text: "ok" }], details: { status: "ok", exitCode: 0, durationMs: 1, truncated: false, outputs: [{ path: "/outputs/old.csv", sizeBytes: 3 }], errors: [] }, isError: false }, at: 3 },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop" }, at: 4 },
    ] as never);
    const legacy = await openChat({ ...deps, conversations: store }, meta.id);
    expect(ids(legacy.rows()[1])).toEqual(["old.csv:legacy"]);
  });

  test("edit-and-resend and regenerate drop the cut replies' cards and prune their snapshots before the new turn", async () => {
    const { artifacts, deps } = await made([py("one()", "1"), codexReplies.text("One.", { id: "a" }), py("two()", "2"), codexReplies.text("Two.", { id: "b" }), py("three()", "3"), codexReplies.text("Three.", { id: "c" }), codexReplies.text("Again.", { id: "d" })], [
      { outputs: [{ path: "/outputs/a.csv", sizeBytes: 1 }] },
      { outputs: [{ path: "/outputs/b.csv", sizeBytes: 2 }] },
      { outputs: [{ path: "/outputs/c.csv", sizeBytes: 3 }] },
    ]);
    const chat = createChat(deps);
    chat.send("First");
    await settled(chat);
    chat.send("Second");
    await settled(chat);
    const [a, b] = (await artifacts.list(chat.id()!)).map((r) => r.id);
    chat.regenerate();
    await settled(chat);
    expect(artifacts.pruned[0]).toEqual({ conversationId: chat.id()!, keep: [a] });
    const now = (await artifacts.list(chat.id()!)).map((r) => r.id);
    expect(now.length).toBe(2);
    expect(now.includes(b)).toBe(false);
    expect(ids(chat.rows()[3])).toEqual(["c.csv:3"]);
    // Edit the first message: everything after it goes, its snapshot too.
    chat.edit(chat.rows()[0].id, "First again");
    expect(chat.rows().length).toBe(2);
    await settled(chat);
    expect(artifacts.pruned[1]).toEqual({ conversationId: chat.id()!, keep: [] });
    expect(await artifacts.list(chat.id()!)).toEqual([]);
    expect(ids(chat.rows()[1])).toEqual([]);
  });
});

describe("the stopping rule in chat", () => {
  test("5 failed runs in a row: the card says it stopped, the Agent reports; \"keep trying\" is a new turn whose runs go through", async () => {
    const agent = agentTools();
    agent.runtime.scriptView("broken", { throws: { message: "Error: boom", marker: "boom-marker" } });
    const run = (i: number) => codexReplies.toolCall({ name: "run_draft", args: { app: "broken" }, callId: `r${i}` }, { id: `r${i}` });
    const w = await world([
      create,
      write,
      ...[1, 2, 3, 4, 5].map(run),
      codexReplies.text("I stopped: App.tsx still throws at line 2.", { id: "t1" }),
      run(6),
      codexReplies.text("Still broken; trying another way.", { id: "t2" }),
    ]);
    const chat = createChat({ ...w.deps, tools: agent.tools });
    chat.send("Build me something");
    await settled(chat);
    const first = cards(chat);
    expect(first.length).toBe(7);
    expect(first[6]).toMatchObject({ text: "Ran: Error: boom. Stopped after 5 failed runs in a row", problem: true });
    expect((chat.rows()[1] as ReplyRow).text()).toContain("I stopped");
    // No auto-run: the last change was run.
    expect(first.some((c) => c.text.includes("end of the turn"))).toBe(false);

    chat.send("keep trying");
    await settled(chat);
    expect(cards(chat).map((c) => c.text)).toEqual(["Ran: Error: boom"]);
  });
});

/** A Stable crash, as the crash screen hands it over. */
const CRASH: CrashReport = {
  app: "totals",
  version: "stable",
  error: { message: "Error: total-overflow", stack: "Error: total-overflow\n    at total (lib/total.ts:4:1)" },
  console: [{ level: "log", text: "starting", at: 1 }],
  at: 5,
};

describe("Ask Agent to fix: the crash card", () => {
  test("a new Conversation for the app, with the crash attached to the composer and nothing sent", async () => {
    const w = await world([codexReplies.text("Found it.", { id: "0" })]);
    const chats = createChats(w.deps);
    const chat = chats.startNew({ app: "totals", crash: CRASH });
    await new Promise((r) => setTimeout(r, 50));
    expect(chat.attachment()).toEqual(CRASH);
    expect(chat.rows()).toEqual([]);
    expect(w.codex.requests().length).toBe(0);
    expect(chat.app()).toBe("totals");
  });

  test("sent with no words: the crash card goes with 'Fix this crash.', the model gets the whole report, the Conversation keeps both", async () => {
    const w = await world([codexReplies.text("Found it.", { id: "0" })]);
    const chat = createChats(w.deps).startNew({ app: "totals", crash: CRASH });
    chat.send("   ");
    await settled(chat);
    expect(chat.attachment()).toBe(null);
    const [user] = chat.rows();
    expect(user).toMatchObject({ kind: "user", text: FIX_CRASH_TEXT, crash: CRASH });
    const body = w.lastBody();
    for (const part of ["total-overflow", "lib/total.ts:4:1", "starting", "stable"]) expect(body).toContain(part);
    const meta = await w.conversations.get(chat.id()!);
    expect(meta.app).toBe("totals");
    const [entry] = await w.conversations.read(chat.id()!);
    expect(entry).toMatchObject({ type: "user", input: { text: FIX_CRASH_TEXT, crash: CRASH } });
    // Reopened, the message still has its card.
    const reopened = await openChat(w.deps, chat.id()!);
    expect(reopened.rows()[0]).toMatchObject({ kind: "user", text: FIX_CRASH_TEXT, crash: CRASH });
  });

  test("the user's note is the message; removing the card sends the note alone; blank with no card sends nothing", async () => {
    const w = await world([codexReplies.text("ok", { id: "0" }), codexReplies.text("ok", { id: "1" })]);
    const chat = createChats(w.deps).startNew({ app: "totals", crash: CRASH });
    chat.send("It happens when I add a third number");
    await settled(chat);
    expect(chat.rows()[0]).toMatchObject({ text: "It happens when I add a third number", crash: CRASH });

    const other = createChats(w.deps).startNew({ app: "totals", crash: CRASH });
    other.attach(null);
    other.send("");
    expect(other.rows()).toEqual([]);
    other.send("Never mind the crash");
    await settled(other);
    expect(other.rows()[0]).toMatchObject({ text: "Never mind the crash", crash: null });
    expect(w.lastBody().includes("total-overflow")).toBe(false);
  });
});

describe("attachments", () => {
  const file = (id: string, extra: Partial<PendingAttachment> = {}): PendingAttachment => ({
    id, displayName: `${id}.csv`, mimeType: "text/csv", sizeBytes: 100, copiedBytes: 100, state: "ready", sha256: "d".repeat(64), ...extra,
  });

  async function withFiles(replies: ScriptedReply[], picks: PendingAttachment[][] = []) {
    const w = await world(replies);
    const attachments = new FakeAttachments();
    attachments.nextPick.push(...picks);
    return { ...w, attachments, deps: { ...w.deps, attachments } };
  }

  test("a send with ready files commits them to the new Conversation, logs their references and shows them", async () => {
    const w = await withFiles([codexReplies.text("Got it.", { id: "0" })], [[file("att-a-1"), file("att-b-1")]]);
    const chat = createChat(w.deps);
    await chat.pickFiles();
    expect(chat.sendable("Compare these")).toBe(true);
    chat.send("Compare these");
    await settled(chat);
    expect(w.attachments.commits).toEqual([{ conversationId: chat.id()!, ids: ["att-a-1", "att-b-1"] }]);
    const [entry] = await w.conversations.read(chat.id()!);
    expect(entry).toMatchObject({ type: "user", input: { text: "Compare these", attachmentIds: ["att-a-1", "att-b-1"] } });
    const refs = entry.type === "user" ? entry.attachments! : [];
    expect(refs.map((r) => r.workspacePath)).toEqual(["/inputs/att-a-1.csv", "/inputs/att-b-1.csv"]);
    expect(chat.rows()[0]).toMatchObject({ kind: "user", text: "Compare these", attachments: refs });
    expect(chat.files()).toEqual([]);
    // The model is told what came, with a bounded preview (the fake's contents are empty here).
    expect(w.lastBody()).toContain('att-a-1 \\"att-a-1.csv\\" (text/csv, 100 B) at /inputs/att-a-1.csv');
  });

  test("files alone can be sent; the Conversation takes its title from the first one", async () => {
    const w = await withFiles([codexReplies.text("Got it.", { id: "0" })], [[file("att-a-1")]]);
    const chat = createChat(w.deps);
    await chat.pickFiles();
    expect(chat.sendable("")).toBe(true);
    chat.send("  ");
    await settled(chat);
    expect(chat.rows()[0]).toMatchObject({ kind: "user", text: "" });
    expect(chat.title()).toBe("att-a-1.csv");
    expect(w.lastBody()).toContain("(no message text)");
  });

  test("nothing is sent while a file imports; its ready state unblocks the send", async () => {
    const w = await withFiles([codexReplies.text("ok", { id: "0" })], [[file("att-a-1", { state: "importing", copiedBytes: 0 })]]);
    const chat = createChat(w.deps);
    await chat.pickFiles();
    expect(chat.sendable("Hi")).toBe(false);
    chat.send("Hi");
    expect(chat.rows()).toEqual([]);
    w.attachments.emit(file("att-a-1", { state: "importing", copiedBytes: 40 }));
    expect(chat.files()[0].copiedBytes).toBe(40);
    w.attachments.ready("att-a-1");
    expect(chat.sendable("Hi")).toBe(true);
    chat.send("Hi");
    await settled(chat);
    expect(w.attachments.commits.length).toBe(1);
  });

  test("failed files aren't sent and stay in the composer", async () => {
    const failed = file("att-f-1", { state: "failed", error: { code: "type_mismatch", message: "nope" } });
    const w = await withFiles([codexReplies.text("ok", { id: "0" })], [[file("att-a-1"), failed]]);
    const chat = createChat(w.deps);
    await chat.pickFiles();
    chat.send("Here");
    await settled(chat);
    expect(w.attachments.commits[0].ids).toEqual(["att-a-1"]);
    expect(chat.files().map((f) => f.id)).toEqual(["att-f-1"]);
    // A failed file alone isn't something to send.
    expect(chat.sendable("")).toBe(false);
  });

  test("a refused commit takes the message back, returns the files and says why: no log entry, no turn", async () => {
    const w = await withFiles([codexReplies.text("ok", { id: "0" })], [[file("att-a-1")]]);
    w.attachments.refuseNextCommit = { ok: false, code: "conversation_quota", message: "This Conversation's attachments would pass 100 MB." };
    const chat = createChat(w.deps);
    await chat.pickFiles();
    chat.send("Big");
    await until(() => chat.composerError() !== null, "the refusal");
    await chat.saved();
    expect(chat.rows()).toEqual([]);
    expect(chat.files().map((f) => f.id)).toEqual(["att-a-1"]);
    expect(chat.busy()).toBe(false);
    expect(await w.conversations.read(chat.id()!)).toEqual([]);
    expect(w.codex.requests().length).toBe(0);
  });

  test("reopened after a restart, a message shows its files; edit-and-resend and regenerate reuse them without a second commit", async () => {
    const w = await withFiles([codexReplies.text("A1.", { id: "0" }), codexReplies.text("A2.", { id: "1" }), codexReplies.text("A3.", { id: "2" })], [[file("att-a-1")]]);
    const first = createChat(w.deps);
    await first.pickFiles();
    first.send("Q");
    await settled(first);
    const chat = await openChat(w.deps, first.id()!);
    const [row] = chat.rows();
    expect(row.kind === "user" && row.attachments.map((r) => r.id)).toEqual(["att-a-1"]);
    chat.regenerate();
    await settled(chat);
    expect(w.lastBody()).toContain("att-a-1.csv");
    expect(chat.edit(chat.rows()[0].id, "")).toBe(true);
    await settled(chat);
    expect(w.attachments.commits.length).toBe(1);
    const [entry] = await w.conversations.read(chat.id()!);
    expect(entry).toMatchObject({ type: "user", input: { text: "", attachmentIds: ["att-a-1"] } });
    expect(w.lastBody()).toContain("att-a-1.csv");
  });

  test("the current message gets its previews; the log keeps references only; the next turn sends references", async () => {
    const w = await withFiles([codexReplies.text("27 rows.", { id: "0" }), codexReplies.text("Yes.", { id: "1" })], [[file("att-a-1")]]);
    w.attachments.contents.set("att-a-1", "name,days\nAnn,3\nBo,2\n");
    const chat = createChat(w.deps);
    await chat.pickFiles();
    chat.send("Summarise");
    await settled(chat);
    expect(w.attachments.inspected).toEqual([{ conversationId: chat.id()!, id: "att-a-1", representation: { kind: "csv", startRow: 0, rowCount: 5, maxBytes: 100 } }]);
    expect(w.lastBody()).toContain("name,days\\nAnn,3\\nBo,2");
    const log = JSON.stringify(await w.conversations.read(chat.id()!));
    expect(log.includes("Ann,3")).toBe(false);
    chat.send("Sure?");
    await settled(chat);
    expect(w.attachments.inspected.length).toBe(1);
    expect(w.lastBody()).toContain("Attached to this message earlier");
    expect(w.lastBody().split("Ann,3").length).toBe(1);
  });

  test("retry and regenerate project the message again", async () => {
    const w = await withFiles([codexReplies.httpError(500), codexReplies.text("A.", { id: "1" }), codexReplies.text("B.", { id: "2" })], [[file("att-a-1")]]);
    const chat = createChat(w.deps);
    await chat.pickFiles();
    chat.send("Q");
    await settled(chat);
    chat.retry();
    await settled(chat);
    chat.regenerate();
    await settled(chat);
    expect(w.attachments.inspected.length).toBe(3);
    expect(w.codex.requests().every((r) => JSON.stringify(r.body).includes("<attachments>"))).toBe(true);
  });

  test("a history over the model's context: nothing is sent, and the reply says to start a new Conversation", async () => {
    const w = await world([]);
    const chat = createChat({ ...w.deps, capabilities: () => ({ vision: false, toolResultImages: "none", contextWindow: 1000 }) });
    chat.send("x".repeat(80_000));
    await settled(chat);
    expect(w.codex.requests().length).toBe(0);
    const reply = chat.rows()[1] as ReplyRow;
    expect(reply.ending()).toMatchObject({ kind: "failed", retryable: false });
    expect(JSON.stringify(reply.ending())).toContain("Start a new Conversation");
  });

  test("removing a chip drops its staged copy; a pick passes what the composer already holds", async () => {
    const w = await withFiles([], [[file("att-a-1", { sizeBytes: 300 }), file("att-b-1", { sizeBytes: 200 })], []]);
    const chat = createChat(w.deps);
    expect(chat.canAttach()).toBe(true);
    await chat.pickFiles();
    chat.removeFile("att-a-1");
    expect(w.attachments.discarded).toEqual(["att-a-1"]);
    await chat.pickFiles();
    expect(w.attachments.picks).toEqual([
      { conversationId: null, pendingBytes: 0, pendingCount: 0 },
      { conversationId: null, pendingBytes: 200, pendingCount: 1 },
    ]);
    expect(createChat((await world([])).deps).canAttach()).toBe(false);
  });
});
