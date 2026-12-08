package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import dev.morph0.contracts.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream

/** The `artifacts.*` host.calls with a fake renderer, document creator and sharer: validation, previews, Save…, Share. */
class ArtifactCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    private class FakeRenderer : AttachmentRenderer {
        val calls = mutableListOf<String>()
        override fun image(file: File, maxSide: Int, maxBytes: Int, crop: CropRect?): RenderedImage {
            calls += "image $maxSide $maxBytes"
            return RenderedImage(Jpeg(byteArrayOf(-1, -40, -1, -32), 512, 384), 1024, 768)
        }
        override fun pdfPages(file: File, pages: List<Int>, maxSide: Int, maxBytes: Int): Pair<Int, List<Jpeg>> {
            calls += "pdf $pages $maxSide $maxBytes"
            return 3 to pages.map { Jpeg(byteArrayOf(-1, -40, -1, -32), 362, 512) }
        }
    }

    private class Sink(val fail: Boolean = false) : OutputSink {
        val bytes = ByteArrayOutputStream()
        var deleted = false
        override fun open(): OutputStream = if (!fail) bytes else object : OutputStream() {
            override fun write(b: Int) = throw IOException("disk full")
        }
        override fun delete() {
            deleted = true
        }
    }

    private class FakeCreator : DocumentCreator {
        val asked = mutableListOf<Pair<String, String>>()
        var pending: ((OutputSink?) -> Unit)? = null
        override fun create(name: String, mimeType: String, done: (OutputSink?) -> Unit) {
            asked += name to mimeType
            pending = done
        }
    }

    private class FakeSharer(var shows: Boolean = true) : ArtifactSharer {
        val shared = mutableListOf<ShareRequest>()
        override fun share(request: ShareRequest, done: (Boolean) -> Unit) {
            shared += request
            done(shows)
        }
    }

    /** Tasks run when drained, as the app's executors would run them later. */
    private class Queue : java.util.concurrent.Executor {
        val tasks = ArrayDeque<Runnable>()
        override fun execute(command: Runnable) {
            tasks.addLast(command)
        }
        fun drain() {
            while (tasks.isNotEmpty()) tasks.removeFirst().run()
        }
    }

    private val workspaces by lazy { tmp.newFolder("workspaces") }
    private val store by lazy { ArtifactStore(workspaces) }
    private val broker by lazy { ExecutionWorkspace(tmp.newFolder("store"), AttachmentStore(tmp.newFolder("attachments"), FakeProbe()), workspaces, tmp.newFolder("scratch"), store) }
    private val renderer = FakeRenderer()
    private val creator = FakeCreator()
    private val sharer = FakeSharer()
    private val copy = Queue()
    private val logs = mutableListOf<String>()
    private val conv = "mabc10-abc123"
    private val view by lazy {
        FakeHostView().also { v ->
            HostCallRouter().apply {
                registerArtifactCalls(this, store, broker, FileInspector(renderer), creator, sharer, "dev.morph0.artifacts", { it.run() }, copy, { it.run() }) { logs += it }
            }.installOn(v)
        }
    }

    private fun artifact(name: String, bytes: ByteArray, conversation: String = conv): ArtifactRefData {
        val out = File(workspaces, "$conversation/outputs/$name").apply { parentFile.mkdirs(); writeBytes(bytes) }
        return store.record(conversation, "py-a-1", "/outputs/$name", out, ExecutionWorkspace.sha256(out))
    }

    private fun artifact(name: String, text: String) = artifact(name, text.toByteArray())

    private fun call(name: String, data: Map<String, Any?>): FakeReply {
        HostCallSchemas.assertValid(name, "request", data)
        val reply = view.call(name, data)
        if (reply.rejected == null && reply.resolved != null) HostCallSchemas.assertValid(name, "reply", Json.parse(Json.stringify(reply.resolved)))
        return reply
    }

    @Suppress("UNCHECKED_CAST")
    private fun preview(id: String) = call("artifacts.preview", mapOf("conversationId" to conv, "id" to id)).resolved as Map<String, Any?>

    @Test
    fun `every call is the android-shell's, and requests are checked before any path`() {
        for (name in view.handlers.keys) assertEquals(name, "android-shell", HostCallSchemas.owner(name))
        for (data in listOf(
            mapOf("conversationId" to conv, "id" to "../x"), mapOf("conversationId" to "../x", "id" to "art-a-b"),
            mapOf("conversationId" to conv, "id" to "att-a-b"), mapOf("conversationId" to conv, "id" to "art-a-b", "path" to "/outputs/a"), null,
        )) {
            for (name in listOf("artifacts.preview", "artifacts.export", "artifacts.share")) {
                assertEquals("$name $data", "$name failed", view.call(name, data).rejected)
            }
        }
        assertTrue(creator.asked.isEmpty())
        assertTrue(sharer.shared.isEmpty())
    }

    @Test
    fun `list gives the Conversation's artifacts in id order`() {
        val a = artifact("a.csv", "x,y\n")
        val b = artifact("b.md", "# b")
        @Suppress("UNCHECKED_CAST")
        val listed = (call("artifacts.list", mapOf("conversationId" to conv)).resolved as Map<String, List<Map<String, Any?>>>)["artifacts"]!!
        assertEquals(listOf(a.id, b.id), listed.map { it["id"] })
    }

    @Test
    fun `previews - a thumbnail, page 1 of a PDF, CSV rows, text lines, markup as text, none for binary, gone once deleted`() {
        val png = artifact("chart.png", PNG_HEAD)
        assertEquals("image", preview(png.id)["kind"])
        val pdf = artifact("report.pdf", PDF_HEAD)
        assertEquals("image", preview(pdf.id)["kind"])
        assertEquals(listOf("image 512 98304", "pdf [1] 512 98304"), renderer.calls)

        val csv = artifact("report.csv", "date,amount\n" + (1..30).joinToString("") { "2026-01-$it,$it\n" })
        assertEquals(mapOf("kind" to "csv", "columns" to listOf("date", "amount"), "rows" to (1..5).map { listOf("2026-01-$it", "$it") }, "more" to true), preview(csv.id))

        val md = artifact("notes.md", (1..20).joinToString("\n") { "line $it" })
        assertEquals(mapOf("kind" to "text", "lines" to (1..8).map { "line $it" }, "cut" to true), preview(md.id))
        val html = artifact("page.html", "<script>alert(1)</script>\n<b>x</b>")
        assertEquals(mapOf("kind" to "text", "lines" to listOf("<script>alert(1)</script>", "<b>x</b>"), "cut" to false), preview(html.id))
        val long = artifact("long.txt", "x".repeat(5000))
        val longPreview = preview(long.id)
        assertEquals(2048, (longPreview["lines"] as List<*>).joinToString("\n").length)
        assertEquals(true, longPreview["cut"])

        val bin = artifact("blob.bin", byteArrayOf(0, 1, 2, 3))
        assertEquals(mapOf("kind" to "none"), preview(bin.id))
        val fakePng = artifact("fake.png", "<html>".toByteArray())
        assertEquals("application/octet-stream", fakePng.mimeType)
        assertEquals(mapOf("kind" to "none"), preview(fakePng.id))

        assertTrue(logs.any { it.startsWith("perf artifact preview ${csv.id} csv") })
        assertFalse(logs.any { "report.csv" in it })
        broker.deleteConversation(conv)
        assertEquals(mapOf("kind" to "gone"), preview(csv.id))
        assertEquals(mapOf("kind" to "gone"), preview("art-zz-unknown"))
    }

    @Test
    fun `inspect reads an artifact as attachments are read, with the same failure codes`() {
        val csv = artifact("report.csv", "a,b\n1,2\n3,4\n")
        @Suppress("UNCHECKED_CAST")
        fun inspect(id: String, vararg representation: Pair<String, Any?>) =
            call("artifacts.inspect", mapOf("conversationId" to conv, "id" to id, "representation" to mapOf(*representation))).resolved as Map<String, Any?>
        assertEquals(listOf(listOf("3", "4")), inspect(csv.id, "kind" to "csv", "startRow" to 1L, "rowCount" to 5L)["rows"])
        assertEquals("a,b\n1,2", inspect(csv.id, "kind" to "text", "lineCount" to 2L)["text"])
        assertEquals("unsupported", inspect(csv.id, "kind" to "image", "variant" to "resized")["code"])
        val svg = artifact("c.svg", "<svg>\n</svg>")
        assertEquals("<svg>", inspect(svg.id, "kind" to "text", "lineCount" to 1L)["text"])
        assertEquals("not_found", inspect("art-zz-unknown", "kind" to "text")["code"])
        val png = artifact("chart.png", PNG_HEAD)
        assertEquals("image", inspect(png.id, "kind" to "image", "variant" to "resized")["kind"])
    }

    @Test
    fun `export - cancel, success with the snapshot's bytes, and a failed write that deletes the half-written document`() {
        val csv = artifact("report.csv", "a,b\n1,2\n")
        val cancelled = call("artifacts.export", mapOf("conversationId" to conv, "id" to csv.id))
        copy.drain()
        assertEquals(listOf("report.csv" to "text/csv"), creator.asked)
        creator.pending!!(null)
        assertEquals(mapOf("status" to "cancelled"), cancelled.resolved)

        val saved = call("artifacts.export", mapOf("conversationId" to conv, "id" to csv.id))
        copy.drain()
        val sink = Sink()
        creator.pending!!(sink)
        assertNull(saved.resolved)
        copy.drain()
        assertEquals(mapOf("status" to "saved"), saved.resolved)
        assertEquals("a,b\n1,2\n", sink.bytes.toString(Charsets.UTF_8))

        val failed = call("artifacts.export", mapOf("conversationId" to conv, "id" to csv.id))
        copy.drain()
        val broken = Sink(fail = true)
        creator.pending!!(broken)
        copy.drain()
        assertEquals("failed", (failed.resolved as Map<*, *>)["status"])
        assertTrue(broken.deleted)
    }

    @Test
    fun `export of a deleted Conversation's or unknown artifact fails without opening the creator - one export at a time`() {
        val csv = artifact("report.csv", "a")
        val unknown = call("artifacts.export", mapOf("conversationId" to conv, "id" to "art-zz-unknown"))
        copy.drain()
        assertEquals("failed", (unknown.resolved as Map<*, *>)["status"])
        assertTrue(creator.asked.isEmpty())

        val first = call("artifacts.export", mapOf("conversationId" to conv, "id" to csv.id))
        val second = call("artifacts.export", mapOf("conversationId" to conv, "id" to csv.id))
        assertEquals("failed", (second.resolved as Map<*, *>)["status"])
        copy.drain()
        assertEquals(1, creator.asked.size)
        // Deleted while the user was choosing where: nothing is written.
        broker.deleteConversation(conv)
        val sink = Sink()
        creator.pending!!(sink)
        copy.drain()
        assertEquals("failed", (first.resolved as Map<*, *>)["status"])
        assertTrue(sink.deleted)

        broker.deleteConversation(conv)
        val gone = call("artifacts.export", mapOf("conversationId" to conv, "id" to csv.id))
        copy.drain()
        assertEquals("failed", (gone.resolved as Map<*, *>)["status"])
        assertEquals(1, creator.asked.size)
    }

    @Test
    fun `share - a content URI of the provider, the type from the allowlist, HTML as octet-stream, an APK refused`() {
        val png = artifact("chart.png", PNG_HEAD)
        val shared = call("artifacts.share", mapOf("conversationId" to conv, "id" to png.id))
        copy.drain()
        assertEquals(mapOf("status" to "shared"), shared.resolved)
        assertEquals(ShareRequest("content://dev.morph0.artifacts/$conv/${png.id}/chart.png", "image/png", "chart.png"), sharer.shared.single())

        val html = artifact("page.html", "<p>")
        call("artifacts.share", mapOf("conversationId" to conv, "id" to html.id))
        copy.drain()
        assertEquals("application/octet-stream", sharer.shared.last().mimeType)

        val apk = artifact("app.apk", byteArrayOf(0x50, 0x4B, 3, 4))
        val refused = call("artifacts.share", mapOf("conversationId" to conv, "id" to apk.id))
        copy.drain()
        assertEquals("refused", (refused.resolved as Map<*, *>)["status"])
        assertEquals(2, sharer.shared.size)

        sharer.shows = false
        val nobody = call("artifacts.share", mapOf("conversationId" to conv, "id" to png.id))
        copy.drain()
        assertEquals("failed", (nobody.resolved as Map<*, *>)["status"])

        broker.deleteConversation(conv)
        val gone = call("artifacts.share", mapOf("conversationId" to conv, "id" to png.id))
        copy.drain()
        assertEquals("failed", (gone.resolved as Map<*, *>)["status"])
        assertNotNull(ArtifactUris.parse("/$conv/${png.id}/chart.png"))
        assertFalse(logs.any { "content://" in it || "chart.png" in it })
    }

    @Test
    fun `pruneUnreferenced and prune`() {
        val a = artifact("a.txt", "a")
        artifact("b.txt", "b")
        artifact("c.txt", "c")
        assertEquals(mapOf("removed" to 2L), call("artifacts.pruneUnreferenced", mapOf("conversationId" to conv, "keep" to listOf(a.id))).resolved)
        assertEquals(listOf(a.id), store.list(conv).map { it.id })
        artifact("d.txt", "d".toByteArray(), "mabc10-other1")
        assertEquals(mapOf("removed" to 1L), call("artifacts.prune", mapOf("keep" to listOf(conv))).resolved)
        assertEquals(listOf(a.id), store.list(conv).map { it.id })
        assertEquals(emptyList<ArtifactRefData>(), store.list("mabc10-other1"))
    }
}
