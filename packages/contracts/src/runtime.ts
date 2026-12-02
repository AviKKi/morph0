// The runtime seam: Mini App views, console and crash capture, `run_draft` (spec "Runtime").
// Kotlin owns the views (`runtime.*` host.calls); this is the TS face the Host and agent-tools use.
import type { Version } from "./apps";
import type { Diagnostic } from "./builder";

export type ConsoleLevel = "debug" | "log" | "info" | "warn" | "error";
export type ConsoleLine = { level: ConsoleLevel; text: string; /** ms since epoch */ at: number };

/** A thrown error, its stack already mapped to source paths (`components/Chart.tsx:12:5`). */
export type RuntimeError = { message: string; stack: string };

/** How many console lines a crash report carries. */
export const CRASH_CONSOLE_LINES = 200;
/** How long `runDraft` lets a Draft run before reporting, by default. */
export const RUN_DRAFT_MS = 3000;

/** What `runDraft` saw. `ok` is true when there were no build errors and no runtime error. */
export type RunResult = {
  ok: boolean;
  buildErrors: Diagnostic[];
  runtimeError: RuntimeError | null;
  /** Console output while it ran, oldest first. */
  console: ConsoleLine[];
};

/** A crash, as "Ask Agent to fix" hands it to a new Conversation. */
export type CrashReport = {
  app: string;
  version: Version;
  error: RuntimeError;
  /** The last ≤ CRASH_CONSOLE_LINES console lines before the crash, oldest first. */
  console: ConsoleLine[];
  at: number;
};

/**
 * Runs Mini Apps. Each runs in a view of its own with an explicit grant list (only `morph0.*` Bridge
 * calls) and its own storage; a Draft's storage is its Draft data.
 */
export interface Runtime {
  /**
   * Builds (if its bundle is stale) and shows a Mini App full screen. A build failure or a crash is
   * reported to `onCrash` listeners and shows the crash screen; a Draft that fails to build keeps
   * running its last good bundle.
   */
  open(app: string, version: Version): Promise<void>;
  close(app: string): Promise<void>;
  /** "Restart app" on the crash screen: reloads the view from its bundle. */
  restart(app: string): Promise<void>;
  /**
   * Links the Draft, runs it hidden for `durationMs` (default RUN_DRAFT_MS), and reports. Never
   * throws for a broken Draft: that's what the result is for. Throws only when there is no Draft.
   */
  runDraft(app: string, options?: { durationMs?: number; signal?: AbortSignal }): Promise<RunResult>;
  /** Hears every crash of a shown Mini App. Returns the unsubscribe. */
  onCrash(listener: (report: CrashReport) => void): () => void;
}
