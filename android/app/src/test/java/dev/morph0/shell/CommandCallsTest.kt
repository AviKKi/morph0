package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.concurrent.Executor
import java.util.concurrent.Executors

/** `execution.runCommand` as a host.call (plan B §4.1): threads, shared claims with Python, cancel, schemas. */
class CommandCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    private class Queue : Executor {
        val tasks = ArrayDeque<Runnable>()
        override fun execute(command: Runnable) {
            tasks.add(command)
        }
        fun drain() {
            while (tasks.isNotEmpty()) tasks.removeFirst().run()
        }
    }

    private fun fx() = CommandFixtures(tmp.newFolder())

    @Test
    fun `files open on io, the command runs on command, and the reply waits for both`() {
        val io = Queue()
        val command = Queue()
        val h = CommandHarness(fx(), io = io, command = command)
        h.exec.script = { Behavior.text("1:alpha\n") }
        val reply = h.send(mapOf("command" to "grep", "path" to "notes.txt", "patterns" to listOf("alpha")))
        assertNull(reply.resolved)
        io.drain()
        assertNull(reply.resolved)
        assertTrue(h.exec.starts.isEmpty())
        command.drain()
        assertEquals("ok", h.result(reply)["status"])
        assertEquals(1, h.exec.starts.size)
        // A listing is answered on io.
        val ls = h.send(mapOf("command" to "ls"))
        io.drain()
        assertEquals("ok", h.result(ls)["status"])
        assertTrue(command.tasks.isEmpty())
        h.close()
    }

    @Test
    fun `a Python run in flight refuses commands on its scope - commands share, and hold Python off while they run`() {
        val io = Queue()
        val python = Queue()
        val command = Queue()
        val h = CommandHarness(fx(), io = io, command = command, python = python)
        val run = h.view.call("execution.runPython", mapOf("runId" to "py-a-1", "conversationId" to CommandFixtures.CONV, "code" to "print(1)"))
        val denied = h.send(mapOf("command" to "ls"))
        assertEquals("denied", h.result(denied)["status"])
        assertTrue((h.result(denied)["message"] as String).contains("Python run"))
        io.drain(); python.drain(); io.drain()
        assertEquals("ok", (run.resolved as Map<*, *>)["status"])

        // Two commands at once on one Conversation are fine; Python waits for neither, it is refused.
        val a = h.send(mapOf("command" to "head", "path" to "notes.txt"))
        val b = h.send(mapOf("command" to "head", "path" to "-rf.ts"))
        val py = h.view.call("execution.runPython", mapOf("runId" to "py-a-2", "conversationId" to CommandFixtures.CONV, "code" to "print(1)"))
        assertEquals("denied", (py.resolved as Map<*, *>)["status"])
        io.drain(); command.drain()
        assertEquals("ok", h.result(a)["status"])
        assertEquals("ok", h.result(b)["status"])
        // Released: Python runs again.
        val after = h.view.call("execution.runPython", mapOf("runId" to "py-a-3", "conversationId" to CommandFixtures.CONV, "code" to "print(1)"))
        io.drain(); python.drain(); io.drain()
        assertEquals("ok", (after.resolved as Map<*, *>)["status"])
        h.close()
    }

    @Test
    fun `execution cancel with a cmd id kills the Toybox child - py ids still work`() {
        val io = Executors.newSingleThreadExecutor()
        val command = Executors.newSingleThreadExecutor()
        try {
            val h = CommandHarness(fx(), io = io, command = command)
            h.exec.script = { Behavior.NeverExits() }
            val reply = h.send(mapOf("command" to "sort", "path" to "notes.txt"), runId = "cmd-c-1", timeoutMs = 30_000)
            await { h.exec.processes.isNotEmpty() }
            val cancel = h.view.call("execution.cancel", mapOf("runId" to "cmd-c-1"))
            HostCallSchemas.assertValid("execution.cancel", "request", mapOf("runId" to "cmd-c-1"))
            assertEquals(true, cancel.resolved)
            await { reply.resolved != null }
            assertEquals("cancelled", h.result(reply)["status"])
            assertTrue(h.exec.processes.single().killed)
            assertEquals(false, h.view.call("execution.cancel", mapOf("runId" to "cmd-c-1")).resolved)
            assertEquals(false, h.view.call("execution.cancel", mapOf("runId" to "py-nope-1")).resolved)
            assertEquals("execution.cancel failed", h.view.call("execution.cancel", mapOf("runId" to "sh-a-1")).rejected)
            h.close()
        } finally {
            io.shutdownNow(); command.shutdownNow()
        }
    }

    @Test
    fun `a cancel before the command thread runs it starts nothing`() {
        val io = Queue()
        val command = Queue()
        val h = CommandHarness(fx(), io = io, command = command)
        val reply = h.send(mapOf("command" to "wc", "path" to "notes.txt", "mode" to "lines"), runId = "cmd-q-1")
        io.drain()
        assertEquals(true, h.view.call("execution.cancel", mapOf("runId" to "cmd-q-1")).resolved)
        command.drain()
        assertEquals("cancelled", h.result(reply)["status"])
        assertTrue(h.exec.starts.isEmpty())
        h.close()
    }

    @Test
    fun `deleting the Conversation cancels its commands, and a shut-down executor answers rather than hangs`() {
        val io = Queue()
        val command = Queue()
        val h = CommandHarness(fx(), io = io, command = command)
        val reply = h.send(mapOf("command" to "head", "path" to "notes.txt"))
        io.drain()
        h.view.call("execution.deleteConversation", mapOf("conversationId" to CommandFixtures.CONV))
        command.drain()
        assertEquals("cancelled", h.result(reply)["status"])
        h.close()

        val dead = Executors.newSingleThreadExecutor().apply { shutdown() }
        val h2 = CommandHarness(fx(), io = dead)
        assertEquals("error", h2.result(h2.send(mapOf("command" to "ls")))["status"])
        h2.close()
    }

    @Test
    fun `bad requests are rejected and every handler belongs to the android shell`() {
        val h = CommandHarness(fx())
        for (bad in listOf(
            mapOf("runId" to "cmd-a-1", "conversationId" to CommandFixtures.CONV, "request" to mapOf("command" to "sh", "path" to "x")),
            mapOf("runId" to "cmd-a-1", "conversationId" to CommandFixtures.CONV, "request" to mapOf("command" to "grep", "path" to "x", "patterns" to listOf("a\nb"))),
            mapOf("runId" to "x", "conversationId" to CommandFixtures.CONV, "request" to mapOf("command" to "ls")),
        )) {
            assertTrue(HostCallSchemas.validate("execution.runCommand", "request", bad).isNotEmpty())
            assertEquals("execution.runCommand failed", h.view.call("execution.runCommand", bad).rejected)
        }
        for (name in h.view.handlers.keys) assertEquals(name, "android-shell", HostCallSchemas.owner(name))
        assertTrue("execution.runCommand" in h.view.handlers)
        h.close()
    }

    private fun await(check: () -> Boolean) {
        val end = System.currentTimeMillis() + 10_000
        while (!check()) {
            check(System.currentTimeMillis() < end) { "timed out" }
            Thread.sleep(5)
        }
    }
}
