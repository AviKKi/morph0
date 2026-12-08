// execute_python's sandbox over Kotlin's execution.* host.calls (plan A2).
import type { ExecutePythonRequest, Execution, ExecutionResult, HostCall, Json } from "@morph0/contracts";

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
    deleteConversation: async (conversationId) => void (await call("execution.deleteConversation", { conversationId })),
  };
}

/** `py-`, base36 time, a dash, base36 random: `PYTHON_RUN_ID`. */
export function newRunId(): string {
  return `py-${Date.now().toString(36)}-${Math.floor(Math.random() * 36 ** 8).toString(36)}`;
}
