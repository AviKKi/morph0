package dev.morph0.shell

import java.io.IOException
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean

/** An `execution.runCommand` request, checked. */
data class CommandRun(
    val runId: String,
    val conversationId: String,
    val app: String?,
    val request: CommandRequest,
    val timeoutMs: Long,
)

/**
 * run_command's runs (spec §5; plan B §3.7). Each goes: the handler checks the request and takes a shared claim on
 * its scope with [ExecutionRuns] (never while Python writes it; Python waits for none of these, it is refused);
 * [io] resolves the scope and opens the files it reads (atomic with every Mini App write, as Python's commit is),
 * or answers a listing; [command] picks the backend (a Toybox adapter the probe found working, the broker's
 * fallback, or `unsupported`) and runs it over the open descriptors; then it answers.
 *
 * Toybox gets a fixed executable, an argv [ArgvBuilder] built, the file only on stdin, a cleared environment and
 * the run's deadline; a cancel ([ExecutionRuns.cancel] with the `cmd-` id) kills it within one poll.
 */
class CommandRuns(
    private val scope: WorkspaceScope,
    private val runs: ExecutionRuns,
    private val runner: ProcessRunner,
    private val capabilities: () -> ToyboxCapabilities,
    private val io: Executor,
    private val command: Executor,
    private val clock: Clock = Clock.SYSTEM,
    private val paths: ScopedPaths = ScopedPaths(),
    private val log: (String) -> Unit = {},
) {
    /** What [io] made ready: a finished listing, or the open files the command reads. */
    private sealed class Prepared {
        class Done(val outcome: CommandOutcome) : Prepared()
        class Files(val files: List<OpenedFile>, val directory: Logical?, val notes: List<String>) : Prepared()
    }

    /** Starts a run; [reply] gets its `commandResult`. Call on the handler's thread: nothing here blocks. */
    fun start(run: CommandRun, reply: HostReply) {
        val started = clock.nanoTime()
        val name = run.request.name
        val cancelled = AtomicBoolean(false)
        val deadline = Deadline(started + run.timeoutMs * 1_000_000, clock) { cancelled.get() }
        val keys = listOfNotNull("conv:${run.conversationId}", run.app?.let { "app:$it" })
        if (!runs.claimRead(run.runId, keys) { cancelled.set(true) }) {
            reply.resolve(result(name, CommandOutcome("denied", message = "A Python run is using this Conversation's workspace or this Mini App's Draft. Wait for it to end, then run the command again."), null, 0))
            return
        }
        val ended = AtomicBoolean(false)
        var opened: List<OpenedFile> = emptyList()
        fun end(outcome: CommandOutcome, backend: String?) {
            if (!ended.compareAndSet(false, true)) return
            for (f in opened) f.close()
            runs.releaseRead(run.runId)
            val ms = (clock.nanoTime() - started) / 1_000_000
            log("perf command $name ${backend ?: "-"} ${outcome.status} $ms ms")
            reply.resolve(result(name, outcome, backend, ms))
        }
        fun failed(e: Throwable) = when (e) {
            is CommandDenied -> end(CommandOutcome("denied", message = e.message), null)
            is ExecutionDenied -> end(CommandOutcome("denied", message = e.message), null)
            is CommandNotFound -> end(CommandOutcome("error", message = e.message), null)
            is CommandStopped -> end(CommandOutcome(e.reason), null)
            else -> end(CommandOutcome("error", stderr = "morph0: the command failed (${e.javaClass.simpleName})."), null)
        }

        submit(io, ::failed) {
            deadline.check()
            val roots = scope.roots(run.conversationId, run.app)
            val prepared = prepare(roots, run.request, deadline)
            if (prepared is Prepared.Done) {
                end(prepared.outcome, BROKER)
                return@submit
            }
            prepared as Prepared.Files
            opened = prepared.files
            submit(command, ::failed) {
                val (outcome, backend) = execute(run.request, prepared, deadline)
                end(outcome, backend)
            }
        }
    }

    /** On [io]: listings answered here; files opened (never followed through a link, checked after the open). */
    private fun prepare(roots: ScopeRoots, request: CommandRequest, deadline: Deadline): Prepared {
        fun open(path: String) = paths.open(roots, ScopedPaths.parse(path))
        return when (request) {
            is LsRequest -> Prepared.Done(BrokerCommands.ls(paths, roots, request, deadline))
            is FindRequest -> Prepared.Done(BrokerCommands.find(paths, roots, request, deadline))
            is StatRequest -> Prepared.Done(BrokerCommands.stat(paths, roots, request))
            is DiffRequest -> {
                val left = open(request.left)
                val right = try {
                    open(request.right)
                } catch (e: Exception) {
                    left.close()
                    throw e
                }
                Prepared.Files(listOf(left, right), null, emptyList())
            }
            is GrepRequest -> {
                val logical = ScopedPaths.parse(request.path)
                val isDir = logical is Logical.Input && logical.name == null || paths.resolve(roots, logical).second.kind == FileId.Kind.DIR
                if (!isDir) Prepared.Files(listOf(paths.open(roots, logical)), null, emptyList()) else openTree(roots, logical, request, deadline)
            }
            is CatRequest -> Prepared.Files(listOf(open(request.path)), null, emptyList())
            is HeadRequest -> Prepared.Files(listOf(open(request.path)), null, emptyList())
            is TailRequest -> Prepared.Files(listOf(open(request.path)), null, emptyList())
            is WcRequest -> Prepared.Files(listOf(open(request.path)), null, emptyList())
            is SortRequest -> Prepared.Files(listOf(open(request.path)), null, emptyList())
            is UniqRequest -> Prepared.Files(listOf(open(request.path)), null, emptyList())
            is CutRequest -> Prepared.Files(listOf(open(request.path)), null, emptyList())
            is TrRequest -> Prepared.Files(listOf(open(request.path)), null, emptyList())
            is Sha256Request -> Prepared.Files(listOf(open(request.path)), null, emptyList())
            is Base64Request -> Prepared.Files(listOf(open(request.path)), null, emptyList())
        }
    }

    /** grep over a directory: its regular files (recursive with `recursive`), by glob, at most [MAX_FILES]. */
    private fun openTree(roots: ScopeRoots, dir: Logical, request: GrepRequest, deadline: Deadline): Prepared {
        val glob = request.glob?.let(::Glob)
        val listing = paths.list(roots, dir, if (request.recursive) 8 else 1, MAX_FILES + 1) {
            deadline.check()
            it.id.kind == FileId.Kind.FILE && (glob == null || glob.matches(it.rel))
        }
        val notes = mutableListOf<String>()
        val entries = listing.entries.take(MAX_FILES)
        if (listing.entries.size > MAX_FILES || listing.truncated) notes += "Searched the first $MAX_FILES files; narrow it with a glob."
        val files = mutableListOf<OpenedFile>()
        var refused = 0
        try {
            for (entry in entries) {
                try {
                    files += paths.open(roots, dir.child(entry.rel))
                } catch (e: CommandDenied) {
                    refused++
                } catch (e: CommandNotFound) {
                }
            }
        } catch (e: Exception) {
            for (f in files) f.close()
            throw e
        }
        if (refused > 0) notes += "Skipped $refused file${if (refused == 1) "" else "s"} run_command won't read (links)."
        return Prepared.Files(files, dir, notes)
    }

    /** On [command]: the backend, then the run. Returns the outcome and the backend that answered. */
    private fun execute(request: CommandRequest, prepared: Prepared.Files, deadline: Deadline): Pair<CommandOutcome, String?> {
        val files = prepared.files
        when (request) {
            is CatRequest -> return BrokerCommands.cat(files[0], request, deadline) to BROKER
            is DiffRequest -> return BrokerCommands.diff(files[0], files[1], request, deadline) to BROKER
            else -> {}
        }
        val caps = capabilities()
        if (request is GrepRequest && prepared.directory != null) return grepTree(request, prepared, caps, deadline)
        val file = files[0]
        if (request is GrepRequest && BrokerCommands.isBinary(file)) {
            return CommandOutcome("ok", exitCode = 1, matched = false, count = 0, message = "${file.logical.display} is a binary file; grep skipped it.") to null
        }
        return runOne(request, file, caps, deadline)
    }

    /** One file: Toybox when its adapter works, else the broker's fallback, else `unsupported`. */
    private fun runOne(request: CommandRequest, file: OpenedFile, caps: ToyboxCapabilities, deadline: Deadline): Pair<CommandOutcome, String?> {
        val applet = request.name
        if (caps.enabled(applet)) {
            val outcome = toybox(request, file, deadline)
            if (outcome != null) return outcome to TOYBOX
            log("toybox $applet refused its argv; adapter off for this process")
            caps.disable(applet)
        }
        val fallback = fallback(request, file, deadline) ?: return unsupported(applet) to null
        return fallback to BROKER
    }

    private fun unsupported(applet: String) = CommandOutcome(
        "unsupported",
        message = "`$applet` isn't available on this device${if (applet == "grep") " (regex mode needs Toybox: use mode \"fixed\")" else ""}. Use execute_python for it.",
    )

    /** The broker's exact equivalents of the Toybox adapters it has one for; null for the rest. */
    private fun fallback(request: CommandRequest, file: OpenedFile, deadline: Deadline): CommandOutcome? = when (request) {
        is HeadRequest -> BrokerCommands.head(file, request, deadline)
        is TailRequest -> BrokerCommands.tail(file, request, deadline)
        is WcRequest -> BrokerCommands.wc(file, request, deadline)
        is Sha256Request -> BrokerCommands.sha256(file, deadline)
        is Base64Request -> BrokerCommands.base64(file, deadline)
        is GrepRequest -> if (request.regex) null else BrokerCommands.grepFixed(file, request, deadline)
        else -> null
    }

    /**
     * Runs [request]'s applet over [file] on stdin. Null when Toybox refused the argv (an "unknown option": this
     * device's Toybox differs from the probe's) or couldn't start: the caller falls back.
     */
    private fun toybox(request: CommandRequest, file: OpenedFile, deadline: Deadline): CommandOutcome? {
        deadline.check()
        val argv = ArgvBuilder.build(request)
        val outcome = try {
            runner.run(argv, BrokerCommands.stream(file), deadline.atNanos, deadline.cancelled)
        } catch (e: IOException) {
            return null
        }
        when (outcome.killedBy) {
            "cancelled" -> throw CommandStopped("cancelled")
            "timeout" -> throw CommandStopped("timeout")
        }
        // Toybox 0.8.12 colours grep even with --color=never (plan §0.1): never trust it not to.
        val stdout = BrokerCommands.decode(outcome.stdout).replace(ANSI, "")
        val stderr = BrokerCommands.decode(outcome.stderr).replace(ANSI, "")
        val exit = outcome.exitCode
        val okExits = if (request is GrepRequest) setOf(0, 1) else setOf(0)
        if (exit != null && exit !in okExits && REFUSED.containsMatchIn(stderr)) return null
        val note = if (outcome.stdinTruncated) "Only the first ${runner.limits.maxStdin / (1024 * 1024)} MB of ${file.logical.display} was read." else null
        val truncated = outcome.truncated
        val base = CommandOutcome(
            status = if (exit == null || exit in okExits) "ok" else "error",
            stdout = stdout, stderr = stderr, truncated = truncated, exitCode = exit, message = note,
        )
        val shaped = when (request) {
            is GrepRequest -> if (base.status != "ok") base else base.copy(
                matched = exit == 0 || (exit == null && stdout.isNotEmpty()),
                count = grepCount(request, stdout, truncated),
            )
            is WcRequest -> base.copy(count = stdout.trim().toLongOrNull())
            is Sha256Request -> if (base.status == "ok") base.copy(stdout = stdout.substringBefore(' ').trim() + "\n") else base
            else -> base
        }
        return BrokerCommands.clip(shaped, false)
    }

    /** grep's number: `-c`'s count, else the matching lines it printed (unknown when cut, or context without numbers). */
    private fun grepCount(r: GrepRequest, stdout: String, truncated: Boolean): Long? {
        if (r.count) return stdout.trim().toLongOrNull()
        if (truncated) return null
        val lines = stdout.lines().filter { it.isNotEmpty() && it != "--" }
        val context = (r.context ?: 0) > 0 && !r.onlyMatching
        if (!context) return lines.size.toLong()
        if (!r.lineNumbers) return null
        return lines.count { MATCH_LINE.containsMatchIn(it) }.toLong()
    }

    /** grep over many files: one run per file (correct line numbers), each line prefixed with its file's path. */
    private fun grepTree(request: GrepRequest, prepared: Prepared.Files, caps: ToyboxCapabilities, deadline: Deadline): Pair<CommandOutcome, String?> {
        val notes = prepared.notes.toMutableList()
        val out = StringBuilder()
        var matched = false
        var count: Long? = 0
        var searched = 0
        var binary = 0
        var bytes = 0L
        var truncated = false
        var backend: String? = null
        var stderr = ""
        for (file in prepared.files) {
            deadline.check()
            if (BrokerCommands.isBinary(file)) {
                binary++
                continue
            }
            if (bytes + file.size > runner.limits.maxStdin) {
                notes += "Stopped after ${runner.limits.maxStdin / (1024 * 1024)} MB of input; narrow it with a glob."
                break
            }
            bytes += file.size
            val (one, used) = runOne(request, file, caps, deadline)
            if (one.status == "unsupported") return one to null
            backend = backend ?: used
            searched++
            if (one.status != "ok") {
                if (stderr.isEmpty()) stderr = one.stderr
                if (one.stderr.isNotEmpty() && one.exitCode != null && one.exitCode >= 2) return one.copy(files = searched) to used
                continue
            }
            if (one.matched == true) matched = true
            count = if (count != null && one.count != null) count + one.count else null
            val path = file.logical.display
            if (request.count) {
                if ((one.count ?: 0) > 0) out.append(path).append(':').append(one.count).append('\n')
            } else {
                for (line in one.stdout.lines()) {
                    if (line.isEmpty()) continue
                    if (line == "--") out.append("--\n") else out.append(path).append(':').append(line).append('\n')
                }
            }
            if (one.truncated || out.length > BrokerCommands.MAX_TEXT) {
                truncated = true
                if (out.length > BrokerCommands.MAX_TEXT) {
                    notes += "Stopped after $searched files: the output is over 16 KB."
                    break
                }
            }
        }
        if (binary > 0) notes += "Skipped $binary binary file${if (binary == 1) "" else "s"}."
        val outcome = CommandOutcome(
            "ok", out.toString(), stderr, truncated, exitCode = if (matched) 0 else 1, matched = matched,
            count = if (truncated) null else count, files = searched, message = notes.joinToString(" ").ifEmpty { null },
        )
        return BrokerCommands.clip(outcome, false) to (backend ?: BROKER)
    }

    /** Runs [work] on [executor]; an exception, or an executor that refuses it (shut down), goes to [failed]. */
    private fun submit(executor: Executor, failed: (Throwable) -> Unit, work: () -> Unit) {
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

    companion object {
        val RUN_ID = Regex("^cmd-[a-z0-9]+-[a-z0-9]+$")
        const val MAX_FILES = 200
        const val TOYBOX = "toybox"
        const val BROKER = "broker"
        private val REFUSED = Regex("(?i)unknown option|invalid option|usage:")
        private val MATCH_LINE = Regex("^\\d+:")
        private val ANSI = Regex("\u001b\\[[0-9;?]*[ -/]*[@-~]")

        /** A `commandResult` (the host.call schema): within its caps, logical paths only. */
        fun result(command: String, outcome: CommandOutcome, backend: String?, durationMs: Long): Map<String, Any?> = buildMap {
            put("status", outcome.status)
            put("command", command)
            backend?.let { put("backend", it) }
            outcome.exitCode?.let { put("exitCode", it) }
            put("stdout", BrokerCommands.cut(outcome.stdout).first)
            put("stderr", BrokerCommands.cut(outcome.stderr).first)
            put("truncated", outcome.truncated || outcome.stdout.length > BrokerCommands.MAX_TEXT)
            put("durationMs", durationMs.coerceAtLeast(0))
            outcome.matched?.let { put("matched", it) }
            outcome.count?.takeIf { it >= 0 }?.let { put("count", it) }
            outcome.files?.let { put("files", it) }
            outcome.message?.let { put("message", BrokerCommands.cut(it, 300).first) }
        }
    }
}

/** The `execution.runCommand` host.call over [runs]: answers when the command ends (the Host gives it no timeout). */
fun registerCommandCalls(router: HostCallRouter, runs: CommandRuns) {
    router.register("execution.runCommand") { data, reply -> runs.start(commandRun(data), reply) }
}

/** Checks an `execution.runCommand` request as its schema does. Throws [IllegalArgumentException]. */
fun commandRun(data: Any?): CommandRun {
    val request = data as? Map<*, *> ?: throw IllegalArgumentException("execution.runCommand takes an object")
    require(request.keys.all { it in setOf("runId", "conversationId", "app", "request", "timeoutMs") }) { "unexpected property" }
    val runId = request["runId"] as? String ?: throw IllegalArgumentException("runId")
    require(runId.length <= 40 && CommandRuns.RUN_ID.matches(runId)) { "runId" }
    val conversationId = request["conversationId"] as? String ?: throw IllegalArgumentException("conversationId")
    AttachmentStore.requireConversation(conversationId)
    val app = request["app"]?.let { it as? String ?: throw IllegalArgumentException("app") }
    app?.let(DraftRules::requireApp)
    val command = parseCommand(request["request"])
    val timeoutMs = request["timeoutMs"]?.let {
        val n = it as? Number ?: throw IllegalArgumentException("timeoutMs")
        require(n.toDouble() == Math.floor(n.toDouble()) && n.toLong() in CommandLimits.MIN_TIMEOUT_MS..CommandLimits.MAX_TIMEOUT_MS) { "timeoutMs" }
        n.toLong()
    } ?: CommandLimits.DEFAULT_TIMEOUT_MS
    return CommandRun(runId, conversationId, app, command, timeoutMs)
}
