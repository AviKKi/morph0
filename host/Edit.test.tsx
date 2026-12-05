// Edit an existing Mini App safely with Draft and Keep (#31), headless. The whole Host UI with its real turn
// runner over scripted Codex SSE and the Agent's real tools over fake Mini Apps (test/chat-harness.tsx);
// Kotlin's "Edit with chat" button and Back come as runtime.action events, as MainActivity sends them.
import { describe, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { codexReplies, createFakeHost, FakeHostFiles } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";
import type { Json, JsonObject } from "@morph0/contracts";

type Step = { tool: string; args: JsonObject } | { text: string };
type Stats = {
  lastBody: string;
  requests: number;
  opened: string[];
  shown: { app: string; version: string } | null;
  apps: { id: string; hasStable: boolean; hasDraft: boolean }[];
};

const V1 = `import { mount, Text } from "nsh";\nimport { label } from "./lib/label";\nmount(() => <Text>{label}</Text>);\n`;
const LABEL = (v: string) => `export const label = "${v}";\n`;

function replies(steps: readonly Step[]): ScriptedReply[] {
  return steps.map((step, i) => ("tool" in step ? codexReplies.toolCall({ name: step.tool, args: step.args, callId: `call_${i}` }, { id: `${i}` }) : codexReplies.text(step.text, { id: `${i}` })));
}

function kotlinFiles() {
  const files = new FakeHostFiles();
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

/** The Host UI on home with Budget kept once (App.tsx and lib/label.ts, real data), and maybe a Draft pending. */
async function harness(steps: readonly Step[], draft?: Record<string, string>) {
  const app = await open("./test/chat-harness.tsx", { host: { params: { replies: replies(steps), agentTools: true, stallTimeoutMs: 3000 }, handlers: kotlinFiles() } });
  await app.waitFor("id:nav-apps");
  await app.host.send("test.seed", { name: "Budget", files: { "App.tsx": V1, "lib/label.ts": LABEL("v1") }, data: { entries: "[1]" }, draft: draft ?? {} });
  await app.waitFor("id:app-budget");
  return app;
}

async function stats(app: App): Promise<Stats> {
  await app.host.send("test.stats");
  return JSON.parse(app.storage().stats!) as Stats;
}

/** Waits until the stats say so (app.waitUntil takes only a synchronous check). */
async function until(app: App, check: (s: Stats) => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check(await stats(app))) return;
    await app.wait(20);
  }
  throw new Error(`never happened; stats: ${JSON.stringify(await stats(app))}`);
}

/** Kotlin's Edit with chat (or Back) over the shown Mini App. */
const action = (app: App, version: string, name: string) => app.host.send("runtime.action", { app: "budget", version, action: name });

describe("Edit with chat", () => {
  test("starts a new Conversation about the app, with its id, app.json and file list in context; the edit makes a Draft that the card keeps", async () => {
    const steps: Step[] = [
      { text: "Hi." },
      { tool: "edit_file", args: { app: "budget", path: "lib/label.ts", edits: [{ oldText: '"v1"', newText: '"v2"' }] } },
      { tool: "run_draft", args: { app: "budget" } },
      { tool: "propose_keep", args: { app: "budget" } },
      { text: "Changed the label to v2." },
    ];
    const app = await harness(steps);
    // A Conversation already on the chat card: Edit with chat still starts a new one.
    await app.press("id:create-app");
    await app.type("id:chat-input", "hello");
    await app.press("id:chat-send");
    await app.waitFor("text:Hi.", { timeout: 10_000 });
    await app.press("id:nav-apps");

    await app.press("id:app-budget");
    await until(app, (s) => s.shown?.version === "stable");
    await action(app, "stable", "edit_with_chat");
    await app.waitFor("id:chat-editing");
    expect(app.shows("text:/Ask for a change to Budget/")).toBe(true);
    expect(app.count("id:tool-card")).toBe(0);
    // The app's view closed for the chat.
    expect((await stats(app)).shown).toBe(null);

    await app.type("id:chat-input", "Make the label v2");
    await app.press("id:chat-send");
    await app.waitFor("id:ready-to-keep-budget", { timeout: 15_000 });
    const s = await stats(app);
    expect(s.lastBody).toContain("<editing_app>");
    expect(s.lastBody).toContain("(id `budget`)");
    expect(s.lastBody).toContain('\\"capabilities\\": [');
    expect(s.lastBody).toContain("Files (Stable, no Draft yet):\\n- App.tsx\\n- lib/label.ts");
    // Only the edit made the Draft; Stable is untouched until Keep.
    expect(s.apps).toEqual([{ id: "budget", hasStable: true, hasDraft: true }]);
    await app.waitFor("text:Draft pending");
    await app.press("label:Draft options");
    expect(app.shows("id:discard-budget")).toBe(true);

    await app.press("id:keep-budget");
    await app.waitFor("text:Kept");
    expect(app.shows("id:ready-to-keep-budget")).toBe(false);
    expect((await stats(app)).apps).toEqual([{ id: "budget", hasStable: true, hasDraft: false }]);
  });

  test("Discard on the chat's card asks first, then leaves only Stable", async () => {
    const steps: Step[] = [
      { tool: "write_file", args: { app: "budget", path: "lib/label.ts", content: LABEL("broken") } },
      { text: "Done." },
    ];
    const app = await harness(steps);
    await app.press("id:app-budget");
    await action(app, "stable", "edit_with_chat");
    await app.type("id:chat-input", "Break it");
    await app.press("id:chat-send");
    await app.waitFor("id:miniapp-card-budget", { timeout: 10_000 });
    await app.press("label:Draft options");

    app.onDialog(() => "Cancel");
    await app.press("id:discard-budget");
    expect(app.dialogs().map((d) => d.title)).toEqual(["Discard the Draft of Budget?"]);
    expect((await stats(app)).apps).toEqual([{ id: "budget", hasStable: true, hasDraft: true }]);

    app.onDialog(() => "Discard");
    await app.press("label:Draft options");
    await app.press("id:discard-budget");
    await app.waitFor("text:Kept");
    expect((await stats(app)).apps).toEqual([{ id: "budget", hasStable: true, hasDraft: false }]);
  });
});

describe("the Draft strip", () => {
  test("a Stable with a Draft pending says so in the launcher, opens Stable, and offers Try Draft", async () => {
    const app = await harness([], { "lib/label.ts": LABEL("v2") });
    await app.waitFor("id:draft-budget");
    await app.press("id:app-budget");
    await app.waitFor("id:draft-strip");
    expect((await stats(app)).shown).toEqual({ app: "budget", version: "stable" });
    expect(app.shows("id:draft-strip >> text:Draft pending")).toBe(true);
    expect(app.shows("id:strip-keep")).toBe(false);

    await app.press("id:strip-try-draft");
    await app.waitFor("id:strip-keep");
    expect((await stats(app)).shown).toEqual({ app: "budget", version: "draft" });
    expect(app.shows("id:strip-discard")).toBe(true);
    expect(app.shows("id:strip-reset")).toBe(true);

    // Back in Kotlin closes the view: no strip over the launcher.
    await action(app, "draft", "back");
    await app.waitFor("id:draft-strip", { state: "gone" });
  });

  test("Keep on the strip: the Draft becomes Stable and opens on the real data; the strip goes", async () => {
    const app = await harness([], { "lib/label.ts": LABEL("v2") });
    await app.press("id:app-budget");
    await app.press("id:strip-try-draft");
    await app.press("id:strip-keep");
    await app.waitFor("id:draft-strip", { state: "gone" });
    const s = await stats(app);
    expect(s.shown).toEqual({ app: "budget", version: "stable" });
    expect(s.opened.slice(-1)).toEqual(["budget:stable"]);
    expect(s.apps).toEqual([{ id: "budget", hasStable: true, hasDraft: false }]);
    await app.waitFor("id:draft-budget", { state: "gone" });
  });

  test("Discard and reset Draft data ask first; Discard goes back to Stable", async () => {
    const app = await harness([], { "lib/label.ts": LABEL("v2") });
    await app.press("id:app-budget");
    await app.press("id:strip-try-draft");
    await app.waitFor("id:strip-reset");

    app.onDialog(() => "Reset");
    await app.press("id:strip-reset");
    expect(app.dialogs().map((d) => d.title)).toEqual(["Reset Draft data?"]);
    await until(app, (s) => s.opened.join(",") === "budget:stable,budget:draft,budget:draft");
    expect((await stats(app)).shown).toEqual({ app: "budget", version: "draft" });

    app.onDialog(() => "Cancel");
    await app.press("id:strip-discard");
    expect((await stats(app)).apps).toEqual([{ id: "budget", hasStable: true, hasDraft: true }]);
    app.onDialog(() => "Discard");
    await app.press("id:strip-discard");
    await app.waitFor("id:draft-strip", { state: "gone" });
    const s = await stats(app);
    expect(s.apps).toEqual([{ id: "budget", hasStable: true, hasDraft: false }]);
    expect(s.shown).toEqual({ app: "budget", version: "stable" });
  });
});
