// The Agent's instructions and the chat's tool cards.
import { describe, expect, test } from "nsh/test";
import { AGENT_TOOL_NAMES } from "@morph0/contracts";
import { FakeAppStore } from "@morph0/contracts/fakes";
import { COMMON_MISTAKES, doneCard, editingContext, NSH_DOCS, runningCard, systemPrompt } from "../index";

describe("systemPrompt", () => {
  const prompt = systemPrompt();

  test("is Pi-shaped: a preamble, then tagged sections for tools, rules, Mini App rules, NSH and the Bridge", () => {
    for (const tag of ["tools", "rules", "mini_apps", "nsh", "bridge"]) {
      expect(prompt).toContain(`<${tag}>`);
      expect(prompt).toContain(`</${tag}>`);
    }
    expect(prompt.startsWith("You are the Agent inside Morph0")).toBe(true);
    for (const name of AGENT_TOOL_NAMES) expect(prompt).toContain(`- ${name}: `);
  });

  test("answers plain questions without tools and builds only when asked", () => {
    expect(prompt).toContain("Use the Mini App tools only when the user asks you to build or change an app");
    expect(prompt).toContain("Plain questions get plain answers: no tools.");
  });

  test("carries the Bridge .d.ts and the Mini App rules", () => {
    expect(prompt).toContain('declare module "morph0"');
    expect(prompt).toContain("declare var localStorage: Storage;");
    expect(prompt).toContain("backward compatible");
    expect(prompt).toContain("declare every Capability");
    expect(prompt).toContain("Only the user can Keep");
  });

  test("adapts NSH's overview for several files, and lists every topic nsh_docs serves", () => {
    expect(prompt).toContain("Native Shell (NSH) 0.7.2: writing a Mini App");
    expect(prompt).toContain("`App.tsx` is the entry and calls `mount(App)`");
    expect(prompt.includes("preview tool")).toBe(false);
    for (const topic of Object.keys(NSH_DOCS.pages)) expect(prompt).toContain(`\`${topic}\``);
    // className / onClick / item.title: the traps without a type check.
    for (const trap of ["`className`", "`onClick`", "`item.title`"]) expect(prompt).toContain(trap);
  });

  test("carries the Host lint's common-mistakes list, the stopping rule and how to take a crash report", () => {
    expect(prompt).toContain("<common_mistakes>");
    for (const m of COMMON_MISTAKES) expect(prompt).toContain(m.instruction);
    expect(prompt).toContain("5 failed build/run cycles in a row");
    expect(prompt).toContain("keep trying");
    expect(prompt).toContain("Crash report");
  });

  test("stays short: under ~10k tokens (characters ÷ 4)", () => {
    expect(prompt.length / 4 < 10_000).toBe(true);
  });
});

describe("editingContext: a Conversation opened from a Mini App (#31)", () => {
  const budget = { name: "Budget", description: "Track spending.", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage" as const] };

  test("names the app's id and carries its app.json and file list, Stable's until there is a Draft", async () => {
    const apps = new FakeAppStore();
    const { id } = await apps.create(budget);
    await apps.writeFile(id, "lib/money.ts", "export {};");
    await apps.keep(id);
    const context = await editingContext(apps, id);
    expect(context.startsWith("<editing_app>")).toBe(true);
    expect(context.endsWith("</editing_app>")).toBe(true);
    expect(context).toContain('opened this Conversation from the Mini App "Budget" (id `budget`)');
    expect(context).toContain(JSON.stringify({ id, ...budget }, null, 2));
    expect(context).toContain("Files (Stable, no Draft yet):\n- App.tsx\n- lib/money.ts");
    expect(context).toContain("backward compatible");
    // No file contents: only what the spec preloads.
    expect(context.includes("export {};")).toBe(false);

    await apps.writeFile(id, "lib/chart.ts", "x");
    expect(await editingContext(apps, id)).toContain("Files (Draft, not kept yet):\n- App.tsx\n- lib/chart.ts\n- lib/money.ts");
  });

  test("a Mini App deleted since says so instead of failing the turn", async () => {
    expect(await editingContext(new FakeAppStore(), "gone")).toContain("Mini App `gone`, which no longer exists");
  });
});

describe("tool cards", () => {
  test("one line per call, from the tool's arguments and details", () => {
    expect(runningCard("edit_file", { app: "a", path: "components/Chart.tsx", edits: [] }).text).toBe("Editing `components/Chart.tsx`…");
    expect(doneCard("edit_file", { app: "a", path: "components/Chart.tsx" }, { isError: false, text: "", details: { app: "a", path: "components/Chart.tsx", errors: [] } })).toEqual({
      text: "Edited `components/Chart.tsx`",
      problem: false,
      app: "a",
    });
    // propose_keep (#31): its Mini App card asks "Ready to keep?"; a failed one asks nothing.
    expect(doneCard("propose_keep", { app: "a" }, { isError: false, text: "", details: { app: "a" } })).toEqual({ text: "Ready to keep?", problem: false, app: "a", proposedKeep: true });
    expect(doneCard("propose_keep", { app: "a" }, { isError: true, text: "A has no Draft to keep.", details: null }).proposedKeep).toBe(undefined);
    expect(doneCard("write_file", { app: "a", path: "App.tsx" }, { isError: false, text: "", details: { app: "a", errors: ["App.tsx:2:3: x", "App.tsx:4:1: y"] } })).toMatchObject({
      text: "Wrote `App.tsx`: 2 syntax errors",
      problem: true,
    });
    expect(doneCard("create_app", { name: "Budget" }, { isError: false, text: "", details: { app: "budget", name: "Budget" } })).toEqual({ text: "Created **Budget**", problem: false, app: "budget" });
  });

  test("run_draft: build errors, a runtime error, or a clean run", () => {
    const run = (details: object) => doneCard("run_draft", { app: "a" }, { isError: false, text: "", details: { app: "a", ...details } as never });
    expect(run({ ok: false, buildErrors: [{}, {}], runtimeError: null, console: [] }).text).toBe("Built: 2 errors");
    expect(run({ ok: false, buildErrors: [], runtimeError: { message: "TypeError: x is undefined", stack: "" }, console: [] }).text).toBe("Ran: TypeError: x is undefined");
    expect(run({ ok: true, buildErrors: [], runtimeError: null, console: [{ level: "warn" }] })).toEqual({ text: "Built and ran: no errors, 1 warning", problem: false, app: "a" });
  });

  test("run_draft: lint warnings are counted; the turn-end auto-run and the stopping rule say so", () => {
    const run = (details: object) => doneCard("run_draft", { app: "a" }, { isError: false, text: "", details: { app: "a", ok: true, buildErrors: [], runtimeError: null, console: [], lintWarnings: [], ...details } as never });
    expect(run({ lintWarnings: ["App.tsx:1:1: warning: x", "App.tsx:2:1: warning: y"] })).toEqual({ text: "Built and ran: no errors, 2 lint warnings", problem: false, app: "a" });
    expect(run({ auto: true }).text).toBe("Ran the Draft at the end of the turn: no errors");
    expect(run({ auto: true, ok: false, buildErrors: [{}] })).toMatchObject({ text: "Ran the Draft at the end of the turn: 1 build error", problem: true });
    expect(run({ auto: true, ok: false, runtimeError: { message: "Error: boom" } }).text).toBe("Ran the Draft at the end of the turn: Error: boom");
    expect(run({ ok: false, buildErrors: [{}], stopped: true })).toMatchObject({ text: "Built: 1 error. Stopped after 5 failed runs in a row", problem: true });
  });

  test("names are escaped for Markdown; console errors aren't counted as warnings", () => {
    expect(doneCard("create_app", { name: "My_app [x]" }, { isError: false, text: "", details: { app: "my-app-x", name: "My_app [x]" } }).text).toBe("Created **My\\_app \\[x\\]**");
    const run = doneCard("run_draft", { app: "a" }, { isError: false, text: "", details: { ok: true, buildErrors: [], runtimeError: null, console: [{ level: "warn" }, { level: "error" }, { level: "error" }] } });
    expect(run.text).toBe("Built and ran: no errors, 1 warning, 2 console errors");
  });

  test("a failed call says so with the first line of its error", () => {
    expect(doneCard("edit_file", { path: "lib/a.ts" }, { isError: true, text: "Could not find the exact text in lib/a.ts.\nmore", details: {} })).toEqual({
      text: "Couldn't edit `lib/a.ts`: Could not find the exact text in lib/a.ts.",
      problem: true,
      app: null,
    });
  });
});
