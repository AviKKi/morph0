package dev.morph0.shell

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** A started child process: its three pipes, and how it ends. */
interface RunningProcess {
    val stdin: OutputStream
    val stdout: InputStream
    val stderr: InputStream
    /** True once it has exited. */
    fun waitFor(ms: Long): Boolean
    fun exitCode(): Int
    fun destroy()
    fun destroyForcibly()
}

/** Starts the child processes run_command uses: Toybox only. */
interface ProcessExecutor {
    fun start(argv: List<String>, env: Map<String, String>, cwd: File): RunningProcess
}

/**
 * [ProcessExecutor] over `ProcessBuilder`: exactly [argv] (never a shell, PATH or a model-supplied name), the
 * environment cleared to [env], no stream merging. [binary] replaces Toybox's path in tests only (a host Toybox).
 */
class JvmProcessExecutor(private val binary: String = ArgvBuilder.TOYBOX) : ProcessExecutor {
    override fun start(argv: List<String>, env: Map<String, String>, cwd: File): RunningProcess {
        ArgvBuilder.check(argv)
        val builder = ProcessBuilder(listOf(binary) + argv.drop(1))
        builder.environment().clear()
        builder.environment().putAll(env)
        builder.directory(cwd)
        builder.redirectErrorStream(false)
        val process = builder.start()
        return object : RunningProcess {
            override val stdin: OutputStream = process.outputStream
            override val stdout: InputStream = process.inputStream
            override val stderr: InputStream = process.errorStream
            override fun waitFor(ms: Long) = process.waitFor(ms, TimeUnit.MILLISECONDS)
            override fun exitCode() = process.exitValue()
            override fun destroy() = process.destroy()
            override fun destroyForcibly() {
                process.destroyForcibly()
            }
        }
    }
}

/** Monotonic time, injectable for tests. */
fun interface Clock {
    fun nanoTime(): Long

    companion object {
        val SYSTEM = Clock { System.nanoTime() }
    }
}

/** The streams' bounds (plan B §1.6). */
data class ProcessLimits(
    /** Bytes fed to stdin at most (more is cut: [ProcessOutcome.stdinTruncated]). */
    val maxStdin: Long = 25L * 1024 * 1024,
    /** stdout bytes kept. */
    val keepStdout: Int = 64 * 1024,
    /** stdout bytes read before the process is killed (the rest is read and dropped until then). */
    val killStdout: Long = 1024L * 1024,
    val keepStderr: Int = 4 * 1024,
    /** After destroy(), how long before destroyForcibly(). */
    val graceMs: Long = 500,
    /** How often the deadline, the cancel flag and the output cap are checked. */
    val pollMs: Long = 20,
)

/** How a process ended. [killedBy] is `timeout`, `cancelled` or `output` when run_command stopped it. */
class ProcessOutcome(
    val exitCode: Int?,
    val stdout: ByteArray,
    val stderr: ByteArray,
    /** stdout passed what was kept. */
    val truncated: Boolean,
    val stdinTruncated: Boolean,
    val killedBy: String?,
    val durationMs: Long,
)

/**
 * Runs one child with bounded streams and a deadline (plan B §1.6). The stdin pump and the stdout/stderr drains
 * run on [pumps] (three tasks per process); the caller's thread polls the exit, the deadline, the cancel flag and
 * the output cap. On deadline or cancel: destroy(), a grace period, then destroyForcibly(); the drains are joined
 * before it returns, so no pump outlives its process.
 */
class ProcessRunner(
    private val exec: ProcessExecutor,
    private val pumps: Executor,
    private val clock: Clock = Clock.SYSTEM,
    val limits: ProcessLimits = ProcessLimits(),
) {
    fun run(argv: List<String>, input: InputStream?, deadlineNanos: Long, cancelled: () -> Boolean): ProcessOutcome {
        val started = clock.nanoTime()
        val process = exec.start(argv, ENV, ROOT)
        val out = Drain(process.stdout, limits.keepStdout, limits.killStdout)
        val err = Drain(process.stderr, limits.keepStderr, Long.MAX_VALUE)
        val stdinTruncated = AtomicBoolean(false)
        val pumped = CountDownLatch(1)
        pumps.execute {
            try {
                if (input != null) {
                    val buffer = ByteArray(64 * 1024)
                    var left = limits.maxStdin
                    while (left > 0) {
                        val n = input.read(buffer, 0, minOf(buffer.size.toLong(), left).toInt())
                        if (n < 0) break
                        process.stdin.write(buffer, 0, n)
                        left -= n
                    }
                    if (left == 0L && input.read() >= 0) stdinTruncated.set(true)
                }
            } catch (_: IOException) {
                // EPIPE: the process exited (or was killed) before reading it all. Normal.
            } finally {
                try {
                    process.stdin.close()
                } catch (_: IOException) {
                }
                pumped.countDown()
            }
        }
        pumps.execute(out)
        pumps.execute(err)

        var killedBy: String? = null
        // Process.waitFor(ms) sleeps its whole slice before it looks again: start short (most runs end in a few
        // ms), then back off to pollMs.
        var poll = 1L
        while (!process.waitFor(poll)) {
            poll = minOf(poll * 2, limits.pollMs)
            killedBy = when {
                cancelled() -> "cancelled"
                clock.nanoTime() >= deadlineNanos -> "timeout"
                out.overflow.get() -> "output"
                else -> null
            }
            if (killedBy != null) {
                kill(process)
                break
            }
        }
        val exited = process.waitFor(0)
        // A killed child closes its pipes; a pipe some grandchild still held would not, so close ours.
        if (!out.done.await(1, TimeUnit.SECONDS) || !err.done.await(1, TimeUnit.SECONDS)) {
            closeQuietly(process.stdout)
            closeQuietly(process.stderr)
            out.done.await(1, TimeUnit.SECONDS)
            err.done.await(1, TimeUnit.SECONDS)
        }
        pumped.await(1, TimeUnit.SECONDS)
        val durationMs = ((clock.nanoTime() - started) / 1_000_000).coerceAtLeast(0)
        return ProcessOutcome(
            exitCode = if (exited && killedBy == null) process.exitCode() else null,
            stdout = out.bytes(),
            stderr = err.bytes(),
            truncated = out.total.get() > limits.keepStdout || killedBy == "output",
            stdinTruncated = stdinTruncated.get(),
            killedBy = killedBy,
            durationMs = durationMs,
        )
    }

    private fun kill(process: RunningProcess) {
        process.destroy()
        if (!process.waitFor(limits.graceMs)) {
            process.destroyForcibly()
            process.waitFor(limits.graceMs)
        }
    }

    /** Reads a stream to its end, keeping the first [keep] bytes; past [killAt] it flags [overflow]. */
    private class Drain(private val input: InputStream, private val keep: Int, private val killAt: Long) : Runnable {
        private val kept = ByteArrayOutputStream()
        val total = AtomicLong(0)
        val overflow = AtomicBoolean(false)
        val done = CountDownLatch(1)

        override fun run() {
            try {
                val buffer = ByteArray(16 * 1024)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    synchronized(kept) {
                        val room = keep - kept.size()
                        if (room > 0) kept.write(buffer, 0, minOf(room, n))
                    }
                    if (total.addAndGet(n.toLong()) > killAt) overflow.set(true)
                }
            } catch (_: IOException) {
            } finally {
                closeQuietly(input)
                done.countDown()
            }
        }

        fun bytes(): ByteArray = synchronized(kept) { kept.toByteArray() }
    }

    companion object {
        /** The whole environment a child gets. */
        val ENV = mapOf("LC_ALL" to "C.UTF-8")
        /** A child's cwd: no path operand ever reaches it, so its cwd gives it nothing. */
        val ROOT = File("/")

        private fun closeQuietly(stream: java.io.Closeable) {
            try {
                stream.close()
            } catch (_: IOException) {
            }
        }
    }
}
