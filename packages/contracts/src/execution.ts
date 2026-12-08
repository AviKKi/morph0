// The execution seam (Morph0_Harness_Expansion_Spec.md §3, §4): `execute_python` runs Python in Kotlin's
// sandbox (native/execution) over a per-Conversation workspace. The Host picks the scope; the model picks
// only the code, its args, a timeout, and optionally which Mini App's Draft is `/workspace`. Mount paths,
// limits and quotas are Kotlin's: no native path ever crosses into JS. `run_command` (src/command.ts) reads the
// same scope through the same seam.
import type { CommandResult, RunCommandRequest } from "./command";

/** `denied`: Kotlin refused to start (busy scope, quota, unknown app). `unsupported`: no Python on this Host. */
export type ExecutionStatus = "ok" | "error" | "timeout" | "cancelled" | "denied" | "unsupported";

export type DraftFileChange = { path: string; change: "added" | "modified" | "deleted" };

/**
 * What happened to the Draft of a run with `app`: `committed` (the run's files replaced the Draft, all at
 * once), `unchanged` (the run changed nothing), `skipped` (the run didn't succeed: nothing committed),
 * `conflict` (the Draft changed while Python ran), `invalid` (the result breaks the Draft rules).
 */
export type DraftCommitStatus = "committed" | "unchanged" | "skipped" | "conflict" | "invalid";

export type DraftCommit = { app: string; status: DraftCommitStatus; changes: DraftFileChange[]; message?: string };

/**
 * A file published to the Conversation's `/outputs` this run. `artifactId` and the rest name its immutable
 * snapshot (src/artifacts.ts); a result from before artifacts, or one whose snapshot failed, has none.
 */
export type OutputFile = { path: string; sizeBytes: number; artifactId?: string; name?: string; mimeType?: string; sha256?: string };

export interface ExecutionResult {
  status: ExecutionStatus;
  exitCode?: number;
  stdout: string;
  stderr: string;
  /** stdout + stderr passed 16 KiB and were cut. */
  truncated: boolean;
  durationMs: number;
  /** Present exactly when the run was given an `app`. */
  draft?: DraftCommit;
  /** Files published to `/outputs` this run (new or changed); only a successful run publishes. */
  outputs: OutputFile[];
  /** Why a run was denied or unsupported (≤ 300 characters). */
  message?: string;
}

export type ExecutePythonRequest = { conversationId: string; app?: string; code: string; args?: string[]; timeoutMs?: number };

/** Python runs behind `execution.*` (Kotlin). */
export interface Execution {
  /** Runs to the end. An aborted `signal` cancels the run; it then resolves `cancelled`, nothing committed. */
  runPython(request: ExecutePythonRequest, signal?: AbortSignal): Promise<ExecutionResult>;
  /** Runs one read-only command (run_command). An aborted `signal` cancels it; it then resolves `cancelled`. */
  runCommand(request: RunCommandRequest, signal?: AbortSignal): Promise<CommandResult>;
  /** Removes a deleted Conversation's working files and outputs. Idempotent. */
  deleteConversation(conversationId: string): Promise<void>;
}

export const MAX_PYTHON_CODE = 100_000;
export const MAX_PYTHON_ARGS = 32;
export const MAX_PYTHON_TIMEOUT_MS = 120_000;
export const DEFAULT_PYTHON_TIMEOUT_MS = 30_000;
/** Ids the Host makes for `execution.runPython`/`execution.cancel`: `py-`, base36 time, a dash, base36 random. */
export const PYTHON_RUN_ID = /^py-[a-z0-9]+-[a-z0-9]+$/;
