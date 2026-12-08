package dev.morph0.runtime

/**
 * The Python execution engine: `libmorph0_execution.so` (native/execution), CPython 3.14.9 (WASI)
 * on Wasmtime 48.0.11, behind the `execute_python` tool (Morph0_Harness_Expansion_Spec.md §4).
 *
 * [prepare] loads the precompiled guest once per process; [PythonAssets.ensure] gives its path.
 * [run] blocks until the code exits, times out or is cancelled, so call it off the UI and JS threads
 * (§4.4). Runs are independent and may overlap; [cancel] stops one by its `runId`.
 *
 * - `prepare(cwasmPath)` answers `{"ok":true,"wasmtime":"48.0.11","loadMs":n}` or `{"ok":false,"error":"…"}`.
 * - `run(requestJson)` takes `{"runId","code","args":[],"timeoutMs"?,"writeQuotaBytes"?,"mounts":{"workspace",
 *   "inputs","outputs","tmp","python"}}` (absolute paths chosen by the Host, never the model) and answers
 *   the engine's part of `ExecutionResult`: `{"status","exitCode"?,"stdout","stderr","truncated","durationMs"}`.
 * - `cancel(runId)` is true if that run was in flight.
 */
interface PythonEngine {
    fun prepare(cwasmPath: String): String
    fun run(requestJson: String): String
    fun cancel(runId: String): Boolean
}

/** The JNI entry points of `libmorph0_execution.so` (`Java_dev_morph0_runtime_NativeExecution_*`). */
object NativeExecution {
    init {
        System.loadLibrary("morph0_execution")
    }

    @JvmStatic external fun prepare(cwasmPath: String): String
    @JvmStatic external fun run(requestJson: String): String
    @JvmStatic external fun cancel(runId: String): Boolean
}

/** [PythonEngine] over [NativeExecution]; the library loads on first use. */
class JniPythonEngine : PythonEngine {
    override fun prepare(cwasmPath: String) = NativeExecution.prepare(cwasmPath)
    override fun run(requestJson: String) = NativeExecution.run(requestJson)
    override fun cancel(runId: String) = NativeExecution.cancel(runId)
}
