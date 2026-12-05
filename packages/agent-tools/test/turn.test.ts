// One Agent turn end to end, off the device: the real turn runner (Pi 1.7.0) over scripted Codex SSE,
// with the real tools over fake AppStore/Builder/Runtime, builds the fixture Mini App (a three-file
// budget tracker, test/fixtures/build-budget-tracker.json) the way the model would: create_app, one
// write_file per file, run_draft, then a short reply.
import { describe, expect, test } from "nsh/test";
import type { AgentTool, JsonObject, TurnEvent, TurnOutcome } from "@morph0/contracts";
import { codexReplies, FakeAppStore, FakeBuilder, FakeProviderAuth, FakeRuntime, scriptedCodex } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";
import { createTurnRunner } from "@morph0/turn-runner";
import { createAgentTools, doneCard, systemPrompt } from "../index";
import fixture from "./fixtures/build-budget-tracker.json";

type Step = { tool: string; args: JsonObject } | { text: string };

/** The fixture's steps as Codex replies: one function call per request, then the answer. */
function replies(steps: readonly Step[]): ScriptedReply[] {
  return steps.map((step, i) => ("tool" in step ? codexReplies.toolCall({ name: step.tool, args: step.args, callId: `call_${i}` }, { id: `${i}` }) : codexReplies.text(step.text, { id: `${i}` })));
}

async function turn(steps: readonly Step[], text: string, setUp: (runtime: FakeRuntime) => void = () => {}) {
  const auth = new FakeProviderAuth();
  await auth.signIn(() => auth.approve());
  const codex = scriptedCodex(replies(steps));
  const apps = new FakeAppStore();
  const builder = new FakeBuilder();
  const runtime = new FakeRuntime(apps, builder);
  setUp(runtime);
  const agent = createAgentTools({ apps, builder, runtime, writeData: (update) => apps.updateData(update), conversationId: "c1", confirmDiscard: async () => false });
  const runner = createTurnRunner({ auth, fetch: codex.fetch, stallTimeoutMs: 2000 });
  const events: TurnEvent[] = [];
  const outcome: TurnOutcome = await runner.run(
    { messages: [], input: { text }, choice: { model: "gpt-6-luna", effort: "medium" }, systemPrompt: systemPrompt(), tools: Object.values(agent.tools) as AgentTool[] },
    (e) => events.push(e),
  );
  agent.releaseLocks();
  return { outcome, events, apps, codex, agent };
}

describe("a scripted turn builds the fixture Mini App", () => {
  test("create_app, its files, run_draft, a reply: a Draft-only Mini App that builds and runs", async () => {
    const { outcome, events, apps, codex } = await turn(fixture.steps as Step[], fixture.ask);
    expect(outcome.status).toBe("completed");

    const ends = events.filter((e): e is Extract<TurnEvent, { type: "tool_end" }> => e.type === "tool_end");
    expect(ends.map((e) => e.name)).toEqual(["create_app", "write_file", "write_file", "write_file", "write_file", "run_draft"]);
    expect(ends.filter((e) => e.isError)).toEqual([]);
    // What the chat shows for them, one line each.
    const starts = events.filter((e): e is Extract<TurnEvent, { type: "tool_start" }> => e.type === "tool_start");
    const cards = ends.map((e, i) => doneCard(e.name, starts[i].args, e).text);
    expect(cards).toEqual([
      "Created **Budget Tracker**",
      "Wrote `lib/money.ts`",
      "Wrote `components/EntryRow.tsx`",
      "Wrote `components/AddButton.tsx`",
      "Wrote `App.tsx`",
      "Built and ran: no errors",
    ]);
    expect(events.filter((e) => e.type === "text_delta").map((e) => (e as { delta: string }).delta).join("")).toContain("I built **Budget Tracker**");

    const [app] = await apps.list();
    expect(app).toMatchObject({ id: "budget-tracker", name: "Budget Tracker", hasDraft: true, hasStable: false });
    expect(await apps.listFiles("budget-tracker", "draft")).toEqual(["App.tsx", "components/AddButton.tsx", "components/EntryRow.tsx", "lib/money.ts"]);
    const appTsx = (fixture.steps as Step[]).find((s) => "tool" in s && s.args.path === "App.tsx") as unknown as { args: { content: string } };
    expect(await apps.readFile("budget-tracker", "draft", "App.tsx")).toBe(appTsx.args.content);

    // Every request offered the Agent its tools and instructions; each tool result went back to the model.
    // Pi 1.7.0 sends the tools as an `additional_tools` input item, the instructions as the first message.
    const first = JSON.stringify(codex.requests()[0].body);
    for (const name of ["create_app", "write_file", "edit_file", "run_draft", "nsh_docs"]) expect(first).toContain(`"name":"${name}"`);
    expect(first).toContain("You are the Agent inside Morph0");
    const last = JSON.stringify(codex.requests()[codex.requests().length - 1].body);
    expect(last).toContain("The Draft builds and runs without errors.");
  });

  test("a plain question is answered without tools: the turn makes no Mini App", async () => {
    const { outcome, events, apps } = await turn([{ text: "Paris is the capital of France." }], "What's the capital of France?");
    expect(outcome.status).toBe("completed");
    expect(events.some((e) => e.type === "tool_start")).toBe(false);
    expect(await apps.list()).toEqual([]);
  });
});

describe("the stopping rule in a scripted turn", () => {
  const broken = `import { mount, Text } from "nsh";\nthrow new Error("still-broken");\nmount(() => <Text>x</Text>);\n`;
  const steps: Step[] = [
    { tool: "create_app", args: { name: "Broken", description: "Never runs.", icon: { emoji: "💥", color: "#aa2222" }, capabilities: ["storage"] } },
    { tool: "write_file", args: { app: "broken", path: "App.tsx", content: broken } },
    ...Array.from({ length: 5 }, (): Step => ({ tool: "run_draft", args: { app: "broken" } })),
    // The model tries once more anyway: refused.
    { tool: "edit_file", args: { app: "broken", path: "App.tsx", edits: [{ oldText: "still-broken", newText: "fixed?" }] } },
    { text: "I stopped after 5 failed runs: App.tsx still throws `still-broken` at line 2. Say \"keep trying\" and I'll go on." },
  ];

  test("after 5 failed run_drafts the Agent is told to stop, further changes are refused, and the turn ends with its report", async () => {
    const { outcome, events, apps, codex } = await turn(steps, "Build me something broken", (runtime) =>
      runtime.scriptView("broken", { throws: { message: "Error: still-broken", marker: "still-broken" } }),
    );
    expect(outcome.status).toBe("completed");
    const ends = events.filter((e): e is Extract<TurnEvent, { type: "tool_end" }> => e.type === "tool_end");
    const runs = ends.filter((e) => e.name === "run_draft");
    expect(runs.length).toBe(5);
    expect(runs.map((r) => (r.details as { stopped?: boolean }).stopped === true)).toEqual([false, false, false, false, true]);
    expect(runs[4].text).toContain("stop now");
    const refused = ends[ends.length - 1];
    expect(refused).toMatchObject({ name: "edit_file", isError: true });
    expect(refused.text).toContain("Stopped after 5 failed build/run cycles");
    expect(await apps.readFile("broken", "draft", "App.tsx")).toBe(broken);
    // The model saw the stop, and the refusal, before its last word.
    const last = JSON.stringify(codex.requests()[codex.requests().length - 1].body);
    expect(last).toContain("stop now");
    expect(last).toContain("Stopped after 5 failed build/run cycles");
    expect(events.filter((e) => e.type === "text_delta").map((e) => (e as { delta: string }).delta).join("")).toContain("keep trying");
  });

  test("a turn that wrote files and never ran them leaves them for the turn-end auto-run", async () => {
    const { agent } = await turn([steps[0], steps[1], { text: "Done." }], "Build me something");
    expect(agent.unrun()).toEqual(["broken"]);
  });
});
