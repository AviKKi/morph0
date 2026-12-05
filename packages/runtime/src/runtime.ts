// The runtime's TS face (spec "Runtime"): builds a Mini App's version into its bundle cache and shows
// it in a Kotlin view of its own (`runtime.*` host.calls), maps crash stacks to source paths, and keeps
// the views' console in the app's logs.
//
// Bundles are a cache. Each version's folder holds `bundle.js`, `bundle.js.map` and `build.json`, whose
// key covers the sources and the Host build (`buildTag`); a missing or stale cache is rebuilt from source
// on open. A Draft that stops building keeps running its last good bundle; a Stable that can't be built
// shows its errors as a crash, never an older bundle.
//
// Kotlin decides what the view may do: it grants only the `morph0.*` calls of `capabilities` and gives
// the view `dataDir` as its storage. This side only names them.
//
// Crashes (#29): every bundle has the console shim (src/console-shim.ts) after the prelude, so Kotlin hears the
// view's console and sends its last lines with each crash. A crash, or a build that fails on open, is
// mapped to source paths, kept as the version's crash record (`crashFile`, and in its logs, which
// `read_logs` reads), then reported to `onCrash` (the crash screen). Kotlin keeps a crashed view hidden
// until "Restart app" reloads it; after a failed build, Restart builds and opens again.
//
// The fix loop (#32): run_draft's result carries the compiler's warnings (kept in build.json beside the
// cached bundle) as warn console lines, and each run goes into the Draft's logs, so read_logs(draft)
// shows the last run, its console and its error.
import { AppStoreError, CRASH_CONSOLE_LINES, formatDiagnostic, RUN_DRAFT_MS } from "@morph0/contracts";
import type { AppStore, Builder, ConsoleLine, CrashReport, Diagnostic, HostCall, HostFiles, Json, RunResult, Runtime, RuntimeError, Version } from "@morph0/contracts";
import { consoleShim, shiftSourceMap, unshiftSourceMap } from "./console-shim";

/** Where a Mini App's bundles and data live in the Host's files (the app-store's layout). */
export type RuntimeLayout = {
  bundleDir(app: string, version: Version): string;
  dataDir(app: string, version: Version): string;
  /** The version's last crash record (a CrashReport as JSON). */
  crashFile(app: string, version: Version): string;
};

/** The runtime, plus the crash records it keeps for the fix loop. */
export type MiniAppRuntime = Runtime & {
  /** The last crash of a version (a runtime error or a failed build), or null if it never crashed. */
  lastCrash(app: string, version: Version): Promise<CrashReport | null>;
};

export type RuntimeDeps = {
  call: HostCall;
  /** Kotlin's events (production: NSH's `host.on`). Returns the unsubscribe. */
  on(event: string, listener: (data: unknown) => void): () => void;
  apps: AppStore;
  builder: Builder;
  files: HostFiles;
  layout: RuntimeLayout;
  /** The Host build: a new one rebuilds every bundle on its first open. */
  buildTag?: string;
  /**
   * JS every bundle starts with, before the Mini App's own code: the Bridge's (`@morph0/bridge`
   * `bridgePrelude`, which puts `localStorage` in place). A new prelude rebuilds every bundle.
   */
  prelude?: string;
  now?: () => number;
};

/**
 * The file beside a shown view's bundle that says what Host chrome is drawn over it (#31):
 * `{"draftStrip": boolean}`, written before every runtime.open. Kotlin's MiniAppViews reads it; a hidden
 * run (runtime.runHidden) is never shown, so whatever is there is ignored.
 */
export const CHROME_FILE = "chrome.json";

/** A build: its source map and the compiler's warnings (kept in build.json, so a cached build has them too). */
type Built = { ok: true; sourceMap: string; warnings: Diagnostic[] } | { ok: false; errors: Diagnostic[] };
type RawCrash = { app: string; version: Version; error: RuntimeError; console: ConsoleLine[] };

export function createRuntime(deps: RuntimeDeps): MiniAppRuntime {
  const { call, apps, builder, files, layout } = deps;
  const now = deps.now ?? Date.now;
  const prelude = deps.prelude === undefined || deps.prelude === "" || deps.prelude.endsWith("\n") ? (deps.prelude ?? "") : `${deps.prelude}\n`;
  /** What every bundle starts with: the prelude, then the console shim's one line. */
  const header = `${prelude}${consoleShim()}\n`;
  const headerLines = header.split("\n").length - 1;
  const listeners = new Set<(report: CrashReport) => void>();
  /** Shown views: app → the version and the source map of the bundle it runs. */
  const shown = new Map<string, { version: Version; sourceMap: string }>();
  /** Apps whose last open failed to build: Restart opens them again. */
  const failed = new Map<string, Version>();

  deps.on("runtime.crashed", (data) => {
    const raw = data as RawCrash;
    void crashed(raw);
  });
  deps.on("runtime.console", (data) => {
    const { app, version, lines } = data as { app: string; version: Version; lines: ConsoleLine[] };
    apps.appendLogs(app, version, lines.map(logLine)).catch(() => {});
  });
  deps.on("runtime.action", (data) => {
    const { app, action } = data as { app: string; action: string };
    if (action === "back") {
      shown.delete(app);
      failed.delete(app);
    }
  });

  async function crashed(raw: RawCrash) {
    const sourceMap = shown.get(raw.app)?.sourceMap ?? (await linkedMap(layout.bundleDir(raw.app, raw.version))) ?? "";
    const error = { message: raw.error.message, stack: mapStack(raw.error.stack, sourceMap) };
    await report({ app: raw.app, version: raw.version, error, console: raw.console.slice(-CRASH_CONSOLE_LINES), at: now() });
  }

  /**
   * Maps a view's stack to source paths, when NSH hasn't already (it maps with the shifted map beside
   * the bundle). `bundle.js` is the header (the prelude and the console shim) and then the linked bundle
   * the source map describes: positions below the header move up by its lines first; positions in it
   * name the Bridge's code, which is no Mini App file.
   */
  function mapStack(stack: string, sourceMap: string): string {
    const shifted = stack.replace(/((?:[^\s()]*\/)?)bundle\.js:(\d+):(\d+)/g, (_whole, dir: string, line: string, col: string) =>
      Number(line) > headerLines ? `${dir}bundle.js:${Number(line) - headerLines}:${col}` : `morph0-bridge.js:${line}:${col}`,
    );
    return builder.mapStack(shifted, sourceMap);
  }

  /** Tells the listeners (the crash screen), then keeps the crash record; one that can't be written is skipped. */
  async function report(crash: CrashReport) {
    for (const listener of [...listeners]) listener(crash);
    await files.write(layout.crashFile(crash.app, crash.version), JSON.stringify(crash)).catch(() => {});
    await apps.appendLogs(crash.app, crash.version, crashLines(crash.error)).catch(() => {});
  }

  /**
   * Builds a version into its cache folder unless the cache is current. When the build fails, a Draft
   * falls back to its last good bundle if `lastGood` allows.
   */
  async function build(app: string, version: Version, lastGood = version === "draft"): Promise<Built> {
    const dir = layout.bundleDir(app, version);
    const sources: Record<string, string> = {};
    for (const path of await apps.listFiles(app, version)) sources[path] = await apps.readFile(app, version, path);
    const key = buildKey(`${deps.buildTag ?? ""}\u0000${header}`, sources);

    const meta = await files.read(`${dir}/build.json`);
    const cached = meta === null ? null : parseMeta(meta);
    if (cached !== null && cached.key === key) {
      const sourceMap = await linkedMap(dir);
      if (sourceMap !== null && (await files.exists(`${dir}/bundle.js`))) return { ok: true, sourceMap, warnings: cached.warnings };
    }

    // A preview is only valid for the build that produced it.
    await files.remove(`${dir}/preview.txt`);
    const linked = await builder.link(sources);
    if (!linked.ok) {
      if (lastGood) {
        const sourceMap = await linkedMap(dir);
        if (sourceMap !== null && (await files.exists(`${dir}/bundle.js`))) return { ok: true, sourceMap, warnings: cached?.warnings ?? [] };
      }
      return { ok: false, errors: linked.errors };
    }
    // build.json last, and removed first: a cache is current only once all of it is written.
    await files.remove(`${dir}/build.json`);
    await files.write(`${dir}/bundle.js.map`, shiftSourceMap(linked.sourceMap, headerLines));
    await files.write(`${dir}/bundle.js`, header + linked.bundle);
    await files.write(`${dir}/build.json`, JSON.stringify({ key, warnings: linked.warnings }));
    return { ok: true, sourceMap: linked.sourceMap, warnings: linked.warnings };
  }

  async function open(app: string, version: Version) {
    failed.delete(app);
    const built = await build(app, version);
    if (!built.ok) {
      failed.set(app, version);
      await report({ app, version, error: { message: built.errors.map(formatDiagnostic).join("\n"), stack: "" }, console: [], at: now() });
      return;
    }
    const request = await viewRequest(app, version);
    // Beside the bundle, for Kotlin: whether the Host draws its Draft strip over the top of the view
    // (#31), on the Draft and on a Stable with a Draft pending. Kotlin starts the view below it.
    const draftStrip = version === "draft" || (await apps.get(app)).hasDraft;
    await files.write(`${request.bundleDir}/${CHROME_FILE}`, JSON.stringify({ draftStrip }));
    await call("runtime.open", request);
    shown.set(app, { version, sourceMap: built.sourceMap });
  }

  /** The linked map of a cached bundle, from the shimmed bundle's map beside it. */
  async function linkedMap(dir: string): Promise<string | null> {
    const beside = await files.read(`${dir}/bundle.js.map`);
    return beside === null ? null : unshiftSourceMap(beside, headerLines);
  }

  /** What runtime.open and runtime.runHidden both take. */
  async function viewRequest(app: string, version: Version) {
    const info = await apps.get(app);
    return { app, version, bundleDir: layout.bundleDir(app, version), dataDir: layout.dataDir(app, version), capabilities: info.capabilities as Json };
  }

  return {
    open,

    async close(app) {
      shown.delete(app);
      failed.delete(app);
      await call("runtime.close", { app });
    },

    async restart(app) {
      const view = failed.get(app);
      if (view !== undefined) return open(app, view);
      if (!shown.has(app)) throw new Error(`${app} is not open`);
      await call("runtime.restart", { app });
    },

    async lastCrash(app, version) {
      const text = await files.read(layout.crashFile(app, version)).catch(() => null);
      if (text === null) return null;
      try {
        return JSON.parse(text) as CrashReport;
      } catch {
        return null;
      }
    },

    async runDraft(app, options = {}): Promise<RunResult> {
      const summary = await apps.get(app);
      if (!summary.hasDraft) throw new AppStoreError("no_draft", `${summary.name} has no Draft`);
      throwIfAborted(options.signal);
      // Never the last good build: run_draft reports what the Draft is now.
      const built = await build(app, "draft", false);
      if (!built.ok) {
        // The run goes in the Draft's logs too, where read_logs finds it (#32).
        await apps.appendLogs(app, "draft", ["[run_draft] the Draft doesn't build", ...built.errors.map((e) => `[build] ${formatDiagnostic(e)}`)]).catch(() => {});
        return { ok: false, buildErrors: built.errors, runtimeError: null, console: [] };
      }
      throwIfAborted(options.signal);

      const durationMs = Math.min(30000, Math.max(100, Math.round(options.durationMs ?? RUN_DRAFT_MS)));
      const reply = (await call("runtime.runHidden", { ...(await viewRequest(app, "draft")), durationMs })) as { runtimeError: RuntimeError | null; console: ConsoleLine[] };
      const runtimeError = reply.runtimeError && { message: reply.runtimeError.message, stack: mapStack(reply.runtimeError.stack, built.sourceMap) };
      // The compiler's warnings (#32) come first, as the console's warnings do: run_draft reports both.
      const at = now();
      const lines = [...built.warnings.map((w): ConsoleLine => ({ level: "warn", text: formatDiagnostic(w), at })), ...reply.console];
      await apps.appendLogs(app, "draft", [`[run_draft] the Draft ran hidden for ${durationMs} ms`, ...lines.map(logLine), ...(runtimeError ? crashLines(runtimeError) : [])]).catch(() => {});
      return { ok: runtimeError === null, buildErrors: [], runtimeError, console: lines };
    },

    onCrash(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

function throwIfAborted(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw signal.reason ?? new Error("run_draft was aborted");
}

/** A console line as the logs keep it: one line, its level first. */
function logLine(line: ConsoleLine): string {
  return `[${line.level}] ${line.text.replace(/\r?\n/g, " ")}`;
}

/** A thrown error as the logs keep it: its message, then its stack's lines, each marked `[crash]`. */
function crashLines(error: RuntimeError): string[] {
  const lines = [error.message, ...error.stack.split("\n").filter((l) => l.trim() !== "" && l.trim() !== error.message.trim())];
  return lines.map((l) => `[crash] ${l}`);
}

/** build.json: the cache key, and the warnings of the build it names. */
function parseMeta(meta: string): { key: string; warnings: Diagnostic[] } | null {
  try {
    const parsed = JSON.parse(meta) as { key?: string; warnings?: Diagnostic[] };
    return typeof parsed.key === "string" ? { key: parsed.key, warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [] } : null;
  } catch {
    return null;
  }
}

/** A digest of the Host build and every source file (path and content). */
function buildKey(tag: string, sources: Record<string, string>): string {
  const parts = [tag];
  for (const path of Object.keys(sources).sort()) parts.push(path, sources[path]);
  return `${parts.length}-${cyrb53(parts.join("\u0000"), 1)}${cyrb53(parts.join("\u0000"), 2)}`;
}

/** cyrb53: a fast 53-bit string hash (public domain), in base 36. */
function cyrb53(text: string, seed: number): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
