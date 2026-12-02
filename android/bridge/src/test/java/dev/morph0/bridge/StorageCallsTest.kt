package dev.morph0.bridge

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

/**
 * A Mini App's localStorage on disk, through the `morph0.storage.*` calls as its view makes them. Every
 * request and reply is checked against packages/contracts/schemas/host-calls.json, the schemas the TS
 * side (packages/bridge) is tested against. A new [StorageCalls] over the same folder is a restart.
 */
class StorageCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    private val root by lazy { tmp.newFolder("store") }
    private fun dir(path: String) = File(root, path)

    /** `host.call(name, data)` from a view whose data is [dir]: the reply's value, schema-checked both ways. */
    private fun StorageCalls.call(name: String, data: Any? = null): Any? {
        HostCallSchemas.assertValid(name, "request", data)
        val reply = when (name) {
            "morph0.storage.load" -> load(data)
            "morph0.storage.set" -> set(data)
            "morph0.storage.remove" -> remove(data)
            "morph0.storage.clear" -> clear(data)
            else -> error(name)
        }
        HostCallSchemas.assertValid(name, "reply", reply)
        val map = reply as Map<*, *>
        assertEquals(true, map["ok"])
        return map["value"]
    }

    private fun StorageCalls.load() = call("morph0.storage.load")
    private fun StorageCalls.set(key: String, value: String) = call("morph0.storage.set", mapOf("key" to key, "value" to value))
    private fun StorageCalls.removeKey(key: String) = call("morph0.storage.remove", mapOf("key" to key))
    private fun StorageCalls.clear() = call("morph0.storage.clear")

    /** A view over [path], which the runtime creates when it opens the view. */
    private fun open(path: String = "apps/budget/data", quota: Long = LocalStorageFiles.QUOTA_BYTES): StorageCalls {
        dir(path).mkdirs()
        return StorageCalls(LocalStorageFiles(dir(path), quota))
    }

    @Test
    fun `a new folder loads empty`() {
        assertEquals(emptyMap<String, String>(), open().load())
    }

    @Test
    fun `what a view writes is there after a restart`() {
        val first = open()
        first.load()
        first.set("entries", """[{"amount":12,"note":"café ☕"}]""")
        first.set("theme", "dark")
        first.set("theme", "light")
        first.set("gone", "soon")
        first.removeKey("gone")
        first.removeKey("never")

        assertEquals(mapOf("entries" to """[{"amount":12,"note":"café ☕"}]""", "theme" to "light"), open().load())
    }

    @Test
    fun `clear removes every key and nothing else in the folder`() {
        val calls = open()
        calls.set("a", "1")
        calls.set("b", "2")
        // NSH's own storage file for this view lives in the same folder: not localStorage's to touch.
        dir("apps/budget/data/storage.json").writeText("{}")
        calls.clear()
        assertEquals(emptyMap<String, String>(), open().load())
        assertTrue(dir("apps/budget/data/storage.json").isFile)
    }

    @Test
    fun `one file per key, named as the app-store reads them`() {
        val calls = open()
        calls.set("entries", "[1]")
        calls.set("ключ/../x", "v")
        calls.set("", "empty key")
        val names = dir("apps/budget/data").list()!!.sorted()
        // packages/app-store dataKeyFile: `k` + base64url(UTF-8 key), unpadded.
        assertEquals(listOf("k", "k0LrQu9GO0YcvLi4veA", "kZW50cmllcw"), names)
        assertEquals("[1]", dir("apps/budget/data/kZW50cmllcw").readText())
        assertEquals(mapOf("entries" to "[1]", "ключ/../x" to "v", "" to "empty key"), open().load())
    }

    @Test
    fun `files that aren't keys are ignored when loading`() {
        dir("apps/budget/data").mkdirs()
        dir("apps/budget/data/storage.json").writeText("{}")
        dir("apps/budget/data/.kYQ.123.tmp").writeText("half written")
        dir("apps/budget/data/k!!").writeText("bad name")
        dir("apps/budget/data/kYQ").writeText("1")
        assertEquals(mapOf("a" to "1"), open().load())
    }

    @Test
    fun `two Mini Apps writing the same key each see only their own value`() {
        val budget = open("apps/budget/data")
        val steps = open("apps/steps/data")
        budget.set("count", "1")
        steps.set("count", "3")
        budget.set("only-budget", "yes")
        assertEquals(mapOf("count" to "1", "only-budget" to "yes"), open("apps/budget/data").load())
        assertEquals(mapOf("count" to "3"), open("apps/steps/data").load())
        open("apps/steps/data").clear()
        assertEquals(mapOf("count" to "1", "only-budget" to "yes"), open("apps/budget/data").load())
    }

    @Test
    fun `a Draft's view writes its Draft data, never the real data`() {
        open("apps/budget/data").set("entries", "[1]")
        val draft = open("apps/budget/draft-data")
        draft.set("entries", "[1,2]")
        assertEquals(mapOf("entries" to "[1]"), open("apps/budget/data").load())
        assertEquals(mapOf("entries" to "[1,2]"), open("apps/budget/draft-data").load())
    }

    @Test
    fun `a write past the quota is refused and leaves the file as it was`() {
        val calls = open(quota = 100)
        calls.load()
        calls.set("k", "x".repeat(90)) // 91 bytes
        assertThrows(LocalStorageFiles.Refused::class.java) { calls.set("k2", "x".repeat(8)) } // 101
        assertThrows(LocalStorageFiles.Refused::class.java) { calls.set("k", "x".repeat(100)) }
        assertEquals(mapOf("k" to "x".repeat(90)), open(quota = 100).load())
        calls.set("k2", "x".repeat(7)) // exactly 100
        calls.removeKey("k")
        calls.set("k3", "x".repeat(80))
        assertEquals(setOf("k2", "k3"), (open(quota = 100).load() as Map<*, *>).keys)
    }

    @Test
    fun `the quota counts UTF-8 bytes of keys and values, including data from earlier runs`() {
        open(quota = 20).set("é", "€€€€€€") // 2 + 18 = 20 bytes
        val restarted = open(quota = 20)
        // Not loaded first: a Mini App calling host.call itself can't skip the quota.
        assertThrows(LocalStorageFiles.Refused::class.java) { restarted.set("a", "") }
        restarted.set("é", "€")
        restarted.set("a", "😀😀😀") // (2 + 3) + (1 + 12) = 18
    }

    @Test
    fun `the real quota is 5 MB`() {
        val calls = open()
        val mb = "x".repeat(1024 * 1024)
        for (i in 0 until 4) calls.set("chunk$i", mb)
        assertThrows(LocalStorageFiles.Refused::class.java) { calls.set("chunk4", mb) }
        calls.set("chunk4", mb.substring(100))
        assertEquals(5, (open().load() as Map<*, *>).size)
    }

    @Test
    fun `two views on one folder share one quota`() {
        val a = open(quota = 100)
        val b = open(quota = 100)
        a.load()
        b.load()
        a.set("a", "x".repeat(60)) // 61
        assertThrows(LocalStorageFiles.Refused::class.java) { b.set("b", "x".repeat(60)) } // 122
        b.set("b", "x".repeat(38)) // 100
    }

    @Test
    fun `a write after the folder is gone (Keep, Discard, delete) is refused and recreates nothing`() {
        val draft = open("apps/budget/draft-data")
        draft.set("a", "1")
        dir("apps/budget/draft-data").deleteRecursively()
        assertThrows(IOException::class.java) { draft.set("b", "2") }
        draft.removeKey("a")
        draft.clear()
        assertFalse(dir("apps/budget/draft-data").exists())
        assertEquals(emptyMap<String, String>(), StorageCalls(LocalStorageFiles(dir("apps/budget/draft-data"))).load())
    }

    @Test
    fun `a key too long for a file name is refused`() {
        val calls = open()
        calls.set("k".repeat(190), "ok")
        assertThrows(LocalStorageFiles.Refused::class.java) { calls.set("k".repeat(191), "no") }
        assertEquals(1, (open().load() as Map<*, *>).size)
    }

    @Test
    fun `nothing is written outside the view's folder`() {
        val calls = open("apps/budget/data")
        calls.set("../../steps/data/kYQ", "escape?")
        calls.set("/etc/passwd", "escape?")
        assertFalse(dir("apps/steps").exists())
        assertEquals(listOf("budget"), dir("apps").list()!!.toList())
        assertEquals(2, dir("apps/budget/data").list()!!.size)
    }

    @Test
    fun `requests out of shape are refused`() {
        val calls = open()
        assertThrows(IllegalArgumentException::class.java) { calls.set(mapOf("key" to "a")) }
        assertThrows(IllegalArgumentException::class.java) { calls.set(null) }
        assertThrows(IllegalArgumentException::class.java) { calls.remove(mapOf("key" to 3)) }
    }
}
