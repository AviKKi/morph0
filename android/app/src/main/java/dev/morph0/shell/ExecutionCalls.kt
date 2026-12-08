package dev.morph0.shell

import dev.morph0.runtime.PythonEngine
import dev.morph0.runtime.PythonPaths
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean

/** An `execution.runPython` request, checked. */
data class PythonRun(
    val runId: String,
    val conversationId: String,
    val app: String?,
    val code: String,
    val args: List<String>,
    val timeoutMs: Long?,
)

/**
 * `execute_python`'s runs (plan A2). Each goes: the handler (UI thread) checks the request and claims its scope,
 * [io] stages the mounts ([ExecutionWorkspace.stage]), [python] runs the engine (blocking, never on the UI or
 * JS thread), [io] commits or drops what it wrote ([ExecutionWorkspace.finish]), then it answers.
 *
 * One run per scope: a Conversation's workspace (`conv:<id>`) and a Mini App's Draft (`app:<id>`) each take one
 * run at a time; a second answers `denied` at once. [python] is one thread, so runs of other scopes queue
 * (spec §3.3: one execution at a time). The guest loads once, on the first run ([prepare], then the engine's).
 */
class ExecutionRuns(
    private val workspace: ExecutionWorkspace,
    private val engine: PythonEngine,
    private val prepare: () -> PythonPaths,
    private val io: Executor,
    private val python: Executor,
    private val log: (String) -> Unit = {},
) {
    private class Run(val request: PythonRun, val keys: List<String>) {
        val cancelled = AtomicBoolean(false)
    }

    private val busy = HashSet<String>()
    private val runs = ConcurrentHashMap<String, Run>()
    /** run_command's claims (guarded by [busy]): readers per key, which share a key with each other, never with Python. */
    private val readers = HashMap<String, Int>()
    /** run_command's runs by id: what [cancel] calls to stop one. */
    private val commands = ConcurrentHashMap<String, Pair<List<String>, () -> Unit>>()
    /** The prepared guest's paths; set on [python] only. */
    @Volatile private var prepared: PythonPaths? = null

    /** Starts a run; [reply] gets its `executionResult`. Call on the handler's thread: nothing here blocks. */
    fun start(request: PythonRun, reply: HostReply) {
        val keys = listOfNotNull("conv:${request.conversationId}", request.app?.let { "app:$it" })
        val run = Run(request, keys)
        val claimed = synchronized(busy) {
            if (runs.containsKey(request.runId) || keys.any { it in busy || (readers[it] ?: 0) > 0 }) false
            else {
                busy += keys
                runs[request.runId] = run
                true
            }
        }
        if (!claimed) {
            reply.resolve(workspace.refused("denied", request.app, "Another Python run or command is using this Conversation's workspace or this Mini App's Draft. Wait for it to end, then run again."))
            return
        }
        var staged: ExecutionWorkspace.Staged? = null
        val ended = AtomicBoolean(false)
        fun end(result: Map<String, Any?>) {
            if (!ended.compareAndSet(false, true)) return
            try {
                staged?.let(workspace::discard)
            } catch (_: Exception) {
            }
            synchronized(busy) {
                busy -= keys.toSet()
                runs.remove(request.runId)
            }
            reply.resolve(result)
        }
        fun failed(e: Exception) = end(workspace.refused("error", request.app, "Python could not run.", stderr = "morph0: the run failed (${e.javaClass.simpleName})."))

        fun afterEngine(outcome: EngineOutcome) = submit(io, ::failed) {
            end(workspace.finish(staged!!, outcome, run.cancelled.get()).reply)
        }

        submit(io, ::failed) {
            staged = try {
                workspace.stage(request.runId, request.conversationId, request.app)
            } catch (e: ExecutionDenied) {
                end(workspace.refused("denied", request.app, e.message ?: "The run was refused."))
                return@submit
            }
            submit(python, ::failed) {
                val outcome = when {
                    run.cancelled.get() -> EngineOutcome("cancelled")
                    else -> {
                        val paths = ensurePrepared()
                        if (paths == null) {
                            submit(io, ::failed) { end(workspace.refused("unsupported", request.app, "Python isn't available in this build of Morph0.")) }
                            return@submit
                        }
                        // A cancel during the first (cold) prepare had no engine run to stop: honour it here.
                        if (run.cancelled.get()) {
                            afterEngine(EngineOutcome("cancelled"))
                            return@submit
                        }
                        val started = System.nanoTime()
                        val answer = engine.run(workspace.engineRequest(staged!!, request.code, request.args, request.timeoutMs, paths.pythonHome))
                        log("perf python run %.1f ms".format((System.nanoTime() - started) / 1e6))
                        parse(answer)
                    }
                }
                afterEngine(outcome)
            }
        }
    }

    /**
     * A run_command claim on [keys] (`conv:<id>`, `app:<id>`): shared with other commands, refused (false) while a
     * Python run holds one, and Python is refused while it lasts. [onCancel] is what [cancel] with [runId] calls.
     */
    fun claimRead(runId: String, keys: List<String>, onCancel: () -> Unit): Boolean = synchronized(busy) {
        if (runs.containsKey(runId) || commands.containsKey(runId) || keys.any { it in busy }) return false
        for (key in keys) readers[key] = (readers[key] ?: 0) + 1
        commands[runId] = keys to onCancel
        true
    }

    /** Ends a [claimRead] claim. */
    fun releaseRead(runId: String) = synchronized(busy) {
        val (keys, _) = commands.remove(runId) ?: return@synchronized
        for (key in keys) {
            val left = (readers[key] ?: 1) - 1
            if (left <= 0) readers.remove(key) else readers[key] = left
        }
    }

    /** Stops a run (the turn was stopped). False when no run has that id. */
    fun cancel(runId: String): Boolean {
        commands[runId]?.let {
            it.second()
            return true
        }
        val run = runs[runId] ?: return false
        run.cancelled.set(true)
        // Before the guest is loaded no run is in the engine (and its library may not be there at all).
        if (prepared != null) {
            try {
                engine.cancel(runId)
            } catch (e: Exception) {
            } catch (e: LinkageError) {
            }
        }
        return true
    }

    /** The Activity goes: every run stops. */
    fun cancelAll() {
        for (id in runs.keys.toList() + commands.keys.toList()) cancel(id)
    }

    /** Stops a deleted Conversation's run, then removes its files (on [io], after the run's finish if queued). */
    fun cancelConversation(conversationId: String) {
        for ((id, run) in runs) if (run.request.conversationId == conversationId) cancel(id)
        for ((id, claim) in commands) if ("conv:$conversationId" in claim.first) cancel(id)
    }

    /** The guest, loaded once per process. Null when it can't be (a build without Python, a corrupt asset). */
    private fun ensurePrepared(): PythonPaths? {
        prepared?.let { return it }
        return try {
            val started = System.nanoTime()
            val paths = prepare()
            val answer = JSONObject(engine.prepare(paths.cwasm.absolutePath))
            log("perf python prepare %.1f ms (ok=%s)".format((System.nanoTime() - started) / 1e6, answer.optBoolean("ok")))
            if (answer.optBoolean("ok")) paths.also { prepared = it } else null
        } catch (e: Exception) {
            log("python prepare failed: ${e.javaClass.simpleName}")
            null
        } catch (e: LinkageError) {
            // No libmorph0_execution.so in this APK.
            log("python prepare failed: ${e.javaClass.simpleName}")
            null
        }
    }

    private fun parse(answer: String): EngineOutcome = try {
        val json = JSONObject(answer)
        EngineOutcome(
            status = json.getString("status").takeIf { it in ENGINE_STATUSES } ?: "error",
            exitCode = if (json.has("exitCode") && !json.isNull("exitCode")) json.getInt("exitCode") else null,
            stdout = json.optString("stdout"),
            stderr = json.optString("stderr"),
            truncated = json.optBoolean("truncated"),
            durationMs = json.optLong("durationMs"),
        )
    } catch (e: Exception) {
        EngineOutcome("error", stderr = "morph0: the Python engine gave no result.")
    }

    /** Runs [work] on [executor]; an exception, or an executor that refuses it (shut down), goes to [failed]. */
    private fun submit(executor: Executor, failed: (Exception) -> Unit, work: () -> Unit) {
        val task = Runnable {
            try {
                work()
            } catch (e: Exception) {
                failed(e)
            }
        }
        try {
            executor.execute(task)
        } catch (e: Exception) {
            failed(e)
        }
    }

    private companion object {
        val ENGINE_STATUSES = setOf("ok", "error", "timeout", "cancelled")
    }
}

/**
 * The `execution.*` host.calls over [runs]. `execution.runPython` answers when the run ends (the Host calls it
 * with no host.call timeout); `execution.cancel` answers at once.
 */
fun registerExecutionCalls(router: HostCallRouter, runs: ExecutionRuns, workspace: ExecutionWorkspace, io: Executor) {
    router.register("execution.runPython") { data, reply -> runs.start(pythonRun(data), reply) }
    router.register("execution.cancel") { data, reply ->
        val runId = (data as? Map<*, *>)?.get("runId") as? String ?: throw IllegalArgumentException("runId")
        require(runId.length <= 40 && (ExecutionWorkspace.RUN_ID.matches(runId) || CommandRuns.RUN_ID.matches(runId))) { "runId" }
        reply.resolve(runs.cancel(runId))
    }
    router.register("execution.deleteConversation") { data, reply ->
        val id = (data as? Map<*, *>)?.get("conversationId") as? String ?: throw IllegalArgumentException("conversationId")
        AttachmentStore.requireConversation(id)
        runs.cancelConversation(id)
        io.execute {
            try {
                workspace.deleteConversation(id)
                reply.resolve(null)
            } catch (e: Exception) {
                reply.reject("execution.deleteConversation failed")
            }
        }
    }
}

/** Checks an `execution.runPython` request as its schema does. Throws [IllegalArgumentException]. */
fun pythonRun(data: Any?): PythonRun {
    val request = data as? Map<*, *> ?: throw IllegalArgumentException("execution.runPython takes an object")
    require(request.keys.all { it in setOf("runId", "conversationId", "app", "code", "args", "timeoutMs") }) { "unexpected property" }
    val runId = request["runId"] as? String ?: throw IllegalArgumentException("runId")
    require(runId.length <= 40 && ExecutionWorkspace.RUN_ID.matches(runId)) { "runId" }
    val conversationId = request["conversationId"] as? String ?: throw IllegalArgumentException("conversationId")
    AttachmentStore.requireConversation(conversationId)
    val app = request["app"]?.let { it as? String ?: throw IllegalArgumentException("app") }
    app?.let(DraftRules::requireApp)
    val code = request["code"] as? String ?: throw IllegalArgumentException("code")
    require(code.isNotEmpty() && code.length <= 100_000) { "code" }
    val args = (request["args"] ?: emptyList<String>()).let { it as? List<*> ?: throw IllegalArgumentException("args") }
        .map { it as? String ?: throw IllegalArgumentException("args") }
    require(args.size <= 32 && args.all { it.length <= 4096 }) { "args" }
    val timeoutMs = request["timeoutMs"]?.let {
        val n = it as? Number ?: throw IllegalArgumentException("timeoutMs")
        require(n.toDouble() == Math.floor(n.toDouble()) && n.toLong() in 1..120_000) { "timeoutMs" }
        n.toLong()
    }
    return PythonRun(runId, conversationId, app, code, args, timeoutMs)
}
