package dev.morph0.shell

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.util.concurrent.atomic.AtomicBoolean

/** The bounded child runner (plan B §1.6, §4.1) over a fake Toybox: caps, deadline, cancel, cleanup. */
class ProcessRunnerTest {
    private val pumps = pumpPool()
    private val exec = FakeProcessExecutor()
    private val grep = listOf(ArgvBuilder.TOYBOX, "grep", "-F", "-e", "x")

    @After fun idle() {
        pumps.assertIdle()
        pumps.shutdownNow()
    }

    private fun runner(clock: Clock = Clock.SYSTEM, limits: ProcessLimits = ProcessLimits(pollMs = 5, graceMs = 100)) = ProcessRunner(exec, pumps, clock, limits)

    private fun far() = System.nanoTime() + 10_000_000_000L

    @Test
    fun `stdin goes in, stdout comes back, env is exactly LC_ALL and cwd is root`() {
        val outcome = runner().run(grep, ByteArrayInputStream("alpha\n".toByteArray()), far()) { false }
        assertEquals(0, outcome.exitCode)
        assertEquals("alpha\n", String(outcome.stdout))
        assertNull(outcome.killedBy)
        val start = exec.starts.single()
        assertEquals(mapOf("LC_ALL" to "C.UTF-8"), start.env)
        assertEquals(File("/"), start.cwd)
        assertEquals(grep, start.argv)
    }

    @Test
    fun `stdout past the kill cap truncates and kills - stderr is capped too`() {
        exec.script = { Behavior.Floods }
        val outcome = runner().run(grep, null, far()) { false }
        assertEquals("output", outcome.killedBy)
        assertTrue(outcome.truncated)
        assertEquals(64 * 1024, outcome.stdout.size)
        assertTrue(exec.processes.single().killed)

        exec.script = { Behavior.Respond(stderr = "e".repeat(10_000)) { ByteArray(0) } }
        val err = runner().run(grep, null, far()) { false }
        assertEquals(4 * 1024, err.stderr.size)
    }

    @Test
    fun `a child that exits before reading stdin - the broken pipe is swallowed, the outcome intact`() {
        exec.script = { Behavior.Respond(exit = 0, readStdin = false) { "early\n".toByteArray() } }
        val big = object : InputStream() {
            var left = 5L * 1024 * 1024
            override fun read(): Int = if (left-- > 0) 'a'.code else -1
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (left <= 0) return -1
                val n = minOf(len.toLong(), left).toInt(); left -= n
                b.fill('a'.code.toByte(), off, off + n); return n
            }
        }
        val outcome = runner().run(grep, big, far()) { false }
        assertEquals(0, outcome.exitCode)
        assertEquals("early\n", String(outcome.stdout))
    }

    @Test
    fun `stdin is cut at its cap`() {
        val outcome = runner(limits = ProcessLimits(maxStdin = 10, pollMs = 5)).run(grep, ByteArrayInputStream(ByteArray(100) { 'a'.code.toByte() }), far()) { false }
        assertTrue(outcome.stdinTruncated)
        assertEquals(10, outcome.stdout.size)
    }

    @Test
    fun `a child that never exits times out at the deadline - destroy, then destroyForcibly`() {
        exec.script = { Behavior.NeverExits(ignoresDestroy = true) }
        val clock = TestClock(auto = 50_000_000)
        val outcome = runner(clock).run(grep, ByteArrayInputStream(ByteArray(0)), 1_000_000_000) { false }
        assertEquals("timeout", outcome.killedBy)
        assertNull(outcome.exitCode)
        val p = exec.processes.single()
        assertEquals(1, p.destroys.get())
        assertEquals(1, p.forcibles.get())
        assertTrue(p.killed)
    }

    @Test
    fun `a cancel mid-run kills the child and answers cancelled`() {
        exec.script = { Behavior.NeverExits() }
        val cancel = AtomicBoolean(false)
        Thread { Thread.sleep(50); cancel.set(true) }.start()
        val started = System.nanoTime()
        val outcome = runner().run(grep, null, far()) { cancel.get() }
        assertEquals("cancelled", outcome.killedBy)
        assertTrue((System.nanoTime() - started) / 1_000_000 < 2_000)
        assertEquals(1, exec.processes.single().destroys.get())
        assertEquals(0, exec.processes.single().forcibles.get())
    }

    @Test
    fun `invalid UTF-8 output decodes with replacement characters`() {
        exec.script = { Behavior.Respond { byteArrayOf('c'.code.toByte(), 0xE9.toByte(), '\n'.code.toByte()) } }
        val outcome = runner().run(grep, null, far()) { false }
        assertEquals("c\uFFFD\n", BrokerCommands.decode(outcome.stdout))
        assertFalse(outcome.truncated)
    }
}
