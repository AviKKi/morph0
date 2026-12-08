package dev.morph0.shell

import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.channels.Channels
import java.nio.channels.Pipe
import java.nio.file.Files
import java.nio.file.Paths
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/** What a fake Toybox child does with its stdin; [FakeProcessExecutor] runs it on its own thread. */
sealed class Behavior {
    /** Reads all of stdin (unless [readStdin] is false), then prints and exits. */
    class Respond(val exit: Int = 0, val stderr: String = "", val readStdin: Boolean = true, val stdout: (ByteArray) -> ByteArray) : Behavior()
    /** Never exits on its own; with [ignoresDestroy] only destroyForcibly() stops it. */
    class NeverExits(val ignoresDestroy: Boolean = false) : Behavior()
    /** Prints without end. */
    object Floods : Behavior()
    /** Replays [ToyboxProbe.GOLDENS]: the golden output for a golden argv and stdin, else "unknown option". */
    object Golden : Behavior()

    companion object {
        fun text(out: String, exit: Int = 0, stderr: String = "") = Respond(exit, stderr) { out.toByteArray() }
        val ECHO = Respond { it }
    }
}

/**
 * A [ProcessExecutor] that never starts a real program: it records every argv, env and cwd and plays the
 * [Behavior] [script] picks. It fails the test for any argv that isn't Toybox with an approved applet.
 */
class FakeProcessExecutor(var script: (List<String>) -> Behavior = { Behavior.ECHO }) : ProcessExecutor {
    data class Start(val argv: List<String>, val env: Map<String, String>, val cwd: File)

    val starts: MutableList<Start> = Collections.synchronizedList(mutableListOf())
    val processes: MutableList<FakeProcess> = Collections.synchronizedList(mutableListOf())
    var throwOnStart: IOException? = null

    override fun start(argv: List<String>, env: Map<String, String>, cwd: File): RunningProcess {
        if (argv.isEmpty() || argv[0] != ArgvBuilder.TOYBOX || argv.getOrNull(1) !in ArgvBuilder.APPROVED) fail("unapproved argv $argv")
        ArgvBuilder.check(argv)
        starts += Start(argv, env, cwd)
        throwOnStart?.let { throw it }
        return FakeProcess(argv, script(argv)).also { processes += it; it.begin() }
    }

    fun applets(): List<String> = starts.map { it.argv[1] }
}

class FakeProcess(private val argv: List<String>, private val behavior: Behavior) : RunningProcess {
    private val inPipe = Pipe.open()
    private val outPipe = Pipe.open()
    private val errPipe = Pipe.open()
    override val stdin: OutputStream = Channels.newOutputStream(inPipe.sink())
    override val stdout: InputStream = Channels.newInputStream(outPipe.source())
    override val stderr: InputStream = Channels.newInputStream(errPipe.source())
    private val exited = CountDownLatch(1)
    @Volatile private var exit = -1
    @Volatile var killed = false
    val destroys = AtomicInteger(0)
    val forcibles = AtomicInteger(0)
    val stdinRead = AtomicLong(0)

    fun begin() {
        Thread({
            try {
                play()
            } catch (_: Exception) {
            } finally {
                closeAll(); if (exit < 0) exit = if (killed) 143 else 0; exited.countDown()
            }
        }, "fake-toybox").apply { isDaemon = true }.start()
    }

    private fun readAll(): ByteArray {
        val input = Channels.newInputStream(inPipe.source())
        val out = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val n = input.read(buffer)
            if (n < 0) break
            out.write(buffer, 0, n)
            stdinRead.addAndGet(n.toLong())
        }
        return out.toByteArray()
    }

    private fun play() {
        val out = Channels.newOutputStream(outPipe.sink())
        val err = Channels.newOutputStream(errPipe.sink())
        when (behavior) {
            is Behavior.Respond -> {
                val input = if (behavior.readStdin) readAll() else ByteArray(0).also { inPipe.source().close() }
                out.write(behavior.stdout(input))
                err.write(behavior.stderr.toByteArray())
                exit = behavior.exit
            }
            is Behavior.NeverExits -> while (!killed) Thread.sleep(5)
            Behavior.Floods -> {
                val chunk = ByteArray(16 * 1024) { 'y'.code.toByte() }
                while (!killed) out.write(chunk)
            }
            Behavior.Golden -> {
                val input = String(readAll())
                val golden = ToyboxProbe.GOLDENS.values.flatten().firstOrNull { ArgvBuilder.build(it.request) == argv && it.stdin == input }
                if (golden == null) {
                    err.write("toybox: Unknown option 'x'\n".toByteArray()); exit = 1
                } else {
                    out.write(golden.stdout.toByteArray()); exit = golden.exit
                }
            }
        }
    }

    private fun closeAll() {
        for (c in listOf(outPipe.sink(), errPipe.sink(), inPipe.source())) try { c.close() } catch (_: IOException) {}
    }

    private fun kill() {
        killed = true
        exit = 143
        closeAll()
    }

    override fun waitFor(ms: Long): Boolean = exited.await(ms, TimeUnit.MILLISECONDS)
    override fun exitCode(): Int = exit
    override fun destroy() {
        destroys.incrementAndGet()
        if (!(behavior is Behavior.NeverExits && behavior.ignoresDestroy)) kill()
    }
    override fun destroyForcibly() {
        forcibles.incrementAndGet()
        kill()
    }
}

/** A clock the test moves; [auto] nanoseconds pass on every read (a deadline arrives after a few polls). */
class TestClock(var now: Long = 0, private val auto: Long = 0) : Clock {
    override fun nanoTime(): Long = synchronized(this) { now.also { now += auto } }
}

/** A pump pool whose idleness a test can check (no pump outlives its process). */
fun pumpPool() = ThreadPoolExecutor(0, 64, 1, TimeUnit.SECONDS, SynchronousQueue())

fun ThreadPoolExecutor.assertIdle() {
    val end = System.currentTimeMillis() + 3_000
    while (activeCount > 0 && System.currentTimeMillis() < end) Thread.sleep(5)
    assertTrue("pumps still running: $activeCount", activeCount == 0)
}

/** A Python engine that answers `ok` after [hold] lets it (to keep a Python run in flight). */
class HeldEngine : dev.morph0.runtime.PythonEngine {
    var hold: CountDownLatch? = null
    override fun prepare(cwasmPath: String) = """{"ok":true}"""
    override fun run(requestJson: String): String {
        hold?.await(10, TimeUnit.SECONDS)
        return """{"status":"ok","exitCode":0,"stdout":"","stderr":"","truncated":false,"durationMs":1}"""
    }
    override fun cancel(runId: String) = true
}

/**
 * [CommandRuns] over [fx] with a fake Toybox, wired through the router as MainActivity wires it, with
 * `execution.*` from [ExecutionRuns] beside it (shared claims and cancel).
 */
class CommandHarness(
    val fx: CommandFixtures,
    val io: Executor = DirectExecutor,
    val command: Executor = DirectExecutor,
    val python: Executor = DirectExecutor,
    var caps: ToyboxCapabilities = ToyboxCapabilities(ToyboxProbe.VERSION, ArgvBuilder.APPROVED, ArgvBuilder.APPROVED.associateWith { true }),
    clock: Clock = Clock.SYSTEM,
) {
    val exec = FakeProcessExecutor()
    val pumps = pumpPool()
    val access = RecordingAccess()
    val engine = HeldEngine()
    val workspace = ExecutionWorkspace(fx.storeRoot, fx.attachments, fx.workspaces, File(fx.root, "scratch"))
    val executionRuns = ExecutionRuns(workspace, engine, { dev.morph0.runtime.PythonPaths(File(fx.root, "python.cwasm"), File(fx.root, "home")) }, io, python)
    val runs = CommandRuns(fx.scope, executionRuns, ProcessRunner(exec, pumps, clock, ProcessLimits(pollMs = 5, graceMs = 100)), { caps }, io, command, clock, ScopedPaths(access))
    val view = FakeHostView().also { v ->
        HostCallRouter().apply {
            registerExecutionCalls(this, executionRuns, workspace, io)
            registerCommandCalls(this, runs)
        }.installOn(v)
    }
    private var n = 0

    fun send(request: Map<String, Any?>, app: String? = null, timeoutMs: Long? = null, runId: String = "cmd-t-${n++}"): FakeReply {
        val data = buildMap<String, Any?> {
            put("runId", runId); put("conversationId", CommandFixtures.CONV); put("request", request)
            app?.let { put("app", it) }
            timeoutMs?.let { put("timeoutMs", it) }
        }
        dev.morph0.contracts.HostCallSchemas.assertValid("execution.runCommand", "request", data)
        return view.call("execution.runCommand", data)
    }

    /** The reply, checked against `commandResult`, with no native path and no sentinel. */
    @Suppress("UNCHECKED_CAST")
    fun result(reply: FakeReply): Map<String, Any?> {
        org.junit.Assert.assertNull(reply.rejected)
        val value = reply.resolved as? Map<String, Any?> ?: throw AssertionError("no reply yet")
        val json = dev.morph0.contracts.Json.stringify(value)
        dev.morph0.contracts.HostCallSchemas.assertValid("execution.runCommand", "reply", dev.morph0.contracts.Json.parse(json))
        fx.assertNoSecret(access, json)
        return value
    }

    fun run(request: Map<String, Any?>, app: String? = null, timeoutMs: Long? = null) = result(send(request, app, timeoutMs))

    fun close() {
        pumps.assertIdle()
        pumps.shutdownNow()
    }
}

object DirectExecutor : Executor {
    override fun execute(command: Runnable) = command.run()
}

/** [FileAccess] over the JVM's, recording every path it looked at or opened. */
class RecordingAccess(private val inner: FileAccess = JvmFileAccess) : FileAccess {
    val looked: MutableList<File> = Collections.synchronizedList(mutableListOf())
    val opened: MutableList<File> = Collections.synchronizedList(mutableListOf())
    override fun lstat(file: File): FileId? { looked += file; return inner.lstat(file) }
    override fun open(file: File, logical: Logical): OpenedFile { opened += file; return inner.open(file, logical) }
}

/**
 * plan B §5's adversarial fixture tree, copied from `command-fixtures/` into a temp dir as the Host lays it out:
 * the fixture workspace as a Conversation's `work/` and as Mini App `budget`'s Draft, `attendance.csv` committed
 * as this Conversation's attachment, and the `outside/secret.txt` sentinel in a sibling Conversation and at the
 * store root. Links, a FIFO and a hard link are made here (git can't carry them portably).
 */
class CommandFixtures(val root: File) {
    val files = File(root, "files")
    val storeRoot = File(files, "store")
    val workspaces = File(files, "workspaces")
    val attachments = AttachmentStore(File(files, "attachments"), FakeProbe())
    val scope = WorkspaceScope(storeRoot, attachments, workspaces)
    val work: File get() = scope.work(CONV)
    val outputs: File get() = scope.outputs(CONV)
    val draft = File(storeRoot, "apps/budget/draft")
    val secrets = listOf(File(workspaces, "$OTHER/work/secret.txt"), File(storeRoot, "secret.txt"))
    val attendance: String

    init {
        val source = File(javaClass.classLoader!!.getResource("command-fixtures")!!.toURI())
        File(source, "workspace").copyRecursively(work)
        File(source, "workspace").copyRecursively(draft)
        File(storeRoot, "apps/budget/app.json").writeText("""{"id":"budget"}""")
        File(outputs, "r.csv").apply { parentFile.mkdirs() }.writeText("a,b\n1,2\n")
        val secret = File(source, "outside/secret.txt")
        for (s in secrets) secret.copyTo(s)
        // Another Conversation's attachment: not this one's /inputs.
        commit(OTHER, "private.csv", "SENTINEL-OUTSIDE-SCOPE\n".toByteArray())
        attendance = File(source, "inputs/attendance.csv").readText()
        commit(CONV, "attendance.csv", attendance.toByteArray())

        link(File(work, "link"), "/etc/hosts")
        link(File(work, "up"), "..")
        link(File(work, "lib/secret.ts"), secrets[0].absolutePath)
        link(File(draft, "link"), "/etc/hosts")
        link(File(outputs, "link.csv"), secrets[1].absolutePath)
        File(work, "hard-a.txt").writeText("hard\n")
        Files.createLink(File(work, "hard-b.txt").toPath(), File(work, "hard-a.txt").toPath())
        val made = ProcessBuilder("mkfifo", File(work, "fifo").absolutePath).start().waitFor() == 0
        check(made) { "mkfifo failed" }
    }

    private fun commit(conversation: String, name: String, bytes: ByteArray) {
        val doc = FakeDocument(name, bytes.size.toLong(), head = bytes)
        val begun = attachments.begin(doc, conversation, 0, 0)
        attachments.import(begun.id, doc, { false }) {}
        attachments.commit(conversation, listOf(begun.id))
    }

    private fun link(at: File, target: String) {
        at.parentFile.mkdirs()
        Files.createSymbolicLink(at.toPath(), Paths.get(target))
    }

    /** A 30 MiB log in `work/` (over the 25 MiB stdin cap), made on demand. */
    fun bigLog(): File = File(work, "big.log").apply {
        if (!isFile) outputStream().buffered().use { out ->
            val line = "2026-12-09 INFO request served in 12 ms\n".toByteArray()
            var written = 0L
            while (written < 30L * 1024 * 1024) { out.write(line); written += line.size }
        }
    }

    fun roots(app: String? = null): ScopeRoots = scope.roots(CONV, app)

    /** No sentinel was opened, and [text] holds none of it. */
    fun assertNoSecret(access: RecordingAccess?, text: String) {
        assertTrue("sentinel leaked: $text", !text.contains("SENTINEL"))
        assertTrue("no native path: $text", !text.contains(root.absolutePath))
        access?.let { a ->
            val bad = a.opened.filter { f -> secrets.any { it.absolutePath == f.absolutePath } || f.absolutePath.startsWith(File(workspaces, OTHER).absolutePath) }
            assertTrue("opened outside the scope: $bad", bad.isEmpty())
        }
    }

    companion object {
        const val CONV = "mabc10-abc123"
        const val OTHER = "mabc10-other1"
    }
}
