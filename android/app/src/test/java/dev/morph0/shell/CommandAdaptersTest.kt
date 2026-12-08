package dev.morph0.shell

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * Backend choice and result normalisation (plan B §4.1) through `execution.runCommand`, with a fake Toybox: grep's
 * exit codes, parsed numbers, grep over a directory, fallbacks when the probe turned an adapter off, `unsupported`.
 */
class CommandAdaptersTest {
    @get:Rule val tmp = TemporaryFolder()

    private val h by lazy { CommandHarness(CommandFixtures(tmp.newFolder("fx"))) }

    @After fun close() = h.close()

    private fun grep(path: String, vararg patterns: String, extra: Map<String, Any?> = emptyMap()) =
        mapOf("command" to "grep", "path" to path, "patterns" to patterns.toList()) + extra

    @Test
    fun `grep exit 0, 1 and 2 - match, no match (not an error) and a bad pattern`() {
        h.exec.script = { Behavior.text("2:2026-12-01,Ravi,Leave\n3:2026-12-02,Asha,Leave\n", 0) }
        val hit = h.run(grep("/inputs/attendance.csv", "Leave"))
        assertEquals("ok", hit["status"])
        assertEquals("toybox", hit["backend"])
        assertEquals(true, hit["matched"])
        assertEquals(2L, hit["count"])

        h.exec.script = { Behavior.text("", 1) }
        val none = h.run(grep("/inputs/attendance.csv", "zzz-none"))
        assertEquals("ok", none["status"])
        assertEquals(false, none["matched"])
        assertEquals(1, none["exitCode"])

        h.exec.script = { Behavior.text("0\n", 1) }
        val zero = h.run(grep("/inputs/attendance.csv", "zzz", extra = mapOf("count" to true)))
        assertEquals("ok", zero["status"])
        assertEquals(0L, zero["count"])
        assertEquals(false, zero["matched"])

        h.exec.script = { Behavior.text("", 2, "grep: bad regex '(a|b': parentheses not balanced\n") }
        val bad = h.run(grep("/inputs/attendance.csv", "(a|b", extra = mapOf("mode" to "regex")))
        assertEquals("error", bad["status"])
        assertEquals(2, bad["exitCode"])
        assertTrue((bad["stderr"] as String).contains("bad regex"))
    }

    @Test
    fun `colour codes Toybox prints are stripped`() {
        h.exec.script = { Behavior.text("\u001b[35m2\u001b[m:\u001b[1;31mLeave\u001b[0m\n", 0) }
        assertEquals("2:Leave\n", h.run(grep("/inputs/attendance.csv", "Leave"))["stdout"])
    }

    @Test
    fun `Toybox gets the file on stdin only - hostile patterns and leading-dash names never become operands`() {
        h.exec.script = { Behavior.ECHO }
        val hostile = arrayOf("-r", "--include=*", "-f/etc/passwd", "\$(id)", "`id`", "^(a+)+$", "a{1,1000}{1,1000}")
        val out = h.run(grep("-rf.ts", *hostile, extra = mapOf("mode" to "regex")))
        assertEquals("rf fixture\n", out["stdout"])
        val argv = h.exec.starts.single().argv
        assertEquals(listOf(ArgvBuilder.TOYBOX, "grep", "-E", "-n") + hostile.flatMap { listOf("-e", it) }, argv)
        assertTrue(argv.none { it.contains("rf.ts") || it.contains(h.fx.root.absolutePath) })
        // Metacharacters in the file are just bytes on stdin.
        assertTrue((h.run(mapOf("command" to "head", "path" to "notes.txt"))["stdout"] as String).contains("echo hi | sh"))
        // 16 patterns of 1000 characters go through, each behind -e.
        h.run(grep("notes.txt", *Array(16) { "x".repeat(999) + it.toString(16) }))
        assertEquals(16, h.exec.starts.last().argv.count { it == "-e" })
    }

    @Test
    fun `wc, sha256sum and grep counts are parsed`() {
        h.exec.script = { Behavior.text("      6\n") }
        assertEquals(6L, h.run(mapOf("command" to "wc", "path" to "/inputs/attendance.csv", "mode" to "lines"))["count"])
        h.exec.script = { Behavior.text("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  -\n") }
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\n", h.run(mapOf("command" to "sha256sum", "path" to "notes.txt"))["stdout"])
        h.exec.script = { Behavior.text("3\n", 0) }
        assertEquals(3L, h.run(grep("/inputs/attendance.csv", "Leave", extra = mapOf("count" to true)))["count"])
        h.exec.script = { Behavior.text("1:a\n2-b\n--\n9:c\n", 0) }
        assertEquals(2L, h.run(grep("notes.txt", "a", extra = mapOf("context" to 1)))["count"])
    }

    @Test
    fun `grep over a directory - one run per file, path prefixes, binary skipped, glob, 200-file cap`() {
        h.exec.script = { Behavior.Respond { input -> String(input).lines().withIndex().filter { it.value.contains("export") }.joinToString("") { "${it.index + 1}:${it.value}\n" }.toByteArray() } }
        val r = h.run(grep("/workspace", "export", extra = mapOf("recursive" to true)))
        assertEquals("ok", r["status"])
        val out = r["stdout"] as String
        assertTrue(out, out.contains("/workspace/App.tsx:1:export default function App() {\n"))
        assertTrue(out.contains("/workspace/lib/data.ts:1:export const data"))
        assertTrue(out.contains("/workspace/lib/data.ts:2:export const label"))
        assertEquals(3L, r["count"])
        assertTrue((r["message"] as String).contains("Skipped 1 binary file"))
        assertTrue((r["message"] as String).contains("links"))
        // Every searched regular file got its own run; links, the FIFO, the hard links and bin.dat didn't.
        assertEquals(r["files"], h.exec.starts.size)
        assertFalse(out.contains("secret"))

        val before = h.exec.starts.size
        val ts = h.run(grep("/workspace", "export", extra = mapOf("recursive" to true, "glob" to "*.ts")))
        assertEquals(3, ts["files"])
        assertEquals(before + 3, h.exec.starts.size)
        assertTrue((ts["stdout"] as String).lines().none { it.startsWith("/workspace/App.tsx") })

        val many = File(h.fx.work, "many").apply { mkdirs() }
        repeat(205) { File(many, "f%03d.txt".format(it)).writeText("x\n") }
        h.exec.script = { Behavior.text("", 1) }
        val capped = h.run(grep("/workspace/many", "zzz"))
        assertEquals(200, capped["files"])
        assertEquals(false, capped["matched"])
        assertTrue((capped["message"] as String).contains("first 200 files"))
    }

    @Test
    fun `a single binary file isn't searched`() {
        val r = h.run(grep("bin.dat", "data"))
        assertEquals(false, r["matched"])
        assertTrue((r["message"] as String).contains("binary"))
        assertTrue(h.exec.starts.isEmpty())
    }

    @Test
    fun `a probe-disabled adapter falls back to the broker - or answers unsupported`() {
        h.caps = ToyboxCapabilities.NONE
        assertEquals("date,name,status\n2026-12-01,Asha,Present\n", h.run(mapOf("command" to "head", "path" to "/inputs/attendance.csv", "lines" to 2))["stdout"])
        assertEquals("2026-12-03,Ravi,Leave\n", h.run(mapOf("command" to "tail", "path" to "/inputs/attendance.csv", "lines" to 1))["stdout"])
        val wc = h.run(mapOf("command" to "wc", "path" to "/inputs/attendance.csv", "mode" to "lines"))
        assertEquals(7L, wc["count"])
        assertEquals("broker", wc["backend"])
        val sha = h.run(mapOf("command" to "sha256sum", "path" to "/inputs/attendance.csv"))["stdout"] as String
        assertEquals(ExecutionWorkspace.sha256(File(tmp.root, "x").apply { writeText(h.fx.attendance) }) + "\n", sha)
        assertEquals("cmYgZml4dHVyZQo=\n", h.run(mapOf("command" to "base64", "path" to "-rf.ts"))["stdout"])
        val g = h.run(grep("/inputs/attendance.csv", "Leave"))
        assertEquals("3:2026-12-01,Ravi,Leave\n4:2026-12-02,Asha,Leave\n7:2026-12-03,Ravi,Leave\n", g["stdout"])
        assertEquals(3L, g["count"])
        for (r in listOf(
            grep("/inputs/attendance.csv", "Le+ave", extra = mapOf("mode" to "regex")),
            mapOf("command" to "sort", "path" to "/inputs/attendance.csv"),
            mapOf("command" to "uniq", "path" to "/inputs/attendance.csv"),
            mapOf("command" to "cut", "path" to "/inputs/attendance.csv", "fields" to listOf(mapOf("from" to 1))),
            mapOf("command" to "tr", "path" to "/inputs/attendance.csv", "from" to "a", "to" to "b"),
        )) {
            val u = h.run(r)
            assertEquals(r.toString(), "unsupported", u["status"])
            assertTrue((u["message"] as String).contains("execute_python"))
        }
        assertTrue(h.exec.starts.isEmpty())
    }

    @Test
    fun `an unknown option at run time turns the adapter off and falls back`() {
        h.exec.script = { Behavior.text("", 1, "head: Unknown option 'n'\nusage: head [-n NUM]\n") }
        val r = h.run(mapOf("command" to "head", "path" to "-rf.ts"))
        assertEquals("rf fixture\n", r["stdout"])
        assertEquals("broker", r["backend"])
        assertFalse(h.caps.enabled("head"))
        h.run(mapOf("command" to "head", "path" to "-rf.ts"))
        assertEquals(1, h.exec.starts.size)
    }

    @Test
    fun `stdin stops at 25 MB, and output past the cap is truncated`() {
        h.fx.bigLog()
        h.exec.script = { Behavior.Respond { "${it.size}\n".toByteArray() } }
        val r = h.run(mapOf("command" to "wc", "path" to "big.log", "mode" to "bytes"))
        assertEquals(25L * 1024 * 1024, r["count"])
        assertTrue((r["message"] as String).contains("first 25 MB"))

        h.exec.script = { Behavior.Floods }
        val flood = h.run(mapOf("command" to "head", "path" to "notes.txt"))
        assertEquals("ok", flood["status"])
        assertEquals(true, flood["truncated"])
        assertEquals(16_384, (flood["stdout"] as String).length)
    }

    @Test
    fun `cat, ls, stat, find and diff never start a process`() {
        h.run(mapOf("command" to "cat", "path" to "App.tsx"))
        h.run(mapOf("command" to "ls", "path" to "/workspace", "recursive" to true))
        h.run(mapOf("command" to "stat", "path" to "/outputs/r.csv"))
        h.run(mapOf("command" to "find", "name" to "*.ts"))
        h.run(mapOf("command" to "diff", "left" to "App.tsx", "right" to "/outputs/r.csv"))
        assertTrue(h.exec.starts.isEmpty())
    }

    @Test
    fun `paths outside the scope, links and missing files answer denied or error`() {
        for (p in listOf("/data/data/dev.morph0/files/store/auth.json", "/sdcard", "../$OTHER/work/secret.txt", "link", "lib/secret.ts", "up/notes.txt", "fifo", "hard-a.txt", "/outputs/link.csv", "/proc/self/environ")) {
            val r = h.run(mapOf("command" to "cat", "path" to p))
            assertEquals(p, "denied", r["status"])
            assertNull(r["backend"])
        }
        assertEquals("error", h.run(mapOf("command" to "cat", "path" to "nope.txt"))["status"])
        assertEquals("error", h.run(mapOf("command" to "head", "path" to "lib"))["status"])
        assertEquals("error", h.run(mapOf("command" to "cat", "path" to "/inputs/private.csv"))["status"])
        assertEquals("denied", h.run(mapOf("command" to "ls"), app = "nope")["status"])
        assertTrue(h.exec.starts.isEmpty())
    }

    @Test
    fun `a child that never ends times out`() {
        h.exec.script = { Behavior.NeverExits() }
        val started = System.nanoTime()
        val r = h.run(mapOf("command" to "sort", "path" to "notes.txt"), timeoutMs = 1_000)
        assertEquals("timeout", r["status"])
        assertTrue((System.nanoTime() - started) / 1_000_000 < 5_000)
        assertTrue(h.exec.processes.single().killed)
    }

    private companion object {
        const val OTHER = CommandFixtures.OTHER
    }
}
