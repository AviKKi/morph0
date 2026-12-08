package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import dev.morph0.contracts.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardCopyOption

/** Artifact snapshots: hard-linked or copied, immutable, metadata after bytes, orphans recovered, ids checked first. */
class ArtifactStoreTest {
    @get:Rule val tmp = TemporaryFolder()

    private val workspaces by lazy { tmp.newFolder("workspaces") }
    private val conv = "mabc10-abc123"
    private var now = 1_764_633_600_000L
    private val store by lazy { ArtifactStore(workspaces, clock = { now++ }) }
    private val outputs by lazy { File(workspaces, "$conv/outputs").apply { mkdirs() } }

    private fun publish(name: String, text: String): File = File(outputs, name).apply { writeText(text) }

    private fun inode(file: File) = Files.getAttribute(file.toPath(), "unix:ino", LinkOption.NOFOLLOW_LINKS)

    @Test
    fun `record hard-links the published file and writes valid metadata`() {
        val out = publish("report.csv", "a,b\n1,2\n")
        val ref = store.record(conv, "py-a-1", "/outputs/report.csv", out, ExecutionWorkspace.sha256(out))
        HostCallSchemas.assertValid("artifacts.list", "reply", Json.parse(Json.stringify(mapOf("artifacts" to listOf(ref.toMap())))))
        assertTrue(ArtifactStore.isId(ref.id))
        assertEquals("report.csv", ref.name)
        assertEquals("text/csv", ref.mimeType)
        assertEquals(8L, ref.sizeBytes)
        val blob = store.fileOf(conv, ref.id)!!
        assertEquals(inode(out), inode(blob))
        assertEquals(listOf(ref), store.list(conv))
        assertEquals(ref, store.refOf(conv, ref.id))
    }

    @Test
    fun `record copies when linking fails, and the copy is the same bytes`() {
        val copying = ArtifactStore(workspaces, link = { _, _ -> throw UnsupportedOperationException("no links") })
        val out = publish("notes.md", "# Hi")
        val ref = copying.record(conv, "py-a-1", "/outputs/notes.md", out, ExecutionWorkspace.sha256(out))
        val blob = copying.fileOf(conv, ref.id)!!
        assertNotEquals(inode(out), inode(blob))
        assertEquals("# Hi", blob.readText())
        assertEquals(emptyList<String>(), File(workspaces, "$conv/artifacts").list()!!.filter { it.endsWith(".part") })
    }

    @Test
    fun `replacing the kept output by rename, as publishing does, leaves the snapshot's bytes, and so does deleting it`() {
        val out = publish("report.csv", "v1")
        val first = store.record(conv, "py-a-1", "/outputs/report.csv", out, ExecutionWorkspace.sha256(out))
        val part = File(outputs, ".report.csv.1.part").apply { writeText("v2") }
        Files.move(part.toPath(), out.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        assertEquals("v1", store.fileOf(conv, first.id)!!.readText())
        out.delete()
        assertEquals("v1", store.fileOf(conv, first.id)!!.readText())
    }

    @Test
    fun `metadata is written after the bytes - recover removes orphans and half-written files`() {
        val out = publish("a.txt", "x")
        val ref = store.record(conv, "py-a-1", "/outputs/a.txt", out, ExecutionWorkspace.sha256(out))
        val dir = File(workspaces, "$conv/artifacts")
        File(dir, "art-zz1-orphan").writeText("bytes without metadata")
        File(dir, "art-zz2-nobyte.json").writeText("{}")
        File(dir, ".art-zz3-x.123.part").writeText("half")
        File(dir, "junk").writeText("?")
        assertEquals(listOf(ref.id), store.list(conv).map { it.id })
        store.recover()
        assertEquals(setOf(ref.id, "${ref.id}.json"), dir.list()!!.toSet())
    }

    @Test
    fun `bad and traversal ids are refused before any path is built`() {
        for (id in listOf("../x", "art-../x", "att-a-b", "art-A-b", "art-a-b/c", "art-" + "a".repeat(40) + "-b")) {
            assertThrows(id, IllegalArgumentException::class.java) { store.fileOf(conv, id) }
            assertThrows(id, IllegalArgumentException::class.java) { store.refOf(conv, id) }
        }
        assertThrows(IllegalArgumentException::class.java) { store.list("../x") }
        assertThrows(IllegalArgumentException::class.java) { store.pruneUnreferenced(conv, listOf("../x")) }
    }

    @Test
    fun `a link planted at an artifact's name is refused`() {
        val secret = tmp.newFile("secret").apply { writeText("secret") }
        val dir = File(workspaces, "$conv/artifacts").apply { mkdirs() }
        Files.createSymbolicLink(File(dir, "art-a1-link").toPath(), secret.toPath())
        File(dir, "art-a1-link.json").writeText(
            ArtifactRefData("art-a1-link", conv, "s.txt", "/outputs/s.txt", "text/plain", 6, "a".repeat(64), "py-a-1", 1).toJson().toString(),
        )
        assertNull(store.fileOf(conv, "art-a1-link"))
        assertNull(store.refOf(conv, "art-a1-link"))
        assertEquals(emptyList<ArtifactRefData>(), store.list(conv))
    }

    @Test
    fun `extraBytes counts only snapshots whose bytes are no longer a current output's`() {
        val out = publish("report.csv", "12345")
        val first = store.record(conv, "py-a-1", "/outputs/report.csv", out, ExecutionWorkspace.sha256(out))
        assertEquals(0L, store.extraBytes(conv, listOf(first.sha256)))
        out.writeText("1234567")
        val second = store.record(conv, "py-a-2", "/outputs/report.csv", out, ExecutionWorkspace.sha256(out))
        assertEquals(5L, store.extraBytes(conv, listOf(second.sha256)))
        assertEquals(12L, store.extraBytes(conv, emptyList()))
    }

    @Test
    fun `current - the newest snapshot while its output is unchanged, not once it is replaced or deleted`() {
        val out = publish("report.csv", "v1")
        val first = store.record(conv, "py-a-1", "/outputs/report.csv", out, ExecutionWorkspace.sha256(out))
        assertTrue(store.isCurrent(first))
        val part = File(outputs, ".p.part").apply { writeText("v2") }
        Files.move(part.toPath(), out.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        val second = store.record(conv, "py-a-2", "/outputs/report.csv", out, ExecutionWorkspace.sha256(out))
        assertFalse(store.isCurrent(first))
        assertTrue(store.isCurrent(second))
        out.delete()
        assertFalse(store.isCurrent(second))
        // A copied snapshot is current by its bytes.
        val copied = ArtifactStore(workspaces, link = { _, _ -> throw UnsupportedOperationException() })
        val again = publish("notes.md", "n")
        assertTrue(copied.isCurrent(copied.record(conv, "py-a-3", "/outputs/notes.md", again, ExecutionWorkspace.sha256(again))))
    }

    @Test
    fun `pruneUnreferenced removes the snapshots not kept`() {
        val a = store.record(conv, "py-a-1", "/outputs/a.txt", publish("a.txt", "a"), "a".repeat(64))
        val b = store.record(conv, "py-a-1", "/outputs/b.txt", publish("b.txt", "b"), "b".repeat(64))
        assertEquals(1, store.pruneUnreferenced(conv, listOf(a.id)))
        assertEquals(listOf(a.id), store.list(conv).map { it.id })
        assertNull(store.fileOf(conv, b.id))
        // The published output is untouched.
        assertEquals("b", File(outputs, "b.txt").readText())
    }

    @Test
    fun `deleting or pruning a Conversation removes its artifacts, and another Conversation's stay`() {
        val attachments = AttachmentStore(tmp.newFolder("attachments"), FakeProbe())
        val broker = ExecutionWorkspace(tmp.newFolder("store"), attachments, workspaces, tmp.newFolder("scratch"), store)
        val a = store.record(conv, "py-a-1", "/outputs/a.txt", publish("a.txt", "a"), "a".repeat(64))
        val other = "mabc10-other1"
        File(workspaces, "$other/outputs").mkdirs()
        val b = store.record(other, "py-a-1", "/outputs/b.txt", File(workspaces, "$other/outputs/b.txt").apply { writeText("b") }, "b".repeat(64))
        broker.deleteConversation(conv)
        assertFalse(File(workspaces, conv).exists())
        assertNull(store.refOf(conv, a.id))
        assertEquals(listOf(b.id), store.list(other).map { it.id })
        File(workspaces, "not a conversation").mkdirs()
        assertEquals(1, broker.prune(emptyList()))
        assertFalse(File(workspaces, other).exists())
        assertTrue(File(workspaces, "not a conversation").exists())
    }
}

class ArtifactUrisTest {
    private val conv = "mabc10-abc123"
    private val art = "art-mabc12-x7k2p9"

    @Test
    fun `parse takes exactly a conversation, an artifact and a name`() {
        assertEquals(conv to art, ArtifactUris.parse("/$conv/$art/report.csv"))
        assertEquals(conv to art, ArtifactUris.parse("/$conv/$art/anything-at-all"))
        val ref = ArtifactRefData(art, conv, "report.csv", "/outputs/report.csv", "text/csv", 1, "a".repeat(64), "py-a-1", 1)
        assertEquals("content://dev.morph0.artifacts/$conv/$art/report.csv", ArtifactUris.of("dev.morph0.artifacts", ref))
    }

    @Test
    fun `parse rejects extra or missing segments, encoded traversal and bad ids`() {
        for (path in listOf(
            null, "", "/", "/$conv/$art", "/$conv/$art/a/b", "$conv/$art/a", "/$conv/$art/", "/$conv/../$art/a", "/$conv/$art/..",
            "/$conv/%2e%2e/a", "/$conv/$art%2F..%2Fx/a", "/../$art/a", "/$conv/att-mabc12-x7k2p9/a", "/MABC/$art/a", "/$conv/$art\\x/a",
        )) assertNull(path, ArtifactUris.parse(path))
    }
}
