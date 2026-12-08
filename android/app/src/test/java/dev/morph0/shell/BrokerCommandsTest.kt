package dev.morph0.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** The broker's own commands and fallbacks (plan B §4.1): listings, cat, diff, and Toybox-identical fallbacks. */
class BrokerCommandsTest {
    @get:Rule val tmp = TemporaryFolder()

    private val fx by lazy { CommandFixtures(tmp.newFolder("fx")) }
    private val access = RecordingAccess()
    private val paths by lazy { ScopedPaths(access) }
    private val forever = Deadline(Long.MAX_VALUE, Clock.SYSTEM) { false }

    private fun open(path: String, app: String? = null) = paths.open(fx.roots(app), ScopedPaths.parse(path))

    private fun file(text: String): OpenedFile {
        val f = File(fx.work, "t-${System.nanoTime()}.txt").apply { writeBytes(text.toByteArray()) }
        return paths.open(fx.roots(), Logical.Workspace(f.name))
    }

    @Test
    fun `ls lists one level, links and FIFOs reported and never followed`() {
        val out = BrokerCommands.ls(paths, fx.roots(), LsRequest(null, false, null, null, null), forever)
        val lines = out.stdout.lines()
        assertTrue(lines.contains("lib/"))
        assertTrue(lines.contains("-rf.ts  11"))
        assertTrue(lines.contains("link  (symbolic link, not followed)"))
        assertTrue(lines.contains("up  (symbolic link, not followed)"))
        assertTrue(lines.contains("fifo  (special file)"))
        assertTrue(lines.none { it.startsWith("lib/data.ts") })
        fx.assertNoSecret(access, out.stdout)

        val deep = BrokerCommands.ls(paths, fx.roots(), LsRequest("/workspace", true, null, "**/*.ts", null), forever)
        assertTrue(deep.stdout.contains("lib/data.ts"))
        assertTrue(deep.stdout.contains("lib/secret.ts  (symbolic link, not followed)"))
        assertTrue(!deep.stdout.contains("notes.txt"))
        val capped = BrokerCommands.ls(paths, fx.roots(), LsRequest(null, true, null, null, 3), forever)
        assertEquals(3, capped.stdout.trim().lines().size)
        assertTrue(capped.truncated)
        assertEquals("attendance.csv  ${fx.attendance.length}\n", BrokerCommands.ls(paths, fx.roots(), LsRequest("/inputs", false, null, null, null), forever).stdout)
        assertThrows(CommandDenied::class.java) { BrokerCommands.ls(paths, fx.roots(), LsRequest("up", false, null, null, null), forever) }
        assertThrows(CommandDenied::class.java) { BrokerCommands.ls(paths, fx.roots(), LsRequest("/sdcard", false, null, null, null), forever) }
    }

    @Test
    fun `find by name, type and depth with logical paths`() {
        val ts = BrokerCommands.find(paths, fx.roots(), FindRequest(null, "*.ts", "file", null, null), forever)
        assertEquals(listOf("/workspace/--help.ts", "/workspace/-rf.ts", "/workspace/lib/data.ts"), ts.stdout.trim().lines())
        val dirs = BrokerCommands.find(paths, fx.roots(), FindRequest("/workspace", null, "dir", null, null), forever)
        assertEquals("/workspace/lib/\n", dirs.stdout)
        val shallow = BrokerCommands.find(paths, fx.roots(), FindRequest(null, "data.ts", null, 1, null), forever)
        assertEquals("", shallow.stdout)
        fx.assertNoSecret(access, ts.stdout + dirs.stdout)
    }

    @Test
    fun `stat says type, size and time`() {
        val s = BrokerCommands.stat(paths, fx.roots(), StatRequest("/inputs/attendance.csv"))
        assertTrue(s.stdout.startsWith("path: /inputs/attendance.csv\ntype: file\nsize: ${fx.attendance.length} bytes\nmodified: "))
        assertTrue(BrokerCommands.stat(paths, fx.roots(), StatRequest("lib")).stdout.contains("type: directory"))
        assertThrows(CommandDenied::class.java) { BrokerCommands.stat(paths, fx.roots(), StatRequest("link")) }
    }

    @Test
    fun `cat reads text, refuses binary, caps bytes and replaces bad UTF-8`() {
        assertEquals("rf fixture\n", BrokerCommands.cat(open("-rf.ts"), CatRequest("-rf.ts", null), forever).stdout)
        val bin = BrokerCommands.cat(open("bin.dat"), CatRequest("bin.dat", null), forever)
        assertEquals("", bin.stdout)
        assertTrue(bin.message!!.contains("binary file"))
        assertEquals("caf\uFFFD na\uFFFDve\n", BrokerCommands.cat(open("latin1.txt"), CatRequest("latin1.txt", null), forever).stdout)
        val cut = BrokerCommands.cat(open("notes.txt"), CatRequest("notes.txt", 3), forever)
        assertEquals("$(i", cut.stdout)
        assertTrue(cut.truncated)
        // Shell metacharacters are just text.
        assertTrue(BrokerCommands.cat(open("notes.txt"), CatRequest("notes.txt", null), forever).stdout.contains("`id`\necho hi | sh"))
    }

    @Test
    fun `diff - identical, a small change, and past the cap`() {
        File(fx.work, "a.txt").writeText((1..20).joinToString("") { "line $it\n" })
        File(fx.work, "b.txt").writeText((1..20).joinToString("") { if (it == 10) "LINE ten\n" else "line $it\n" })
        val same = BrokerCommands.diff(open("a.txt"), open("a.txt"), DiffRequest("a.txt", "a.txt", null), forever)
        assertEquals(0, same.exitCode)
        assertEquals("", same.stdout)
        val d = BrokerCommands.diff(open("a.txt"), open("b.txt"), DiffRequest("a.txt", "b.txt", 1), forever)
        assertEquals(1, d.exitCode)
        assertEquals("--- /workspace/a.txt\n+++ /workspace/b.txt\n@@ -9,3 +9,3 @@\n line 9\n-line 10\n+LINE ten\n line 11\n", d.stdout)
        val added = File(fx.work, "c.txt").apply { writeText("line 1\n") }
        val e = BrokerCommands.diff(open("c.txt"), open("a.txt"), DiffRequest("c.txt", "a.txt", 0), forever)
        assertTrue(e.stdout.contains("@@ -1,0 +2,19 @@") || e.stdout.contains("+line 20"))
        added.delete()
        File(fx.work, "x.txt").writeText((1..1500).joinToString("") { "x$it\n" })
        File(fx.work, "y.txt").writeText((1..1500).joinToString("") { "y$it\n" })
        val far = BrokerCommands.diff(open("x.txt"), open("y.txt"), DiffRequest("x.txt", "y.txt", null), forever)
        assertEquals("ok", far.status)
        assertTrue(far.message!!.contains("too different"))
    }

    @Test
    fun `tail of a 30 MiB file reads only its end`() {
        val big = fx.bigLog()
        val opened = open("big.log")
        val started = System.nanoTime()
        val t = BrokerCommands.tail(opened, TailRequest("big.log", 2, null, null), forever)
        assertEquals("2026-12-09 INFO request served in 12 ms\n".repeat(2), t.stdout)
        assertTrue((System.nanoTime() - started) / 1_000_000 < 1_000)
        assertTrue(big.length() > 25L * 1024 * 1024)
        assertEquals("ms\n", BrokerCommands.tail(opened, TailRequest("big.log", null, 3, null), forever).stdout)
        opened.close()
    }

    @Test
    fun `every fallback prints what the Toybox golden prints`() {
        for ((adapter, cases) in ToyboxProbe.GOLDENS) for (golden in cases) {
            val f = file(golden.stdin)
            val outcome = when (val r = golden.request) {
                is HeadRequest -> BrokerCommands.head(f, r, forever)
                is TailRequest -> BrokerCommands.tail(f, r, forever)
                is WcRequest -> BrokerCommands.wc(f, r, forever)
                is Sha256Request -> BrokerCommands.sha256(f, forever)
                is Base64Request -> BrokerCommands.base64(f, forever)
                is GrepRequest -> if (r.regex) null else BrokerCommands.grepFixed(f, r, forever)
                else -> null
            } ?: continue
            val expected = if (adapter == "sha256sum") golden.stdout.substringBefore(' ') + "\n" else golden.stdout
            assertEquals("$adapter ${golden.request}", ToyboxProbe.normalize(expected), ToyboxProbe.normalize(outcome.stdout))
            assertEquals("$adapter ${golden.request}", golden.exit, outcome.exitCode)
        }
    }

    @Test
    fun `fixed grep - flags, context groups and the ASCII-only case fold`() {
        val f = file("alpha\nBeta\nbeta-x\ngamma\ndelta\nalphabet\nHÉ\n")
        fun g(vararg patterns: String, block: GrepRequest.() -> GrepRequest = { this }) = BrokerCommands.grepFixed(f, GrepRequest("t", patterns.toList()).block(), forever)
        assertEquals("1:alpha\n6:alphabet\n", g("alpha").stdout)
        assertEquals("1:alpha\n", g("alpha") { copy(wholeWord = true) }.stdout)
        assertEquals("2:Beta\n3:beta-x\n", g("beta") { copy(ignoreCase = true) }.stdout)
        assertEquals("", g("hé") { copy(ignoreCase = true) }.stdout)
        assertEquals(2L, g("beta") { copy(ignoreCase = true, count = true) }.count)
        assertEquals("alpha\n", g("alpha") { copy(wholeLine = true, lineNumbers = false) }.stdout)
        assertEquals("1:alpha\n", g("alpha") { copy(maxMatches = 1) }.stdout)
        assertEquals("1:alpha\n2-Beta\n--\n5-delta\n6:alphabet\n7-HÉ\n", g("alpha") { copy(context = 1) }.stdout)
        val none = g("zzz")
        assertEquals(1, none.exitCode)
        assertEquals(false, none.matched)
        assertThrows(IllegalArgumentException::class.java) { g("a") { copy(regex = true) } }
    }

    @Test
    fun `every broker loop stops at its deadline or a cancel`() {
        val big = open("big.log".also { fx.bigLog() })
        val cancelled = Deadline(Long.MAX_VALUE, Clock.SYSTEM) { true }
        val late = Deadline(0, Clock.SYSTEM) { false }
        assertEquals("cancelled", assertThrows(CommandStopped::class.java) { BrokerCommands.wc(big, WcRequest("x", "lines"), cancelled) }.reason)
        assertEquals("timeout", assertThrows(CommandStopped::class.java) { BrokerCommands.sha256(big, late) }.reason)
        big.close()
    }
}
