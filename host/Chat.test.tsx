// The chat (#23) headless: the Host UI with its real turn runner (Pi 1.7.0) over scripted Codex SSE
// (test/chat-harness.tsx), driven from home's "Ask or build…".
import { describe, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { codexReplies } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";
import { formatReset } from "./ui/chat-state";

const HARNESS = "./test/chat-harness.tsx";

type Params = { replies?: ScriptedReply[]; signedIn?: boolean; stallTimeoutMs?: number; failNextRefresh?: "permanent" | "transient" };

async function harness(params: Params) {
  const app = await open(HARNESS, { host: { params, handlers: {} } });
  await app.waitFor("id:composer");
  return app;
}

async function ask(app: App, text: string) {
  await app.type("id:composer", text);
  await app.press("id:ask-send");
}

async function stats(app: App) {
  await app.host.send("test.stats");
  return JSON.parse(app.storage().stats!) as { replyTexts: number; requests: number; aborted: number; lastBody: string };
}

/** A reply streamed slowly: `n` words a few ms apart, so a test sees it while it grows. */
function slow(n: number, id = "1"): ScriptedReply {
  return { ...(codexReplies.long(n, { id }) as Extract<ScriptedReply, { kind: "stream" }>), chunkBytes: 60, delayMs: 15 };
}

const joined = (app: App) => app.texts().join(" ");

describe("asking from home", () => {
  test("opens the chat card over the launcher, and the reply streams in incrementally", async () => {
    const app = await harness({ replies: [slow(120)] });
    await ask(app, "Tell me a story");
    await app.waitFor("text:Tell me a story");
    expect(app.shows("label:Back to home")).toBe(true);
    // Part of the reply is on screen while the rest is still coming.
    await app.waitUntil(() => joined(app).includes("word10"), { timeout: 10_000 });
    expect(joined(app).includes("word119")).toBe(false);
    await app.waitUntil(() => joined(app).includes("word119"), { timeout: 10_000 });
    expect(app.value("id:composer")).toBe("");
    // The list follows the end, and its end sits above the card's composer, not under it.
    await app.waitFor("label:Stop", { state: "gone", timeout: 10_000 });
    const reply = app.layout("text:/word119/")!;
    const composer = app.layout("id:chat-input")!;
    expect(reply.clipped).toBe(false);
    expect(reply.y + reply.height <= composer.y).toBe(true);
  });

  test("renders Markdown: emphasis, code, a table and a formula", async () => {
    const markdown = "Here is **bold**.\n\n```ts\nconst x = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAnd $x^2$.";
    const app = await harness({ replies: [codexReplies.text(markdown)] });
    await ask(app, "Show me");
    await app.waitFor("text:const x = 1;", { timeout: 10_000 });
    const texts = joined(app);
    expect(texts).toContain("bold");
    expect(texts.includes("**bold**")).toBe(false);
    expect(app.shows("text:a")).toBe(true);
    expect(app.shows("text:2")).toBe(true);
  });

  test("a streamed reply keeps its views: one reply text view per reply, however many chunks", async () => {
    const app = await harness({ replies: [slow(80), codexReplies.text("Second answer.", { id: "2" })] });
    await ask(app, "First");
    await app.waitUntil(() => joined(app).includes("word79"), { timeout: 10_000 });
    await app.waitFor("label:Stop", { state: "gone", timeout: 10_000 });
    await app.type("id:chat-input", "Second");
    await app.press("id:chat-send");
    await app.waitFor("text:Second answer.", { timeout: 10_000 });
    expect((await stats(app)).replyTexts).toBe(2);
  });

  test("'Reasoning…' shows before the first visible text, and goes once the answer arrives", async () => {
    const reasoning: ScriptedReply = { ...(codexReplies.reasoning("Weigh the two options carefully.", "Pick B.") as Extract<ScriptedReply, { kind: "stream" }>), delayMs: 25 };
    const app = await harness({ replies: [reasoning] });
    await ask(app, "A or B?");
    await app.waitFor("text:Reasoning…", { timeout: 10_000 });
    expect(joined(app).includes("Pick B.")).toBe(false);
    await app.waitFor("text:Pick B.", { timeout: 10_000 });
    expect(app.shows("text:Reasoning…")).toBe(false);
  });
});

describe("the chat card", () => {
  test("Back returns to the launcher; 'Back to chat' opens the same Conversation again", async () => {
    const app = await harness({ replies: [codexReplies.text("Hello there.")] });
    await ask(app, "Hi");
    await app.waitFor("text:Hello there.", { timeout: 10_000 });
    await app.back();
    await app.waitFor("text:Hi", { state: "gone" });
    expect(app.shows("text:Mini Apps")).toBe(true);
    await app.press("text:Back to chat");
    await app.waitFor("text:Hello there.");
  });

  test("swiping the card down returns to the launcher", async () => {
    const app = await harness({ replies: [codexReplies.text("Hello there.")] });
    await ask(app, "Hi");
    await app.waitFor("text:Hello there.", { timeout: 10_000 });
    await app.drag("text:Chat", { x: 0, y: 700 });
    await app.waitFor("text:Hello there.", { state: "gone" });
    expect(app.shows("id:composer")).toBe(true);
  });

  test("Stop ends the reply at once, and the next turn works", async () => {
    const app = await harness({ replies: [slow(400), codexReplies.text("OK", { id: "2" })] });
    await ask(app, "Write a long story");
    await app.waitUntil(() => joined(app).includes("word3"), { timeout: 10_000 });
    await app.press("label:Stop");
    await app.waitFor("text:Stopped");
    expect(joined(app).includes("word399")).toBe(false);
    const after = await stats(app);
    expect(after.aborted).toBe(1);
    await app.type("id:chat-input", "Reply with just OK");
    await app.press("id:chat-send");
    await app.waitFor("text:OK", { timeout: 10_000 });
    expect((await stats(app)).requests).toBe(2);
  });
});

describe("when a turn fails", () => {
  test("a revoked session ends the reply with 'Sign in again'; after signing in the composer works again, with no auto-resume", async () => {
    const app = await harness({ replies: [codexReplies.unauthorized(), codexReplies.text("Welcome back.", { id: "2" })], failNextRefresh: "permanent" });
    await ask(app, "Hello");
    await app.waitFor("text:You were signed out", { timeout: 10_000 });
    await app.press("text:Sign in again");
    await app.press("text:Sign in with ChatGPT");
    await app.waitFor("text:/^FAKE-/");
    await app.host.send("test.approve");
    await app.waitFor("id:composer", { timeout: 10_000 });
    // Nothing was resent on its own.
    expect((await stats(app)).requests).toBe(1);
    await ask(app, "Hello again");
    await app.waitFor("text:Welcome back.", { timeout: 10_000 });
  });

  test("usage_limit_reached shows when the limit resets", async () => {
    const resetsAt = Date.now() + 3 * 60 * 60 * 1000;
    const app = await harness({ replies: [codexReplies.usageLimit(resetsAt)] });
    await ask(app, "Hello");
    await app.waitFor("text:You've reached your ChatGPT usage limit", { timeout: 10_000 });
    expect(joined(app)).toContain(formatReset(Math.floor(resetsAt / 1000) * 1000)!);
  });

  test("a stalled stream ends with a retryable error; Retry answers the same message", async () => {
    const app = await harness({ replies: [codexReplies.stall("Partial"), codexReplies.text("Full answer.", { id: "2" })], stallTimeoutMs: 300 });
    await ask(app, "Hello");
    await app.waitFor("text:/No reply from ChatGPT/", { timeout: 10_000 });
    await app.press("text:Retry");
    await app.waitFor("text:Full answer.", { timeout: 10_000 });
    expect(app.shows("text:/No reply from ChatGPT/")).toBe(false);
    expect(app.count("text:Hello")).toBe(1);
  });

  test("a message left unanswered (stalled, then something else asked) still reaches the model next turn", async () => {
    const app = await harness({ replies: [codexReplies.stall("Par"), codexReplies.text("Both answered.", { id: "2" })], stallTimeoutMs: 300 });
    await ask(app, "First question");
    await app.waitFor("text:/No reply from ChatGPT/", { timeout: 10_000 });
    await app.type("id:chat-input", "Second question");
    await app.press("id:chat-send");
    await app.waitFor("text:Both answered.", { timeout: 10_000 });
    const { lastBody } = await stats(app);
    expect(lastBody).toContain("First question");
    expect(lastBody).toContain("Second question");
    expect(app.shows("text:Retry")).toBe(false);
  });
});
