package dev.morph0.shell

import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File

/**
 * The real [JvmProcessExecutor] against a host Toybox build (plan B §4.1, optional): set `MORPH0_TOYBOX` to its
 * path (e.g. Linux CI with `apt install toybox`). Skipped when unset. The goldens are Android's 0.8.12; another
 * build may differ, which is what the probe is for: this prints which adapters it would turn on.
 */
class ToyboxIntegrationTest {
    private val binary = System.getenv("MORPH0_TOYBOX")?.takeIf { File(it).canExecute() }

    @Test
    fun `a host Toybox answers the goldens through the real runner`() {
        assumeTrue("MORPH0_TOYBOX not set", binary != null)
        val pumps = pumpPool()
        try {
            val runner = ProcessRunner(JvmProcessExecutor(binary!!), pumps)
            val caps = ToyboxProbe.probe(runner)
            println("host toybox adapters: ${caps.adapters()}")
            val outcome = runner.run(ArgvBuilder.build(GrepRequest("x", listOf("alp"))), ByteArrayInputStream("alpha\nbeta\n".toByteArray()), System.nanoTime() + 5_000_000_000) { false }
            assertEquals(0, outcome.exitCode)
            assertEquals("1:alpha\n", String(outcome.stdout))
            val none = runner.run(ArgvBuilder.build(GrepRequest("x", listOf("zzz"))), ByteArrayInputStream("alpha\n".toByteArray()), System.nanoTime() + 5_000_000_000) { false }
            assertEquals(1, none.exitCode)
        } finally {
            pumps.assertIdle()
            pumps.shutdownNow()
        }
    }
}
