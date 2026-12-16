package dev.morph0.shell

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** HostFileStore's copies, moves and removes of `apps/` against Mini Apps' own files and databases (#60). */
class HostFileStoreTest {
    @get:Rule val temp = TemporaryFolder()

    @Test
    fun `a Draft data copy waits while a storage operation holds the app-data lock`() {
        val store = HostFileStore(temp.root)
        store.write("apps/a/data/files/x/y.txt", "y")
        val held = CountDownLatch(1)
        val release = CountDownLatch(1)
        val holder = thread {
            store.appDataLock.lock()
            held.countDown()
            release.await(5, TimeUnit.SECONDS)
            store.appDataLock.unlock()
        }
        held.await()
        val copied = CountDownLatch(1)
        val copier = thread {
            store.copy("apps/a/data", "apps/a/draft-data")
            copied.countDown()
        }
        assertFalse(copied.await(200, TimeUnit.MILLISECONDS))
        assertFalse(store.exists("apps/a/draft-data"))
        release.countDown()
        assertTrue(copied.await(5, TimeUnit.SECONDS))
        holder.join()
        copier.join()
        // Paths outside apps/ never wait on it.
        store.write("conversations/x.json", "c")
        store.appDataLock.lock()
        try {
            val other = thread { store.copy("conversations/x.json", "conversations/y.json") }
            other.join(2000)
            assertFalse(other.isAlive)
        } finally {
            store.appDataLock.unlock()
        }
    }

    @Test
    fun `files and databases under data are copied byte for byte, and a remove deletes them`() {
        val store = HostFileStore(temp.root)
        val db = byteArrayOf(0x53, 0x51, 0x4c, 0, -1, 7)
        store.resolve("apps/a/data/files").mkdirs()
        store.resolve("apps/a/data/files/notes.db").writeBytes(db)
        store.write("apps/a/data/files/x/y.txt", "y")
        store.write("apps/a/data/kZW50cmllcw", "[]")
        store.copy("apps/a/data", "apps/a/draft-data")
        assertArrayEquals(db, store.resolve("apps/a/draft-data/files/notes.db").readBytes())
        assertEquals("y", store.read("apps/a/draft-data/files/x/y.txt"))
        assertEquals("[]", store.read("apps/a/draft-data/kZW50cmllcw"))
        store.remove("apps/a/draft-data")
        assertFalse(store.resolve("apps/a/draft-data").exists())
        assertTrue(store.resolve("apps/a/data/files/notes.db").isFile)
    }
}
