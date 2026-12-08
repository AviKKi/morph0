package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import dev.morph0.contracts.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** run_command requests as Kotlin checks them: in step with TS (command-requests.examples.json) and the schema. */
class CommandRequestParseTest {
    @Suppress("UNCHECKED_CAST")
    private val examples = Json.parse(javaClass.classLoader!!.getResource("command-requests.examples.json")!!.readText()) as Map<String, Any?>

    private fun envelope(request: Any?) = mapOf("runId" to "cmd-a-1", "conversationId" to "mabc10-abc123", "request" to request)

    @Test
    fun `every valid example parses and passes the host call schema`() {
        val valid = examples["valid"] as List<*>
        assertTrue(valid.size > 10)
        for (v in valid) {
            parseCommand(v)
            assertEquals(v.toString(), emptyList<String>(), HostCallSchemas.validate("execution.runCommand", "request", envelope(v)))
        }
    }

    @Test
    fun `every invalid example is refused`() {
        for (v in examples["invalid"] as List<*>) {
            try {
                parseCommand(v)
                fail("accepted $v")
            } catch (_: IllegalArgumentException) {
            }
        }
    }

    @Test
    fun `malicious command names, shell fragments and oversized patterns are refused`() {
        val names = listOf("sh", "toybox", "/system/bin/sh", "rm", "../toybox", "GREP", "grep;id", "grep ; rm", "grep ", "env", "xargs", "sed", "find -exec", "")
        for (n in names) assertThrows(n, IllegalArgumentException::class.java) { parseCommand(mapOf("command" to n, "path" to "a", "patterns" to listOf("x"))) }
        val long = "a".repeat(1001)
        val bad = listOf(
            mapOf("command" to "grep", "path" to "a", "patterns" to listOf("a\nb")),
            mapOf("command" to "grep", "path" to "a", "patterns" to listOf("a\u0000")),
            mapOf("command" to "grep", "path" to "a", "patterns" to emptyList<String>()),
            mapOf("command" to "grep", "path" to "a", "patterns" to List(17) { "p$it" }),
            mapOf("command" to "grep", "path" to "a", "patterns" to listOf(long)),
            mapOf("command" to "cut", "path" to "a", "delimiter" to ",,", "fields" to listOf(mapOf("from" to 1))),
            mapOf("command" to "tr", "path" to "a", "from" to "é", "to" to "e"),
            mapOf("command" to "sort", "path" to "a", "output" to "/data/x"),
            mapOf("command" to "base64", "path" to "a", "decode" to true),
            mapOf("command" to "head", "path" to "a", "lines" to -2),
            mapOf("command" to "head", "path" to "a", "lines" to 10_000_001),
            mapOf("command" to "cat", "path" to "a\u0000b"),
        )
        for (b in bad) assertThrows(b.toString(), IllegalArgumentException::class.java) { parseCommand(b) }
        // 16 patterns of 1000 characters is the limit, not past it.
        parseCommand(mapOf("command" to "grep", "path" to "a", "patterns" to List(16) { "a".repeat(1000) }))
    }

    @Test
    fun `the envelope is checked as the schema does`() {
        val ok = commandRun(envelope(mapOf("command" to "ls")))
        assertEquals(CommandLimits.DEFAULT_TIMEOUT_MS, ok.timeoutMs)
        for (bad in listOf(
            envelope(mapOf("command" to "ls")) + ("runId" to "py-a-1"),
            envelope(mapOf("command" to "ls")) + ("conversationId" to "../c"),
            envelope(mapOf("command" to "ls")) + ("app" to "../x"),
            envelope(mapOf("command" to "ls")) + ("timeoutMs" to 30_001),
            envelope(mapOf("command" to "ls")) + ("timeoutMs" to 999),
            envelope(mapOf("command" to "ls")) + ("argv" to listOf("-la")),
            envelope(mapOf("command" to "sh")),
        )) {
            assertTrue(HostCallSchemas.validate("execution.runCommand", "request", bad).isNotEmpty())
            assertThrows(IllegalArgumentException::class.java) { commandRun(bad) }
        }
    }
}
