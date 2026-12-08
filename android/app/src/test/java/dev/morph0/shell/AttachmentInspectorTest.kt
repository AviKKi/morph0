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

/** `attachments.list` / `attachments.inspect` with a fake renderer: text and CSV ranges, kinds, ids, deleted Conversations. */
class AttachmentInspectorTest {
    @get:Rule val tmp = TemporaryFolder()

    private class FakeRenderer : AttachmentRenderer {
        val calls = mutableListOf<String>()
        var fail: InspectFailure? = null
        override fun image(file: File, maxSide: Int, maxBytes: Int, crop: CropRect?): RenderedImage {
            fail?.let { throw it }
            calls += "image $maxSide $maxBytes $crop"
            return RenderedImage(Jpeg(byteArrayOf(-1, -40, -1, -32), 1152, 1536), 3024, 4032)
        }
        override fun pdfPages(file: File, pages: List<Int>, maxSide: Int, maxBytes: Int): Pair<Int, List<Jpeg>> {
            fail?.let { throw it }
            calls += "pdf $pages $maxSide"
            return 3 to pages.map { Jpeg(byteArrayOf(-1, -40, -1, -32), 1187, 1536) }
        }
    }

    private val root by lazy { tmp.newFolder("attachments") }
    private val store by lazy { AttachmentStore(root, FakeProbe()) }
    private val renderer = FakeRenderer()
    private val inspector by lazy { AttachmentInspector(store, renderer) }
    private val conv = "mabc10-abc123"
    private val view by lazy {
        FakeHostView().also { v -> HostCallRouter().apply { registerAttachmentInspectCalls(this, inspector, { it.run() }) }.installOn(v) }
    }

    private fun commit(name: String, content: ByteArray, conversation: String = conv): String {
        val doc = FakeDocument(name, content.size.toLong(), head = content)
        val begun = store.begin(doc, null, 0, 0)
        val ready = store.import(begun.id, doc, { false }) {}
        assertEquals(AttachmentStore.READY, ready.state)
        assertTrue(store.commit(conversation, listOf(ready.id)) is CommitOutcome.Committed)
        return ready.id
    }

    private fun commit(name: String, text: String, conversation: String = conv) = commit(name, text.toByteArray(), conversation)

    private fun call(name: String, data: Map<String, Any?>): Any? {
        HostCallSchemas.assertValid(name, "request", data)
        val reply = view.call(name, data)
        reply.rejected?.let { return it }
        HostCallSchemas.assertValid(name, "reply", Json.parse(Json.stringify(reply.resolved)))
        return reply.resolved
    }

    @Suppress("UNCHECKED_CAST")
    private fun inspect(id: String, vararg representation: Pair<String, Any?>) =
        call("attachments.inspect", mapOf("conversationId" to conv, "id" to id, "representation" to mapOf(*representation))) as Map<String, Any?>

    @Test
    fun `text ranges - lines by number and bytes, a BOM and CRLF dropped, eof, and how much the file has`() {
        val id = commit("notes.md", "\uFEFFone\r\ntwo\r\nthree\r\n")
        assertEquals(
            mapOf("ok" to true, "kind" to "text", "text" to "one\ntwo", "startLine" to 1L, "endLine" to 2L, "totalBytes" to 20L, "eof" to false),
            inspect(id, "kind" to "text", "lineCount" to 2L),
        )
        assertEquals(mapOf("text" to "three", "endLine" to 3L, "eof" to true), inspect(id, "kind" to "text", "startLine" to 3L).filterKeys { it in setOf("text", "endLine", "eof") })
        assertEquals("out_of_range", inspect(id, "kind" to "text", "startLine" to 9L)["code"])
    }

    @Test
    fun `a byte cap ends the range on a whole line, and a long first line is cut on a UTF-8 character`() {
        val id = commit("a.txt", "abc\ndef\n")
        assertEquals("abc", inspect(id, "kind" to "text", "maxBytes" to 6L)["text"])
        assertEquals(false, inspect(id, "kind" to "text", "maxBytes" to 6L)["eof"])
        val wide = commit("b.txt", "ééééé\n")
        val cut = inspect(wide, "kind" to "text", "maxBytes" to 5L)
        assertEquals("éé", cut["text"])
        assertEquals(false, cut["eof"])
    }

    @Test
    fun `CSV rows - the header, quoted commas and newlines, a page from startRow, more and cut cells`() {
        val long = "x".repeat(250)
        val id = commit("leave.csv", "name,note\r\nAnn,\"says \"\"hi\"\", ok\"\nBo,\"two\nlines\"\nCy,$long\nDi,4\n")
        val first = inspect(id, "kind" to "csv", "rowCount" to 2L)
        assertEquals(listOf("name", "note"), first["columns"])
        assertEquals(listOf(listOf("Ann", "says \"hi\", ok"), listOf("Bo", "two\nlines")), first["rows"])
        assertEquals(true, first["more"])
        val rest = inspect(id, "kind" to "csv", "startRow" to 2L, "rowCount" to 5L)
        assertEquals(listOf(listOf("Cy", "x".repeat(200)), listOf("Di", "4")), rest["rows"])
        assertEquals(false, rest["more"])
        assertEquals(true, rest["cellsCut"])
        assertEquals("out_of_range", inspect(id, "kind" to "csv", "startRow" to 9L)["code"])
        // A CSV also reads as text.
        assertEquals("name,note", inspect(id, "kind" to "text", "lineCount" to 1L)["text"])
    }

    @Test
    fun `a CSV byte cap keeps whole rows and says there are more`() {
        val id = commit("a.csv", "h\n" + (1..30).joinToString("") { "row$it\n" })
        val page = inspect(id, "kind" to "csv", "rowCount" to 50L, "maxBytes" to 40L)
        // "h\n" and seven "rowN\n": 37 bytes as CSV; the eighth would make 42.
        assertEquals(7, (page["rows"] as List<*>).size)
        assertEquals(true, page["more"])
    }

    @Test
    fun `a small CSV fits whole in a cap of its own size`() {
        val csv = "name,note,amount\ncoffee,\"two\nlines\",4.5\nbook,plain,12\nlunch,\"with \"\"quotes\"\"\",9.25\n"
        val id = commit("s.csv", csv)
        val page = inspect(id, "kind" to "csv", "rowCount" to 5L, "maxBytes" to csv.length.toLong())
        assertEquals(3, (page["rows"] as List<*>).size)
        assertEquals(false, page["more"])
    }

    @Test
    fun `images and PDF pages go through the renderer with the preview bounds, and failures are typed`() {
        val png = commit("photo.png", PNG_HEAD + ByteArray(32))
        val image = inspect(png, "kind" to "image", "variant" to "resized")
        assertEquals(mapOf("width" to 3024L, "height" to 4032L), image["source"])
        assertEquals("/9j/4A==", (image["image"] as Map<*, *>)["data"])
        inspect(png, "kind" to "image", "variant" to "original")
        val crop = inspect(png, "kind" to "image_crop", "x" to 1L, "y" to 2L, "width" to 30L, "height" to 40L)
        assertEquals(mapOf("x" to 1L, "y" to 2L, "width" to 30L, "height" to 40L), crop["crop"])
        val pdf = commit("report.pdf", PDF_HEAD + ByteArray(32))
        val pages = inspect(pdf, "kind" to "pdf_pages", "pages" to listOf(2L, 3L))
        assertEquals(3L, pages["pageCount"])
        assertEquals(listOf(2L, 3L), (pages["pages"] as List<*>).map { (it as Map<*, *>)["page"] })
        assertEquals(
            listOf("image 1536 1048576 null", "image 2048 1048576 null", "image 1536 1048576 CropRect(x=1, y=2, width=30, height=40)", "pdf [2, 3] 1536"),
            renderer.calls,
        )
        renderer.fail = InspectFailure("encrypted", "The PDF is password-protected.")
        assertEquals(mapOf("ok" to false, "code" to "encrypted", "message" to "The PDF is password-protected."), inspect(pdf, "kind" to "pdf_pages", "pages" to listOf(1L)))
        assertEquals("unavailable", inspect(pdf, "kind" to "pdf_text", "pages" to listOf(1L))["code"])
    }

    @Test
    fun `the kind must suit the stored type, whatever the request says`() {
        val txt = commit("a.txt", "hi\n")
        assertEquals("unsupported", inspect(txt, "kind" to "image", "variant" to "resized")["code"])
        assertEquals("unsupported", inspect(txt, "kind" to "csv")["code"])
        val png = commit("p.png", PNG_HEAD + ByteArray(8))
        assertEquals("unsupported", inspect(png, "kind" to "text")["code"])
        assertTrue(renderer.calls.isEmpty())
    }

    @Test
    fun `another Conversation's file, a deleted Conversation and bad ids are never read`() {
        val id = commit("a.txt", "secret\n", "other1-abc123")
        assertEquals("not_found", inspect(id, "kind" to "text")["code"])
        val mine = commit("b.txt", "mine\n")
        assertEquals("mine", inspect(mine, "kind" to "text")["text"])
        store.deleteConversation(conv)
        assertEquals("not_found", inspect(mine, "kind" to "text")["code"])
        assertEquals("attachments.inspect failed", view.call("attachments.inspect", mapOf("conversationId" to "../x", "id" to mine, "representation" to mapOf("kind" to "text"))).rejected)
        assertEquals("attachments.inspect failed", view.call("attachments.inspect", mapOf("conversationId" to conv, "id" to "att-../x", "representation" to mapOf("kind" to "text"))).rejected)
        val pdf = commit("c.pdf", PDF_HEAD + ByteArray(8))
        assertEquals("attachments.inspect failed", view.call("attachments.inspect", mapOf("conversationId" to conv, "id" to pdf, "representation" to mapOf("kind" to "pdf_pages", "pages" to listOf(1L, 2L, 3L)))).rejected)
    }

    @Test
    fun `list answers the Conversation's refs in id order, logical paths only`() {
        val a = commit("a.txt", "1\n")
        val b = commit("b.csv", "h\n1\n")
        @Suppress("UNCHECKED_CAST")
        val refs = (call("attachments.list", mapOf("conversationId" to conv)) as Map<String, Any?>)["refs"] as List<Map<String, Any?>>
        assertEquals(listOf(a, b).sorted(), refs.map { it["id"] })
        assertTrue(refs.all { (it["workspacePath"] as String).startsWith("/inputs/") })
        assertEquals(emptyList<Any>(), (call("attachments.list", mapOf("conversationId" to "none12-abc123")) as Map<*, *>)["refs"])
    }

    @Test
    fun `image geometry - sampling, fitting, orientation and crops in displayed pixels`() {
        assertEquals(2, ImageMath.sampleSize(4032, 3024, 1536))
        assertEquals(1, ImageMath.sampleSize(1000, 800, 1536))
        assertEquals(1536 to 1152, ImageMath.fit(4032, 3024, 1536))
        assertEquals(100 to 50, ImageMath.fit(100, 50, 1536))
        assertEquals(3024 to 4032, ImageMath.oriented(4032, 3024, 6))
        assertEquals(4032 to 3024, ImageMath.oriented(4032, 3024, 3))
        // Raw 40×30 shown rotated 90° (orientation 6): displayed 30×40. Its top-left 10×5 is raw x 0..4, y 20..29.
        assertEquals(CropRect(0, 20, 5, 10), ImageMath.rawRect(CropRect(0, 0, 10, 5), 40, 30, 6))
        assertEquals(CropRect(35, 0, 5, 10), ImageMath.rawRect(CropRect(0, 0, 10, 5), 40, 30, 8))
        assertEquals(CropRect(30, 25, 10, 5), ImageMath.rawRect(CropRect(0, 0, 10, 5), 40, 30, 3))
        assertEquals(CropRect(0, 0, 5, 10), ImageMath.rawRect(CropRect(0, 0, 10, 5), 40, 30, 5))
        assertEquals(CropRect(2, 3, 10, 5), ImageMath.rawRect(CropRect(2, 3, 10, 5), 40, 30, 1))
        val outside = runCatching { ImageMath.rawRect(CropRect(25, 0, 10, 5), 40, 30, 6) }.exceptionOrNull() as InspectFailure
        assertEquals("out_of_range", outside.code)
    }

    @Test
    fun `decompression bombs are refused from the header, before any pixel`() {
        assertEquals("too_large", (runCatching { ImageMath.checkBounds(20_000, 100) }.exceptionOrNull() as InspectFailure).code)
        assertEquals("too_large", (runCatching { ImageMath.checkBounds(12_000, 12_000) }.exceptionOrNull() as InspectFailure).code)
        assertEquals("malformed", (runCatching { ImageMath.checkBounds(-1, -1) }.exceptionOrNull() as InspectFailure).code)
        assertNull(runCatching { ImageMath.checkBounds(4032, 3024) }.exceptionOrNull())
        assertFalse(ImageMath.swaps(1))
    }

    @Test
    fun `UTF-8 prefixes never split a character`() {
        val bytes = "aé€".toByteArray()
        assertEquals(1, TextPreview.utf8Prefix(bytes, 2))
        assertEquals(3, TextPreview.utf8Prefix(bytes, 3))
        assertEquals(3, TextPreview.utf8Prefix(bytes, 5))
        assertEquals(6, TextPreview.utf8Prefix(bytes, 6))
    }
}
