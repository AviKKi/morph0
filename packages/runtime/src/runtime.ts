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
import { AppStoreError, CRASH_CONSOLE_LINES, formatDiagnostic, RUN_DRAFT_MS } from "@morph0/contracts";
import type { AppStore, Builder, ConsoleLine, CrashReport, Diagnostic, HostCall, HostFiles, Json, RunResult, Runtime, RuntimeError, Version } from "@morph0/contracts";

/** Where a Mini App's bundles and data live in the Host's files (the app-store's layout). */
export type RuntimeLayout = {
  bundleDir(app: string, version: Version): string;
  dataDir(app: string, version: Version): string;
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

type Built = { ok: true; sourceMap: string } | { ok: false; errors: Diagnostic[] };
type RawCrash = { app: string; version: Version; error: RuntimeError; console: ConsoleLine[] };

export function createRuntime(deps: RuntimeDeps): Runtime {
  const { call, apps, builder, files, layout } = deps;
  const now = deps.now ?? Date.now;
  const prelude = deps.prelude === undefined || deps.prelude === "" || deps.prelude.endsWith("\n") ? (deps.prelude ?? "") : `${deps.prelude}\n`;
  const preludeLines = prelude.split("\n").length - 1;
  const listeners = new Set<(report: CrashReport) => void>();
  /** Shown views: app → the version and the source map of the bundle it runs. */
  const shown = new Map<string, { version: Version; sourceMap: string }>();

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
    if (action === "back") shown.delete(app);
  });

  async function crashed(raw: RawCrash) {
    const sourceMap = shown.get(raw.app)?.sourceMap ?? (await files.read(`${layout.bundleDir(raw.app, raw.version)}/bundle.js.map`)) ?? "";
    const error = { message: raw.error.message, stack: mapStack(raw.error.stack, sourceMap) };
    emit({ app: raw.app, version: raw.version, error, console: raw.console.slice(-CRASH_CONSOLE_LINES), at: now() });
  }

  /**
   * Maps a view's stack to source paths. `bundle.js` is the prelude and then the linked bundle the
   * source map describes: positions below the prelude move up by its lines first; positions in it name
   * the Bridge's code, which is no Mini App file.
   */
  function mapStack(stack: string, sourceMap: string): string {
    if (preludeLines === 0) return builder.mapStack(stack, sourceMap);
    const shifted = stack.replace(/((?:[^\s()]*\/)?)bundle\.js:(\d+):(\d+)/g, (_whole, dir: string, line: string, col: string) =>
      Number(line) > preludeLines ? `${dir}bundle.js:${Number(line) - preludeLines}:${col}` : `morph0-bridge.js:${line}:${col}`,
    );
    return builder.mapStack(shifted, sourceMap);
  }

  function emit(report: CrashReport) {
    for (const listener of [...listeners]) listener(report);
  }

  /**
   * Builds a version into its cache folder unless the cache is current. When the build fails, a Draft
   * falls back to its last good bundle if `lastGood` allows.
   */
  async function build(app: string, version: Version, lastGood = version === "draft"): Promise<Built> {
    const dir = layout.bundleDir(app, version);
    const sources: Record<string, string> = {};
    for (const path of await apps.listFiles(app, version)) sources[path] = await apps.readFile(app, version, path);
    const key = buildKey(`${deps.buildTag ?? ""}\u0000${prelude}`, sources);

    const meta = await files.read(`${dir}/build.json`);
    if (meta !== null && parseKey(meta) === key) {
      const sourceMap = await files.read(`${dir}/bundle.js.map`);
      if (sourceMap !== null && (await files.exists(`${dir}/bundle.js`))) return { ok: true, sourceMap };
    }

    const linked = await builder.link(sources);
    if (!linked.ok) {
      if (lastGood) {
        const sourceMap = await files.read(`${dir}/bundle.js.map`);
        if (sourceMap !== null && (await files.exists(`${dir}/bundle.js`))) return { ok: true, sourceMap };
      }
      return { ok: false, errors: linked.errors };
    }
    // build.json last, and removed first: a cache is current only once all of it is written.
    await files.remove(`${dir}/build.json`);
    await files.write(`${dir}/bundle.js.map`, linked.sourceMap);
    await files.write(`${dir}/bundle.js`, prelude + linked.bundle);
    await files.write(`${dir}/build.json`, JSON.stringify({ key }));
    return { ok: true, sourceMap: linked.sourceMap };
  }

  /** What runtime.open and runtime.runHidden both take. */
  async function viewRequest(app: string, version: Version) {
    const info = await apps.get(app);
    return { app, version, bundleDir: layout.bundleDir(app, version), dataDir: layout.dataDir(app, version), capabilities: info.capabilities as Json };
  }

  return {
    async open(app, version) {
      const built = await build(app, version);
      if (!built.ok) {
        emit({ app, version, error: { message: built.errors.map(formatDiagnostic).join("\n"), stack: "" }, console: [], at: now() });
        return;
      }
      await call("runtime.open", await viewRequest(app, version));
      shown.set(app, { version, sourceMap: built.sourceMap });
    },

    async close(app) {
      shown.delete(app);
      await call("runtime.close", { app });
    },

    async restart(app) {
      if (!shown.has(app)) throw new Error(`${app} is not open`);
      await call("runtime.restart", { app });
    },

    async runDraft(app, options = {}): Promise<RunResult> {
      const summary = await apps.get(app);
      if (!summary.hasDraft) throw new AppStoreError("no_draft", `${summary.name} has no Draft`);
      throwIfAborted(options.signal);
      // Never the last good build: run_draft reports what the Draft is now.
      const built = await build(app, "draft", false);
      if (!built.ok) return { ok: false, buildErrors: built.errors, runtimeError: null, console: [] };
      throwIfAborted(options.signal);

      const durationMs = Math.min(30000, Math.max(100, Math.round(options.durationMs ?? RUN_DRAFT_MS)));
      const reply = (await call("runtime.runHidden", { ...(await viewRequest(app, "draft")), durationMs })) as { runtimeError: RuntimeError | null; console: ConsoleLine[] };
      const runtimeError = reply.runtimeError && { message: reply.runtimeError.message, stack: mapStack(reply.runtimeError.stack, built.sourceMap) };
      return { ok: runtimeError === null, buildErrors: [], runtimeError, console: reply.console };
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

function parseKey(meta: string): string | null {
  try {
    return (JSON.parse(meta) as { key?: string }).key ?? null;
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
