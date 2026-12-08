// The Agent builds a Mini App from chat (#30), headless: the Host UI with its real turn runner over
// scripted Codex SSE and the Agent's real tools over fake Mini Apps (test/chat-harness.tsx with
// `agentTools`), asked from home. The script is the fixture build (packages/agent-tools/test/fixtures).
import { describe, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { codexReplies, createFakeHost, FakeBuilder, FakeHostFiles } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";
import type { Json, JsonObject } from "@morph0/contracts";
import fixture from "../packages/agent-tools/test/fixtures/build-budget-tracker.json";
import { SCRIPT_PATH, scriptedAgent } from "./scripted-agent";

type Step = { tool: string; args: JsonObject } | { text: string };
type Stats = { requests: number; opened: string[]; apps: { id: string; hasStable: boolean; hasDraft: boolean }[] };

function replies(steps: readonly Step[]): ScriptedReply[] {
  return steps.map((step, i) => ("tool" in step ? codexReplies.toolCall({ name: step.tool, args: step.args, callId: `call_${i}` }, { id: `${i}` }) : codexReplies.text(step.text, { id: `${i}` })));
}

function kotlinFiles(backing = FakeHostFiles.backing()) {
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

/** The Host UI on home; opening it again over the same `files` is a restart. */
async function harness(steps: readonly Step[], files = FakeHostFiles.backing()) {
  const app = await open("./test/chat-harness.tsx", { host: { params: { replies: replies(steps), agentTools: true, stallTimeoutMs: 3000 }, handlers: kotlinFiles(files) } });
  await app.waitFor("id:nav-apps");
  return app;
}

async function stats(app: App): Promise<Stats> {
  await app.host.send("test.stats");
  return JSON.parse(app.storage().stats!) as Stats;
}

describe("the Agent builds a new Mini App from chat", () => {
  test("tool activity shows as one-line cards, and the turn ends with a Mini App card that opens the Draft and keeps it", async () => {
    const app = await harness(fixture.steps as Step[]);
    await app.press("id:create-app");
    await app.type("id:chat-input", fixture.ask);
    await app.press("id:chat-send");

    await app.waitFor("id:miniapp-card-budget-tracker", { timeout: 15_000 });
    await app.press("id:activity-toggle");
    // One card per tool call, in words.
    await app.waitFor("text:/Created.*Budget Tracker/", { timeout: 15_000 });
    await app.waitFor("text:/Built and ran: no errors/", { timeout: 15_000 });
    const texts = app.texts().join("\n");
    for (const line of ["Wrote lib/money.ts", "Wrote components/EntryRow.tsx", "Wrote components/AddButton.tsx", "Wrote App.tsx"]) {
      expect(texts.replace(/`/g, "")).toContain(line);
    }
    expect(app.count("id:tool-card")).toBe(6);

    // The reply, then the Mini App card: never kept yet, so a Draft.
    await app.waitFor("id:miniapp-card-budget-tracker", { timeout: 15_000 });
    expect(app.shows("text:/I built/")).toBe(true);
    await app.waitFor("text:Draft: not kept yet");
    await app.press("id:nav-apps");
    await app.waitFor("id:draft-budget-tracker");
    await app.press("id:nav-chats");
    expect((await stats(app)).apps).toEqual([{ id: "budget-tracker", hasStable: false, hasDraft: true }]);

    await app.press("id:open-budget-tracker");
    await app.wait(50);
    expect((await stats(app)).opened).toEqual(["budget-tracker:draft"]);
    // Preview shows the Mini App, and Chats returns to the conversation.
    await app.waitFor("id:keep-budget-tracker", { state: "gone" });
    await app.press("id:nav-chats");

    await app.press("id:keep-budget-tracker");
    await app.waitFor("text:Kept");
    expect(app.shows("id:keep-budget-tracker")).toBe(false);
    await app.press("id:nav-apps");
    await app.waitFor("id:app-budget-tracker");
    expect((await stats(app)).apps).toEqual([{ id: "budget-tracker", hasStable: true, hasDraft: false }]);
  });

  test("a plain question gets a plain answer: no tool cards, no Mini App card", async () => {
    const app = await harness([{ text: "Paris is the capital of France." }]);
    await app.press("id:create-app");
    await app.type("id:chat-input", "What's the capital of France?");
    await app.press("id:chat-send");
    await app.waitFor("text:/Paris is the capital/", { timeout: 10_000 });
    await app.waitFor("label:Stop", { state: "gone", timeout: 10_000 });
    expect(app.count("id:tool-card")).toBe(0);
    expect((await stats(app)).apps).toEqual([]);
  });

  test("a Conversation reopened after a restart shows its tool cards again", async () => {
    const files = FakeHostFiles.backing();
    const first = await harness(fixture.steps as Step[], files);
    await first.press("id:create-app");
    await first.type("id:chat-input", fixture.ask);
    await first.press("id:chat-send");
    await first.waitFor("id:miniapp-card-budget-tracker", { timeout: 15_000 });
    await first.waitFor("label:Stop", { state: "gone" });
    await first.wait(200);

    const app = await harness([], files);
    // The harness keeps the conversation files across opens. Re-seed its in-memory Mini App store.
    await app.host.send("test.seed", { name: "Budget Tracker", files: {}, draft: { "App.tsx": "// Draft" } });
    await app.press("id:nav-chats");
    await app.press("id:history");
    await app.waitFor("id:conversation-list >> text:Budget Tracker · Draft pending");
    await app.press(`text:${fixture.ask}`);
    await app.waitFor("text:/I built/");
    await app.press("id:activity-toggle");
    expect(app.count("id:tool-card")).toBe(6);
    expect(app.shows("text:/Built and ran: no errors/")).toBe(true);
  });
});

describe("the fix loop in chat (#32)", () => {
  const BROKEN = `import { mount, Text } from "nsh";\nthrow new Error("boom-marker");\nmount(() => <Text>x</Text>);\n`;

  test("a turn that wrote files and never ran them ends with the Host's run of the Draft, shown as a card", async () => {
    const app = await harness([
      { tool: "create_app", args: { name: "Quick", description: "x", icon: { emoji: "⚡", color: "#2255aa" }, capabilities: ["storage"] } },
      { tool: "write_file", args: { app: "quick", path: "App.tsx", content: BROKEN.replace('throw new Error("boom-marker");\n', "") } },
      { text: "Done." },
    ]);
    await app.press("id:create-app");
    await app.type("id:chat-input", "Build me a quick app");
    await app.press("id:chat-send");
    await app.waitFor("id:miniapp-card-quick", { timeout: 15_000 });
    await app.press("id:activity-toggle");
    await app.waitFor("text:/Ran the Draft at the end of the turn: no errors/", { timeout: 15_000 });
    expect(app.count("id:tool-card")).toBe(3);
    await app.waitFor("id:miniapp-card-quick");
  });

  test("Ask Agent to fix: the crash card waits in a new Conversation; the user's note goes with it to the Agent", async () => {
    const app = await harness([{ text: "The crash comes from `lib/total.ts` line 4." }]);
    const crash = {
      app: "totals",
      version: "stable",
      error: { message: "Error: total-overflow", stack: "Error: total-overflow\n    at total (lib/total.ts:4:1)" },
      console: [{ level: "log", text: "starting", at: 1 }],
      at: 2,
    };
    await app.host.send("test.crash", crash as unknown as Json);
    await app.waitFor("id:crash-screen");
    await app.press("text:Ask Agent to fix");
    await app.waitFor("id:crash-attachment");
    await app.wait(100);
    expect((await stats(app)).requests).toBe(0);

    await app.type("id:chat-input", "It happens when I add a third number");
    await app.press("id:chat-send");
    await app.waitFor("text:/The crash comes from/", { timeout: 10_000 });
    expect(app.shows("id:crash-attachment")).toBe(false);
    expect(app.shows("id:crash-card >> text:Error: total-overflow")).toBe(true);
    expect(app.shows("text:It happens when I add a third number")).toBe(true);
    const s = (await stats(app)) as Stats & { lastBody: string };
    expect(s.requests).toBe(1);
    for (const part of ["It happens when I add a third number", "total-overflow", "lib/total.ts:4:1", "stable"]) expect(s.lastBody).toContain(part);
  });
});

/**
 * Kotlin for the whole Host (App.tsx): files over memory, the compiler from FakeBuilder, and the
 * runtime's views recorded, `runtime.runHidden` answering as a Draft that ran clean but warned. Every
 * call and reply is checked against the host.call schemas.
 */
function device(backing = FakeHostFiles.backing()) {
  const files = new FakeHostFiles(backing);
  const builder = new FakeBuilder();
  const hidden: unknown[] = [];
  const opened: unknown[] = [];
  const fake = createFakeHost({
    "files.read": ({ path }) => files.read(path),
    "files.write": ({ path, content }) => files.write(path, content),
    "files.append": ({ path, content }) => files.append(path, content),
    "files.list": ({ path }) => files.list(path),
    "files.exists": ({ path }) => files.exists(path),
    "files.remove": ({ path }) => files.remove(path),
    "files.copy": ({ from, to }) => files.copy(from, to),
    "files.move": ({ from, to }) => files.move(from, to),
    "compiler.compile": async ({ path, source }) => {
      const result = await builder.compileFile(path, source);
      return result.ok ? { ok: true, code: source, map: JSON.stringify({ version: 3, sources: [path], sourcesContent: [source], mappings: "" }) } : result;
    },
    "compiler.link": async ({ modules }: { modules: { path: string; map: string }[] }) => {
      const sources = Object.fromEntries(modules.map((m) => [m.path, JSON.parse(m.map).sourcesContent[0] as string]));
      const result = await builder.link(sources);
      return result.ok ? { ok: true, bundle: result.bundle, map: result.sourceMap, warnings: [] } : result;
    },
    "runtime.runHidden": (request) => {
      hidden.push(request);
      return { runtimeError: null, console: [{ level: "warn", text: "unsupported style property boxShadow", at: 1 }] };
    },
    "runtime.open": (request) => void opened.push(request),
    "runtime.close": () => null,
  });
  const names = ["files.read", "files.write", "files.append", "files.list", "files.exists", "files.remove", "files.copy", "files.move", "compiler.compile", "compiler.link", "runtime.runHidden", "runtime.open", "runtime.close"];
  const handlers: Record<string, unknown> = { "host.ping": { pong: true, shell: "test-shell", debug: true } };
  for (const name of names) handlers[name] = (data: Json) => fake.call(name, data);
  return { handlers, files, hidden, opened };
}

describe("the whole Host with the device check's scripted Agent", () => {
  test("a script in the Host's files signs in with a fake session; the Agent builds the fixture through the real store, builder and run_draft", async () => {
    const d = device();
    await d.files.write(SCRIPT_PATH, JSON.stringify({ steps: fixture.steps }));
    const app = await open("./App.tsx", { host: { handlers: d.handlers as never } });
    // Signed in (fake): the launcher, no sign-in screen.
    await app.waitFor("id:nav-apps");
    await app.press("id:create-app");
    await app.type("id:chat-input", fixture.ask);
    await app.press("id:chat-send");
    await app.waitFor("id:miniapp-card-budget-tracker", { timeout: 15_000 });

    // run_draft ran the Draft in Kotlin's hidden view, on Draft data, with its declared Capabilities.
    expect(d.hidden).toEqual([
      { app: "budget-tracker", version: "draft", bundleDir: "apps/budget-tracker/build/draft", dataDir: "apps/budget-tracker/draft-data", capabilities: ["storage"], durationMs: 3000 },
    ]);
    await app.press("id:activity-toggle");
    expect(app.shows("text:/Built and ran: no errors, 1 warning/")).toBe(true);
    expect(await d.files.read("apps/budget-tracker/draft/App.tsx")).toContain("Budget Tracker");
    expect(await d.files.exists("apps/budget-tracker/stable")).toBe(false);
    await app.press("id:nav-apps");
    await app.waitFor("id:draft-budget-tracker");
    await app.press("id:nav-chats");

    await app.waitFor("text:Draft: not kept yet");
    await app.press("id:open-budget-tracker");
    await app.waitUntil(() => d.opened.length === 1);
    expect(d.opened[0]).toMatchObject({ app: "budget-tracker", version: "draft", dataDir: "apps/budget-tracker/draft-data" });
    await app.press("id:nav-chats");
    await app.press("id:keep-budget-tracker");
    await app.waitFor("text:Kept");
    expect(await d.files.read("apps/budget-tracker/stable/App.tsx")).toContain("Budget Tracker");
  });

  test("a release build never runs the script: the Host starts on sign-in, and scriptedAgent reads nothing", async () => {
    const d = device();
    await d.files.write(SCRIPT_PATH, JSON.stringify({ steps: fixture.steps, vision: true, record: true }));
    const handlers = { ...d.handlers, "host.ping": { pong: true, shell: "test-shell", debug: false }, "auth.tokens.load": () => null };
    const app = await open("./App.tsx", { host: { handlers: handlers as never } });
    await app.waitFor("text:Not now");
    expect(app.shows("id:chat-input")).toBe(false);

    const reads: string[] = [];
    const spy = new (class extends FakeHostFiles {
      override read(path: string) {
        reads.push(path);
        return super.read(path);
      }
    })(FakeHostFiles.backing());
    await spy.write(SCRIPT_PATH, JSON.stringify({ steps: fixture.steps, vision: true, record: true }));
    expect(await scriptedAgent(spy, { debug: false })).toBe(null);
    expect(reads).toEqual([]);
    expect(await scriptedAgent(spy, { debug: true })).not.toBe(null);
  });

  test("a broken script is ignored: the Host starts as usual, on sign-in", async () => {
    const d = device();
    await d.files.write(SCRIPT_PATH, "{ not json");
    const handlers = { ...d.handlers, "auth.tokens.load": () => null };
    const app = await open("./App.tsx", { host: { handlers: handlers as never } });
    await app.waitFor("text:Not now");
    expect(app.shows("id:chat-input")).toBe(false);
  });
});
