package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import dev.morph0.contracts.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.InputStream
import java.security.MessageDigest

/** A document whose bytes are generated as read: never 25 MiB in memory. */
class FakeDocument(
    override val displayName: String?,
    private val size: Long,
    override val declaredSize: Long? = size,
    override val declaredMime: String? = null,
    private val head: ByteArray = ByteArray(0),
    private val fill: Byte = 'a'.code.toByte(),
    private val fails: Boolean = false,
) : PickedDocument {
    var opened = 0
    override fun open(): InputStream {
        opened++
        if (fails) throw SecurityException("grant gone")
        return object : InputStream() {
            var at = 0L
            override fun read(): Int = if (at >= size) -1 else byteAt(at++).toInt() and 0xFF
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (at >= size) return -1
                val n = minOf(len.toLong(), size - at).toInt()
                for (i in 0 until n) b[off + i] = byteAt(at + i)
                at += n
                return n
            }
        }
    }

    fun byteAt(i: Long): Byte = if (i < head.size) head[i.toInt()] else fill

    fun sha256(): String {
        val digest = MessageDigest.getInstance("SHA-256")
        open().use { s -> val buf = ByteArray(65536); while (true) { val n = s.read(buf); if (n < 0) break; digest.update(buf, 0, n) } }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}

class FakeProbe(private val throws: Boolean = false) : AttachmentProbe {
    override fun imageSize(file: File): Pair<Int, Int>? = if (throws) throw RuntimeException("bad") else 1200 to 800
    override fun pdfPageCount(file: File): Int? = if (throws) throw RuntimeException("bad") else 12
}

val PNG_HEAD = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
val PDF_HEAD = "%PDF-1.7\n".toByteArray()

class AttachmentStoreTest {
    @get:Rule val tmp = TemporaryFolder()

    private val root by lazy { tmp.newFolder("attachments") }
    private fun store(probe: AttachmentProbe = FakeProbe()) = AttachmentStore(root, probe)
    private val conv = "mabc10-abc123"
    private val MiB = 1024L * 1024

    private fun AttachmentStore.staged(doc: PickedDocument, conversationId: String? = null): PendingFile {
        val begun = begin(doc, conversationId, 0, 0)
        assertEquals(AttachmentStore.IMPORTING, begun.state)
        return import(begun.id, doc, { false }) {}
    }

    private fun assertSchema(part: String, name: String, value: Any?) =
        HostCallSchemas.assertValid(name, part, Json.parse(Json.stringify(value)))

    @Test
    fun `a copy's sha256 is the file's, its progress only grows, and it ends ready with metadata`() {
        val s = store()
        val doc = FakeDocument("photo.png", 300_000, declaredMime = "image/png", head = PNG_HEAD)
        val begun = s.begin(doc, null, 0, 0)
        val seen = mutableListOf<Long>()
        val ready = s.import(begun.id, doc, { false }) { seen += it }
        assertEquals(seen.sorted(), seen)
        assertEquals(300_000L, seen.last())
        assertEquals(AttachmentStore.READY, ready.state)
        assertEquals(doc.sha256(), ready.sha256)
        assertEquals(AttachmentMetadata(width = 1200, height = 800), ready.metadata)
        assertSchema("data", "attachments.state", mapOf("file" to ready.toMap()))
        assertTrue(File(root, ".staging/${ready.id}/original").isFile)
        assertFalse(File(root, ".staging/${ready.id}/original").canWrite())
    }

    @Test
    fun `25 MiB passes, one byte more fails too_large whatever size was declared, leaving nothing`() {
        val s = store()
        val max = AttachmentTypes.MAX_BYTES
        assertEquals(AttachmentStore.READY, s.staged(FakeDocument("a.txt", max)).state)
        val over = FakeDocument("b.txt", max + 1, declaredSize = 10)
        val failed = s.staged(over)
        assertEquals("too_large", failed.error?.code)
        assertFalse(File(root, ".staging/${failed.id}").exists())
        // A declared size over the limit fails before any copy.
        val declared = FakeDocument("c.txt", 10, declaredSize = max + 1)
        assertEquals("too_large", s.begin(declared, null, 0, 0).error?.code)
        assertEquals(0, declared.opened)
    }

    @Test
    fun `a cancel partway deletes what was staged`() {
        val s = store()
        val doc = FakeDocument("a.txt", 2 * MiB)
        val begun = s.begin(doc, null, 0, 0)
        var reads = 0
        val result = s.import(begun.id, doc, { reads > 3 }) { reads++ }
        assertEquals("cancelled", result.error?.code)
        assertFalse(File(root, ".staging/${begun.id}").exists())
    }

    @Test
    fun `types are checked against the bytes, and an unreadable file fails`() {
        val s = store()
        assertEquals("type_mismatch", s.staged(FakeDocument("fake.png", 100, head = PDF_HEAD)).error?.code)
        assertEquals("type_mismatch", s.staged(FakeDocument("notes.txt", 100, head = byteArrayOf(0x50, 0x4B, 3, 4))).error?.code)
        assertEquals("unsupported_type", s.begin(FakeDocument("tool.exe", 10), null, 0, 0).error?.code)
        val sniffed = s.staged(FakeDocument("scan", 100, declaredMime = "application/octet-stream", head = PDF_HEAD))
        assertEquals(AttachmentStore.READY to "application/pdf", sniffed.state to sniffed.mimeType)
        assertEquals("unsupported_type", s.staged(FakeDocument("blob", 100, declaredMime = null)).error?.code)
        assertEquals("unreadable", s.staged(FakeDocument("a.txt", 10, fails = true)).error?.code)
        assertTrue(File(root, ".staging").listFiles().orEmpty().all { File(it, "original").isFile })
    }

    @Test
    fun `too many files, or more than the Conversation may hold, fail at once`() {
        val s = store()
        assertEquals("too_many", s.begin(FakeDocument("a.txt", 1), null, 0, AttachmentTypes.MAX_PENDING).error?.code)
        assertEquals("conversation_quota", s.begin(FakeDocument("a.txt", 20 * MiB), null, 90 * MiB, 1).error?.code)
    }

    @Test
    fun `commit moves the files, writes valid refs, and gives each a unique workspace path`() {
        val s = store()
        val a = s.staged(FakeDocument("data.csv", 30, head = "date,amount\n".toByteArray()))
        val b = s.staged(FakeDocument("data.csv", 20))
        val c = s.staged(FakeDocument("report.pdf", 50, head = PDF_HEAD))
        val outcome = s.commit(conv, listOf(a.id, b.id, c.id)) as CommitOutcome.Committed
        assertSchema("reply", "attachments.commit", outcome.toMap())
        assertEquals(listOf("/inputs/data.csv", "/inputs/data-2.csv", "/inputs/report.pdf"), outcome.refs.map { it.workspacePath })
        assertEquals(listOf("date", "amount"), outcome.refs[0].metadata?.columns)
        assertEquals(12, outcome.refs[2].metadata?.pageCount)
        assertFalse(File(root, ".staging/${a.id}").exists())
        val original = File(root, "$conv/${a.id}/original")
        assertTrue(original.isFile && !original.canWrite())
        assertEquals(outcome.refs.sortedBy { it.id }, s.committedRefs(conv))
        val refJson = Json.parse(File(root, "$conv/${a.id}/ref.json").readText())
        HostCallSchemas.assertValid("attachments.commit", "reply", mapOf("ok" to true, "refs" to listOf(refJson)))
        // A later commit doesn't reuse a name.
        val d = s.staged(FakeDocument("data.csv", 5))
        assertEquals("/inputs/data-3.csv", (s.commit(conv, listOf(d.id)) as CommitOutcome.Committed).refs[0].workspacePath)
        assertEquals(105L, s.usedBytes(conv))
    }

    @Test
    fun `the Conversation quota is checked at commit, with nothing moved`() {
        val s = store()
        val first = s.staged(FakeDocument("a.txt", 24 * MiB))
        val second = s.staged(FakeDocument("b.txt", 24 * MiB))
        val third = s.staged(FakeDocument("c.txt", 24 * MiB))
        val fourth = s.staged(FakeDocument("d.txt", 24 * MiB))
        assertTrue(s.commit(conv, listOf(first.id, second.id, third.id)) is CommitOutcome.Committed)
        val fifth = s.staged(FakeDocument("e.txt", 5 * MiB))
        val refused = s.commit(conv, listOf(fourth.id, fifth.id))
        assertEquals("conversation_quota", (refused as CommitOutcome.Refused).code)
        assertSchema("reply", "attachments.commit", refused.toMap())
        assertTrue(File(root, ".staging/${fourth.id}/original").isFile)
        assertTrue(File(root, ".staging/${fifth.id}/original").isFile)
    }

    @Test
    fun `committing a file still importing, or unknown, is refused`() {
        val s = store()
        val importing = s.begin(FakeDocument("a.txt", 10), null, 0, 0)
        assertEquals("not_ready", (s.commit(conv, listOf(importing.id)) as CommitOutcome.Refused).code)
        assertEquals("missing", (s.commit(conv, listOf("att-zzz-unknown")) as CommitOutcome.Refused).code)
    }

    @Test
    fun `a commit that fails partway puts what moved back in staging`() {
        val s = store()
        val a = s.staged(FakeDocument("a.txt", 10))
        val b = s.staged(FakeDocument("b.txt", 10))
        // b's target already exists as a non-empty directory: its move fails.
        File(root, "$conv/${b.id}/x").apply { parentFile.mkdirs(); writeText("x") }
        try {
            s.commit(conv, listOf(a.id, b.id))
            fail("commit should fail")
        } catch (e: Exception) {
        }
        assertTrue(File(root, ".staging/${a.id}/original").isFile)
        assertTrue(File(root, ".staging/${b.id}/original").isFile)
        assertFalse(File(root, "$conv/${a.id}").exists())
    }

    @Test
    fun `discard, delete a Conversation, prune, and recover after a crash`() {
        val s = store()
        val a = s.staged(FakeDocument("a.txt", 10))
        s.discard(listOf(a.id))
        assertFalse(File(root, ".staging/${a.id}").exists())
        s.commit(conv, listOf(s.staged(FakeDocument("b.txt", 10)).id))
        s.commit("other-1", listOf(s.staged(FakeDocument("c.txt", 10)).id))
        s.deleteConversation(conv)
        s.deleteConversation(conv)
        assertFalse(File(root, conv).exists())
        s.commit(conv, listOf(s.staged(FakeDocument("d.txt", 10)).id))
        s.staged(FakeDocument("e.txt", 10))
        assertEquals(1, s.prune(listOf(conv)))
        assertFalse(File(root, "other-1").exists())
        assertFalse(File(root, ".staging").exists())
        assertTrue(File(root, conv).exists())

        // A crash: a copy half done, a commit half written, a stray temp file.
        File(root, ".staging/att-1-a/original.part").apply { parentFile.mkdirs(); writeText("x") }
        File(root, "$conv/att-2-b/original").apply { parentFile.mkdirs(); writeText("x") }
        val committed = s.committedRefs(conv).single()
        File(root, "$conv/${committed.id}/.ref.json.1.tmp").writeText("{")
        store().recover()
        assertFalse(File(root, ".staging").exists())
        assertFalse(File(root, "$conv/att-2-b").exists())
        assertEquals(listOf("original", "ref.json"), File(root, "$conv/${committed.id}").list()!!.sorted())
    }

    @Test
    fun `ids that could leave the store are refused before any I-O`() {
        val s = store()
        val outside = tmp.newFolder("victim").apply { File(this, "keep").writeText("x") }
        for (bad in listOf("../victim", "a/b", "ABC-DEF", "", "x".repeat(41) + "-a")) {
            for (op in listOf<() -> Unit>({ s.deleteConversation(bad) }, { s.commit(bad, listOf("att-1-a")) }, { s.prune(listOf(bad)) }, { s.usedBytes(bad) })) {
                try {
                    op(); fail("accepted $bad")
                } catch (e: IllegalArgumentException) {
                }
            }
        }
        for (bad in listOf("att-../x", "../../victim", "att-1-A")) {
            try {
                s.discard(listOf(bad)); fail("accepted $bad")
            } catch (e: IllegalArgumentException) {
            }
        }
        assertTrue(File(outside, "keep").isFile)
    }

    @Test
    fun `a probe that throws leaves a ready file without metadata`() {
        val s = store(FakeProbe(throws = true))
        val ready = s.staged(FakeDocument("a.png", 100, head = PNG_HEAD))
        assertEquals(AttachmentStore.READY, ready.state)
        assertNull(ready.metadata)
    }
}
