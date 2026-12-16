package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64
import java.util.concurrent.locks.ReentrantLock

/** The Agent's app_files and app_sql (#60) through appData.*, answered inline, every request and reply schema-checked. */
class AppFileCallsTest {
    @get:Rule val temp = TemporaryFolder()

    private val store by lazy { HostFileStore(temp.root) }
    private val storage by lazy { AppStorage({ it.run() }, { it.run() }, ReentrantLock(), JdbcSqlEngine, JvmFileAccess) }
    private var busy: (File) -> Boolean = { false }

    private val router by lazy {
        HostCallRouter().also { registerAppFileCalls(it, store, storage, { dir -> busy(dir) }) }
    }
    private val view by lazy { FakeHostView().also { router.installOn(it) } }

    private fun app(draft: Boolean = true, stable: Boolean = false) {
        store.write("apps/budget/app.json", "{}")
        if (draft) store.write("apps/budget/draft/App.tsx", "")
        if (stable) store.write("apps/budget/stable/App.tsx", "")
    }

    private fun ask(name: String, data: Map<String, Any?>): Map<*, *> {
        HostCallSchemas.assertValid(name, "request", data)
        val reply = view.call(name, data)
        assertNull(reply.rejected)
        HostCallSchemas.assertValid(name, "reply", reply.resolved)
        return reply.resolved as Map<*, *>
    }

    private fun value(name: String, data: Map<String, Any?>): Any? = ask(name, data).also { assertEquals(it.toString(), true, it["ok"]) }["value"]

    private fun error(name: String, data: Map<String, Any?>): Map<*, *> = ask(name, data).also { assertEquals(it.toString(), false, it["ok"]) }["error"] as Map<*, *>

    private fun req(version: String = "draft", vararg more: Pair<String, Any?>) = mapOf("app" to "budget", "version" to version) + more

    private fun write(version: String, path: String, content: String, append: Boolean = false, encoding: String = "utf8") =
        value("appData.write", req(version, "path" to path, "content" to content, "encoding" to encoding, "append" to append))

    @Test
    fun `refusals - a bad app id rejects, an unknown app or a missing Draft is not_found`() {
        val bad = view.call("appData.list", mapOf("app" to "../x", "version" to "draft"))
        assertEquals("appData.list failed", bad.rejected)
        assertEquals("No Mini App with id budget.", error("appData.list", req())["message"])
        app(draft = false, stable = true)
        assertEquals(listOf("not_found", "This Mini App has no Draft."), error("appData.list", req()).let { listOf(it["code"], it["message"]) })
    }

    @Test
    fun `writes, deletes and SQL are busy while the version runs, lists and reads still answer`() {
        app()
        write("draft", "a.txt", "a")
        val draftDir = store.resolve("apps/budget/draft-data")
        busy = { it == draftDir }
        val refused = error("appData.write", req("draft", "path" to "b.txt", "content" to "b", "encoding" to "utf8", "append" to false))
        assertEquals(listOf("busy", "This version is running. Close it or wait for its preview run to end, then try again."), listOf(refused["code"], refused["message"]))
        assertEquals("busy", error("appData.delete", req("draft", "path" to "a.txt", "recursive" to false))["code"])
        assertEquals("busy", error("appData.sql", req("draft", "db" to "n", "sql" to "CREATE TABLE t (x)"))["code"])
        assertEquals("a", (value("appData.read", req("draft", "path" to "a.txt", "encoding" to "utf8")) as Map<*, *>)["data"])
        assertEquals(1, ((value("appData.list", req("draft")) as Map<*, *>)["entries"] as List<*>).size)
        // Stable isn't running: it takes writes.
        write("stable", "seed.txt", "hello")
        assertFalse(File(draftDir, "files/b.txt").exists())
    }

    @Test
    fun `stable data of an app with only a Draft is seed data - its folder is made`() {
        app()
        write("stable", "seed.txt", "hello")
        assertEquals("hello", store.resolve("apps/budget/data/files/seed.txt").readText())
        assertFalse(store.resolve("apps/budget/draft-data/files/seed.txt").exists())
    }

    @Test
    fun `list is every level, sorted, and read pages text or base64`() {
        app()
        write("draft", "notes/today.txt", "hello")
        write("draft", "notes/today.txt", " there", append = true)
        write("draft", "blob.bin", Base64.getEncoder().encodeToString(byteArrayOf(0, 1, -1)), encoding = "base64")
        val listed = value("appData.list", req()) as Map<*, *>
        assertEquals(listOf("blob.bin", "notes", "notes/today.txt"), (listed["entries"] as List<*>).map { (it as Map<*, *>)["path"] })
        assertEquals(false, listed["truncated"])
        val read = value("appData.read", req("draft", "path" to "notes/today.txt", "encoding" to "utf8", "offset" to 6)) as Map<*, *>
        assertEquals(mapOf("data" to "there", "encoding" to "utf8", "size" to 11L, "offset" to 6L, "bytesRead" to 5), read)
        val bytes = value("appData.read", req("draft", "path" to "blob.bin", "encoding" to "base64")) as Map<*, *>
        assertArrayEquals(byteArrayOf(0, 1, -1), Base64.getDecoder().decode(bytes["data"] as String))
        assertEquals("not_found", error("appData.read", req("draft", "path" to "nope.txt", "encoding" to "utf8"))["code"])
        assertEquals("not_a_file", error("appData.read", req("draft", "path" to "notes", "encoding" to "utf8"))["code"])
        assertEquals("invalid_path", error("appData.read", req("draft", "path" to "../data/x", "encoding" to "utf8"))["code"])
        val notText = error("appData.read", req("draft", "path" to "blob.bin", "encoding" to "utf8"))
        assertTrue(notText["message"].toString(), notText["message"].toString().contains("read it with encoding base64"))
        assertEquals(true, value("appData.delete", req("draft", "path" to "notes", "recursive" to true)))
        assertEquals(false, value("appData.delete", req("draft", "path" to "notes", "recursive" to false)))
    }

    @Test
    fun `a long text read stops at a whole character, the rest from its offset`() {
        app()
        val text = "a".repeat(AppStorageLimits.MAX_AGENT_READ_BYTES - 1) + "é" + "tail"
        write("draft", "long.txt", text)
        val first = value("appData.read", req("draft", "path" to "long.txt", "encoding" to "utf8")) as Map<*, *>
        assertEquals(AppStorageLimits.MAX_AGENT_READ_BYTES - 1, first["bytesRead"])
        val rest = value("appData.read", req("draft", "path" to "long.txt", "encoding" to "utf8", "offset" to first["bytesRead"])) as Map<*, *>
        assertEquals(text, first["data"] as String + rest["data"])
        assertEquals(byteArrayOf(0x61, 0xC3.toByte()).copyOf(1).toList(), utf8Whole(byteArrayOf(0x61, 0xC3.toByte())).toList())
        assertEquals(listOf<Byte>(0x61, 0xC3.toByte(), 0xA9.toByte()), utf8Whole(byteArrayOf(0x61, 0xC3.toByte(), 0xA9.toByte())).toList())
    }

    @Test
    fun `list stops at 500 entries`() {
        app()
        for (i in 0 until 501) write("draft", "f$i.txt", "x")
        val listed = value("appData.list", req()) as Map<*, *>
        assertEquals(500, (listed["entries"] as List<*>).size)
        assertEquals(true, listed["truncated"])
    }

    @Test
    fun `SQL runs a script in one transaction, one statement with params, and answers the last statement`() {
        app()
        val created = value("appData.sql", req("draft", "db" to "notes", "sql" to "CREATE TABLE n (id INTEGER PRIMARY KEY, body TEXT, data BLOB); INSERT INTO n (body, data) VALUES ('a', x'0102')")) as Map<*, *>
        assertEquals(listOf(emptyList<Any>(), 1L, 1L), listOf(created["columns"], created["changes"], created["lastInsertRowid"]))
        value("appData.sql", req("draft", "db" to "notes.db", "sql" to "INSERT INTO n (body) VALUES (?)", "params" to listOf("b")))
        val rows = value("appData.sql", req("draft", "db" to "notes", "sql" to "SELECT id, body, data FROM n ORDER BY id")) as Map<*, *>
        assertEquals(listOf("id", "body", "data"), rows["columns"])
        assertEquals(listOf(listOf(1L, "a", mapOf("\$bytes" to 2)), listOf(2L, "b", null)), rows["rows"])
        val failed = error("appData.sql", req("draft", "db" to "notes", "sql" to "INSERT INTO n (body) VALUES ('c'); INSERT INTO nope VALUES (1)"))
        assertEquals("sqlite", failed["code"])
        assertEquals(listOf(listOf(2L)), (value("appData.sql", req("draft", "db" to "notes", "sql" to "SELECT count(*) FROM n")) as Map<*, *>)["rows"])
        assertEquals("unsupported", error("appData.sql", req("draft", "db" to "notes", "sql" to "SELECT ?; SELECT 2", "params" to listOf(1)))["code"])
        assertEquals("unsupported", error("appData.sql", req("draft", "db" to "notes", "sql" to "ATTACH 'x' AS x"))["code"])
    }

    @Test
    fun `SQL results stop at 100 rows, marked truncated`() {
        app()
        value("appData.sql", req("draft", "db" to "r", "sql" to "CREATE TABLE t (x); WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 150) INSERT INTO t SELECT x FROM c"))
        val rows = value("appData.sql", req("draft", "db" to "r", "sql" to "SELECT x FROM t")) as Map<*, *>
        assertEquals(100, (rows["rows"] as List<*>).size)
        assertEquals(true, rows["truncated"])
        assertEquals(false, (value("appData.sql", req("draft", "db" to "r", "sql" to "SELECT x FROM t LIMIT 100")) as Map<*, *>)["truncated"])
    }

    @Test
    fun `a runaway query is stopped after the time limit and keeps nothing`() {
        app()
        val quick = FakeHostView().also { HostCallRouter().also { r -> registerAppFileCalls(r, store, storage, { false }, sqlTimeoutMs = 1000) }.installOn(it) }
        value("appData.sql", req("draft", "db" to "n", "sql" to "CREATE TABLE t (x)"))
        val started = System.nanoTime()
        val reply = quick.call("appData.sql", req("draft", "db" to "n", "sql" to "INSERT INTO t VALUES (1); WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c"))
        assertTrue((System.nanoTime() - started) / 1_000_000 < 10_000)
        val stopped = (reply.resolved as Map<*, *>)["error"] as Map<*, *>
        assertEquals("sqlite", stopped["code"])
        assertTrue(stopped["message"].toString(), stopped["message"].toString().startsWith("The SQL ran over 1 s and was stopped"))
        assertEquals(listOf(listOf(0L)), (value("appData.sql", req("draft", "db" to "n", "sql" to "SELECT count(*) FROM t")) as Map<*, *>)["rows"])
    }

    @Test
    fun `a missing database is made only by a CREATE, so a typo leaves no file`() {
        app()
        val missing = error("appData.sql", req("draft", "db" to "notes", "sql" to "SELECT * FROM n"))
        assertEquals(listOf("not_found", "No database notes.db in the Draft data: list the files with app_files, or CREATE a table to make one."), listOf(missing["code"], missing["message"]))
        assertFalse(store.resolve("apps/budget/draft-data/files/notes.db").exists())
        val stable = error("appData.sql", req("stable", "db" to "notes", "sql" to "SELECT 1"))
        assertTrue(stable["message"].toString().contains("in the persistent data"))
    }

    @Test
    fun `the Agent's area closes its databases after each call unless a view holds it`() {
        app()
        value("appData.sql", req("draft", "db" to "n", "sql" to "CREATE TABLE t (x)"))
        assertEquals(emptySet<String>(), storage.areas.inUse())
        val dir = store.resolve("apps/budget/draft-data")
        val shown = storage.view(dir)
        val reply = FakeReply()
        shown.handle("morph0.sqlite.open", mapOf("db" to "n"), reply)
        value("appData.list", req())
        assertEquals(setOf("n.db"), storage.areas.get(dir).open)
        shown.close()
        assertEquals(emptySet<String>(), storage.areas.inUse())
    }
}
