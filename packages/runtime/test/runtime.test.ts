// The runtime's TS face over runtime.* host.calls. Kotlin's views are played by a fake that reads the
// bundle the runtime wrote, as Kotlin's NshView does, and runs it as the world's script says. The
// builder and app-store are the contracts' fakes: this checks the runtime alone.
import { describe, expect, test } from "nsh/test";
import { validateHostMessage } from "@morph0/contracts";
import type { Builder, CrashReport, Diagnostic, Json, LinkResult, SourceFiles, Version } from "@morph0/contracts";
import { runtimeContract } from "@morph0/contracts/contract";
import type { RuntimeWorld, ViewScript } from "@morph0/contracts/contract";
import { createFakeHost, FakeAppStore, FakeBuilder, FakeHostFiles } from "@morph0/contracts/fakes";
import { consoleShim } from "../src/console-shim";
import { createRuntime } from "../index";
import type { RuntimeLayout } from "../index";

const layout: RuntimeLayout = {
  bundleDir: (app, version) => `apps/${app}/build/${version}`,
  dataDir: (app, version) => `apps/${app}/${version === "draft" ? "draft-data" : "data"}`,
  crashFile: (app, version) => `apps/${app}/logs/${version}.crash.json`,
};

/** A Builder that counts its links: a cached bundle is not linked again. */
class CountingBuilder implements Builder {
  links = 0;
  /** Warnings every good link reports (the compiler's, e.g. NSH's unknown classes). */
  warnings: Diagnostic[] = [];
  private inner = new FakeBuilder();
  compileFile(path: string, source: string) {
    return this.inner.compileFile(path, source);
  }
  async link(files: SourceFiles): Promise<LinkResult> {
    this.links++;
    const linked = await this.inner.link(files);
    return linked.ok ? { ...linked, warnings: [...linked.warnings, ...this.warnings] } : linked;
  }
  mapStack(stack: string, map: string) {
    return this.inner.mapStack(stack, map);
  }
}

type Shown = { app: string; version: Version; bundleDir: string; dataDir: string; capabilities: string[] };

/** The whole world: Kotlin's runtime.* side over the same files the runtime writes. */
function world(options: { buildTag?: string; prelude?: string; files?: FakeHostFiles; apps?: FakeAppStore } = {}) {
  const files = options.files ?? new FakeHostFiles();
  const apps = options.apps ?? new FakeAppStore();
  const builder = new CountingBuilder();
  const scripts = new Map<string, ViewScript>();
  const shown = new Map<string, Shown>();
  const listeners = new Map<string, Set<(data: unknown) => void>>();

  /** Kotlin sends an event; it must conform to its schema. */
  function send(name: string, data: Json) {
    const problems = validateHostMessage(name, "data", data);
    if (problems.length > 0) throw new Error(`${name}: ${problems.join("; ")}`);
    for (const listener of listeners.get(name) ?? []) listener(data);
  }

  /** What the view's JS throws: `Error(message)` at the bundle line holding `marker`. */
  async function thrown(bundleDir: string, { message, marker }: { message: string; marker: string }) {
    const lines = (await files.read(`${bundleDir}/bundle.js`))!.split("\n");
    const index = lines.findIndex((l) => l.includes(marker));
    return { message, stack: `Error: ${message}\n    at <anonymous> (bundle.js:${index + 1}:${lines[index].indexOf(marker) + 1})` };
  }

  const host = createFakeHost({
    "runtime.open": async (request: Shown) => {
      if ((await files.read(`${request.bundleDir}/bundle.js`)) === null) throw new Error("no bundle");
      shown.set(request.app, request);
    },
    "runtime.close": ({ app }) => void shown.delete(app),
    "runtime.restart": ({ app }) => {
      if (!shown.has(app)) throw new Error("not shown");
    },
    "runtime.runHidden": async ({ app, bundleDir }) => {
      if ((await files.read(`${bundleDir}/bundle.js`)) === null) throw new Error("no bundle");
      const script = scripts.get(app) ?? {};
      const console = (script.console ?? []).map(([level, text]) => ({ level, text, at: 1 }));
      return { runtimeError: script.throws ? await thrown(bundleDir, script.throws) : null, console };
    },
  });

  const runtime = createRuntime({
    call: host.call,
    on: (event, listener) => {
      const set = listeners.get(event) ?? new Set();
      listeners.set(event, set.add(listener));
      return () => void set.delete(listener);
    },
    apps,
    builder,
    files,
    layout,
    buildTag: options.buildTag,
    prelude: options.prelude,
    now: () => 42,
  });

  return {
    runtime,
    apps,
    files,
    builder,
    host,
    shown,
    send,
    scriptView: (app: string, script: ViewScript) => void scripts.set(app, script),
    async crash(app: string, message: string, consoleLines: number) {
      const view = shown.get(app);
      if (!view) throw new Error(`${app} is not shown`);
      const lines = Array.from({ length: consoleLines }, (_, i) => ({ level: "log", text: `line ${i + 1}`, at: i }));
      send("runtime.crashed", { app, version: view.version, error: { message, stack: `Error: ${message}` }, console: lines.slice(-200) });
    },
  };
}

runtimeContract("createRuntime over runtime.* host.calls", (): RuntimeWorld => world());

const meta = { name: "Cache Test", description: "Test app.", icon: { emoji: "🧪", color: "#336699" }, capabilities: ["storage" as const, "network" as const] };
const APP = `import { mount, Text } from "nsh";\nimport { label } from "./lib/label";\nmount(() => <Text>{label}</Text>);\n`;

async function kept(w: ReturnType<typeof world>) {
  const { id } = await w.apps.create(meta);
  await w.apps.writeFile(id, "App.tsx", APP);
  await w.apps.writeFile(id, "lib/label.ts", `export const label = "v1";\n`);
  await w.apps.keep(id);
  return id;
}

describe("the bundle cache", () => {
  test("a built bundle is reused; deleting it rebuilds from source", async () => {
    const w = world();
    const id = await kept(w);
    await w.runtime.open(id, "stable");
    await w.runtime.open(id, "stable");
    expect(w.builder.links).toBe(1);
    expect((await w.files.read(`apps/${id}/build/stable/bundle.js`))!.includes("v1")).toBe(true);
    expect(await w.files.exists(`apps/${id}/build/stable/bundle.js.map`)).toBe(true);

    await w.files.remove(`apps/${id}/build`);
    await w.runtime.open(id, "stable");
    expect(w.builder.links).toBe(2);
    expect(await w.files.exists(`apps/${id}/build/stable/bundle.js`)).toBe(true);
  });

  test("a source change, or a new Host build, rebuilds", async () => {
    const files = new FakeHostFiles();
    const apps = new FakeAppStore();
    const w = world({ files, apps, buildTag: "host 1" });
    const id = await kept(w);
    await w.runtime.open(id, "stable");
    await w.apps.writeFile(id, "lib/label.ts", `export const label = "v2";\n`);
    await w.apps.keep(id);
    await w.runtime.open(id, "stable");
    expect(w.builder.links).toBe(2);
    expect((await files.read(`apps/${id}/build/stable/bundle.js`))!.includes("v2")).toBe(true);

    const updated = world({ files, apps, buildTag: "host 2" });
    await updated.runtime.open(id, "stable");
    expect(updated.builder.links).toBe(1);
    await updated.runtime.open(id, "stable");
    expect(updated.builder.links).toBe(1);
  });

  test("Stable and Draft build apart", async () => {
    const w = world();
    const id = await kept(w);
    await w.apps.writeFile(id, "lib/label.ts", `export const label = "draft";\n`);
    await w.runtime.open(id, "stable");
    await w.runtime.open(id, "draft");
    expect((await w.files.read(`apps/${id}/build/stable/bundle.js`))!.includes("v1")).toBe(true);
    expect((await w.files.read(`apps/${id}/build/draft/bundle.js`))!.includes("draft")).toBe(true);
  });

  test("a Stable that no longer builds shows its errors rather than an old bundle", async () => {
    const files = new FakeHostFiles();
    const apps = new FakeAppStore();
    const id = await kept(world({ files, apps }));
    const w1 = world({ files, apps, buildTag: "host 1" });
    await w1.runtime.open(id, "stable");
    // A Host whose builder refuses what the old one took: the rebuild after an update fails.
    const w2 = world({ files, apps, buildTag: "host 2" });
    w2.builder.link = async () => ({ ok: false, errors: [{ path: "App.tsx", line: 1, col: 1, message: "refused", severity: "error" }] });
    const reports: string[] = [];
    w2.runtime.onCrash((r) => reports.push(r.error.message));
    await w2.runtime.open(id, "stable");
    expect(reports).toEqual(["App.tsx:1:1: refused"]);
    expect(w2.shown.has(id)).toBe(false);
  });
});

describe("views", () => {
  test("a view gets its bundle folder, its own data folder and app.json's Capabilities", async () => {
    const w = world();
    const id = await kept(w);
    await w.runtime.open(id, "stable");
    expect(w.shown.get(id)).toEqual({ app: id, version: "stable", bundleDir: `apps/${id}/build/stable`, dataDir: `apps/${id}/data`, capabilities: ["storage", "network"] });
    await w.apps.writeFile(id, "lib/label.ts", `export const label = "d";\n`);
    await w.runtime.open(id, "draft");
    expect(w.shown.get(id)).toMatchObject({ version: "draft", bundleDir: `apps/${id}/build/draft`, dataDir: `apps/${id}/draft-data` });
    await w.runtime.close(id);
    expect(w.shown.has(id)).toBe(false);
  });

  test("beside the bundle, chrome.json tells Kotlin to leave room for the Host's Draft strip (#31)", async () => {
    const w = world();
    const id = await kept(w);
    const chrome = async (version: Version) => JSON.parse((await w.files.read(`apps/${id}/build/${version}/chrome.json`))!);
    await w.runtime.open(id, "stable");
    expect(await chrome("stable")).toEqual({ draftStrip: false });
    await w.apps.writeFile(id, "lib/label.ts", `export const label = "d";\n`);
    // A Stable with a Draft pending ("Try Draft"), and the Draft itself (Keep, Discard).
    await w.runtime.open(id, "stable");
    expect(await chrome("stable")).toEqual({ draftStrip: true });
    await w.runtime.open(id, "draft");
    expect(await chrome("draft")).toEqual({ draftStrip: true });
    // run_draft's hidden view isn't shown, so it writes none (Kotlin's HiddenRuns ignores one left from an open).
    await w.files.remove(`apps/${id}/build/draft/chrome.json`);
    await w.runtime.runDraft(id);
    expect(await w.files.exists(`apps/${id}/build/draft/chrome.json`)).toBe(false);
  });

  test("a crash's stack is mapped to source paths through the shown bundle's map", async () => {
    const w = world();
    const id = await kept(w);
    await w.runtime.open(id, "stable");
    const bundle = (await w.files.read(`apps/${id}/build/stable/bundle.js`))!.split("\n");
    const line = bundle.findIndex((l) => l.includes('"v1"')) + 1;
    const reports: { stack: string }[] = [];
    w.runtime.onCrash((r) => reports.push(r.error));
    w.send("runtime.crashed", { app: id, version: "stable", error: { message: "boom", stack: `Error: boom\n    at x (bundle.js:${line}:1)` }, console: [] });
    expect(reports[0].stack).toBe("Error: boom\n    at x (lib/label.ts:1:1)");
  });

  test("a view's console lines go to that version's logs", async () => {
    const w = world();
    const id = await kept(w);
    await w.runtime.open(id, "stable");
    w.send("runtime.console", { app: id, version: "stable", lines: [{ level: "log", text: "hello", at: 1 }, { level: "warn", text: "two\nlines", at: 2 }] });
    await new Promise((r) => setTimeout(r, 0));
    expect(await w.apps.readLogs(id, "stable")).toEqual(["[log] hello", "[warn] two lines"]);
  });

  test("an aborted run_draft runs nothing", async () => {
    const w = world();
    const { id } = await w.apps.create(meta);
    const controller = new AbortController();
    controller.abort();
    await expect(w.runtime.runDraft(id, { signal: controller.signal })).rejects.toThrow();
    expect(w.host.calls()).toEqual([]);
  });

  test("Back in Kotlin closes the view: restart needs it shown again", async () => {
    const w = world();
    const id = await kept(w);
    await w.runtime.open(id, "stable");
    w.shown.delete(id);
    w.send("runtime.action", { app: id, version: "stable", action: "back" });
    await expect(w.runtime.restart(id)).rejects.toThrow();
  });
});

describe("run_draft for the fix loop (#32)", () => {
  test("each run's console and runtime error go to the Draft's logs, so read_logs(draft) shows the last run", async () => {
    const w = world();
    const id = await kept(w);
    await w.apps.writeFile(id, "lib/label.ts", `export const label = "d";\n`);
    w.scriptView(id, { console: [["log", "rendering"], ["warn", "total is NaN"]], throws: { message: "boom", marker: '"d"' } });
    const result = await w.runtime.runDraft(id, { durationMs: 200 });
    expect(result.runtimeError?.stack).toContain("lib/label.ts:1:");
    const logs = await w.apps.readLogs(id, "draft");
    expect(logs[0]).toBe("[run_draft] the Draft ran hidden for 200 ms");
    expect(logs.slice(1, 3)).toEqual(["[log] rendering", "[warn] total is NaN"]);
    expect(logs.slice(3).join("\n")).toContain("[crash] boom");
    expect(logs.slice(3).join("\n")).toContain("lib/label.ts:1:");
    expect(await w.apps.readLogs(id, "stable")).toEqual([]);
  });

  test("a Draft that doesn't build logs its build errors", async () => {
    const w = world();
    const id = await kept(w);
    await w.apps.writeFile(id, "lib/label.ts", `export const label = (;\n`);
    const result = await w.runtime.runDraft(id);
    expect(result.ok).toBe(false);
    const logs = await w.apps.readLogs(id, "draft");
    expect(logs[0]).toBe("[run_draft] the Draft doesn't build");
    expect(logs[1].startsWith("[build] lib/label.ts:1:")).toBe(true);
  });

  test("the compiler's warnings are forwarded as warn console lines, path:line:col, before the view's own", async () => {
    const w = world();
    const id = await kept(w);
    w.builder.warnings = [{ path: "App.tsx", line: 3, col: 14, message: "unknown class `shadow-glow`", severity: "warning" }];
    await w.apps.writeFile(id, "lib/label.ts", `export const label = "d";\n`);
    w.scriptView(id, { console: [["warn", "from the view"]] });
    const result = await w.runtime.runDraft(id, { durationMs: 200 });
    expect(result.ok).toBe(true);
    expect(result.console.map((l) => `${l.level}: ${l.text}`)).toEqual(["warn: App.tsx:3:14: warning: unknown class `shadow-glow`", "warn: from the view"]);
  });
});

describe("the Bridge prelude", () => {
  const PRELUDE = `import { host as __morph0_host } from "nsh";\nawait setUpBridge();\n`;

  test("every bundle starts with the prelude, so it runs before any Mini App code", async () => {
    const w = world({ prelude: PRELUDE });
    const id = await kept(w);
    await w.runtime.open(id, "stable");
    const bundle = (await w.files.read(`apps/${id}/build/stable/bundle.js`))!;
    expect(bundle.startsWith(PRELUDE)).toBe(true);
    expect(bundle.slice(PRELUDE.length)).toContain('"v1"');
    await w.apps.writeFile(id, "lib/label.ts", `export const label = "d";\n`);
    await w.runtime.runDraft(id, { durationMs: 200 });
    expect((await w.files.read(`apps/${id}/build/draft/bundle.js`))!.startsWith(PRELUDE)).toBe(true);
  });

  test("stacks still map to source lines below the prelude", async () => {
    const w = world({ prelude: PRELUDE });
    const id = await kept(w);
    await w.runtime.open(id, "stable");
    const bundle = (await w.files.read(`apps/${id}/build/stable/bundle.js`))!.split("\n");
    const line = bundle.findIndex((l) => l.includes('"v1"')) + 1;
    expect(line).toBeGreaterThan(2);
    const reports: { stack: string }[] = [];
    w.runtime.onCrash((r) => reports.push(r.error));
    w.send("runtime.crashed", { app: id, version: "stable", error: { message: "boom", stack: `Error: boom\n    at x (bundle.js:${line}:1)` }, console: [] });
    expect(reports[0].stack).toBe("Error: boom\n    at x (lib/label.ts:1:1)");
  });

  test("an error in the prelude names the Bridge, not a Mini App file", async () => {
    const w = world({ prelude: PRELUDE });
    const id = await kept(w);
    await w.runtime.open(id, "stable");
    const reports: { stack: string }[] = [];
    w.runtime.onCrash((r) => reports.push(r.error));
    w.send("runtime.crashed", { app: id, version: "stable", error: { message: "no storage", stack: "Error: no storage\n    at <anonymous> (bundle.js:2:7)" }, console: [] });
    expect(reports[0].stack).toBe("Error: no storage\n    at <anonymous> (morph0-bridge.js:2:7)");
  });

  test("the console shim follows the prelude, and the map beside the bundle skips both (#29)", async () => {
    const w = world({ prelude: PRELUDE });
    const id = await kept(w);
    await w.runtime.open(id, "stable");
    const bundle = (await w.files.read(`apps/${id}/build/stable/bundle.js`))!.split("\n");
    expect(bundle[2]).toBe(consoleShim());
    const beside = JSON.parse((await w.files.read(`apps/${id}/build/stable/bundle.js.map`))!);
    const linked = JSON.parse((await new FakeBuilder().link({ "App.tsx": APP, "lib/label.ts": `export const label = "v1";\n` }) as { sourceMap: string }).sourceMap);
    expect(beside.mappings).toBe(`;;;${linked.mappings}`);
  });

  test("a new prelude rebuilds bundles built with the old one", async () => {
    const files = new FakeHostFiles();
    const apps = new FakeAppStore();
    const w1 = world({ files, apps });
    const id = await kept(w1);
    await w1.runtime.open(id, "stable");
    const w2 = world({ files, apps, prelude: PRELUDE });
    await w2.runtime.open(id, "stable");
    expect(w2.builder.links).toBe(1);
    expect((await files.read(`apps/${id}/build/stable/bundle.js`))!.startsWith(PRELUDE)).toBe(true);
    await w2.runtime.open(id, "stable");
    expect(w2.builder.links).toBe(1);
  });
});

/** A fixture Mini App that throws from a file of its own, after logging. */
const THROWING = {
  "App.tsx": `import { mount, Text } from "nsh";\nimport { total } from "./lib/total";\n\nconsole.log("starting");\nmount(() => <Text>{total([1, 2])}</Text>);\n`,
  "lib/total.ts": `export function total(values: number[]): number {\n  let sum = 0;\n  for (const v of values) sum += v;\n  if (sum > 2) throw new Error("total-overflow");\n  return sum;\n}\n`,
};

async function throwing(w: ReturnType<typeof world>, version: "stable" | "draft" = "stable") {
  const { id } = await w.apps.create({ ...meta, name: "Totals" });
  for (const [path, source] of Object.entries(THROWING)) await w.apps.writeFile(id, path, source);
  if (version === "stable") await w.apps.keep(id);
  return id;
}

/** What Kotlin sends when the shown view of `app` throws at the line holding `marker`, after `console`. */
async function kotlinCrash(w: ReturnType<typeof world>, app: string, marker: string, console: string[]) {
  const view = w.shown.get(app)!;
  const lines = (await w.files.read(`${view.bundleDir}/bundle.js`))!.split("\n");
  const index = lines.findIndex((l) => l.includes(marker));
  const stack = `Error: ${marker}\n    at total (bundle.js:${index + 1}:${lines[index].indexOf("throw") + 1})\n    at <anonymous> (bundle.js:${lines.length - 1}:1)`;
  w.send("runtime.crashed", { app, version: view.version, error: { message: `Error: ${marker}`, stack }, console: console.map((text, i) => ({ level: "log", text, at: i })) });
  await new Promise((r) => setTimeout(r, 0));
}

describe("crashes (#29)", () => {
  test("every bundle starts with the console shim, and stacks still map to the right source line", async () => {
    const w = world();
    const id = await throwing(w);
    const reports: CrashReport[] = [];
    w.runtime.onCrash((r) => reports.push(r));
    await w.runtime.open(id, "stable");
    expect((await w.files.read(`apps/${id}/build/stable/bundle.js`))!.split("\n")[0]).toBe(consoleShim());
    await kotlinCrash(w, id, "total-overflow", ["starting"]);
    expect(reports.length).toBe(1);
    expect(reports[0].error.message).toBe("Error: total-overflow");
    expect(reports[0].error.stack.split("\n")[1]).toBe("    at total (lib/total.ts:4:16)");
    expect(reports[0].error.stack).not.toContain("bundle.js:");
    expect(reports[0].console.map((l) => l.text)).toEqual(["starting"]);
  });

  test("the map beside the bundle matches the shimmed bundle, and a cached bundle still maps crashes", async () => {
    const files = new FakeHostFiles();
    const apps = new FakeAppStore();
    const first = world({ files, apps });
    const id = await throwing(first);
    await first.runtime.open(id, "stable");
    const beside = JSON.parse((await files.read(`apps/${id}/build/stable/bundle.js.map`))!);
    expect(beside.mappings.startsWith(";")).toBe(true);
    // A new Host process: the bundle comes from the cache, its map from beside it.
    const second = world({ files, apps });
    const reports: CrashReport[] = [];
    second.runtime.onCrash((r) => reports.push(r));
    await second.runtime.open(id, "stable");
    expect(second.builder.links).toBe(0);
    await kotlinCrash(second, id, "total-overflow", []);
    expect(reports[0].error.stack.split("\n")[1]).toBe("    at total (lib/total.ts:4:16)");
  });

  test("a stack NSH already mapped through the map beside the bundle is kept as it is", async () => {
    const w = world();
    const id = await throwing(w);
    await w.runtime.open(id, "stable");
    const reports: CrashReport[] = [];
    w.runtime.onCrash((r) => reports.push(r));
    w.send("runtime.crashed", { app: id, version: "stable", error: { message: "Error: x", stack: "Error: x\n    at total (lib/total.ts:4:16)" }, console: [] });
    expect(reports[0].error.stack).toBe("Error: x\n    at total (lib/total.ts:4:16)");
  });

  test("a crash record (error, mapped stack, console, version) is kept where the Agent's tools read it", async () => {
    const w = world();
    const id = await throwing(w, "draft");
    await w.runtime.open(id, "draft");
    await kotlinCrash(w, id, "total-overflow", ["starting", "second"]);
    const crash = await w.runtime.lastCrash(id, "draft");
    expect(crash).toMatchObject({ app: id, version: "draft", error: { message: "Error: total-overflow" }, at: 42 });
    expect(crash!.error.stack).toContain("lib/total.ts:4:16");
    expect(crash!.console.map((l) => l.text)).toEqual(["starting", "second"]);
    expect(await w.runtime.lastCrash(id, "stable")).toBe(null);
    // read_logs reads the version's log: the crash is in it, after the console lines before it.
    const logs = await w.apps.readLogs(id, "draft");
    expect(logs[0]).toBe("[crash] Error: total-overflow");
    expect(logs).toContain("[crash]     at total (lib/total.ts:4:16)");
    expect(await w.apps.readLogs(id, "stable")).toEqual([]);
  });

  test("a failed build is a crash record too, and Restart app builds again", async () => {
    const w = world();
    const id = await throwing(w, "draft");
    await w.apps.writeFile(id, "lib/total.ts", "export function total( {\n");
    const reports: CrashReport[] = [];
    w.runtime.onCrash((r) => reports.push(r));
    await w.runtime.open(id, "draft");
    expect(reports.length).toBe(1);
    expect((await w.runtime.lastCrash(id, "draft"))?.error.message).toContain("lib/total.ts:1:");
    expect((await w.apps.readLogs(id, "draft"))[0]).toContain("[crash] lib/total.ts:1:");

    await w.runtime.restart(id);
    expect(reports.length).toBe(2);
    expect(w.shown.has(id)).toBe(false);

    await w.apps.writeFile(id, "lib/total.ts", THROWING["lib/total.ts"]);
    await w.runtime.restart(id);
    expect(w.shown.get(id)?.version).toBe("draft");
    expect(w.host.calls().filter((c) => c.name === "runtime.restart")).toEqual([]);
    await w.runtime.close(id);
    await expect(w.runtime.restart(id)).rejects.toThrow();
  });

  test("a Host update rebuilds on first open, and a rebuild that fails shows as a crash with a record", async () => {
    const files = new FakeHostFiles();
    const apps = new FakeAppStore();
    const before = world({ files, apps, buildTag: "host 1" });
    const id = await throwing(before);
    await before.runtime.open(id, "stable");
    const after = world({ files, apps, buildTag: "host 2" });
    after.builder.link = async () => ({ ok: false, errors: [{ path: "lib/total.ts", line: 4, col: 3, message: "not supported any more", severity: "error" }] });
    const reports: CrashReport[] = [];
    after.runtime.onCrash((r) => reports.push(r));
    await after.runtime.open(id, "stable");
    expect(reports.map((r) => [r.version, r.error.message])).toEqual([["stable", "lib/total.ts:4:3: not supported any more"]]);
    expect((await after.runtime.lastCrash(id, "stable"))?.error.message).toBe("lib/total.ts:4:3: not supported any more");
    expect(after.shown.has(id)).toBe(false);
  });

  test("a crash record that can't be stored still reaches the crash screen", async () => {
    const w = world();
    const id = await throwing(w);
    await w.runtime.open(id, "stable");
    w.files.write = async () => { throw new Error("disk full"); };
    w.apps.appendLogs = async () => { throw new Error("disk full"); };
    const reports: CrashReport[] = [];
    w.runtime.onCrash((r) => reports.push(r));
    await kotlinCrash(w, id, "total-overflow", []);
    expect(reports.length).toBe(1);
  });
});
