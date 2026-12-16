package dev.morph0.shell

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.nio.file.Files

/** A Mini App's own files (#60) on a real file system: confinement, links, quota and the cached usage. */
class AppFileAreaTest {
    @get:Rule val tmp = TemporaryFolder()

    private val dataDir by lazy { tmp.newFolder("apps", "budget", "data") }

    private fun area(limits: AppStorageLimits.Values = AppStorageLimits.DEFAULT) = AppFileArea(dataDir, JvmFileAccess, limits).also { it.measure() }

    private fun refused(code: String, work: () -> Unit): StorageError {
        try {
            work()
        } catch (e: StorageError) {
            assertEquals(e.message, code, e.code)
            return e
        }
        fail("expected $code")
        error("unreachable")
    }

    /** What a fresh walk says: the cached usage must always equal it. */
    private fun AppFileArea.assertExact() {
        val fresh = AppFileArea(dataDir, JvmFileAccess, limits).also { it.measure() }
        assertEquals("usage", fresh.usage, usage)
        assertEquals("entries", fresh.entries, entries)
    }

    @Test
    fun `text and bytes round trip, append adds, a replace leaves no temp file, parents are made`() {
        val a = area()
        a.write("notes/today.txt", "héllo".toByteArray(), append = false)
        assertEquals("héllo", a.readText("notes/today.txt"))
        a.write("notes/today.txt", " there".toByteArray(), append = true)
        assertEquals("héllo there", a.readText("notes/today.txt"))
        a.write("logs/run.log", "run 1\n".toByteArray(), append = true)
        a.write("blob.bin", byteArrayOf(0, 1, 2, -1), append = false)
        assertArrayEquals(byteArrayOf(0, 1, 2, -1), a.readBytes("blob.bin", null, null))
        assertArrayEquals(byteArrayOf(1, 2), a.readBytes("blob.bin", 1, 2))
        assertArrayEquals(byteArrayOf(-1), a.readBytes("blob.bin", 3, 100))
        assertArrayEquals(byteArrayOf(), a.readBytes("blob.bin", 10, null))
        a.write("blob.bin", byteArrayOf(9), append = false)
        assertArrayEquals(byteArrayOf(9), a.readBytes("blob.bin", null, null))
        assertEquals(listOf("blob.bin"), File(dataDir, "files").list()!!.filter { !File(dataDir, "files/$it").isDirectory })
        // Invalid UTF-8 reads as U+FFFD, as TextDecoder does.
        a.write("bad.txt", byteArrayOf(0x61, 0xff.toByte()), append = false)
        assertEquals("a\uFFFD", a.readText("bad.txt"))
        a.assertExact()
    }

    @Test
    fun `list is sorted by path, recursive on request, and skips hidden names and links`() {
        val a = area()
        a.write("b.txt", "b".toByteArray(), false)
        a.write("a/z.txt", "zz".toByteArray(), false)
        a.write("a/y/x.txt", "x".toByteArray(), false)
        File(dataDir, "files/.b.txt.1.tmp").writeText("temp")
        Files.createSymbolicLink(File(dataDir, "files/link").toPath(), File(dataDir, "files/b.txt").toPath())
        assertEquals(listOf("a", "b.txt"), a.list("", false).map { it.path })
        assertEquals(listOf("a", "a/y", "a/y/x.txt", "a/z.txt", "b.txt"), a.list("", true).map { it.path })
        assertEquals(listOf("a/y", "a/z.txt"), a.list("a/", false).map { it.path })
        val z = a.list("a", false).single { it.name == "z.txt" }
        assertEquals(listOf("file", 2L), listOf(z.type, z.size))
        assertEquals("directory", a.list("a", false).single { it.name == "y" }.type)
        assertNull(a.stat("nope"))
        assertEquals("a/z.txt", a.stat("a/z.txt")!!.path)
        assertEquals("directory", a.stat("")!!.type)
        refused("not_found") { a.list("nope", false) }
        refused("not_a_directory") { a.list("b.txt", false) }
        refused("not_a_directory") { a.readText("b.txt/x") }
    }

    @Test
    fun `a new area lists nothing and makes nothing until written`() {
        val a = area()
        assertEquals(emptyList<FileInfo>(), a.list("", true))
        assertNull(a.stat("x"))
        assertFalse(File(dataDir, "files").exists())
        refused("not_found") { a.readText("x") }
    }

    @Test
    fun `mkdir makes parents, does nothing on an existing directory, and refuses a file in the way`() {
        val a = area()
        a.mkdir("photos/2026/may")
        a.mkdir("photos/2026")
        a.mkdir("")
        assertTrue(File(dataDir, "files/photos/2026/may").isDirectory)
        a.write("f", byteArrayOf(1), false)
        refused("exists") { a.mkdir("f") }
        refused("not_a_directory") { a.mkdir("f/g") }
        a.assertExact()
    }

    @Test
    fun `move renames, replaces a file, and refuses a directory in the way or a move into itself`() {
        val a = area()
        a.write("a.txt", "a".toByteArray(), false)
        a.write("b.txt", "bbb".toByteArray(), false)
        a.move("a.txt", "b.txt")
        assertEquals("a", a.readText("b.txt"))
        assertNull(a.stat("a.txt"))
        a.move("b.txt", "deep/er/c.txt")
        assertEquals("a", a.readText("deep/er/c.txt"))
        a.mkdir("dir")
        a.write("x.txt", "x".toByteArray(), false)
        refused("exists") { a.move("x.txt", "dir") }
        refused("exists") { a.move("dir", "x.txt") }
        refused("invalid_path") { a.move("deep", "deep/er/inside") }
        refused("not_found") { a.move("nope", "y") }
        refused("invalid_path") { a.move("x.txt", "x.db-journal") }
        a.move("deep", "moved")
        assertEquals("a", a.readText("moved/er/c.txt"))
        a.assertExact()
    }

    @Test
    fun `delete takes a file or an empty directory, a full one only with recursive, never the root`() {
        val a = area()
        a.write("a.txt", "a".toByteArray(), false)
        a.write("full/b.txt", "b".toByteArray(), false)
        a.mkdir("empty")
        assertTrue(a.delete("a.txt", false))
        assertFalse(a.delete("a.txt", false))
        assertTrue(a.delete("empty", false))
        refused("not_empty") { a.delete("full", false) }
        assertTrue(a.delete("full", true))
        refused("invalid_path") { a.delete("", true) }
        refused("invalid_path") { a.move("", "x") }
        assertEquals(emptyList<FileInfo>(), a.list("", true))
        a.assertExact()
    }

    @Test
    fun `a planted link is never followed - reads, writes, appends and listings into it are refused`() {
        val outside = tmp.newFile("outside.txt").apply { writeText("secret") }
        val outsideDir = tmp.newFolder("outside-dir")
        val a = area()
        a.mkdir("")
        Files.createSymbolicLink(File(dataDir, "files/link.txt").toPath(), outside.toPath())
        Files.createSymbolicLink(File(dataDir, "files/dirlink").toPath(), outsideDir.toPath())
        refused("invalid_path") { a.readText("link.txt") }
        refused("invalid_path") { a.write("link.txt", "x".toByteArray(), false) }
        refused("invalid_path") { a.write("link.txt", "x".toByteArray(), true) }
        refused("invalid_path") { a.write("dirlink/new.txt", "x".toByteArray(), false) }
        refused("invalid_path") { a.list("dirlink", false) }
        refused("invalid_path") { a.stat("dirlink/x") }
        refused("invalid_path") { a.move("link.txt", "other.txt") }
        assertEquals("secret", outside.readText())
        assertEquals(0, outsideDir.list()!!.size)
    }

    @Test
    fun `a delete of a directory holding a link unlinks the link, never its target`() {
        val outside = tmp.newFile("target.txt").apply { writeText("keep") }
        val a = area()
        a.write("d/a.txt", "a".toByteArray(), false)
        Files.createSymbolicLink(File(dataDir, "files/d/link").toPath(), outside.toPath())
        a.measure()
        assertTrue(a.delete("d", true))
        assertEquals("keep", outside.readText())
        assertFalse(File(dataDir, "files/d").exists())
    }

    @Test
    fun `a file with another hard link is refused`() {
        val a = area()
        a.write("a.txt", "a".toByteArray(), false)
        Files.createLink(File(dataDir, "files/b.txt").toPath(), File(dataDir, "files/a.txt").toPath())
        refused("invalid_path") { a.readText("a.txt") }
        refused("invalid_path") { a.write("a.txt", "x".toByteArray(), true) }
        refused("invalid_path") { a.write("b.txt", "x".toByteArray(), false) }
    }

    @Test
    fun `a write past the quota writes nothing, and usage stays exact through every change`() {
        val a = area(AppStorageLimits.Values(quota = 100))
        a.write("a.bin", ByteArray(60), false)
        val e = refused("quota") { a.write("b.bin", ByteArray(41), false) }
        assertEquals("This Mini App's files and databases would pass 100 bytes.", e.message)
        assertNull(a.stat("b.bin"))
        refused("quota") { a.write("a.bin", ByteArray(41), true) }
        assertEquals(60L, a.stat("a.bin")!!.size)
        // A replace counts the new size only.
        a.write("a.bin", ByteArray(100), false)
        assertEquals(100L, a.usage)
        a.write("a.bin", ByteArray(10), false)
        a.write("a.bin", ByteArray(5), true)
        a.move("a.bin", "d/b.bin")
        a.write("c.bin", ByteArray(20), false)
        a.move("c.bin", "d/b.bin")
        assertEquals(20L, a.usage)
        a.delete("d", true)
        assertEquals(0L, a.usage)
        a.assertExact()
        assertEquals("This Mini App's files and databases would pass 100 MiB.", area().quotaMessage())
    }

    @Test
    fun `the entry cap counts files and directories`() {
        val a = area(AppStorageLimits.Values(maxEntries = 3))
        a.write("a/b.txt", byteArrayOf(1), false)
        a.write("c.txt", byteArrayOf(1), false)
        refused("quota") { a.write("d.txt", byteArrayOf(1), false) }
        refused("quota") { a.mkdir("e") }
        a.write("c.txt", byteArrayOf(2), false)
        assertEquals(3, a.entries)
    }

    @Test
    fun `at most the per-call bytes in one read or write, offset and length read the rest`() {
        val a = area(AppStorageLimits.Values(maxCallBytes = 10))
        refused("too_large") { a.write("a.bin", ByteArray(11), false) }
        a.write("a.bin", ByteArray(10), false)
        a.write("a.bin", ByteArray(10) { 7 }, true)
        refused("too_large") { a.readBytes("a.bin", null, null) }
        refused("too_large") { a.readBytes("a.bin", 0, 11) }
        assertArrayEquals(ByteArray(10) { 7 }, a.readBytes("a.bin", 10, 10))
        assertEquals(10, a.readBytes("a.bin", 10, null).size)
    }

    @Test
    fun `when the data folder is gone every call fails closed and nothing is made again`() {
        val a = area()
        a.write("a.txt", "a".toByteArray(), false)
        dataDir.deleteRecursively()
        refused("closed") { a.readText("a.txt") }
        refused("closed") { a.write("b.txt", "b".toByteArray(), false) }
        refused("closed") { a.mkdir("") }
        refused("closed") { a.list("", false) }
        assertFalse(dataDir.exists())
    }

    @Test
    fun `a killed replace's temp file goes at cleanup and isn't counted after`() {
        val a = area()
        a.write("a.txt", "a".toByteArray(), false)
        File(dataDir, "files/.a.txt.123.tmp").writeText("half")
        a.measure()
        assertEquals(5L, a.usage)
        a.cleanTemps()
        a.measure()
        assertEquals(1L, a.usage)
        assertFalse(File(dataDir, "files/.a.txt.123.tmp").exists())
    }

    @Test
    fun `beforeChange hears each path a write, move or delete touches`() {
        val a = area()
        val heard = mutableListOf<String>()
        a.beforeChange = { heard += it }
        a.write("a.txt", "a".toByteArray(), false)
        a.move("a.txt", "b/c.txt")
        a.delete("b", true)
        a.readText("x.txt".also { a.write(it, byteArrayOf(1), false) })
        assertEquals(listOf("a.txt", "a.txt", "b/c.txt", "b", "x.txt"), heard)
    }
}
