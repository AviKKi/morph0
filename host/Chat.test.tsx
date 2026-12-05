// The chat (#23) and its Conversations (#24) headless: the Host UI with its real turn runner (Pi 1.7.0)
// over scripted Codex SSE and its real Conversation store over a fake Kotlin files.* (test/chat-harness.tsx),
// driven from home's "Ask or build…" and the Conversations drawer.
import { describe, expect, open, test } from "nsh/test";
import type { App, OpenOptions } from "nsh/test";
import { codexReplies, createFakeHost, FakeHostFiles } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";
import type { Json } from "@morph0/contracts";
import { createConversationStore } from "@morph0/conversations";
import { DEFAULT_CHOICE, formatReset } from "./ui/chat-state";

const HARNESS = "./test/chat-harness.tsx";

type Params = { replies?: ScriptedReply[]; signedIn?: boolean; stallTimeoutMs?: number; failNextRefresh?: "permanent" | "transient" };

/** Kotlin's files.* over in-memory storage, every call checked against the host.call schemas. */
function kotlinFiles(backing: Map<string, string>) {
  const files = new FakeHostFiles(backing);
  const fake = createFakeHost({
    "files.read": ({ path }) => files.read(path),
    "files.write": ({ path, content }) => files.write(path, content),
    "files.append": ({ path, content }) => files.append(path, content),
    "files.list": ({ path }) => files.list(path),
    "files.exists": ({ path }) => files.exists(path),
    "files.remove": ({ path }) => files.remove(path),
  });
  const names = ["files.read", "files.write", "files.append", "files.list", "files.exists", "files.remove"];
  return Object.fromEntries(names.map((name) => [name, (data: Json) => fake.call(name, data)]));
}

/** The Host UI on home. Opening it again over the same `files` is a restart. */
async function harness(params: Params, files: Map<string, string> = FakeHostFiles.backing(), options: Partial<OpenOptions> = {}) {
  const app = await open(HARNESS, { ...options, host: { params, handlers: kotlinFiles(files) } });
  await app.waitFor("id:nav-apps");
  return app;
}

async function ask(app: App, text: string) {
  await app.press("id:nav-apps");
  await app.press("id:create-app");
  await app.type("id:chat-input", text);
  await app.press("id:chat-send");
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
  test("opens Chats from Create, and the reply streams in incrementally", async () => {
    const app = await harness({ replies: [slow(80)] });
    await ask(app, "Tell me a story");
    await app.waitFor("text:Tell me a story");
    expect(app.shows("id:nav-apps")).toBe(true);
    // Part of the reply is on screen while the rest is still coming.
    await app.waitUntil(() => joined(app).includes("word10"), { timeout: 10_000 });
    expect(joined(app).includes("word79")).toBe(false);
    await app.waitUntil(() => joined(app).includes("word79"), { timeout: 10_000 });
    expect(app.value("id:chat-input")).toBe("");
    // The list follows the end, and its end sits above the card's composer, not under it.
    await app.waitFor("label:Stop", { state: "gone", timeout: 10_000 });
    const reply = app.layout("text:/word79/")!;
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
    await app.waitFor("id:reply-pending", { timeout: 10_000 });
    expect(joined(app).includes("Pick B.")).toBe(false);
    await app.waitFor("text:Pick B.", { timeout: 10_000 });
    expect(app.shows("id:reply-pending")).toBe(false);
  });
});

describe("the chat card", () => {
  test("Apps opens the launcher, and Chats resumes the same conversation", async () => {
    const app = await harness({ replies: [codexReplies.text("Hello there.")] });
    await ask(app, "Hi");
    await app.waitFor("text:Hello there.", { timeout: 10_000 });
    await app.press("id:nav-apps");
    await app.waitFor("text:Hi", { state: "gone" });
    expect(app.shows("text:Your apps")).toBe(true);
    await app.press("id:nav-chats");
    await app.waitFor("text:Hello there.");
  });

  test("switching to Activity keeps the conversation available", async () => {
    const app = await harness({ replies: [codexReplies.text("Hello there.")] });
    await ask(app, "Hi");
    await app.waitFor("text:Hello there.", { timeout: 10_000 });
    await app.press("id:nav-activity");
    await app.waitFor("text:Hello there.", { state: "gone" });
    await app.waitFor("id:activity-page");
    await app.press("id:nav-chats");
    await app.waitFor("text:Hello there.");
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
    await app.waitFor("id:nav-apps", { timeout: 10_000 });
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
    // Once in its bubble, once as the card's title: the message wasn't repeated.
    expect(app.count("text:Hello")).toBe(2);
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

describe("Conversations", () => {
  test("groups by local day, searches across groups, and starts a new conversation from history", async () => {
    const files = FakeHostFiles.backing();
    const day = new Date();
    day.setDate(day.getDate() - 1);
    day.setHours(12, 0, 0, 0);
    let now = day.getTime();
    const store = createConversationStore(new FakeHostFiles(files), { defaultChoice: DEFAULT_CHOICE, now: () => now });
    const past = await store.create();
    await store.rename(past.id, "Plan a trip");
    now = Date.now();
    const one = await store.create();
    const two = await store.create();
    await store.rename(one.id, "Plan a garden");
    await store.rename(two.id, "Focus timer");
    await store.setTurnInFlight(two.id, false, { app: null, failed: true });

    const app = await harness({}, files);
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.waitFor("id:conversation-list >> text:Yesterday");
    expect(app.count("id:conversation-list >> text:Today")).toBe(1);
    expect(app.shows(`id:conversation-${two.id} >> text:Error`)).toBe(true);
    await app.type("id:conversation-search", "trip");
    await app.waitFor("id:conversation-list >> text:Today", { state: "gone" });
    expect(app.shows(`id:conversation-${past.id}`)).toBe(true);
    await app.press("id:history-new-chat");
    await app.waitFor("id:conversation-search", { state: "gone" });
    await app.waitFor("id:chat-input");
  });

  test("survive a restart: the drawer lists them, one opens with every message, and continuing it sends the reasoning back", async () => {
    const files = FakeHostFiles.backing();
    const first = await harness({ replies: [codexReplies.reasoning("Think it over.", "Answer one.")] }, files);
    await ask(first, "First question");
    await first.waitFor("text:Answer one.", { timeout: 10_000 });
    await first.waitFor("label:Stop", { state: "gone", timeout: 10_000 });

    // A restart: a new Host over the same files.
    const app = await harness({ replies: [codexReplies.text("Answer two.", { id: "2" })] }, files);
    expect(app.shows("text:Answer one.")).toBe(false);
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.press("text:First question");
    await app.waitFor("text:Answer one.");
    expect(app.shows("text:First question")).toBe(true);
    await app.type("id:chat-input", "Second question");
    await app.press("id:chat-send");
    await app.waitFor("text:Answer two.", { timeout: 10_000 });
    const { lastBody } = await stats(app);
    expect(lastBody).toContain("First question");
    expect(lastBody).toContain("Answer one.");
    // The first reply's encrypted reasoning item goes back verbatim.
    expect(lastBody).toContain("enc-1");
    expect(lastBody).toContain("Second question");
  });

  test("a message from home starts a new Conversation, titled by its first message; the drawer lists them newest first", async () => {
    const app = await harness({ replies: [codexReplies.text("One.", { id: "1" }), codexReplies.text("Two.", { id: "2" })] });
    await ask(app, "  Plan a  trip   to Lisbon ");
    await app.waitFor("text:One.", { timeout: 10_000 });
    await app.waitFor("id:chat-title");
    await app.waitUntil(() => app.texts().includes("Plan a trip to Lisbon"));
    await ask(app, "Budget for groceries");
    await app.waitFor("text:Two.", { timeout: 10_000 });
    // A new Conversation: the first one's messages aren't in it.
    expect(app.shows("text:One.")).toBe(false);
    await app.press("id:nav-apps");
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.waitFor("text:Plan a trip to Lisbon");
    const newer = app.layout("id:conversation-list >> text:Budget for groceries")!;
    const older = app.layout("id:conversation-list >> text:Plan a trip to Lisbon")!;
    expect(newer.y < older.y).toBe(true);
    // Opening the older one resumes it.
    await app.press("text:Plan a trip to Lisbon");
    await app.waitFor("text:One.");
    expect(app.shows("text:Two.")).toBe(false);
  });

  test("a Conversation still answering opens from the drawer as it is, its reply still streaming", async () => {
    const app = await harness({ replies: [slow(150), codexReplies.text("Other.", { id: "2" })] });
    await ask(app, "Long story");
    await app.waitUntil(() => joined(app).includes("word5"), { timeout: 10_000 });
    await ask(app, "Something else");
    await app.waitFor("text:Other.", { timeout: 10_000 });
    await app.press("id:nav-apps");
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.press("text:Long story");
    await app.waitUntil(() => joined(app).includes("word149"), { timeout: 10_000 });
    await app.waitFor("label:Stop", { state: "gone", timeout: 10_000 });
    expect(app.count("text:Long story")).toBe(2);
  });

  test("a long press renames a Conversation, and the name sticks across a restart", async () => {
    const files = FakeHostFiles.backing();
    const shown: { title?: string | null; presentation?: string }[] = [];
    const modules = {
      "nsh/base": {
        "AlertDialog.show": (options: { title?: string | null; presentation?: string; input?: unknown }) => {
          shown.push({ title: options.title, presentation: options.presentation });
          if (options.presentation === "actionSheet") return { action: "rename", value: null };
          return { action: "rename", value: "  Lisbon   trip " };
        },
      },
    };
    const app = await harness({ replies: [codexReplies.text("Sure.")] }, files, { modules });
    await ask(app, "Plan a trip to Lisbon");
    await app.waitFor("text:Sure.", { timeout: 10_000 });
    await app.press("id:nav-apps");
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.longPress("id:conversation-list >> text:Plan a trip to Lisbon");
    await app.waitFor("text:Lisbon trip");
    expect(shown).toEqual([
      { title: "Plan a trip to Lisbon", presentation: "actionSheet" },
      { title: "Rename Conversation", presentation: undefined },
    ]);
    // The open chat takes the new title too.
    await app.press("id:conversation-list >> text:Lisbon trip");
    await app.waitFor("text:Sure.");
    expect(app.texts().filter((t) => t === "Lisbon trip" || t === "Plan a trip to Lisbon")).toEqual(["Lisbon trip", "Plan a trip to Lisbon"]);

    const restarted = await harness({}, files);
    await restarted.press("id:nav-chats");
    await restarted.press("id:history");
    await restarted.waitFor("text:Lisbon trip");
    expect(restarted.shows("text:Plan a trip to Lisbon")).toBe(false);
  });

  test("a long press deletes a Conversation after asking; Cancel keeps it", async () => {
    const files = FakeHostFiles.backing();
    const app = await harness({ replies: [codexReplies.text("Sure.")] }, files);
    await ask(app, "Delete me later");
    await app.waitFor("text:Sure.", { timeout: 10_000 });
    await app.press("id:nav-chats");
    await app.press("id:history");
    let answer = "Cancel";
    app.onDialog((dialog) => (dialog.sheet ? "Delete" : answer));
    await app.longPress("id:conversation-list >> text:Delete me later");
    expect(app.dialogs().map((d) => d.title)).toEqual(["Delete me later", "Delete “Delete me later”?"]);
    expect(app.shows("text:Delete me later")).toBe(true);
    answer = "Delete";
    await app.longPress("id:conversation-list >> text:Delete me later");
    await app.waitFor("text:/No conversations yet/");

    const restarted = await harness({}, files);
    await restarted.press("id:nav-chats");
    await restarted.press("id:history");
    await restarted.waitFor("text:/No conversations yet/");
    expect([...files.keys()].filter((path) => path.endsWith(".jsonl"))).toEqual([]);
  });
});
