import type { AppStore } from "../apps";
import type { CommandResult, RunCommandRequest } from "../command";
import type { DraftFileChange, ExecutePythonRequest, Execution, ExecutionResult } from "../execution";
import type { FakeArtifacts } from "./artifacts";

/** What a fake run does: the result, and (with `files`) the Draft files it writes and deletes when it commits. */
export type FakePythonRun = Partial<Omit<ExecutionResult, "draft">> & {
  /** With `app`: the files the run leaves in `/workspace` (null deletes one). Commits when the run succeeds. */
  files?: Record<string, string | null>;
  /** Overrides the Draft outcome (`conflict`, `invalid`…) instead of committing `files`. */
  draft?: { status: "unchanged" | "skipped" | "conflict" | "invalid"; message?: string };
  /** With FakeArtifacts: each output's contents (by `/outputs/…` path), snapshotted when the run succeeds. */
  contents?: Record<string, string>;
};

/**
 * In-memory Execution: each run takes the next scripted [FakePythonRun] (an `ok` run printing nothing when none
 * is left). A successful run with `app` commits its `files` through the AppStore, as Kotlin's commit would land
 * on disk. With [FakeArtifacts], a successful run's outputs are snapshotted (each gets an `artifactId`), as
 * Kotlin's publish does. Records every request and signal; an aborted signal resolves `cancelled` without committing.
 */
export class FakeExecution implements Execution {
  readonly requests: ExecutePythonRequest[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  readonly deletedConversations: string[] = [];
  readonly script: FakePythonRun[] = [];
  /** run_command: each command takes the next scripted result (an `ok` with no output when none is left). */
  readonly commandScript: Partial<CommandResult>[] = [];
  readonly commandRequests: RunCommandRequest[] = [];
  readonly commandSignals: (AbortSignal | undefined)[] = [];
  /** Called while a command runs, before it ends: a test can abort here. */
  onCommand: ((request: RunCommandRequest, signal?: AbortSignal) => void | Promise<void>) | null = null;
  /** Called while the run is "in Python", before it ends: a test can abort or change the Draft here. */
  onRun: ((request: ExecutePythonRequest, signal?: AbortSignal) => void | Promise<void>) | null = null;

  constructor(private readonly apps: AppStore | null = null, private readonly artifacts: FakeArtifacts | null = null) {}

  async runPython(request: ExecutePythonRequest, signal?: AbortSignal): Promise<ExecutionResult> {
    this.requests.push({ ...request });
    this.signals.push(signal);
    const base = { stdout: "", stderr: "", truncated: false, durationMs: 0, outputs: [] };
    const skipped = request.app === undefined ? {} : { draft: { app: request.app, status: "skipped" as const, changes: [] } };
    if (signal?.aborted) return { status: "cancelled", ...base, ...skipped };
    const next = this.script.shift() ?? {};
    await this.onRun?.(request, signal);
    if (signal?.aborted) return { status: "cancelled", ...base, ...skipped };
    const { files, draft, contents, ...rest } = next;
    const result: ExecutionResult = { status: "ok", exitCode: 0, ...base, ...rest };
    const success = result.status === "ok" && result.exitCode === 0;
    if (!success) result.outputs = [];
    else if (this.artifacts) {
      const artifacts = this.artifacts;
      result.outputs = result.outputs.map((o) => (o.artifactId ? o : artifacts.record(request.conversationId, o, contents?.[o.path] ?? "")));
    }
    if (request.app === undefined) return result;
    if (!success) return { ...result, ...skipped };
    if (draft) return { ...result, draft: { app: request.app, changes: [], ...draft } };
    const changes = await this.commit(request.app, files ?? {});
    return { ...result, draft: { app: request.app, status: changes.length > 0 ? "committed" : "unchanged", changes } };
  }

  async runCommand(request: RunCommandRequest, signal?: AbortSignal): Promise<CommandResult> {
    this.commandRequests.push(JSON.parse(JSON.stringify(request)) as RunCommandRequest);
    this.commandSignals.push(signal);
    const base = { command: request.request.command, stdout: "", stderr: "", truncated: false, durationMs: 0 };
    if (signal?.aborted) return { status: "cancelled", ...base };
    const next = this.commandScript.shift() ?? {};
    await this.onCommand?.(request, signal);
    if (signal?.aborted) return { status: "cancelled", ...base };
    return { status: "ok", backend: "toybox", exitCode: 0, ...base, ...next };
  }

  async deleteConversation(conversationId: string): Promise<void> {
    this.deletedConversations.push(conversationId);
  }

  private async commit(app: string, files: Record<string, string | null>): Promise<DraftFileChange[]> {
    if (!this.apps) throw new Error("FakeExecution needs an AppStore to commit Draft files");
    const summary = await this.apps.get(app);
    const version = summary.hasDraft ? "draft" : "stable";
    const existing = new Set(await this.apps.listFiles(app, version));
    const changes: DraftFileChange[] = [];
    for (const path of Object.keys(files).sort()) {
      const content = files[path];
      if (content === null) {
        if (!existing.has(path)) continue;
        await this.apps.deleteFile(app, path);
        changes.push({ path, change: "deleted" });
      } else {
        const before = existing.has(path) ? await this.apps.readFile(app, version, path) : null;
        if (before === content) continue;
        await this.apps.writeFile(app, path, content);
        changes.push({ path, change: before === null ? "added" : "modified" });
      }
    }
    return changes;
  }
}
