package dev.morph0.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** The argv of every Toybox adapter (plan B §4.1): golden, path-free, and only the applet's own flags. */
class ArgvBuilderTest {
    private val t = ArgvBuilder.TOYBOX

    private fun argv(vararg pairs: Pair<String, Any?>) = ArgvBuilder.build(parseCommand(mapOf(*pairs)))

    @Test
    fun `golden argv per adapter and option`() {
        assertEquals(listOf(t, "grep", "-F", "-n", "-e", "Leave"), argv("command" to "grep", "path" to "/inputs/a.csv", "patterns" to listOf("Leave")))
        assertEquals(
            listOf(t, "grep", "-E", "-i", "-v", "-w", "-x", "-o", "-m", "5", "-e", "a", "-e", "b"),
            argv("command" to "grep", "path" to "a", "patterns" to listOf("a", "b"), "mode" to "regex", "ignoreCase" to true, "invert" to true, "wholeWord" to true, "wholeLine" to true, "onlyMatching" to true, "lineNumbers" to false, "maxMatches" to 5, "context" to 2),
        )
        assertEquals(listOf(t, "grep", "-F", "-c", "-e", "x"), argv("command" to "grep", "path" to "a", "patterns" to listOf("x"), "count" to true, "context" to 3))
        assertEquals(listOf(t, "grep", "-F", "-n", "-C", "2", "-e", "x"), argv("command" to "grep", "path" to "a", "patterns" to listOf("x"), "context" to 2))
        assertEquals(listOf(t, "head", "-n", "10", "--"), argv("command" to "head", "path" to "a"))
        assertEquals(listOf(t, "head", "-c", "100", "--"), argv("command" to "head", "path" to "a", "bytes" to 100))
        assertEquals(listOf(t, "tail", "-n", "+2", "--"), argv("command" to "tail", "path" to "a", "fromLine" to 2))
        assertEquals(listOf(t, "tail", "-n", "3", "--"), argv("command" to "tail", "path" to "a", "lines" to 3))
        assertEquals(listOf(t, "wc", "-l", "--"), argv("command" to "wc", "path" to "a", "mode" to "lines"))
        assertEquals(listOf(t, "wc", "-m", "--"), argv("command" to "wc", "path" to "a", "mode" to "chars"))
        assertEquals(
            listOf(t, "sort", "-r", "-n", "-f", "-u", "-s", "-t", ",", "-k", "2,2", "--"),
            argv("command" to "sort", "path" to "a", "reverse" to true, "numeric" to true, "ignoreCase" to true, "unique" to true, "stable" to true, "separator" to ",", "keyField" to 2),
        )
        assertEquals(listOf(t, "uniq", "-c", "-d", "-i", "--"), argv("command" to "uniq", "path" to "a", "mode" to "duplicates", "count" to true, "ignoreCase" to true))
        assertEquals(listOf(t, "cut", "-d", ",", "-f", "1,3-", "-s", "--"), argv("command" to "cut", "path" to "a", "delimiter" to ",", "fields" to listOf(mapOf("from" to 1, "to" to 1), mapOf("from" to 3)), "onlyDelimited" to true))
        assertEquals(listOf(t, "cut", "-c", "2-4", "--"), argv("command" to "cut", "path" to "a", "chars" to listOf(mapOf("from" to 2, "to" to 4))))
        assertEquals(listOf(t, "tr", "-d", "--", "-rf"), argv("command" to "tr", "path" to "a", "from" to "-rf", "delete" to true))
        assertEquals(listOf(t, "tr", "-s", "-c", "--", "a-z", "-"), argv("command" to "tr", "path" to "a", "from" to "a-z", "to" to "-", "squeeze" to true, "complement" to true))
        assertEquals(listOf(t, "sha256sum", "--"), argv("command" to "sha256sum", "path" to "a"))
        assertEquals(listOf(t, "base64", "--"), argv("command" to "base64", "path" to "a"))
        assertEquals("1,3-", ArgvBuilder.rangeList(listOf(FieldRange(1, 1), FieldRange(3, null))))
        assertEquals("2-", ArgvBuilder.rangeList(listOf(FieldRange(2, null))))
    }

    @Test
    fun `hostile patterns stay behind -e, and no request yields a path or a forbidden flag`() {
        val hostile = listOf("-r", "--include=*", "-f/etc/passwd", "--color=always", "-o", "\$(id)", "`id`", "; rm -rf /", "| sh", "(a|b", "^(a+)+$", "a{1,1000}{1,1000}")
        val grep = argv("command" to "grep", "path" to "/workspace/-rf.ts", "patterns" to hostile, "mode" to "regex")
        for (p in hostile) assertEquals(p, "-e", grep[grep.indexOf(p) - 1])
        val forbidden = setOf("-r", "-R", "-f", "-o", "-M", "-S", "-H", "-P", "-I")
        val requests = listOf(
            mapOf("command" to "grep", "path" to "/workspace/-rf.ts", "patterns" to listOf("x"), "recursive" to true, "glob" to "*.ts"),
            mapOf("command" to "head", "path" to "--help.ts"),
            mapOf("command" to "tail", "path" to "/inputs/attendance.csv"),
            mapOf("command" to "sort", "path" to "/outputs/r.csv", "unique" to true),
            mapOf("command" to "wc", "path" to "-rf.ts", "mode" to "words"),
        )
        for (r in requests) {
            val a = ArgvBuilder.build(parseCommand(r))
            assertFalse(a.toString(), a.any { it.contains("workspace") || it.contains("inputs") || it.contains("outputs") || it.endsWith(".ts") || it.endsWith(".csv") })
            assertFalse(a.toString(), a.any { it.startsWith("--color") || it in forbidden })
        }
        assertNull(ArgvBuilder.applet(parseCommand(mapOf("command" to "cat", "path" to "a"))))
        assertThrows(IllegalArgumentException::class.java) { argv("command" to "diff", "left" to "a", "right" to "b") }
    }

    @Test
    fun `the argv invariant refuses anything not built here`() {
        val bad = listOf(
            listOf("/system/bin/sh", "-c", "id"),
            listOf("toybox", "grep", "-e", "x"),
            listOf(t, "sh", "-c", "id"),
            listOf(t, "sed", "-n", "p"),
            listOf(t, "grep", "-r", "-e", "x"),
            listOf(t, "grep", "-F", "-e"),
            listOf(t, "grep", "-F", "-e", "x", "/etc/passwd"),
            listOf(t, "sort", "-o", "/data/x", "--"),
            listOf(t, "head", "-n", "1", "--", "/etc/hosts"),
            listOf(t, "tr", "--", "a", "b", "c"),
            listOf(t, "grep", "--color=never", "-e", "x"),
            listOf(t),
        )
        for (a in bad) assertThrows(a.toString(), IllegalStateException::class.java) { ArgvBuilder.check(a) }
    }
}
