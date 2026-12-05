// Turns survive backgrounding (#26), headless: the Host UI (test/chat-harness.tsx, real turn runner over
// scripted Codex SSE, real Conversation store over a fake Kotlin files.*) keeps the shell's foreground
// service running exactly while a turn is in flight, and a turn whose process died is offered again as
// "Continue?" when its Conversation is reopened.
import { describe, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { codexReplies, createFakeHost, FakeHostFiles } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";
import type { Json } from "@morph0/contracts";

const HARNESS = "./test/chat-harness.tsx";

/** Kotlin's files.* over in-memory storage and the shell's turn service, every call checked against the host.call schemas. */
function kotlin(backing: Map<string, string>) {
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

/** The Host UI on home. Opening it again over the same `files` is a restart. */
async function harness(replies: ScriptedReply[], files: Map<string, string> = FakeHostFiles.backing()) {
  const app = await open(HARNESS, { host: { params: { replies, stallTimeoutMs: 300 }, handlers: kotlin(files) } });
  await app.waitFor("id:nav-apps");
  return app;
}

async function ask(app: App, text: string) {
  await app.press("id:nav-apps");
  await app.press("id:create-app");
  await app.type("id:chat-input", text);
  await app.press("id:chat-send");
}

/** What the Host asked of the shell's foreground service, in order: true starts it, false stops it. */
const service = (app: App) => app.host.calls().filter((c) => c.name === "shell.turnService").map((c) => (c.data as { running: boolean }).running);

function slow(n: number, id = "1"): ScriptedReply {
  return { ...(codexReplies.long(n, { id }) as Extract<ScriptedReply, { kind: "stream" }>), chunkBytes: 60, delayMs: 15 };
}

const joined = (app: App) => app.texts().join(" ");

describe("the 'Morph0 is working…' service", () => {
  test("runs only while a turn is in flight, and stops when it ends", async () => {
    const app = await harness([slow(120)]);
    expect(service(app)).toEqual([]);
    await ask(app, "Tell me a story");
    await app.waitUntil(() => joined(app).includes("word5"), { timeout: 10_000 });
    expect(service(app)).toEqual([true]);
    await app.waitFor("label:Stop", { state: "gone", timeout: 10_000 });
    expect(joined(app)).toContain("word119");
    expect(service(app)).toEqual([true, false]);
  });

  test("stays on while any Conversation is answering, and stops after the last one", async () => {
    const app = await harness([slow(150), codexReplies.text("Other.", { id: "2" })]);
    await ask(app, "Long story");
    await app.waitUntil(() => joined(app).includes("word5"), { timeout: 10_000 });
    await ask(app, "Something else");
    await app.waitFor("text:Other.", { timeout: 10_000 });
    // The second turn ended, the first is still going: the service stays.
    expect(service(app)).toEqual([true]);
    await app.press("id:nav-apps");
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.press("text:Long story");
    await app.waitFor("label:Stop", { state: "gone", timeout: 10_000 });
    expect(service(app)).toEqual([true, false]);
  });

  test("stops when a turn is stopped or fails", async () => {
    const app = await harness([slow(400), codexReplies.stall("Partial", { id: "2" })]);
    await ask(app, "Write a long story");
    await app.waitUntil(() => joined(app).includes("word3"), { timeout: 10_000 });
    await app.press("label:Stop");
    await app.waitFor("text:Stopped");
    expect(service(app)).toEqual([true, false]);
    await app.type("id:chat-input", "Again");
    await app.press("id:chat-send");
    await app.waitFor("text:/No reply from ChatGPT/", { timeout: 10_000 });
    expect(service(app)).toEqual([true, false, true, false]);
  });
});

describe("a turn killed with the process", () => {
  test("is offered again as 'Continue?', which answers from the saved Conversation", async () => {
    const files = FakeHostFiles.backing();
    const first = await harness([codexReplies.text("Answer one.", { id: "1" }), slow(200, "2")], files);
    await ask(first, "First question");
    await first.waitFor("text:Answer one.", { timeout: 10_000 });
    await first.waitFor("label:Stop", { state: "gone", timeout: 10_000 });
    await first.type("id:chat-input", "Second question");
    await first.press("id:chat-send");
    await first.waitUntil(() => joined(first).includes("word5"), { timeout: 10_000 });
    // Android kills the process here: what was on disk at that moment is all that's left.
    const killed = new Map(files);

    const app = await harness([codexReplies.text("Answer two.", { id: "3" })], killed);
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.press("text:First question");
    await app.waitFor("text:Continue?");
    expect(joined(app)).toContain("Morph0 was closed before this reply finished.");
    expect(joined(app)).toContain("Answer one.");
    // The reply that was streaming is not kept: Continue asks for it again.
    expect(joined(app).includes("word5")).toBe(false);
    await app.press("text:Continue?");
    await app.waitFor("text:Answer two.", { timeout: 10_000 });
    expect(app.shows("text:Continue?")).toBe(false);
    expect(app.count("text:Second question")).toBe(1);
    expect(service(app)).toEqual([true, false]);
    await app.host.send("test.stats");
    const { requests, lastBody } = JSON.parse(app.storage().stats!) as { requests: number; lastBody: string };
    expect(requests).toBe(1);
    // The saved items go back verbatim, the interrupted question once.
    expect(lastBody).toContain("First question");
    expect(lastBody).toContain("Answer one.");
    expect(lastBody.split("Second question").length - 1).toBe(1);

    // Answered: after another restart, nothing is offered.
    const again = await harness([], killed);
    await again.press("id:nav-chats");
    await again.press("id:history");
    await again.press("text:First question");
    await again.waitFor("text:Answer two.");
    expect(again.shows("text:Continue?")).toBe(false);
  });

  test("a Conversation whose turn ended before the restart offers nothing", async () => {
    const files = FakeHostFiles.backing();
    const first = await harness([codexReplies.text("Done.")], files);
    await ask(first, "Quick question");
    await first.waitFor("text:Done.", { timeout: 10_000 });
    await first.waitFor("label:Stop", { state: "gone", timeout: 10_000 });

    const app = await harness([], files);
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.press("text:Quick question");
    await app.waitFor("text:Done.");
    expect(app.shows("text:Continue?")).toBe(false);
  });

  test("asking something else instead keeps the interrupted question in the Conversation", async () => {
    const files = FakeHostFiles.backing();
    const first = await harness([slow(200)], files);
    await ask(first, "Interrupted question");
    await first.waitUntil(() => joined(first).includes("word5"), { timeout: 10_000 });
    const killed = new Map(files);

    const app = await harness([codexReplies.text("Both answered.", { id: "2" })], killed);
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.press("text:Interrupted question");
    await app.waitFor("text:Continue?");
    await app.type("id:chat-input", "Another question");
    await app.press("id:chat-send");
    await app.waitFor("text:Both answered.", { timeout: 10_000 });
    expect(app.shows("text:Continue?")).toBe(false);
    await app.host.send("test.stats");
    const { lastBody } = JSON.parse(app.storage().stats!) as { lastBody: string };
    expect(lastBody).toContain("Interrupted question");
    expect(lastBody).toContain("Another question");
  });
});
