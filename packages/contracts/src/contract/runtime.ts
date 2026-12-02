// The Runtime contract: run_draft's result, crash reports, and builds never breaking what runs.
import { describe, expect, test } from "nsh/test";
import { CRASH_CONSOLE_LINES } from "../runtime";
import type { AppStore } from "../apps";
import type { CrashReport, Runtime } from "../runtime";

/** What a Mini App's code does when its view runs, played by the world (it is Kotlin's view in the real one). */
export type ViewScript = {
  /** Console lines it logs, as `[level, text]`. */
  console?: [level: "log" | "warn" | "error", text: string][];
  /** It throws `Error(message)` from the bundle line holding `marker` (a string in the source). */
  throws?: { message: string; marker: string };
};

export type RuntimeWorld = {
  runtime: Runtime;
  /** The store the runtime reads Mini Apps from. */
  apps: AppStore;
  /** From now on, every run of `app`'s view (shown or hidden) does this. */
  scriptView(app: string, script: ViewScript): void;
  /** A shown Mini App's view crashes after logging `consoleLines` lines (`line 1` … `line N`). */
  crash(app: string, message: string, consoleLines: number): Promise<void>;
};

const GOOD = `import { mount, Text } from "nsh";
import { risky } from "./lib/risky";

mount(() => <Text>{risky()}</Text>);
`;
const RISKY = `export function risky(): string {
  const value = "ok";
  if (value === "ok") throw new Error("boom-marker");
  return value;
}
`;

const meta = { description: "Test app.", icon: { emoji: "🧪", color: "#336699" }, capabilities: [] };

export function runtimeContract(name: string, makeWorld: () => RuntimeWorld | Promise<RuntimeWorld>) {
  async function draftApp(world: RuntimeWorld, files: Record<string, string>) {
    const { id } = await world.apps.create({ name: "Runtime Test", ...meta });
    for (const [path, content] of Object.entries(files)) await world.apps.writeFile(id, path, content);
    return id;
  }

  describe(`Runtime contract: ${name}`, () => {
    test("run_draft of a clean Draft is ok and carries its console", async () => {
      const world = await makeWorld();
      const id = await draftApp(world, { "App.tsx": GOOD, "lib/risky.ts": "export const risky = () => \"fine\";\n" });
      world.scriptView(id, { console: [["log", "started"], ["warn", "careful"]] });
      const result = await world.runtime.runDraft(id, { durationMs: 200 });
      expect(result).toMatchObject({ ok: true, buildErrors: [], runtimeError: null });
      expect(result.console.map((l) => [l.level, l.text])).toEqual([["log", "started"], ["warn", "careful"]]);
    });

    test("run_draft reports build errors as path:line:col and doesn't run the Draft", async () => {
      const world = await makeWorld();
      const id = await draftApp(world, { "App.tsx": GOOD, "lib/risky.ts": "export function risky( {\n" });
      world.scriptView(id, { console: [["log", "should not run"]] });
      const result = await world.runtime.runDraft(id, { durationMs: 200 });
      expect(result.ok).toBe(false);
      expect(result.buildErrors.some((e) => e.path === "lib/risky.ts")).toBe(true);
      expect(result.runtimeError).toBe(null);
      expect(result.console).toEqual([]);
    });

    test("run_draft reports a runtime error with its stack mapped to source paths", async () => {
      const world = await makeWorld();
      const id = await draftApp(world, { "App.tsx": GOOD, "lib/risky.ts": RISKY });
      world.scriptView(id, { throws: { message: "boom-marker", marker: "boom-marker" } });
      const result = await world.runtime.runDraft(id, { durationMs: 200 });
      expect(result.ok).toBe(false);
      expect(result.runtimeError?.message).toContain("boom-marker");
      expect(result.runtimeError?.stack).toContain("lib/risky.ts:3:");
      expect(result.runtimeError?.stack).not.toContain("bundle.js:");
    });

    test("run_draft needs a Draft", async () => {
      const world = await makeWorld();
      const id = await draftApp(world, { "App.tsx": GOOD, "lib/risky.ts": "export const risky = () => \"fine\";\n" });
      await world.apps.keep(id);
      await expect(world.runtime.runDraft(id)).rejects.toMatchObject({ code: "no_draft" });
    });

    test("a crash reaches listeners with the version and the last console lines", async () => {
      const world = await makeWorld();
      const id = await draftApp(world, { "App.tsx": GOOD, "lib/risky.ts": "export const risky = () => \"fine\";\n" });
      await world.apps.keep(id);
      const reports: CrashReport[] = [];
      const unsubscribe = world.runtime.onCrash((r) => reports.push(r));
      await world.runtime.open(id, "stable");
      await world.crash(id, "kaput", 250);
      expect(reports.length).toBe(1);
      expect(reports[0]).toMatchObject({ app: id, version: "stable", error: { message: "kaput" } });
      expect(reports[0].console.length).toBe(CRASH_CONSOLE_LINES);
      expect(reports[0].console[0].text).toBe("line 51");
      expect(reports[0].console[CRASH_CONSOLE_LINES - 1].text).toBe("line 250");
      unsubscribe();
      await world.crash(id, "again", 1);
      expect(reports.length).toBe(1);
    });

    test("Restart app reloads a crashed view, which keeps reporting crashes", async () => {
      const world = await makeWorld();
      const id = await draftApp(world, { "App.tsx": GOOD, "lib/risky.ts": "export const risky = () => \"fine\";\n" });
      const reports: CrashReport[] = [];
      world.runtime.onCrash((r) => reports.push(r));
      await world.runtime.open(id, "draft");
      await world.crash(id, "first", 1);
      await world.runtime.restart(id);
      await world.crash(id, "second", 1);
      expect(reports.map((r) => [r.version, r.error.message])).toEqual([["draft", "first"], ["draft", "second"]]);
      await world.runtime.close(id);
      await expect(world.runtime.restart(id)).rejects.toThrow();
    });

    test("opening a version that never built shows its build errors as a crash", async () => {
      const world = await makeWorld();
      const id = await draftApp(world, { "App.tsx": GOOD, "lib/risky.ts": "export function risky( {\n" });
      const reports: CrashReport[] = [];
      world.runtime.onCrash((r) => reports.push(r));
      await world.runtime.open(id, "draft");
      expect(reports.length).toBe(1);
      expect(reports[0]).toMatchObject({ app: id, version: "draft" });
      expect(reports[0].error.message).toContain("lib/risky.ts:1:");
    });

    test("a Draft that stops building keeps running its last good build", async () => {
      const world = await makeWorld();
      const id = await draftApp(world, { "App.tsx": GOOD, "lib/risky.ts": "export const risky = () => \"fine\";\n" });
      const reports: CrashReport[] = [];
      world.runtime.onCrash((r) => reports.push(r));
      await world.runtime.open(id, "draft");
      await world.apps.writeFile(id, "lib/risky.ts", "export function risky( {\n");
      await world.runtime.open(id, "draft");
      expect(reports).toEqual([]);
    });
  });
}
