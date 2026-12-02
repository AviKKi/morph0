package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * What a Mini App view's JS reaches in Kotlin: its own router, installed on its NshView, answering only
 * the Bridge's calls, over the data folder the Host chose for that view. Played against fake views, as
 * the Mini App's `host.call` would, every request and reply checked against the host.call schemas.
 */
class MiniAppCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    private val root by lazy { tmp.newFolder("store") }

    /** A Mini App view over `root/[dataDir]` (made by runtime.open), its calls answered at once (the I/O thread, inline). */
    private fun view(dataDir: String) = FakeHostView().also { File(root, dataDir).mkdirs(); miniAppRouter(File(root, dataDir)) { it.run() }.installOn(it) }

    private fun FakeHostView.ask(name: String, data: Any? = null): FakeReply {
        HostCallSchemas.assertValid(name, "request", data)
        return call(name, data).also { reply -> if (reply.rejected == null) HostCallSchemas.assertValid(name, "reply", reply.resolved) }
    }

    private fun FakeHostView.load() = (ask("morph0.storage.load").resolved as Map<*, *>)["value"]
    private fun FakeHostView.set(key: String, value: String) = ask("morph0.storage.set", mapOf("key" to key, "value" to value))

    @Test
    fun `a Mini App view answers the Bridge's storage calls and nothing of the Host's`() {
        val handlers = view("apps/budget/data").handlers.keys
        assertEquals(setOf("morph0.storage.load", "morph0.storage.set", "morph0.storage.remove", "morph0.storage.clear"), handlers)
        for (name in handlers) assertEquals(name, "bridge", HostCallSchemas.owner(name))
    }

    @Test
    fun `what a view writes, the next view over the same folder loads (a restart)`() {
        val first = view("apps/budget/data")
        assertEquals(emptyMap<String, String>(), first.load())
        first.set("taps", "3")
        first.ask("morph0.storage.remove", mapOf("key" to "nothing"))
        assertEquals(mapOf("taps" to "3"), view("apps/budget/data").load())
        view("apps/budget/data").ask("morph0.storage.clear")
        assertEquals(emptyMap<String, String>(), view("apps/budget/data").load())
    }

    @Test
    fun `each view reads and writes only its own folder`() {
        val demo = view("apps/demo/data")
        val demo2 = view("apps/demo-2/data")
        val draft = view("apps/demo/draft-data")
        demo.set("taps", "1")
        demo2.set("taps", "3")
        draft.set("taps", "7")
        assertEquals(mapOf("taps" to "1"), view("apps/demo/data").load())
        assertEquals(mapOf("taps" to "3"), view("apps/demo-2/data").load())
        assertEquals(mapOf("taps" to "7"), view("apps/demo/draft-data").load())
    }

    @Test
    fun `a write past the quota rejects with only the call's name`() {
        val demo = view("apps/demo/data")
        val reply = demo.set("big", "x".repeat(5 * 1024 * 1024))
        assertEquals("morph0.storage.set failed", reply.rejected)
        assertNull(reply.resolved)
        assertEquals(emptyMap<String, String>(), demo.load())
    }
}
