package dev.morph0.shell

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

/** The capability probe and its per-build cache (plan B §1.8, §4.1). */
class ToyboxProbeTest {
    @get:Rule val tmp = TemporaryFolder()
    private val pumps = pumpPool()
    private val exec = FakeProcessExecutor { Behavior.Golden }
    private val runner = ProcessRunner(exec, pumps, limits = ProcessLimits(pollMs = 5))

    @After fun idle() {
        pumps.assertIdle()
        pumps.shutdownNow()
    }

    @Test
    fun `every golden passing turns every adapter on`() {
        val caps = ToyboxProbe.probe(runner)
        for (a in ArgvBuilder.APPROVED) assertTrue(a, caps.enabled(a))
        assertEquals(ArgvBuilder.APPROVED, caps.applets)
        // Every probe ran Toybox with an approved applet and argv built by ArgvBuilder.
        assertEquals(ToyboxProbe.GOLDENS.values.sumOf { it.size }, exec.starts.size)
    }

    @Test
    fun `one wrong answer turns only that adapter off`() {
        exec.script = { argv -> if (argv[1] == "uniq") Behavior.text("2 a\n", 0) else Behavior.Golden }
        val caps = ToyboxProbe.probe(runner)
        assertFalse(caps.enabled("uniq"))
        assertTrue(caps.enabled("grep"))
        // A grep that treats "no match" as success is wrong too.
        exec.script = { argv -> if (argv[1] == "grep") Behavior.text("", 0) else Behavior.Golden }
        assertFalse(ToyboxProbe.probe(runner).enabled("grep"))
        // A missing applet: Toybox's "Unknown command", exit 1.
        exec.script = { argv -> if (argv[1] == "sort") Behavior.text("", 1, "toybox: Unknown command sort") else Behavior.Golden }
        assertFalse(ToyboxProbe.probe(runner).enabled("sort"))
    }

    @Test
    fun `an exec that throws turns everything off`() {
        exec.throwOnStart = IOException("error=13, Permission denied")
        val caps = ToyboxProbe.probe(runner)
        assertTrue(caps.adapters().values.none { it })
        assertEquals(1, exec.starts.size)
    }

    @Test
    fun `the cache answers for the same key and re-probes for a new one or a corrupt file`() {
        val file = File(tmp.root, "no_backup/execution/toybox-capabilities.json")
        var key = "google/sdk_gphone64_arm64/emu64a:16/BE4B|100|1"
        var probes = 0
        fun load() = CapabilityCache(file) { key }.load { probes++; ToyboxProbe.probe(runner) }
        assertTrue(load().enabled("grep"))
        assertEquals(1, probes)
        val again = load()
        assertEquals(1, probes)
        assertTrue(again.enabled("grep"))
        assertEquals(ArgvBuilder.APPROVED, again.applets)
        assertTrue(file.readText().contains("emu64a:16"))

        key = "google/other/build:17|100|1"
        load()
        assertEquals(2, probes)

        file.writeText("{not json")
        load()
        assertEquals(3, probes)

        // Nothing found isn't kept: the next process tries again.
        file.delete()
        exec.throwOnStart = IOException("gone")
        CapabilityCache(file) { key }.load { ToyboxProbe.probe(runner) }
        assertFalse(file.exists())
    }

    @Test
    fun `a runtime refusal turns an adapter off for the process`() {
        val caps = ToyboxCapabilities(ToyboxProbe.VERSION, setOf("grep"), mapOf("grep" to true))
        caps.disable("grep")
        assertFalse(caps.enabled("grep"))
        assertFalse(ToyboxCapabilities.NONE.enabled("grep"))
    }
}
