// The chat's controls (#25) headless, through the Host UI (test/chat-harness.tsx: the real turn runner over
// scripted Codex SSE, the real Conversation store over a fake Kotlin files.*): Regenerate, edit-and-resend,
// the model sheet, the thinking summary, and token use with its nearly-full banner.
import { describe, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { codexReplies, createFakeHost, FakeHostFiles } from "@morph0/contracts/fakes";
import type { CodexEvent, ScriptedReply } from "@morph0/contracts/fakes";
import type { Json } from "@morph0/contracts";
import { createConversationStore, CONVERSATION_INDEX } from "@morph0/conversations";
import { DEFAULT_CHOICE } from "./ui/chat-state";

const HARNESS = "./test/chat-harness.tsx";

function kotlinFiles(backing: Map<string, string>) {
  const files = new FakeHostFiles(backing);
  const fake = createFakeHost({
    "files.read": ({ path }) => files.read(path),
    "files.write": ({ path, content }) => files.write(path, content),
    "files.append": ({ path, content }) => files.append(path, content),
    "files.list": ({ path }) => files.list(path),
    "files.exists": ({ path }) => files.exists(path),
    "files.remove": ({ path }) => files.remove(path),
    "shell.turnService": () => null,
  });
  const names = ["files.read", "files.write", "files.append", "files.list", "files.exists", "files.remove", "shell.turnService"];
  return Object.fromEntries(names.map((name) => [name, (data: Json) => fake.call(name, data)]));
}

async function harness(replies: ScriptedReply[], files: Map<string, string> = FakeHostFiles.backing()) {
  const app = await open(HARNESS, { host: { params: { replies }, handlers: kotlinFiles(files) } });
  await app.waitFor("id:nav-apps");
  return app;
}

async function ask(app: App, text: string) {
  await app.press("id:nav-apps");
  await app.press("id:create-app");
  await app.type("id:chat-input", text);
  await app.press("id:chat-send");
}

async function say(app: App, text: string) {
  await app.type("id:chat-input", text);
  await app.press("id:chat-send");
}

async function requests(app: App) {
  await app.host.send("test.stats");
  return JSON.parse(app.storage().stats!) as { requests: number; lastBody: string };
}

const idle = (app: App) => app.waitFor("label:Stop", { state: "gone", timeout: 10_000 });
const joined = (app: App) => app.texts().join(" ");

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
  test("replaces the last reply with a new answer to the same message", async () => {
    const app = await harness([codexReplies.text("First answer.", { id: "1" }), codexReplies.text("Second answer.", { id: "2" })]);
    await ask(app, "Question");
    await app.waitFor("text:First answer.", { timeout: 10_000 });
    await idle(app);
    await app.press("label:Message options");
    await app.press("text:Regenerate");
    await app.waitFor("text:Second answer.", { timeout: 10_000 });
    expect(app.shows("text:First answer.")).toBe(false);
    expect(app.count("text:Question")).toBe(2);
    const { requests: n, lastBody } = await requests(app);
    expect(n).toBe(2);
    expect(lastBody.includes("First answer.")).toBe(false);
  });

  test("is offered only on the last reply, and not while it streams", async () => {
    const app = await harness([codexReplies.text("One.", { id: "1" }), { ...(codexReplies.long(120, { id: "2" }) as Extract<ScriptedReply, { kind: "stream" }>), chunkBytes: 60, delayMs: 15 }]);
    await ask(app, "First");
    await app.waitFor("text:One.", { timeout: 10_000 });
    await idle(app);
    expect(app.count("label:Message options")).toBe(1);
    await say(app, "Second");
    await app.waitUntil(() => joined(app).includes("word3"), { timeout: 10_000 });
    expect(app.count("label:Message options")).toBe(0);
    await idle(app);
    expect(app.count("label:Message options")).toBe(1);
  });
});

describe("edit-and-resend", () => {
  test("a long press on a message edits it in the composer; sending drops what came after and answers it", async () => {
    const app = await harness([codexReplies.text("A1.", { id: "1" }), codexReplies.text("A2.", { id: "2" }), codexReplies.text("A3.", { id: "3" })]);
    await ask(app, "Question one");
    await app.waitFor("text:A1.", { timeout: 10_000 });
    await idle(app);
    await say(app, "Question two");
    await app.waitFor("text:A2.", { timeout: 10_000 });
    await idle(app);
    await app.longPress("id:chat-list >> text:Question one");
    await app.waitFor("text:Editing message");
    expect(app.value("id:chat-input")).toBe("Question one");
    await app.clear("id:chat-input");
    await app.type("id:chat-input", "Question one, edited");
    await app.press("id:chat-send");
    await app.waitFor("text:A3.", { timeout: 10_000 });
    for (const gone of ["A1.", "Question two", "A2.", "Editing message"]) expect(app.shows(`text:${gone}`)).toBe(false);
    expect(app.shows("text:Question one, edited")).toBe(true);
    const { lastBody } = await requests(app);
    expect(lastBody.includes("Question two")).toBe(false);
  });

  test("Cancel leaves the Conversation as it was", async () => {
    const app = await harness([codexReplies.text("A1.", { id: "1" }), codexReplies.text("A2.", { id: "2" })]);
    await ask(app, "Question one");
    await app.waitFor("text:A1.", { timeout: 10_000 });
    await idle(app);
    await app.longPress("id:chat-list >> text:Question one");
    await app.waitFor("text:Editing message");
    await app.press("label:Cancel editing");
    await app.waitFor("text:Editing message", { state: "gone" });
    expect(app.value("id:chat-input")).toBe("");
    await say(app, "Question two");
    await app.waitFor("text:A2.", { timeout: 10_000 });
    expect(app.shows("text:A1.")).toBe(true);
  });
});

describe("the model sheet", () => {
  test("the model name in the composer opens the sheet; the choice is the Conversation's, sent with its turns, and kept across a restart", async () => {
    const files = FakeHostFiles.backing();
    const app = await harness([codexReplies.text("One.", { id: "1" }), codexReplies.text("Two.", { id: "2" })], files);
    await ask(app, "Hello");
    await app.waitFor("text:One.", { timeout: 10_000 });
    await idle(app);
    expect(app.shows(`id:model-button >> text:GPT-6.2 Sol`)).toBe(true);
    await app.press("id:model-button");
    await app.press("id:model-gpt-6-luna");
    await app.press("id:effort-high");
    await app.press("text:Done");
    await app.waitFor("text:Done", { state: "gone" });
    expect(app.shows(`id:model-button >> text:GPT-6 Luna`)).toBe(true);
    await say(app, "Again");
    await app.waitFor("text:Two.", { timeout: 10_000 });
    const { lastBody } = await requests(app);
    expect(lastBody).toContain('"model":"gpt-6-luna"');
    expect(lastBody).toContain('"effort":"high"');

    const restarted = await harness([codexReplies.text("Three.", { id: "3" })], files);
    await restarted.press("id:nav-chats");
    await restarted.press("id:history");
    await restarted.press("text:Hello");
    await restarted.waitFor("text:Two.");
    expect(restarted.shows(`id:model-button >> text:GPT-6 Luna`)).toBe(true);
    // A new Conversation starts with the last choice.
    await ask(restarted, "Fresh start");
    await restarted.waitFor("text:Three.", { timeout: 10_000 });
    expect(restarted.shows(`id:model-button >> text:GPT-6 Luna`)).toBe(true);
    expect((await requests(restarted)).lastBody).toContain('"model":"gpt-6-luna"');
  });
});

describe("the thinking summary", () => {
  test("streams open while the reply comes, collapses once it finishes, and a tap opens it again", async () => {
    const reasoning: ScriptedReply = { ...(codexReplies.reasoning("Weigh the two options carefully.", "Pick B.") as Extract<ScriptedReply, { kind: "stream" }>), delayMs: 25 };
    const app = await harness([reasoning]);
    await ask(app, "A or B?");
    await app.waitUntil(() => joined(app).includes("Weigh the"), { timeout: 10_000 });
    await app.waitFor("text:Pick B.", { timeout: 10_000 });
    await idle(app);
    expect(joined(app).includes("Weigh the two options")).toBe(false);
    await app.press("label:Show activity");
    await app.waitUntil(() => joined(app).includes("Weigh the two options carefully."));
    await app.press("label:Hide activity");
    await app.waitUntil(() => !joined(app).includes("Weigh the two options"));
  });
});

describe("token use", () => {
  test("shows how much of the context window the Conversation uses; past 80% a banner offers a new Conversation", async () => {
    const app = await harness([
      withUsage(codexReplies.text("Short.", { id: "1" }), 12_000),
      withUsage(codexReplies.text("Long.", { id: "2" }), 420_000),
      codexReplies.text("Fresh.", { id: "3" }),
    ]);
    await ask(app, "First question");
    await app.waitFor("text:Short.", { timeout: 10_000 });
    await idle(app);
    await app.press("label:Session details");
    await app.waitFor("text:12.1k / 500k tokens");
    await app.press("text:Close");
    expect(app.shows("id:context-banner")).toBe(false);
    await say(app, "Second question");
    await app.waitFor("text:Long.", { timeout: 10_000 });
    await idle(app);
    await app.press("label:Session details");
    await app.waitFor("text:420k / 500k tokens");
    await app.press("text:Close");
    await app.waitFor("id:context-banner");
    expect(joined(app)).toContain("84%");
    await app.press("text:New Conversation");
    await app.waitFor("text:Long.", { state: "gone" });
    expect(app.shows("id:context-banner")).toBe(false);
    expect(app.shows(`text:New conversation`)).toBe(true);
    await say(app, "Fresh question");
    await app.waitFor("text:Fresh.", { timeout: 10_000 });
    const { lastBody } = await requests(app);
    expect(lastBody.includes("First question")).toBe(false);
    // Both are in the drawer.
    await app.press("id:nav-apps");
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.waitFor("text:Fresh question");
    expect(app.shows("text:First question")).toBe(true);
  });

  test("the banner's new Conversation is linked to the same Mini App", async () => {
    // A Conversation opened for a Mini App ("Edit with chat"), saved before this run.
    const files = FakeHostFiles.backing();
    const linked = await createConversationStore(new FakeHostFiles(files), { defaultChoice: DEFAULT_CHOICE }).create({ app: "budget" });
    const app = await harness([withUsage(codexReplies.text("Long.", { id: "1" }), 450_000), codexReplies.text("Fresh.", { id: "2" })], files);
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.press(`id:conversation-${linked.id}`);
    await app.waitFor("id:chat-input");
    await say(app, "Make the chart bigger");
    await app.waitFor("text:Long.", { timeout: 10_000 });
    await app.waitFor("id:context-banner");
    expect(joined(app)).toContain("start a new Conversation about budget");
    await app.press("text:New Conversation");
    await say(app, "Now the colours");
    await app.waitFor("text:Fresh.", { timeout: 10_000 });
    await idle(app);
    const index = JSON.parse(files.get(CONVERSATION_INDEX)!) as { conversations: { id: string; app: string | null; title: string }[] };
    const fresh = index.conversations.find((c) => c.title === "Now the colours");
    expect(fresh?.app).toBe("budget");
    expect(fresh?.id === linked.id).toBe(false);
  });
});
