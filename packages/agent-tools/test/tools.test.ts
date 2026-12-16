// The Agent's tools over fake AppStore/Builder/Runtime: the AgentToolSet contract, then what the
// contract leaves to agent-tools (Pi's edit matching and errors, read_file's paging, create_app's ids,
// compile-on-write, run_draft's report, nsh_docs).
import { describe, expect, test } from "nsh/test";
import { AGENT_TOOL_NAMES, STARTER_APP_TSX } from "@morph0/contracts";
import type { AttachmentMetadata, AttachmentMime, Builder, CommandResult, Json, ModelCapabilities, RunResult, Runtime, ToolResult } from "@morph0/contracts";
import { agentToolsContract } from "@morph0/contracts/contract";
import { FAKE_JPEG_BASE64, FakeAppData, FakeAppStore, FakeArtifacts, FakeAttachments, FakeBuilder, FakeExecution, FakeRuntime } from "@morph0/contracts/fakes";
import { createAgentTools, NSH_DOCS } from "../index";
import type { AgentToolsDeps } from "../index";

agentToolsContract("createAgentTools over fakes", () => {
  const apps = new FakeAppStore();
  const builder = new FakeBuilder();
  const runtime = new FakeRuntime(apps, builder);
  const execution = new FakeExecution(apps);
  const appData = new FakeAppData();
  let confirm = true;
  return {
    apps,
    execution,
    appData,
    toolsFor: (conversationId) => createAgentTools({ apps, builder, runtime, writeData: (update) => apps.updateData(update), conversationId, confirmDiscard: async () => confirm, execution, appData }).tools,
    writeData: (id, version, key, value) => apps.writeData(id, version, key, value),
    answerDiscard: (answer) => (confirm = answer),
  };
});

const text = (result: ToolResult) => result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
const budget = { name: "Budget Tracker", description: "Track spending.", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage" as const] };

function world(overrides: Partial<AgentToolsDeps> = {}) {
  const apps = new FakeAppStore();
  const builder = new FakeBuilder();
  const runtime = new FakeRuntime(apps, builder);
  const execution = new FakeExecution(apps);
  const made = createAgentTools({ apps, builder, runtime, writeData: (update) => apps.updateData(update), conversationId: "c1", confirmDiscard: async () => true, execution, ...overrides });
  return { apps, builder, runtime, execution, ...made };
}

async function withApp(overrides: Partial<AgentToolsDeps> = {}) {
  const w = world(overrides);
  await w.tools.create_app.execute("t0", budget);
  return { ...w, id: "budget-tracker" };
}

describe("create_app", () => {
  test("makes a Draft holding the starter App.tsx, and a second app of the same name gets -2", async () => {
    const w = world();
    const first = await w.tools.create_app.execute("t1", budget);
    expect(first.details).toMatchObject({ app: "budget-tracker" });
    expect(await w.apps.listFiles("budget-tracker", "draft")).toEqual(["App.tsx"]);
    expect(await w.apps.readFile("budget-tracker", "draft", "App.tsx")).toBe(STARTER_APP_TSX);
    expect(text(await w.tools.read_file.execute("t2", { app: "budget-tracker", path: "App.tsx" }))).toContain("New Mini App");
    const second = await w.tools.create_app.execute("t3", budget);
    expect(text(second)).toContain("budget-tracker-2");
    expect((await w.apps.list()).map((a) => a.id)).toEqual(["budget-tracker", "budget-tracker-2"]);
  });

  test("the id is immutable: update_app_info has no id to change, and renaming keeps it", async () => {
    const w = await withApp();
    expect("id" in (w.tools.update_app_info.parameters as { properties: Record<string, unknown> }).properties).toBe(false);
    await w.tools.update_app_info.execute("t1", { app: w.id, name: "Money" });
    expect((await w.apps.list()).map((a) => [a.id, a.name])).toEqual([["budget-tracker", "Money"]]);
  });

  test("a bad icon colour is the store's error, told to the Agent", async () => {
    const w = world();
    await expect(w.tools.create_app.execute("t1", { ...budget, icon: { emoji: "💰", color: "green" } })).rejects.toThrow("color");
  });
});

describe("write_file and edit_file compile only that file", () => {
  /** A builder that records what it was asked to compile. */
  function recording() {
    const inner = new FakeBuilder();
    const compiled: string[] = [];
    const builder: Builder = {
      compileFile: (path, source) => (compiled.push(path), inner.compileFile(path, source)),
      link: (files) => inner.link(files),
      mapStack: (stack, map) => inner.mapStack(stack, map),
    };
    return { builder, compiled };
  }

  test("a clean write says it compiles; a broken one returns path:line:col at once and keeps the file", async () => {
    const { builder, compiled } = recording();
    const w = await withApp({ builder });
    await w.tools.write_file.execute("t1", { app: w.id, path: "lib/ok.ts", content: "export const a = 1;\n" });
    const broken = await w.tools.write_file.execute("t2", { app: w.id, path: "components/Row.tsx", content: "export function Row() {\n  return (<View>;\n" });
    expect(compiled).toEqual(["lib/ok.ts", "components/Row.tsx"]);
    expect(text(broken)).toMatch(/components\/Row\.tsx:\d+:\d+: /);
    expect(broken.details).toMatchObject({ app: w.id, path: "components/Row.tsx" });
    expect(((broken.details as { errors: string[] }).errors).length > 0).toBe(true);
    expect(await w.apps.readFile(w.id, "draft", "components/Row.tsx")).toContain("Row()");
  });

  test("edit_file compiles the edited file only and reports its new syntax errors", async () => {
    const { builder, compiled } = recording();
    const w = await withApp({ builder });
    await w.tools.write_file.execute("t1", { app: w.id, path: "lib/a.ts", content: "export const a = [1, 2];\n" });
    const result = await w.tools.edit_file.execute("t2", { app: w.id, path: "lib/a.ts", edits: [{ oldText: "[1, 2]", newText: "[1, 2" }] });
    expect(compiled).toEqual(["lib/a.ts", "lib/a.ts"]);
    expect(text(result)).toContain("lib/a.ts:1:");
  });

  test("an invalid path is refused with the store's message", async () => {
    const w = await withApp();
    await expect(w.tools.write_file.execute("t1", { app: w.id, path: "../escape.ts", content: "x" })).rejects.toThrow("../escape.ts");
  });
});

describe("edit_file: Pi's edits[]", () => {
  const source = "const title = \u201cBudget\u201d;  \nexport function total(xs: number[]) {\n  return xs.reduce((a, b) => a + b, 0);\n}\n";

  async function editing(content = source) {
    const w = await withApp();
    await w.tools.write_file.execute("t1", { app: w.id, path: "lib/money.ts", content });
    const edit = (edits: { oldText: string; newText: string }[]) => w.tools.edit_file.execute("t2", { app: w.id, path: "lib/money.ts", edits });
    const read = () => w.apps.readFile(w.id, "draft", "lib/money.ts");
    return { ...w, edit, read };
  }

  test("several disjoint edits apply against the original, and the result says how many", async () => {
    const e = await editing();
    const result = await e.edit([
      { oldText: "reduce((a, b) => a + b, 0)", newText: "reduce((a, b) => a + b, 1)" },
      { oldText: "export function total", newText: "export function sum" },
    ]);
    expect(text(result)).toContain("Successfully replaced 2 block(s) in lib/money.ts");
    expect(await e.read()).toContain("export function sum(xs: number[])");
    expect(await e.read()).toContain("a + b, 1)");
  });

  test("falls back to Pi's whitespace- and quote-tolerant match, keeping the other lines' bytes", async () => {
    const e = await editing();
    await e.edit([{ oldText: 'const title = "Budget";', newText: 'const title = "Money";' }]);
    expect(await e.read()).toBe(source.replace("const title = \u201cBudget\u201d;  ", 'const title = "Money";'));
  });

  test("keeps CRLF line endings", async () => {
    const e = await editing("one\r\ntwo\r\nthree\r\n");
    await e.edit([{ oldText: "two\nthree", newText: "2\n3" }]);
    expect(await e.read()).toBe("one\r\n2\r\n3\r\n");
  });

  test("Pi's error texts: not found, not unique, overlapping, no change", async () => {
    const e = await editing("a = 1;\na = 1;\nb = 2;\n");
    await expect(e.edit([{ oldText: "c = 3", newText: "x" }])).rejects.toThrow("Could not find the exact text in lib/money.ts. The old text must match exactly including all whitespace and newlines.");
    await expect(e.edit([{ oldText: "a = 1;", newText: "x" }])).rejects.toThrow("Found 2 occurrences of the text in lib/money.ts. The text must be unique.");
    await expect(e.edit([{ oldText: "b = 2;", newText: "x" }, { oldText: "= 2", newText: "y" }])).rejects.toThrow("edits[0] and edits[1] overlap in lib/money.ts");
    await expect(e.edit([{ oldText: "b = 2;", newText: "b = 2;" }])).rejects.toThrow("No changes made to lib/money.ts");
    await expect(e.edit([{ oldText: "b = 2;", newText: "x" }, { oldText: "zzz", newText: "y" }])).rejects.toThrow("Could not find edits[1] in lib/money.ts");
    expect(await e.read()).toBe("a = 1;\na = 1;\nb = 2;\n");
  });

  test("repairs the arguments models send: edits as a JSON string, one edit object, or top-level oldText/newText", async () => {
    const e = await editing("x = 1;\ny = 2;\nz = 3;\n");
    const prepare = (e.tools.edit_file as unknown as { prepareArguments(a: unknown): unknown }).prepareArguments;
    expect(prepare({ app: e.id, path: "lib/money.ts", edits: JSON.stringify([{ oldText: "x", newText: "X" }]) })).toEqual({ app: e.id, path: "lib/money.ts", edits: [{ oldText: "x", newText: "X" }] });
    expect(prepare({ app: e.id, path: "p.ts", edits: { oldText: "y", newText: "Y" } })).toEqual({ app: e.id, path: "p.ts", edits: [{ oldText: "y", newText: "Y" }] });
    expect(prepare({ app: e.id, path: "p.ts", oldText: "z", newText: "Z" })).toEqual({ app: e.id, path: "p.ts", edits: [{ oldText: "z", newText: "Z" }] });
  });

  test("editing a file that isn't there names it", async () => {
    const e = await editing();
    await expect(e.tools.edit_file.execute("t3", { app: e.id, path: "lib/none.ts", edits: [{ oldText: "a", newText: "b" }] })).rejects.toThrow("lib/none.ts");
  });
});

describe("read_file", () => {
  test("returns raw text; a long file is paged with Pi's continuation note", async () => {
    const w = await withApp();
    const lines = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`);
    await w.tools.write_file.execute("t1", { app: w.id, path: "lib/long.ts", content: lines.join("\n") });
    const first = text(await w.tools.read_file.execute("t2", { app: w.id, path: "lib/long.ts" }));
    expect(first).toContain("line 2000");
    expect(first.includes("line 2001\n")).toBe(false);
    expect(first).toContain("[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]");
    const rest = text(await w.tools.read_file.execute("t3", { app: w.id, path: "lib/long.ts", offset: 2001 }));
    expect(rest.startsWith("line 2001")).toBe(true);
    expect(rest).toContain("line 2500");
  });

  test("a limit that stops before the end says where to go on", async () => {
    const w = await withApp();
    await w.tools.write_file.execute("t1", { app: w.id, path: "lib/abc.ts", content: "a\nb\nc\nd\n" });
    const out = text(await w.tools.read_file.execute("t2", { app: w.id, path: "lib/abc.ts", offset: 2, limit: 2 }));
    expect(out).toBe("b\nc\n\n[Showing lines 2-3 of 4. Use offset=4 to continue.]");
  });

  test("an offset past the end says how long the file is", async () => {
    const w = await withApp();
    await expect(w.tools.read_file.execute("t1", { app: w.id, path: "App.tsx", offset: 999 })).rejects.toThrow("lines");
  });
});

describe("run_draft", () => {
  function runtimeReporting(result: RunResult): Runtime {
    const apps = new FakeAppStore();
    const fake = new FakeRuntime(apps);
    return { ...fake, open: fake.open.bind(fake), close: fake.close.bind(fake), restart: fake.restart.bind(fake), onCrash: fake.onCrash.bind(fake), runDraft: async () => result };
  }

  test("reports the runtime error with its mapped stack and the console's warnings and errors, with the result as details", async () => {
    const result: RunResult = {
      ok: false,
      buildErrors: [],
      runtimeError: { message: "TypeError: cannot read property 'map' of undefined", stack: "at List (components/List.tsx:12:5)\nat App (App.tsx:4:3)" },
      console: [
        { level: "log", text: "started", at: 1 },
        { level: "warn", text: "total is NaN", at: 2 },
        { level: "error", text: "unsupported style property foo", at: 3 },
      ],
    };
    const w = await withApp({ runtime: runtimeReporting(result) });
    const report = await w.tools.run_draft.execute("t1", { app: w.id });
    const out = text(report);
    expect(out).toContain("TypeError: cannot read property 'map' of undefined");
    expect(out).toContain("components/List.tsx:12:5");
    expect(out).toContain("warn: total is NaN");
    expect(out).toContain("error: unsupported style property foo");
    expect(out.includes("started")).toBe(false);
    expect(report.details).toMatchObject({ app: w.id, ok: false, runtimeError: result.runtimeError as unknown as Json });
  });

  test("build errors come back as path:line:col; a clean run says so", async () => {
    const w = await withApp();
    await w.tools.write_file.execute("t1", { app: w.id, path: "App.tsx", content: 'import { x } from "./lib/missing";\n' });
    expect(text(await w.tools.run_draft.execute("t2", { app: w.id }))).toContain("App.tsx:1:");
    await w.tools.write_file.execute("t3", { app: w.id, path: "App.tsx", content: STARTER_APP_TSX });
    const clean = await w.tools.run_draft.execute("t4", { app: w.id });
    expect(text(clean)).toContain("runs without errors");
    expect(clean.details).toMatchObject({ ok: true });
  });
});

describe("run_draft: the Host lint", () => {
  test("the common-mistakes traps in the Draft's files come back as warnings, path:line:col, beside a clean run", async () => {
    const w = await withApp();
    await w.tools.write_file.execute("t1", { app: w.id, path: "App.tsx", content: `import { mount, Text, View } from "nsh";\nimport { Row } from "./components/Row";\n\nmount(() => <View class="flex-1"><Row /></View>);\n` });
    await w.tools.write_file.execute("t2", { app: w.id, path: "components/Row.tsx", content: `import { Text, View } from "nsh";\n\nexport function Row() {\n  return <View className="p-4" onClick={() => {}}><Text>x</Text></View>;\n}\n` });
    const report = await w.tools.run_draft.execute("t3", { app: w.id });
    const out = text(report);
    expect(out).toContain("runs without errors");
    expect(out).toContain("Lint warnings");
    expect(out).toContain("components/Row.tsx:4:16: warning: `className` is React's");
    expect(out).toContain("components/Row.tsx:4:32: warning: `onClick` is the DOM's");
    expect((report.details as { lintWarnings: string[] }).lintWarnings).toEqual([
      "components/Row.tsx:4:16: warning: `className` is React's: NSH takes `class` (a string).",
      "components/Row.tsx:4:32: warning: `onClick` is the DOM's: NSH presses are `onPress`.",
    ]);
  });

  test("a Draft that lints clean says nothing about lint", async () => {
    const w = await withApp();
    const report = await w.tools.run_draft.execute("t1", { app: w.id });
    expect(text(report).includes("Lint")).toBe(false);
    expect((report.details as { lintWarnings: string[] }).lintWarnings).toEqual([]);
  });
});

/** A Draft whose App.tsx throws while it runs (FakeRuntime's script). */
async function throwing() {
  const w = await withApp();
  await w.tools.write_file.execute("w", { app: w.id, path: "App.tsx", content: `import { mount, Text } from "nsh";\nthrow new Error("boom-marker");\nmount(() => <Text>x</Text>);\n` });
  w.runtime.scriptView(w.id, { throws: { message: "Error: boom", marker: "boom-marker" } });
  return w;
}

describe("the stopping rule: 5 failed build/run cycles in a row per turn", () => {
  test("the 5th failed run_draft tells the Agent to stop and report; then changes and runs are refused, reads still work", async () => {
    const w = await throwing();
    for (let i = 1; i <= 4; i++) {
      const report = await w.tools.run_draft.execute(`r${i}`, { app: w.id });
      expect(text(report).includes("stop")).toBe(false);
    }
    const fifth = await w.tools.run_draft.execute("r5", { app: w.id });
    expect(text(fifth)).toContain("5 failed build/run cycles in a row");
    expect(text(fifth)).toContain("keep trying");
    expect(fifth.details).toMatchObject({ stopped: true });

    for (const call of [
      () => w.tools.run_draft.execute("x1", { app: w.id }),
      () => w.tools.write_file.execute("x2", { app: w.id, path: "App.tsx", content: STARTER_APP_TSX }),
      () => w.tools.edit_file.execute("x3", { app: w.id, path: "App.tsx", edits: [{ oldText: "boom", newText: "bam" }] }),
      () => w.tools.delete_file.execute("x4", { app: w.id, path: "lib/a.ts" }),
      () => w.tools.create_app.execute("x5", budget),
      () => w.tools.update_app_info.execute("x6", { app: w.id, name: "Other" }),
    ]) {
      await expect(call()).rejects.toThrow("Stopped after 5 failed build/run cycles");
    }
    expect(await w.apps.readFile(w.id, "draft", "App.tsx")).toContain("boom-marker");
    expect(text(await w.tools.read_file.execute("x7", { app: w.id, path: "App.tsx" }))).toContain("boom-marker");
    expect(text(await w.tools.read_logs.execute("x8", { app: w.id, version: "draft" }))).toBeDefined();
  });

  test("a clean run in between starts the count again", async () => {
    const w = await throwing();
    for (let i = 0; i < 4; i++) await w.tools.run_draft.execute(`a${i}`, { app: w.id });
    w.runtime.scriptView(w.id, {});
    expect(text(await w.tools.run_draft.execute("ok", { app: w.id }))).toContain("runs without errors");
    w.runtime.scriptView(w.id, { throws: { message: "Error: boom", marker: "boom-marker" } });
    for (let i = 0; i < 4; i++) expect(text(await w.tools.run_draft.execute(`b${i}`, { app: w.id })).includes("in a row")).toBe(false);
    expect(text(await w.tools.run_draft.execute("b5", { app: w.id }))).toContain("in a row");
  });

  test("build failures count as failed cycles too", async () => {
    const w = await withApp();
    await w.tools.write_file.execute("w", { app: w.id, path: "App.tsx", content: 'import { x } from "./missing";\n' });
    for (let i = 0; i < 4; i++) await w.tools.run_draft.execute(`r${i}`, { app: w.id });
    expect((await w.tools.run_draft.execute("r5", { app: w.id })).details).toMatchObject({ stopped: true });
  });

  test("the count is per turn: the next turn's tools (\"keep trying\") start again", async () => {
    const w = await throwing();
    for (let i = 0; i < 5; i++) await w.tools.run_draft.execute(`r${i}`, { app: w.id });
    const next = createAgentTools({ apps: w.apps, builder: w.builder, runtime: w.runtime, writeData: (update) => w.apps.updateData(update), conversationId: "c1", confirmDiscard: async () => true });
    w.releaseLocks();
    const report = await next.tools.run_draft.execute("n1", { app: w.id });
    expect(text(report)).toContain("Error: boom");
    expect(text(report).includes("in a row")).toBe(false);
  });
});

describe("the turn-end auto-run", () => {
  test("files changed without a run_draft: the Mini Apps to run, and run as run_draft would, marked auto", async () => {
    const w = await throwing();
    expect(w.unrun()).toEqual([w.id]);
    const [run, ...more] = await w.autoRun();
    expect(more).toEqual([]);
    expect(run.app).toBe(w.id);
    expect(run.text).toContain("Error: boom");
    expect(run.details).toMatchObject({ app: w.id, auto: true, ok: false });
    expect(w.unrun()).toEqual([]);
  });

  test("a run_draft after the last change leaves nothing to run; a change after it does", async () => {
    const w = await withApp();
    await w.tools.write_file.execute("w1", { app: w.id, path: "App.tsx", content: STARTER_APP_TSX });
    await w.tools.run_draft.execute("r1", { app: w.id });
    expect(w.unrun()).toEqual([]);
    expect(await w.autoRun()).toEqual([]);
    await w.tools.edit_file.execute("e1", { app: w.id, path: "App.tsx", edits: [{ oldText: "New Mini App", newText: "Hello" }] });
    expect(w.unrun()).toEqual([w.id]);
  });

  test("a run_draft that couldn't run (aborted) leaves the Mini App for the auto-run", async () => {
    const w = await throwing();
    const controller = new AbortController();
    const runDraft = w.runtime.runDraft.bind(w.runtime);
    w.runtime.runDraft = async (app, options) => {
      if (options?.signal?.aborted) throw new Error("run_draft was aborted");
      return runDraft(app, options);
    };
    controller.abort();
    await expect(w.tools.run_draft.execute("r", { app: w.id }, controller.signal)).rejects.toThrow("aborted");
    expect(w.unrun()).toEqual([w.id]);
  });

  test("reads change nothing; a failed write changes nothing; a discarded Draft isn't run", async () => {
    const w = world();
    await w.tools.list_apps.execute("l", {});
    expect(w.unrun()).toEqual([]);
    const made = await withApp();
    await made.tools.run_draft.execute("r", { app: made.id });
    await expect(made.tools.write_file.execute("bad", { app: made.id, path: "../x.ts", content: "" })).rejects.toThrow();
    expect(made.unrun()).toEqual([]);
    await made.tools.write_file.execute("w", { app: made.id, path: "lib/a.ts", content: "export const a = 1;\n" });
    await made.tools.discard_draft.execute("d", { app: made.id });
    expect(await made.autoRun()).toEqual([]);
  });
});

describe("execute_python", () => {
  const script = (w: { execution: FakeExecution }, ...runs: FakeExecution["script"]) => w.execution.script.push(...runs);

  test("passes the turn's Conversation and the model's code, args and timeout, never a path; the signal reaches Kotlin", async () => {
    const w = await withApp();
    await w.tools.run_draft.execute("r0", { app: w.id });
    const controller = new AbortController();
    script(w, { stdout: "rows: 12\n", durationMs: 840 });
    const result = await w.tools.execute_python.execute("p1", { code: "print('rows: 12')", args: ["a"], timeoutMs: 5000 }, controller.signal);
    expect(w.execution.requests).toEqual([{ conversationId: "c1", code: "print('rows: 12')", args: ["a"], timeoutMs: 5000 }]);
    expect(w.execution.signals[0]).toBe(controller.signal);
    expect(text(result)).toContain("Python exited with code 0 in 840 ms.");
    expect(text(result)).toContain("rows: 12");
    expect(result.details).toEqual({ status: "ok", durationMs: 840, truncated: false, outputs: [], errors: [], exitCode: 0 });
    // A no-app run changes no Mini App.
    expect(w.unrun()).toEqual([]);
  });

  test("a committed run is like a write: the auto-run runs the app, the launcher hears, syntax errors come back", async () => {
    const drafts: string[] = [];
    const w = await withApp({ onDraftChanged: (app) => drafts.push(app) });
    await w.tools.run_draft.execute("r0", { app: w.id });
    expect(w.unrun()).toEqual([]);
    script(w, { files: { "lib/data.ts": "export const d = 1;\n", "lib/bad.ts": "const a = [1, 2;\n" }, outputs: [{ path: "/outputs/report.csv", sizeBytes: 12 }] });
    const result = await w.tools.execute_python.execute("p1", { app: w.id, code: "..." });
    expect(text(result)).toContain("Committed 2 files to the Draft of budget-tracker: added lib/bad.ts, added lib/data.ts. Call run_draft to check it.");
    expect(text(result)).toContain("lib/bad.ts:1:");
    expect(text(result)).toContain("/outputs/report.csv (12 bytes)");
    expect(result.details).toMatchObject({ app: w.id, draft: { status: "committed" } });
    expect((result.details as { errors: string[] }).errors.length > 0).toBe(true);
    expect(drafts).toEqual([w.id]);
    expect(w.unrun()).toEqual([w.id]);
    const [run] = await w.autoRun();
    expect(run.app).toBe(w.id);
  });

  test("conflict, invalid, skipped, timeout, denied and truncation each say what happened, and commit nothing", async () => {
    const w = await withApp();
    const cases: [FakeExecution["script"][number], string][] = [
      [{ draft: { status: "conflict" } }, "The Draft changed while Python ran; nothing was committed. Read the files again and rerun."],
      [{ draft: { status: "invalid", message: "notes.txt is not a source path." } }, "Nothing was committed: the result breaks the Draft rules. notes.txt is not a source path."],
      [{ status: "error", exitCode: 1, stderr: "Traceback (most recent call last)" }, "Draft not changed: the run didn't succeed"],
      [{ status: "timeout", durationMs: 2000 }, "timed out after 2000 ms"],
      [{ status: "denied", message: "Another Python run is using this workspace." }, "The run was refused: Another Python run"],
      [{ stdout: "x".repeat(100), truncated: true, draft: { status: "unchanged" } }, "[Output truncated at 16 KB"],
    ];
    for (const [run, says] of cases) {
      script(w, { files: { "App.tsx": "changed" }, ...run });
      const result = await w.tools.execute_python.execute("p", { app: w.id, code: "..." });
      expect(text(result)).toContain(says);
    }
    expect(await w.apps.readFile(w.id, "draft", "App.tsx")).toBe(STARTER_APP_TSX);
  });

  test("an app run takes the edit lock; after the stopping rule an app run is refused but a no-app run works; failures never count", async () => {
    const w = await throwing();
    const other = createAgentTools({ apps: w.apps, builder: w.builder, runtime: w.runtime, writeData: (u) => w.apps.updateData(u), conversationId: "c2", confirmDiscard: async () => true, execution: w.execution });
    await expect(other.tools.execute_python.execute("o", { app: w.id, code: "1" })).rejects.toThrow("being edited in another Conversation");
    for (let i = 0; i < 4; i++) await w.tools.run_draft.execute(`r${i}`, { app: w.id });
    // Failed Python runs in between don't count toward (or reset) the stopping rule.
    script(w, { status: "error", exitCode: 1 }, { status: "error", exitCode: 1 });
    await w.tools.execute_python.execute("p1", { code: "1" });
    await w.tools.execute_python.execute("p2", { app: w.id, code: "1" });
    expect(text(await w.tools.run_draft.execute("r5", { app: w.id }))).toContain("5 failed build/run cycles in a row");
    await expect(w.tools.execute_python.execute("p3", { app: w.id, code: "1" })).rejects.toThrow("Stopped after 5 failed build/run cycles");
    expect((await w.tools.execute_python.execute("p4", { code: "print(1)" })).details).toMatchObject({ status: "ok" });
  });

  test("an aborted turn cancels the run; without a sandbox the tool says Python is unavailable", async () => {
    const w = await withApp();
    const controller = new AbortController();
    w.execution.onRun = () => controller.abort();
    script(w, { files: { "App.tsx": "changed" } });
    const result = await w.tools.execute_python.execute("p1", { app: w.id, code: "..." }, controller.signal);
    expect(text(result)).toContain("cancelled");
    expect(await w.apps.readFile(w.id, "draft", "App.tsx")).toBe(STARTER_APP_TSX);

    const none = world({ execution: undefined });
    const unsupported = await none.tools.execute_python.execute("p2", { code: "1" });
    expect(text(unsupported)).toContain("Python isn't available");
    expect(unsupported.details).toMatchObject({ status: "unsupported" });
  });
});

describe("run_command", () => {
  test("passes the turn's Conversation, the app and the typed request, never a lock; the signal reaches Kotlin", async () => {
    const w = await withApp();
    const controller = new AbortController();
    w.execution.commandScript.push({ command: "grep", stdout: "3:Leave\n", matched: true, count: 1 });
    const result = await w.tools.run_command.execute("c1", { command: "grep", path: "/inputs/a.csv", patterns: ["Leave"], count: true, app: w.id, timeoutMs: 2000 }, controller.signal);
    expect(w.execution.commandRequests).toEqual([{ conversationId: "c1", app: w.id, timeoutMs: 2000, request: { command: "grep", path: "/inputs/a.csv", patterns: ["Leave"], count: true } }]);
    expect(w.execution.commandSignals[0]).toBe(controller.signal);
    expect(text(result)).toContain("1 matching line in /inputs/a.csv.");
    expect(text(result)).toContain("3:Leave");
    expect(result.details).toEqual({ command: "grep", status: "ok", truncated: false, durationMs: 0, path: "/inputs/a.csv", matched: true, count: 1, exitCode: 0 });
    // Read-only: nothing for the turn-end auto-run, and no Python ran.
    w.execution.commandScript.push({ command: "ls", backend: "broker" });
    await w.tools.run_command.execute("c2", { command: "ls" });
    expect(w.unrun()).toEqual([w.id]);
    expect(w.execution.requests).toEqual([]);
  });

  test("works while another Conversation holds the app's edit lock, and after the stopping rule", async () => {
    const w = await throwing();
    const other = createAgentTools({ apps: w.apps, builder: w.builder, runtime: w.runtime, writeData: (u) => w.apps.updateData(u), conversationId: "c2", confirmDiscard: async () => true, execution: w.execution });
    await other.tools.run_command.execute("o", { command: "cat", path: "App.tsx", app: w.id });
    for (let i = 0; i < 5; i++) await w.tools.run_draft.execute(`r${i}`, { app: w.id });
    await expect(w.tools.write_file.execute("w", { app: w.id, path: "App.tsx", content: "" })).rejects.toThrow("Stopped after 5");
    expect((await w.tools.run_command.execute("c", { command: "wc", path: "App.tsx", mode: "lines", app: w.id })).details).toMatchObject({ status: "ok" });
    expect(w.execution.commandRequests.map((r) => r.conversationId)).toEqual(["c2", "c1"]);
  });

  test("grep with no match is not an error; unsupported names execute_python; truncation says so; bad requests never reach Kotlin", async () => {
    const w = world();
    const cases: [Partial<CommandResult>, string][] = [
      [{ command: "grep", exitCode: 1, matched: false }, 'No matches for "zzz" in a.txt.'],
      [{ command: "grep", status: "unsupported", message: "grep regex isn't available on this device: use execute_python." }, "use execute_python"],
      [{ command: "grep", stdout: "x\n", truncated: true }, "[Output truncated at 16 KB"],
      [{ command: "grep", status: "denied", message: "That path is outside this Conversation's files." }, "The command was refused: That path is outside"],
      [{ command: "grep", status: "timeout", durationMs: 10_000 }, "timed out after 10000 ms"],
      [{ command: "grep", status: "error", exitCode: 2, stderr: "grep: bad regex '(a|b'" }, "bad regex"],
    ];
    for (const [result, says] of cases) {
      w.execution.commandScript.push(result);
      const reply = await w.tools.run_command.execute("g", { command: "grep", path: "a.txt", patterns: ["zzz"] });
      expect(text(reply)).toContain(says);
    }
    for (const bad of [{ command: "sh", path: "a" }, { command: "grep", path: "a", patterns: ["a\nb"] }, { command: "tr", path: "a", from: "a" }]) {
      await expect(w.tools.run_command.execute("b", bad as never)).rejects.toThrow();
    }
    expect(w.execution.commandRequests.length).toBe(cases.length);
  });

  test("an aborted turn cancels the command; without a sandbox it says it is unavailable", async () => {
    const w = world();
    const controller = new AbortController();
    w.execution.onCommand = () => controller.abort();
    expect(text(await w.tools.run_command.execute("c", { command: "ls" }, controller.signal))).toContain("cancelled");
    const none = world({ execution: undefined });
    const unsupported = await none.tools.run_command.execute("c", { command: "ls" });
    expect(text(unsupported)).toContain("run_command isn't available");
    expect(unsupported.details).toMatchObject({ status: "unsupported" });
  });
});

describe("nsh_docs", () => {
  const docs = (topics: string[]) => world().tools.nsh_docs.execute("t1", { topics });

  test("serves the pinned NSH version's pages, several per call", async () => {
    const out = text(await docs(["button", "nsh-base"]));
    expect(NSH_DOCS.tag).toBe("v0.7.2");
    expect(out).toContain("# Button (topic: button, NSH v0.7.2)");
    expect(out).toContain("nsh/base");
    // Rust code is left out of the vendored pages.
    expect(out.includes("```rust")).toBe(false);
  });

  test("a long page answers with its outline, and topic#section reads one part", async () => {
    const outline = text(await docs(["nsh"]));
    expect(outline).toContain("This page is long");
    expect(outline).toContain("Storage");
    const storage = text(await docs(["nsh#storage"]));
    expect(storage).toContain("Storage");
    expect(storage.length < outline.length * 4).toBe(true);
  });

  test("an unknown topic answers with close matches", async () => {
    const out = text(await docs(["buton"]));
    expect(out).toContain('No NSH v0.7.2 page is called "buton"');
    expect(out).toContain("button");
  });
});

describe("what the Agent can't do", () => {
  test("no tool deletes a Mini App or runs anything but a Draft", async () => {
    // execute_python is the one way to run code beyond a Draft: sandboxed Python (no shell, network or device).
    expect(AGENT_TOOL_NAMES.filter((n) => /shell|exec|bash|delete_app|remove_app/.test(n))).toEqual(["execute_python"]);
    const w = await withApp();
    await w.apps.writeData(w.id, "draft", "entries", "[1]");
    // Every tool, run once with what it takes: the Mini App and its data are still there.
    const t = w.tools;
    await t.list_apps.execute("a", {});
    await t.list_files.execute("b", { app: w.id });
    await t.read_data.execute("c", { app: w.id, version: "draft" });
    await t.read_logs.execute("d", { app: w.id, version: "draft" });
    await t.run_draft.execute("e", { app: w.id });
    await t.propose_keep.execute("f", { app: w.id });
    expect(await w.apps.readData(w.id, "draft")).toEqual({ entries: "[1]" });
    expect((await w.apps.list()).length).toBe(1);
  });

  test("edit locks are held for the turn and released after", async () => {
    const w = await withApp();
    const other = createAgentTools({ apps: w.apps, builder: w.builder, runtime: w.runtime, writeData: (update) => w.apps.updateData(update), conversationId: "c2", confirmDiscard: async () => true });
    await expect(other.tools.write_file.execute("t1", { app: w.id, path: "lib/x.ts", content: "export {};\n" })).rejects.toThrow("being edited in another Conversation");
    w.releaseLocks();
    await other.tools.write_file.execute("t2", { app: w.id, path: "lib/x.ts", content: "export {};\n" });
  });

  test("edits to different Mini Apps run in parallel; the same one waits for the other Conversation's turn (#31)", async () => {
    const w = await withApp();
    const other = createAgentTools({ apps: w.apps, builder: w.builder, runtime: w.runtime, writeData: (update) => w.apps.updateData(update), conversationId: "c2", confirmDiscard: async () => true });
    await other.tools.create_app.execute("t1", { ...budget, name: "Steps" });
    // Both turns are in flight at once, each on its own Mini App.
    await Promise.all([
      w.tools.write_file.execute("t2", { app: w.id, path: "lib/a.ts", content: "export {};\n" }),
      other.tools.write_file.execute("t3", { app: "steps", path: "lib/b.ts", content: "export {};\n" }),
    ]);
    await expect(other.tools.edit_file.execute("t4", { app: w.id, path: "lib/a.ts", edits: [{ oldText: "export", newText: "export" }] })).rejects.toThrow(
      "Budget Tracker is being edited in another Conversation",
    );
    await expect(other.tools.discard_draft.execute("t5", { app: w.id })).rejects.toThrow("Budget Tracker is being edited in another Conversation");
    expect(await w.apps.listFiles("steps", "draft")).toEqual(["App.tsx", "lib/b.ts"]);
  });
});

describe("editing an existing Mini App (#31)", () => {
  test("the first edit makes the Draft from Stable's files, on a copy of the real data; reads see Stable until then", async () => {
    const w = await withApp();
    await w.tools.write_file.execute("t1", { app: w.id, path: "lib/util.ts", content: "export const v = 1;\n" });
    await w.apps.keep(w.id);
    await w.apps.writeData(w.id, "stable", "entries", "[1]");
    w.releaseLocks();

    expect(text(await w.tools.list_files.execute("t2", { app: w.id }))).toContain("Stable: no Draft yet");
    await w.tools.edit_file.execute("t3", { app: w.id, path: "lib/util.ts", edits: [{ oldText: "v = 1", newText: "v = 2" }] });
    expect(await w.apps.get(w.id)).toMatchObject({ hasStable: true, hasDraft: true });
    expect(await w.apps.listFiles(w.id, "draft")).toEqual(["App.tsx", "lib/util.ts"]);
    expect(await w.apps.readFile(w.id, "stable", "lib/util.ts")).toBe("export const v = 1;\n");
    expect(await w.apps.readData(w.id, "draft")).toEqual({ entries: "[1]" });
    expect(text(await w.tools.read_data.execute("t4", { app: w.id, version: "draft" }))).toContain("[1]");
  });

  test("propose_keep never keeps; discard_draft asks first and a no leaves the Draft", async () => {
    let asked = 0;
    let answer = false;
    const proposed: string[] = [];
    const w = await withApp({ confirmDiscard: async () => (asked++, answer), proposeKeep: (app) => proposed.push(app) });
    expect(text(await w.tools.propose_keep.execute("t1", { app: w.id }))).toContain("Only the user can Keep");
    expect(proposed).toEqual([w.id]);
    expect(await w.apps.get(w.id)).toMatchObject({ hasStable: false, hasDraft: true });
    await expect(w.tools.discard_draft.execute("t2", { app: w.id })).rejects.toThrow("The user chose to keep the Draft");
    expect(await w.apps.get(w.id)).toMatchObject({ hasDraft: true });
    answer = true;
    expect(text(await w.tools.discard_draft.execute("t3", { app: w.id }))).toContain("never kept, so it is deleted");
    expect(asked).toBe(2);
    expect(await w.apps.list()).toEqual([]);
  });
});


describe("list_attachments and inspect_attachment", () => {
  const VISION: ModelCapabilities = { vision: true, toolResultImages: "native", contextWindow: 272_000 };

  async function attached(files: { id: string; name: string; mime: AttachmentMime; metadata?: AttachmentMetadata }[]) {
    const attachments = new FakeAttachments();
    attachments.nextPick.push(files.map((f) => ({ id: f.id, displayName: f.name, mimeType: f.mime, sizeBytes: 100, copiedBytes: 0, state: "importing" as const })));
    await attachments.pick({ conversationId: "c1", pendingBytes: 0, pendingCount: 0 });
    for (const f of files) attachments.ready(f.id, f.metadata ? { metadata: f.metadata } : {});
    await attachments.commit("c1", files.map((f) => f.id));
    return attachments;
  }
  const FILES = [
    { id: "att-m1-aaa", name: "notes.md", mime: "text/markdown" as const },
    { id: "att-m2-bbb", name: "leave.csv", mime: "text/csv" as const, metadata: { columns: ["name", "days"] } },
    { id: "att-m3-ccc", name: "photo.jpg", mime: "image/jpeg" as const, metadata: { width: 3024, height: 4032 } },
    { id: "att-m4-ddd", name: "report.pdf", mime: "application/pdf" as const, metadata: { pageCount: 3 } },
  ];

  test("list_attachments: metadata, /inputs paths and representations, paginated; never contents", async () => {
    const attachments = await attached(FILES);
    attachments.contents.set("att-m1-aaa", "secret body");
    const w = world({ attachments, capabilities: VISION });
    const all = text(await w.tools.list_attachments.execute("t1", {}));
    expect(all).toContain('att-m2-bbb "leave.csv" (text/csv, 100 bytes, columns: name, days) at /inputs/leave.csv. Representations: csv, text');
    expect(all).toContain('att-m3-ccc "photo.jpg" (image/jpeg, 100 bytes, 3024×4032)');
    expect(all).toContain("Representations: pdf_pages");
    expect(all.includes("secret body")).toBe(false);
    const page = await w.tools.list_attachments.execute("t2", { offset: 1, limit: 2 });
    expect(page.details).toEqual({ total: 4, offset: 1, count: 2 });
    expect(text(page)).toContain("Use offset=3 for more.");
  });

  test("without vision, image kinds aren't offered and inspect says so instead of sending one", async () => {
    const attachments = await attached(FILES);
    const w = world({ attachments });
    expect(text(await w.tools.list_attachments.execute("t1", {}))).toContain("images can't be shown");
    const result = await w.tools.inspect_attachment.execute("t2", { id: "att-m3-ccc", kind: "image" });
    expect(result.content.some((c) => c.type === "image")).toBe(false);
    expect(text(result)).toContain("can't view images");
    expect(attachments.inspected.length).toBe(0);
  });

  test("text and CSV come back fenced as untrusted data, with how to continue", async () => {
    const attachments = await attached(FILES);
    attachments.contents.set("att-m1-aaa", "a\nb\nc\n");
    attachments.contents.set("att-m2-bbb", "name,days\nAnn,3\nBo,2\n");
    const w = world({ attachments });
    const t = text(await w.tools.inspect_attachment.execute("t1", { id: "att-m1-aaa", kind: "text", startLine: 2, lineCount: 1 }));
    expect(t).toContain('att-m1-aaa: lines 2-2');
    expect(t).toContain("startLine=3 continues");
    expect(t).toContain('<attachment_content id="att-m1-aaa" untrusted="true">\nb\n</attachment_content>');
    expect(attachments.inspected[0].representation).toEqual({ kind: "text", startLine: 2, lineCount: 1, maxBytes: 24 * 1024 });
    const c = await w.tools.inspect_attachment.execute("t2", { id: "att-m2-bbb", kind: "csv", rowCount: 1 });
    expect(text(c)).toContain("name,days\nAnn,3\n</attachment_content>");
    expect(text(c)).toContain("startRow=1 continues");
  });

  test("an image or PDF pages: image blocks with captions; details carry no base64", async () => {
    const attachments = await attached(FILES);
    const w = world({ attachments, capabilities: VISION });
    const img = await w.tools.inspect_attachment.execute("t1", { id: "att-m3-ccc", kind: "image_crop", crop: { x: 1, y: 2, width: 30, height: 40 } });
    expect(img.content.map((c) => c.type)).toEqual(["text", "image"]);
    expect(img.content[1]).toEqual({ type: "image", data: FAKE_JPEG_BASE64, mimeType: "image/jpeg" });
    expect(text(img)).toContain("crop 30×40 at (1, 2) of the 3024×4032 image");
    const pdf = await w.tools.inspect_attachment.execute("t2", { id: "att-m4-ddd", kind: "pdf_pages", pages: [2, 3] });
    expect(pdf.content.map((c) => c.type)).toEqual(["text", "image", "text", "image"]);
    expect(pdf.details).toMatchObject({ attachmentId: "att-m4-ddd", name: "report.pdf", pages: [2, 3], pageCount: 3 });
    expect(JSON.stringify([img.details, pdf.details]).includes(FAKE_JPEG_BASE64)).toBe(false);
  });

  test("failures are errors the Agent can act on; wrong kinds and missing fields are refused", async () => {
    const attachments = await attached(FILES);
    const w = world({ attachments, capabilities: VISION });
    await expect(w.tools.inspect_attachment.execute("t1", { id: "att-m4-ddd", kind: "pdf_pages", pages: [9] })).rejects.toThrow("3 pages");
    await expect(w.tools.inspect_attachment.execute("t2", { id: "att-m1-aaa", kind: "image" })).rejects.toThrow("list_attachments");
    await expect(w.tools.inspect_attachment.execute("t3", { id: "att-m3-ccc", kind: "image_crop" })).rejects.toThrow("needs crop");
    await expect(w.tools.inspect_attachment.execute("t4", { id: "att-z9-zzz", kind: "text" })).rejects.toThrow("No attachment att-z9-zzz");
    attachments.nextInspect = { ok: false, code: "encrypted", message: "locked" };
    await expect(w.tools.inspect_attachment.execute("t5", { id: "att-m4-ddd", kind: "pdf_pages", pages: [1] })).rejects.toThrow("password-protected");
  });

  test("without the attachments seam they say so", async () => {
    const w = world();
    expect(text(await w.tools.list_attachments.execute("t1", {}))).toContain("aren't available");
    await expect(w.tools.inspect_attachment.execute("t2", { id: "att-m1-aaa", kind: "text" })).rejects.toThrow("aren't available");
  });
});

describe("list_artifacts, inspect_attachment of a generated file, and execute_python's artifact ids", () => {
  const VISION: ModelCapabilities = { vision: true, toolResultImages: "native", contextWindow: 272_000 };

  async function published(capabilities?: ModelCapabilities) {
    const artifacts = new FakeArtifacts();
    const apps = new FakeAppStore();
    const execution = new FakeExecution(apps, artifacts);
    const w = world({ execution, artifacts, ...(capabilities ? { capabilities } : {}) });
    execution.script.push(
      {
        outputs: [{ path: "/outputs/report.csv", sizeBytes: 12 }, { path: "/outputs/chart.png", sizeBytes: 64 }],
        contents: { "/outputs/report.csv": "a,b\n1,2\n3,4\n" },
      },
      { outputs: [{ path: "/outputs/report.csv", sizeBytes: 4 }], contents: { "/outputs/report.csv": "a,b\n" } },
    );
    const first = await w.tools.execute_python.execute("t1", { code: "write()" });
    const second = await w.tools.execute_python.execute("t2", { code: "rewrite()" });
    const ids = (await artifacts.list("c1")).map((r) => r.id);
    return { ...w, artifacts, first, second, ids };
  }

  test("execute_python's report names each output's artifact id and type; its details keep them for the card", async () => {
    const { first, ids } = await published();
    expect(text(first)).toContain(`Output files (shown to the user as cards they can save or share): /outputs/report.csv (${ids[0]}, text/csv, 12 bytes), /outputs/chart.png (${ids[1]}, image/png, 64 bytes).`);
    expect((first.details as { outputs: { artifactId: string }[] }).outputs.map((o) => o.artifactId)).toEqual([ids[0], ids[1]]);
  });

  test("list_artifacts: metadata, the /outputs path, whether it is still current, representations; paginated", async () => {
    const { tools, ids } = await published(VISION);
    const all = await tools.list_artifacts.execute("t3", {});
    expect(all.details).toEqual({ total: 3, offset: 0, count: 3 });
    const t = text(all);
    expect(t).toContain(`${ids[0]} "report.csv" (text/csv, 12 bytes) published at /outputs/report.csv (since replaced or deleted there: this is the earlier version). Representations: csv, text`);
    expect(t).toContain(`${ids[1]} "chart.png" (image/png, 64 bytes) published at /outputs/chart.png (still the file there). Representations: image, image_crop`);
    expect(t).toContain(`${ids[2]} "report.csv" (text/csv, 4 bytes) published at /outputs/report.csv (still the file there)`);
    const page = await tools.list_artifacts.execute("t4", { offset: 1, limit: 1 });
    expect(page.details).toEqual({ total: 3, offset: 1, count: 1 });
    expect(text(page)).toContain("Use offset=2 for more.");
    expect(text(await world().tools.list_artifacts.execute("t5", {}))).toContain("aren't available");
    expect(text(await world({ artifacts: new FakeArtifacts() }).tools.list_artifacts.execute("t6", {}))).toContain("No generated files");
  });

  test("inspect_attachment with an art- id reads the snapshot through artifacts, not attachments", async () => {
    const attachments = new FakeAttachments();
    const { artifacts, ids } = await published();
    const w = world({ artifacts, attachments });
    const csv = await w.tools.inspect_attachment.execute("t1", { id: ids[0], kind: "csv", rowCount: 5 });
    expect(text(csv)).toContain(`<attachment_content id="${ids[0]}" untrusted="true">\na,b\n1,2\n3,4\n</attachment_content>`);
    expect(csv.details).toMatchObject({ artifactId: ids[0], name: "report.csv", kind: "csv" });
    expect(artifacts.inspected.map((i) => i.id)).toEqual([ids[0]]);
    expect(attachments.inspected).toEqual([]);
  });

  test("an image artifact needs vision; with it, an image block and no base64 in details", async () => {
    const { tools, artifacts, ids } = await published();
    const blind = await tools.inspect_attachment.execute("t1", { id: ids[1], kind: "image" });
    expect(text(blind)).toContain("can't view images");
    expect(blind.content.some((c) => c.type === "image")).toBe(false);
    expect(artifacts.inspected).toEqual([]);
    const seeing = world({ artifacts, capabilities: VISION });
    const img = await seeing.tools.inspect_attachment.execute("t2", { id: ids[1], kind: "image" });
    expect(img.content.map((c) => c.type)).toEqual(["text", "image"]);
    expect(JSON.stringify(img.details).includes(FAKE_JPEG_BASE64)).toBe(false);
  });

  test("an unknown art- id, a wrong kind, and no artifacts seam are errors the Agent can act on", async () => {
    const { tools, ids } = await published(VISION);
    await expect(tools.inspect_attachment.execute("t1", { id: "art-z9-zzz", kind: "text" })).rejects.toThrow("No generated file art-z9-zzz");
    await expect(tools.inspect_attachment.execute("t2", { id: ids[0], kind: "pdf_pages", pages: [1] })).rejects.toThrow("list_artifacts");
    await expect(world().tools.inspect_attachment.execute("t3", { id: ids[0], kind: "text" })).rejects.toThrow("aren't available");
  });
});

describe("app_files and app_sql", () => {
  async function withData(overrides: Partial<AgentToolsDeps> = {}) {
    const appData = new FakeAppData();
    const w = await withApp({ appData, ...overrides });
    return { ...w, appData };
  }
  const files = (w: { tools: any }, params: Record<string, unknown>) => w.tools.app_files.execute("f", { app: "budget-tracker", version: "draft", ...params });
  const sql = (w: { tools: any }, params: Record<string, unknown>) => w.tools.app_sql.execute("s", { app: "budget-tracker", version: "draft", db: "notes", ...params });

  test("each op answers in words for the Agent and details for the card", async () => {
    const w = await withData();
    expect(text(await files(w, { op: "list" }))).toBe("No files in the draft data yet.");
    const wrote = await files(w, { op: "write", path: "notes/today.txt", content: "héllo" });
    expect(text(wrote)).toBe("Wrote notes/today.txt (6 bytes) in budget-tracker's Draft data.");
    expect(wrote.details).toEqual({ app: "budget-tracker", version: "draft", op: "write", path: "notes/today.txt", bytes: 6 });
    expect(text(await files(w, { op: "write", path: "notes/today.txt", content: "!", append: true }))).toBe("Appended to notes/today.txt (1 bytes) in budget-tracker's Draft data.");
    expect(text(await files(w, { op: "write", path: "blob.bin", content: "AAEC/w==", encoding: "base64", version: "stable" }))).toBe("Wrote blob.bin (4 bytes) in budget-tracker's persistent data.");
    expect(text(await files(w, { op: "list" }))).toBe("notes/\nnotes/today.txt  7 B");
    const read = await files(w, { op: "read", path: "notes/today.txt" });
    expect(text(read)).toBe("héllo!");
    expect(read.details).toEqual({ app: "budget-tracker", version: "draft", op: "read", path: "notes/today.txt", bytes: 7 });
    expect(text(await files(w, { op: "read", path: "blob.bin", encoding: "base64", version: "stable" }))).toBe("base64:AAEC/w==");
    const deleted = await files(w, { op: "delete", path: "notes", recursive: true });
    expect([text(deleted), (deleted.details as any).deleted]).toEqual(["Deleted notes.", true]);
    expect(text(await files(w, { op: "delete", path: "notes" }))).toBe("Nothing at notes.");
  });

  test("a read that doesn't reach the end says where to go on", async () => {
    const w = await withData();
    await w.appData.write("budget-tracker", "draft", "big.txt", "x".repeat(70 * 1024), { encoding: "utf8" });
    expect(text(await files(w, { op: "read", path: "big.txt" }))).toContain("[bytes 0–65536 of 71680; read on with offset 65536]");
    expect(text(await files(w, { op: "read", path: "big.txt", offset: 65536 }))).toBe("x".repeat(6144));
  });

  test("missing path or content is a clear error, before anything is sent", async () => {
    const w = await withData();
    await expect(files(w, { op: "read" })).rejects.toThrow("app_files read needs a path.");
    await expect(files(w, { op: "write", path: "a.txt" })).rejects.toThrow("app_files write needs content");
    expect(w.appData.area("budget-tracker", "draft").size).toBe(0);
  });

  test("writes, deletes and SQL take the edit lock; lists and reads don't", async () => {
    const w = await withData();
    await w.appData.write("budget-tracker", "draft", "a.txt", "a", { encoding: "utf8" });
    // This turn's Conversation (c1, which created it) holds the edit lock; another Conversation's turn:
    const fresh = createAgentTools({ apps: w.apps, builder: new FakeBuilder(), runtime: new FakeRuntime(w.apps, new FakeBuilder()), writeData: async () => {}, conversationId: "c2", confirmDiscard: async () => true, appData: w.appData });
    expect(text(await files(fresh, { op: "list" }))).toContain("a.txt");
    expect(text(await files(fresh, { op: "read", path: "a.txt" }))).toBe("a");
    const busy = "Budget Tracker is being edited in another Conversation";
    await expect(files(fresh, { op: "write", path: "b.txt", content: "b" })).rejects.toThrow(busy);
    await expect(files(fresh, { op: "delete", path: "a.txt" })).rejects.toThrow(busy);
    await expect(sql(fresh, { sql: "SELECT 1" })).rejects.toThrow(busy);
    expect(w.appData.sqlRequests).toEqual([]);
  });

  test("Kotlin's refusals reach the Agent as they are", async () => {
    const w = await withData();
    w.appData.running.add("budget-tracker/draft");
    await expect(files(w, { op: "write", path: "a.txt", content: "a" })).rejects.toThrow("This version is running. Close it or wait for its preview run to end, then try again.");
    await expect(files(w, { op: "read", path: "nope.txt" })).rejects.toThrow('No file "nope.txt" in the Draft data.');
  });

  test("SQL rows are JSON objects, one per line, cut with a note; changes are counted; blobs show their size", async () => {
    const w = await withData();
    w.appData.sqlScript.push({ columns: ["n", "data", "big"], rows: [[1, { $bytes: 4 }, { $bigint: "9007199254740993" }]] });
    const rows = await sql(w, { sql: "SELECT count(*) AS n, data, big FROM notes", params: [1] });
    expect(text(rows)).toBe('{"n":1,"data":{"$bytes":4},"big":{"$bigint":"9007199254740993"}}');
    expect(rows.details).toEqual({ app: "budget-tracker", version: "draft", db: "notes", rows: 1 });
    expect(w.appData.sqlRequests).toEqual([{ app: "budget-tracker", version: "draft", db: "notes", sql: "SELECT count(*) AS n, data, big FROM notes", params: [1] }]);
    w.appData.sqlScript.push({ changes: 2, lastInsertRowid: 7 });
    const changed = await sql(w, { sql: "DELETE FROM notes" });
    expect([text(changed), (changed.details as any).changes]).toEqual(["OK: 2 rows changed (last insert rowid 7).", 2]);
    w.appData.sqlScript.push({ columns: ["x"], rows: Array.from({ length: 100 }, (_, i) => ["y".repeat(400) + i]), truncated: true });
    const cut = text(await sql(w, { sql: "SELECT x FROM notes" }));
    expect(cut).toContain("rows shown; add LIMIT/OFFSET)");
    expect(cut.length < 17 * 1024).toBe(true);
    w.appData.sqlScript.push({ columns: ["x"], rows: [["a"]], truncated: true });
    expect(text(await sql(w, { sql: "SELECT x FROM notes" }))).toBe('{"x":"a"}\n(more rows: add LIMIT/OFFSET)');
    w.appData.sqlScript.push({ columns: ["x"], rows: [] });
    expect(text(await sql(w, { sql: "SELECT x FROM notes WHERE 0" }))).toBe("No rows.");
  });

  test("without the Host's appData both tools say they're unavailable", async () => {
    const w = await withApp();
    await expect(files(w, { op: "list" })).rejects.toThrow("Mini App files aren't available on this Host.");
    await expect(sql(w, { sql: "SELECT 1" })).rejects.toThrow("Mini App files aren't available on this Host.");
  });

  test("after the stopping rule, changes are refused like write_data; reads still answer", async () => {
    const w = await withData();
    await w.tools.write_file.execute("w", { app: w.id, path: "App.tsx", content: `import { mount, Text } from "nsh";\nthrow new Error("boom-marker");\nmount(() => <Text>x</Text>);\n` });
    w.runtime.scriptView(w.id, { throws: { message: "Error: boom", marker: "boom-marker" } });
    for (let i = 0; i < 5; i++) await w.tools.run_draft.execute(`r${i}`, { app: w.id });
    await expect(files(w, { op: "write", path: "a.txt", content: "a" })).rejects.toThrow("Stopped after 5 failed build/run cycles");
    await expect(sql(w, { sql: "DELETE FROM t" })).rejects.toThrow("Stopped after 5 failed build/run cycles");
    expect(text(await files(w, { op: "list" }))).toBe("No files in the draft data yet.");
  });
});
