package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import dev.morph0.contracts.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** The `attachments.*` host.calls, played as the Host's JS calls them, with a fake picker and inline copies. */
class AttachmentCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    private class FakePicker : DocumentPicker {
        var open: ((List<PickedDocument>?) -> Unit)? = null
        var asked: Array<String>? = null
        override fun pick(mimeTypes: Array<String>, done: (List<PickedDocument>?) -> Unit) {
            asked = mimeTypes
            open = done
        }
        fun close(docs: List<PickedDocument>?) = open!!.also { open = null }(docs)
    }

    private val root by lazy { tmp.newFolder("attachments") }
    private val picker = FakePicker()
    private val events = mutableListOf<Map<String, Any?>>()
    /** Copies run when the test says (a queue), or at once. */
    private val queued = ArrayDeque<Runnable>()
    private var inline = true
    private val store by lazy { AttachmentStore(root, FakeProbe()) }
    private val view by lazy {
        FakeHostView().also { v ->
            val executor = java.util.concurrent.Executor { if (inline) it.run() else queued.add(it) }
            val imports = AttachmentImports(store, executor, clock = { 0L }) { name, data ->
                assertEquals("attachments.state", name)
                HostCallSchemas.assertValid(name, "data", plain(data))
                events += data
            }
            HostCallRouter().apply { registerAttachmentCalls(this, picker, imports, executor) }.installOn(v)
        }
    }

    /** As JS would get it: through JSON. */
    private fun plain(value: Any?): Any? = Json.parse(Json.stringify(value))

    private fun call(name: String, data: Any?): FakeReply {
        HostCallSchemas.assertValid(name, "request", data)
        val reply = view.call(name, data)
        if (reply.rejected == null && (reply.resolved != null || name != "attachments.pick")) HostCallSchemas.assertValid(name, "reply", plain(reply.resolved))
        return reply
    }

    private fun pick(conversationId: String? = null, pendingBytes: Long = 0, pendingCount: Long = 0) =
        call("attachments.pick", mapOf("conversationId" to conversationId, "pendingBytes" to pendingBytes, "pendingCount" to pendingCount))

    @Suppress("UNCHECKED_CAST")
    private fun files(reply: FakeReply) = (reply.resolved as Map<String, Any?>)["files"] as List<Map<String, Any?>>

    @Suppress("UNCHECKED_CAST")
    private fun states(id: Any?) = events.map { it["file"] as Map<String, Any?> }.filter { it["id"] == id }

    @Test
    fun `pick then cancel answers no files, and the picker gets the broad filter`() {
        val reply = pick()
        assertNull(reply.resolved)
        picker.close(null)
        assertEquals(mapOf("files" to emptyList<Any>()), reply.resolved)
        assertEquals(listOf("image/*", "text/*", "application/*"), picker.asked!!.toList())
        HostCallSchemas.assertValid("attachments.pick", "reply", plain(reply.resolved))
    }

    @Test
    fun `a second pick while one is open is rejected, and works again once it closes`() {
        pick()
        assertEquals("attachments.pick failed", pick().rejected)
        picker.close(null)
        assertNull(pick().rejected)
    }

    @Test
    fun `two picked files reply importing, then report state until ready`() {
        val reply = pick()
        picker.close(listOf(FakeDocument("photo.png", 300_000, head = PNG_HEAD), FakeDocument("data.csv", 40, head = "a,b\n".toByteArray())))
        HostCallSchemas.assertValid("attachments.pick", "reply", plain(reply.resolved))
        val picked = files(reply)
        assertEquals(listOf("importing", "importing"), picked.map { it["state"] })
        for (file in picked) assertEquals("ready", states(file["id"]).last()["state"])
        assertEquals(mapOf("width" to 1200L, "height" to 800L), states(picked[0]["id"]).last()["metadata"])
        // Progress at least every 256 KiB of the larger one.
        assertTrue(states(picked[0]["id"]).size >= 2)
    }

    @Test
    fun `a declared size over the limit and a full composer fail at once`() {
        val reply = pick(pendingCount = 9)
        picker.close(listOf(FakeDocument("big.pdf", 10, declaredSize = AttachmentTypes.MAX_BYTES + 1), FakeDocument("a.txt", 5), FakeDocument("b.txt", 5)))
        assertEquals(listOf("too_large", null, "too_many"), files(reply).map { (it["error"] as Map<*, *>?)?.get("code") })
        assertEquals(listOf("failed", "importing", "failed"), files(reply).map { it["state"] })
    }

    @Test
    fun `discard during an import cancels it and removes its files`() {
        inline = false
        val reply = pick()
        picker.close(listOf(FakeDocument("a.txt", 2L * 1024 * 1024)))
        // The pick's answer is made off the UI thread, then its copy is queued behind it.
        assertNull(reply.resolved)
        queued.removeFirst().run()
        val id = files(reply).single()["id"] as String
        val discard = call("attachments.discard", mapOf("ids" to listOf(id)))
        while (queued.isNotEmpty()) queued.removeFirst().run()
        assertEquals("cancelled", (states(id).last()["error"] as Map<*, *>)["code"])
        assertTrue(discard.rejected == null && discard.resolved == null)
        assertFalse(File(root, ".staging/$id").exists())
    }

    @Test
    fun `retry imports a failed file again`() {
        val reply = pick()
        val flaky = object : PickedDocument {
            var fail = true
            override val displayName = "a.txt"
            override val declaredSize: Long? = null
            override val declaredMime: String? = null
            override fun open(): java.io.InputStream = if (fail) throw SecurityException("x") else "hello".byteInputStream()
        }
        picker.close(listOf(flaky))
        val id = files(reply).single()["id"] as String
        assertEquals("unreadable", (states(id).last()["error"] as Map<*, *>)["code"])
        flaky.fail = false
        val retried = call("attachments.retry", mapOf("id" to id))
        assertEquals("importing", (retried.resolved as Map<*, *>)["state"])
        assertEquals("ready", states(id).last()["state"])
        assertEquals("attachments.retry failed", call("attachments.retry", mapOf("id" to "att-1-nope")).rejected)
    }

    @Test
    fun `commit, delete and prune over the calls`() {
        val reply = pick()
        picker.close(listOf(FakeDocument("a.txt", 5), FakeDocument("b.txt", 5)))
        val ids = files(reply).map { it["id"] }
        val committed = call("attachments.commit", mapOf("conversationId" to "mabc10-abc123", "ids" to ids))
        assertEquals(true, (committed.resolved as Map<*, *>)["ok"])
        assertEquals(mapOf("ok" to false, "code" to "missing", "message" to "A file is no longer available."), call("attachments.commit", mapOf("conversationId" to "mabc10-abc123", "ids" to ids)).resolved)
        assertNull(call("attachments.deleteConversation", mapOf("conversationId" to "mabc10-abc123")).rejected)
        assertFalse(File(root, "mabc10-abc123").exists())
        assertEquals(mapOf("removed" to 0L), call("attachments.prune", mapOf("keep" to emptyList<String>())).resolved)
    }

    @Test
    fun `malformed requests reject with only the call's name`() {
        assertEquals("attachments.pick failed", view.call("attachments.pick", mapOf("conversationId" to "../x", "pendingBytes" to 0, "pendingCount" to 0)).rejected)
        assertEquals("attachments.pick failed", view.call("attachments.pick", mapOf("conversationId" to null, "pendingBytes" to 1.5, "pendingCount" to 0)).rejected)
        assertEquals("attachments.commit failed", view.call("attachments.commit", mapOf("conversationId" to "../x", "ids" to listOf("att-1-a"))).rejected)
        assertEquals("attachments.discard failed", view.call("attachments.discard", mapOf("ids" to listOf("../../x"))).rejected)
        assertEquals("attachments.prune failed", view.call("attachments.prune", null).rejected)
    }
}
