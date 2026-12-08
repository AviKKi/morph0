// execute_python's sandbox and run_command's broker over Kotlin's execution.* host.calls (plans A2, B).
import type { CommandResult, ExecutePythonRequest, Execution, ExecutionResult, HostCall, Json, RunCommandRequest } from "@morph0/contracts";

/**
 * [Execution] over the host channel. `longCall` makes `execution.runPython`, which answers only when the run ends
 * (up to 120 s): give it no host.call timeout. A stopped turn aborts `signal`: Kotlin gets `execution.cancel` with
 * the run's id and the run then answers `cancelled` (nothing committed), which this resolves with.
 */
export function createExecution(call: HostCall, longCall: HostCall = call): Execution {
  return {
    async runPython(request: ExecutePythonRequest, signal?: AbortSignal): Promise<ExecutionResult> {
      if (signal?.aborted) {
        const draft = request.app === undefined ? {} : { draft: { app: request.app, status: "skipped" as const, changes: [] } };
        return { status: "cancelled", stdout: "", stderr: "", truncated: false, durationMs: 0, outputs: [], ...draft };
      }
      const runId = newRunId();
      const cancel = () => void call("execution.cancel", { runId }).catch(() => {});
      signal?.addEventListener("abort", cancel);
      try {
        return (await longCall("execution.runPython", { runId, ...request } as unknown as Json)) as ExecutionResult;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    },
    async runCommand(request: RunCommandRequest, signal?: AbortSignal): Promise<CommandResult> {
      if (signal?.aborted) return { status: "cancelled", command: request.request.command, stdout: "", stderr: "", truncated: false, durationMs: 0 };
      const runId = newCommandRunId();
      const cancel = () => void call("execution.cancel", { runId }).catch(() => {});
      signal?.addEventListener("abort", cancel);
      try {
        // Kotlin bounds it (at most 30 s); like a Python run it answers only when it ends.
        return (await longCall("execution.runCommand", { runId, ...request } as unknown as Json)) as unknown as CommandResult;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    },
    deleteConversation: async (conversationId) => void (await call("execution.deleteConversation", { conversationId })),
  };
}

/** `py-`, base36 time, a dash, base36 random: `PYTHON_RUN_ID`. */
export function newRunId(): string {
  return `py-${Date.now().toString(36)}-${Math.floor(Math.random() * 36 ** 8).toString(36)}`;
}

/** `cmd-`, base36 time, a dash, base36 random: `COMMAND_RUN_ID`. */
export function newCommandRunId(): string {
  return `cmd-${Date.now().toString(36)}-${Math.floor(Math.random() * 36 ** 8).toString(36)}`;
}
