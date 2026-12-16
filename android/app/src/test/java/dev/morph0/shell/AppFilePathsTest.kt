package dev.morph0.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** A Mini App's logical paths (#60): relative, inside its files, every refusal with its reason. */
class AppFilePathsTest {
    private fun refused(path: String, allowRoot: Boolean = false, writeTarget: Boolean = false): StorageError {
        try {
            AppFilePaths.parse(path, allowRoot, writeTarget)
        } catch (e: StorageError) {
            return e
        }
        fail("expected ${AppFilePaths.quote(path)} to be refused")
        error("unreachable")
    }

    @Test
    fun `relative paths inside the files are accepted, one trailing slash dropped`() {
        val name255 = "n".repeat(251) + ".txt"
        for ((path, parsed) in listOf(
            "a" to "a", "a/b.txt" to "a/b.txt", "photos/" to "photos", "notes/día-1 ✓.txt" to "notes/día-1 ✓.txt",
            name255 to name255, "budget.db" to "budget.db", "a/x.db-journal" to "a/x.db-journal",
        )) assertEquals(path, parsed, AppFilePaths.parse(path, allowRoot = false))
        assertEquals("", AppFilePaths.parse("", allowRoot = true))
        assertEquals(32, AppFilePaths.parse(List(32) { "d" }.joinToString("/"), allowRoot = false).split('/').size)
    }

    @Test
    fun `escapes, hidden names, control characters and oversize paths are refused with the reason`() {
        val cases = listOf(
            "/a" to "absolute paths aren't allowed",
            "../a" to "\"..\" isn't allowed",
            "a/../b" to "\"..\" isn't allowed",
            "./a" to "\".\" isn't allowed",
            "a//b" to "empty names (//) aren't allowed",
            ".hidden" to "names starting with . are reserved",
            "a/.tmp" to "names starting with . are reserved",
            "a\\b" to "backslashes aren't allowed",
            "a\u0000b" to "control characters aren't allowed",
            "a\nb" to "control characters aren't allowed",
            "n".repeat(256) to "a name is over 255 bytes",
            List(5) { "n".repeat(250) }.joinToString("/") to "it's over 1024 bytes",
            List(33) { "d" }.joinToString("/") to "it's over 32 levels deep",
            "" to "it names the root",
        )
        for ((path, why) in cases) {
            val e = refused(path)
            assertEquals(path, "invalid_path", e.code)
            assertEquals(path, path, e.path)
            assertTrue("$path: ${e.message}", e.message!!.contains(why))
            assertTrue(e.message!!.endsWith("paths are relative to this Mini App's files."))
        }
        assertEquals("Invalid path \"../x\": \"..\" isn't allowed; paths are relative to this Mini App's files.", refused("../x").message)
        // Control characters never reach a message as they are.
        assertTrue(refused("a\nb").message!!.startsWith("Invalid path \"a?b\""))
    }

    @Test
    fun `SQLite's side files can't be written, moved to or created`() {
        for (path in listOf("x.db-journal", "a/x.db-wal", "x-shm")) assertTrue(refused(path, writeTarget = true).message!!.contains("-journal, -wal or -shm"))
    }

    @Test
    fun `a database name gets db added unless it has it`() {
        assertEquals("budget.db", AppFilePaths.dbPath("budget"))
        assertEquals("x.db", AppFilePaths.dbPath("x.db"))
        assertEquals("dbs/2024.db", AppFilePaths.dbPath("dbs/2024"))
        for (bad in listOf("../other-app/data/files/x", "/x", "", "x-journal")) assertEquals(bad, "invalid_path", runCatching { AppFilePaths.dbPath(bad) }.exceptionOrNull().let { (it as StorageError).code })
        val long = "n".repeat(253)
        val e = runCatching { AppFilePaths.dbPath(long) }.exceptionOrNull() as StorageError
        assertEquals(long, e.path)
        assertTrue(e.message!!, e.message!!.startsWith("Invalid path \"$long\""))
    }
}
