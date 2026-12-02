import { formatDiagnostic } from "../builder";
import { CRASH_CONSOLE_LINES } from "../runtime";
import type { AppStore, Version } from "../apps";
import type { Builder, LinkResult } from "../builder";
import type { ConsoleLine, CrashReport, RunResult, Runtime, RuntimeError } from "../runtime";
import type { RuntimeWorld, ViewScript } from "../contract/runtime";
import { FakeAppStore } from "./app-store";
import { FakeBuilder } from "./builder";

type Built = { bundle: string; sourceMap: string };

/**
 * A Runtime with no views: it builds with the given Builder and plays each Mini App's view from a
 * script (`scriptView`). `crash` plays a shown view crashing. Keeps each version's last good build.
 */
export class FakeRuntime implements Runtime {
  private listeners = new Set<(report: CrashReport) => void>();
  private scripts = new Map<string, ViewScript>();
  private lastGood = new Map<string, Built>();
  private shown = new Map<string, Version>();

  constructor(private readonly apps: AppStore, private readonly builder: Builder = new FakeBuilder()) {}

  scriptView(app: string, script: ViewScript) {
    this.scripts.set(app, script);
  }

  async open(app: string, version: Version) {
    const built = await this.build(app, version);
    if (!built.ok) {
      const good = this.lastGood.get(key(app, version));
      if (!good) {
        const message = built.errors.map(formatDiagnostic).join("\n");
        this.emit({ app, version, error: { message, stack: "" }, console: [], at: Date.now() });
        return;
      }
    } else {
      this.lastGood.set(key(app, version), { bundle: built.bundle, sourceMap: built.sourceMap });
    }
    this.shown.set(app, version);
  }

  async close(app: string) {
    this.shown.delete(app);
  }

  async restart(app: string) {
    if (!this.shown.has(app)) throw new Error(`${app} is not open`);
  }

  /** Runs no clock: the script says what the Draft did, whatever `durationMs` is. */
  async runDraft(app: string, _options?: { durationMs?: number; signal?: AbortSignal }): Promise<RunResult> {
    const built = await this.build(app, "draft");
    if (!built.ok) return { ok: false, buildErrors: built.errors, runtimeError: null, console: [] };
    const script = this.scripts.get(app) ?? {};
    const console = (script.console ?? []).map(([level, text]) => ({ level, text, at: Date.now() }));
    const runtimeError = script.throws ? this.throwAt(built, script.throws) : null;
    return { ok: runtimeError === null, buildErrors: [], runtimeError, console };
  }

  onCrash(listener: (report: CrashReport) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Plays a shown view crashing after logging `line 1` … `line N`. */
  async crash(app: string, message: string, consoleLines: number) {
    const version = this.shown.get(app);
    if (!version) throw new Error(`${app} is not open`);
    const lines: ConsoleLine[] = Array.from({ length: consoleLines }, (_, i) => ({ level: "log", text: `line ${i + 1}`, at: Date.now() }));
    this.emit({ app, version, error: { message, stack: `Error: ${message}` }, console: lines.slice(-CRASH_CONSOLE_LINES), at: Date.now() });
  }

  private async build(app: string, version: Version): Promise<LinkResult> {
    const files: Record<string, string> = {};
    for (const path of await this.apps.listFiles(app, version)) files[path] = await this.apps.readFile(app, version, path);
    return this.builder.link(files);
  }

  private throwAt(built: Built, { message, marker }: { message: string; marker: string }): RuntimeError {
    const lines = built.bundle.split("\n");
    const index = lines.findIndex((l) => l.includes(marker));
    if (index === -1) throw new Error(`scriptView: marker ${JSON.stringify(marker)} is not in the bundle`);
    const raw = `Error: ${message}\n    at <anonymous> (bundle.js:${index + 1}:${lines[index].indexOf(marker) + 1})`;
    return { message, stack: this.builder.mapStack(raw, built.sourceMap) };
  }

  private emit(report: CrashReport) {
    for (const listener of [...this.listeners]) listener(report);
  }
}

/** The Runtime contract's world over a FakeRuntime, a FakeAppStore and a FakeBuilder. */
export function fakeRuntimeWorld(): RuntimeWorld {
  const apps = new FakeAppStore();
  const runtime = new FakeRuntime(apps);
  return { runtime, apps, scriptView: (app, script) => runtime.scriptView(app, script), crash: (app, message, n) => runtime.crash(app, message, n) };
}

const key = (app: string, version: Version) => `${app}@${version}`;
