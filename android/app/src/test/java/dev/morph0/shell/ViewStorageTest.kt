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
import java.util.concurrent.Executor
import java.util.concurrent.locks.ReentrantLock

/**
 * A Mini App view's `files` and `sqlite` calls (#60) over sqlite-jdbc, answered inline (the storage thread), every
 * request and reply checked against the host.call schemas, as the Mini App's `host.call` would make them.
 */
class ViewStorageTest {
    @get:Rule val tmp = TemporaryFolder()

    private val apps by lazy { tmp.newFolder("store", "apps") }
    private val ioRan = mutableListOf<String>()
    private val direct = Executor { it.run() }
    private val io = Executor { ioRan += "io"; it.run() }

    private fun storage(limits: AppStorageLimits.Values = AppStorageLimits.DEFAULT) = AppStorage(direct, io, ReentrantLock(), JdbcSqlEngine, JvmFileAccess, limits)

    private fun dataDir(name: String = "budget/data") = File(apps, name).apply { mkdirs() }

    private fun ViewStorage.ask(name: String, data: Any?): Map<*, *> {
        HostCallSchemas.assertValid(name, "request", data)
        val reply = FakeReply()
        handle(name, data, reply)
        assertNull("$name rejected", reply.rejected)
        HostCallSchemas.assertValid(name, "reply", reply.resolved)
        return reply.resolved as Map<*, *>
    }

    private fun ViewStorage.value(name: String, data: Any?): Any? {
        val reply = ask(name, data)
        assertEquals("$name: $reply", true, reply["ok"])
        return reply["value"]
    }

    /** The failure's code; its message and path checked to be there. */
    private fun ViewStorage.error(name: String, data: Any?): Map<*, *> {
        val reply = ask(name, data)
        assertEquals("$name: $reply", false, reply["ok"])
        return reply["error"] as Map<*, *>
    }

    private fun ViewStorage.sql(db: String, sql: String, params: List<Any?> = emptyList(), rows: String = "all") =
        value("morph0.sqlite.query", mapOf("db" to db, "sql" to sql, "params" to params, "rows" to rows)) as Map<*, *>

    private fun ViewStorage.write(path: String, text: String, append: Boolean = false) =
        value("morph0.files.write", mapOf("path" to path, "data" to text, "encoding" to "utf8", "append" to append))

    private fun ViewStorage.read(path: String) = value("morph0.files.read", mapOf("path" to path, "encoding" to "utf8"))

    private fun noSideFiles() {
        val side = apps.walkTopDown().filter { f -> listOf("-journal", "-wal", "-shm").any { f.name.endsWith(it) } }.toList()
        assertEquals(emptyList<File>(), side)
    }

    @Test
    fun `the file calls work end to end`() {
        val view = storage().view(dataDir())
        assertNull(view.write("notes/today.txt", "hello"))
        view.write("notes/today.txt", " there", append = true)
        assertEquals("hello there", view.read("notes/today.txt"))
        view.value("morph0.files.write", mapOf("path" to "blob.bin", "data" to "AAEC/w==", "encoding" to "base64", "append" to false))
        assertEquals("AAEC/w==", view.value("morph0.files.read", mapOf("path" to "blob.bin", "encoding" to "base64")))
        assertEquals("AQI=", view.value("morph0.files.read", mapOf("path" to "blob.bin", "encoding" to "base64", "offset" to 1, "length" to 2)))
        assertEquals(listOf("blob.bin", "notes", "notes/today.txt"), (view.value("morph0.files.list", mapOf("path" to "", "recursive" to true)) as List<*>).map { (it as Map<*, *>)["path"] })
        assertNull(view.value("morph0.files.stat", mapOf("path" to "nope")))
        assertEquals(11L, (view.value("morph0.files.stat", mapOf("path" to "notes/today.txt")) as Map<*, *>)["size"])
        view.value("morph0.files.mkdir", mapOf("path" to "photos/2026"))
        view.value("morph0.files.move", mapOf("from" to "blob.bin", "to" to "photos/blob.bin"))
        assertEquals(true, view.value("morph0.files.delete", mapOf("path" to "photos", "recursive" to true)))
        assertEquals(false, view.value("morph0.files.delete", mapOf("path" to "photos", "recursive" to false)))
        val missing = view.error("morph0.files.read", mapOf("path" to "gone.txt", "encoding" to "utf8"))
        assertEquals(listOf("not_found", "No file \"gone.txt\".", "gone.txt"), listOf(missing["code"], missing["message"], missing["path"]))
        assertEquals("invalid_path", view.error("morph0.files.read", mapOf("path" to "../storage.json", "encoding" to "utf8"))["code"])
        assertEquals("invalid_path", view.error("morph0.files.write", mapOf("path" to "/data/local/tmp/x", "data" to "x", "encoding" to "utf8", "append" to false))["code"])
        assertTrue(File(apps, "budget/data/files/notes/today.txt").isFile)
    }

    @Test
    fun `a malformed request rejects with only the call's name`() {
        val view = storage().view(dataDir())
        val reply = FakeReply()
        view.handle("morph0.files.read", mapOf("path" to 1), reply)
        assertEquals("morph0.files.read failed", reply.rejected)
        val bad = FakeReply()
        view.handle("morph0.sqlite.query", mapOf("db" to "a", "sql" to "SELECT ?", "params" to listOf(mapOf("\$x" to 1)), "rows" to "all"), bad)
        assertEquals("morph0.sqlite.query failed", bad.rejected)
    }

    @Test
    fun `sqlite opens by file name, runs a script, queries and gets`() {
        val view = storage().view(dataDir())
        assertEquals(mapOf("name" to "budget.db"), view.value("morph0.sqlite.open", mapOf("db" to "budget")))
        view.value("morph0.sqlite.exec", mapOf("db" to "budget.db", "sql" to "CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT NOT NULL); CREATE INDEX t_body ON t (body); INSERT INTO t (body) VALUES ('a')"))
        val run = view.sql("budget.db", "INSERT INTO t (body) VALUES (?)", listOf("b"), "none")
        assertEquals(listOf(1L, 2L), listOf(run["changes"], run["lastInsertRowid"]))
        val all = view.sql("budget.db", "SELECT id, body FROM t ORDER BY id")
        assertEquals(listOf("id", "body"), all["columns"])
        assertEquals(listOf(listOf(1L, "a"), listOf(2L, "b")), all["rows"])
        assertEquals(listOf(listOf(1L, "a")), view.sql("budget.db", "SELECT id, body FROM t ORDER BY id", rows = "first")["rows"])
        assertEquals(emptyList<Any>(), view.sql("budget.db", "SELECT id FROM t", rows = "none")["rows"])
        assertEquals(0L, view.sql("budget.db", "SELECT * FROM t")["changes"])
        assertEquals(2L, view.sql("budget.db", "UPDATE t SET body = body || '!'", rows = "none")["changes"])
        assertTrue(File(apps, "budget/data/files/budget.db").isFile)
        noSideFiles()
    }

    @Test
    fun `a failing script leaves nothing, and a failing batch rolls its earlier statements back`() {
        val view = storage().view(dataDir())
        view.value("morph0.sqlite.open", mapOf("db" to "b.db"))
        val e = view.error("morph0.sqlite.exec", mapOf("db" to "b.db", "sql" to "CREATE TABLE t (x NOT NULL); INSERT INTO t VALUES (1); INSERT INTO nope VALUES (1)"))
        assertEquals(listOf("sqlite", "b.db"), listOf(e["code"], e["path"]))
        assertTrue(e["message"].toString(), e["message"].toString().contains("no such table: nope"))
        assertEquals("sqlite", view.error("morph0.sqlite.query", mapOf("db" to "b.db", "sql" to "SELECT * FROM t", "params" to emptyList<Any>(), "rows" to "all"))["code"])
        view.value("morph0.sqlite.exec", mapOf("db" to "b.db", "sql" to "CREATE TABLE t (x NOT NULL)"))
        val failed = view.error("morph0.sqlite.batch", mapOf("db" to "b.db", "statements" to listOf(
            mapOf("sql" to "INSERT INTO t VALUES (?)", "params" to listOf(1)),
            mapOf("sql" to "INSERT INTO t VALUES (NULL)", "params" to emptyList<Any>()),
        )))
        assertEquals("sqlite", failed["code"])
        assertTrue(failed["message"].toString(), failed["message"].toString().contains("NOT NULL constraint failed"))
        assertEquals(listOf(listOf(0L)), view.sql("b.db", "SELECT count(*) FROM t")["rows"])
        val results = view.value("morph0.sqlite.batch", mapOf("db" to "b.db", "statements" to listOf(
            mapOf("sql" to "INSERT INTO t VALUES (?)", "params" to listOf(1)),
            mapOf("sql" to "SELECT x FROM t", "params" to emptyList<Any>()),
        ))) as List<*>
        assertEquals(listOf(1L, 0L), results.map { (it as Map<*, *>)["changes"] })
        assertEquals(listOf(listOf(1L)), (results[1] as Map<*, *>)["rows"])
        noSideFiles()
    }

    @Test
    fun `values round trip with their SQLite types`() {
        val view = storage().view(dataDir())
        view.value("morph0.sqlite.open", mapOf("db" to "v"))
        view.value("morph0.sqlite.exec", mapOf("db" to "v.db", "sql" to "CREATE TABLE v (a, b, c, d, e, f, g)"))
        val big = mapOf("\$bigint" to "9007199254740993")
        view.sql("v.db", "INSERT INTO v VALUES (?, ?, ?, ?, ?, ?, ?)", listOf(big, 1.5, mapOf("\$blob" to "AAEC/w=="), null, "text", true, 3.0), "none")
        val row = (view.sql("v.db", "SELECT a, b, c, d, e, f, g FROM v")["rows"] as List<*>)[0] as List<*>
        assertEquals(listOf(big, 1.5, mapOf("\$blob" to "AAEC/w=="), null, "text", 1L, 3L), row)
        val types = (view.sql("v.db", "SELECT typeof(a), typeof(b), typeof(c), typeof(d), typeof(e), typeof(f), typeof(g) FROM v")["rows"] as List<*>)[0]
        assertEquals(listOf("integer", "real", "blob", "null", "text", "integer", "integer"), types)
        val inf = (view.sql("v.db", "SELECT 1e999, -1e999")["rows"] as List<*>)[0]
        assertEquals(listOf(mapOf("\$real" to "Infinity"), mapOf("\$real" to "-Infinity")), inf)
        val huge = view.sql("v.db", "INSERT INTO v (rowid, a) VALUES (?, 1)", listOf(mapOf("\$bigint" to "9223372036854775807")), "none")
        assertEquals(mapOf("\$bigint" to "9223372036854775807"), huge["lastInsertRowid"])
    }

    @Test
    fun `results past the row cap are too_large, never cut, one statement per run, and no ATTACH`() {
        val view = storage(AppStorageLimits.Values(maxSqlRows = 3)).view(dataDir())
        view.value("morph0.sqlite.open", mapOf("db" to "r"))
        view.value("morph0.sqlite.exec", mapOf("db" to "r.db", "sql" to "CREATE TABLE t (x); INSERT INTO t VALUES (1), (2), (3), (4)"))
        val big = view.error("morph0.sqlite.query", mapOf("db" to "r.db", "sql" to "SELECT x FROM t", "params" to emptyList<Any>(), "rows" to "all"))
        assertEquals("too_large", big["code"])
        assertEquals(3, (view.sql("r.db", "SELECT x FROM t LIMIT 3")["rows"] as List<*>).size)
        assertEquals(1, (view.sql("r.db", "SELECT x FROM t", rows = "first")["rows"] as List<*>).size)
        assertEquals("unsupported", view.error("morph0.sqlite.query", mapOf("db" to "r.db", "sql" to "SELECT 1; SELECT 2", "params" to emptyList<Any>(), "rows" to "all"))["code"])
        val attach = view.error("morph0.sqlite.exec", mapOf("db" to "r.db", "sql" to "ATTACH DATABASE 'x.db' AS x"))
        assertEquals(listOf("unsupported", "r.db"), listOf(attach["code"], attach["path"]))
        assertEquals("unsupported", view.error("morph0.sqlite.exec", mapOf("db" to "r.db", "sql" to "BEGIN; INSERT INTO t VALUES (5); COMMIT"))["code"])
        assertEquals(listOf(listOf(4L)), view.sql("r.db", "SELECT count(*) FROM t")["rows"])
        assertFalse(File(apps, "budget/data/files/x.db").exists())
    }

    @Test
    fun `a database can't grow past the quota, and its file counts in the usage`() {
        val s = storage(AppStorageLimits.Values(quota = 64 * 1024))
        val dir = dataDir()
        val view = s.view(dir)
        view.write("a.txt", "x".repeat(1000))
        view.value("morph0.sqlite.open", mapOf("db" to "q"))
        view.value("morph0.sqlite.exec", mapOf("db" to "q.db", "sql" to "CREATE TABLE t (b BLOB)"))
        view.sql("q.db", "INSERT INTO t VALUES (zeroblob(1000))", rows = "none")
        val full = view.error("morph0.sqlite.query", mapOf("db" to "q.db", "sql" to "INSERT INTO t VALUES (zeroblob(100000))", "params" to emptyList<Any>(), "rows" to "none"))
        assertEquals(listOf("quota", "q.db"), listOf(full["code"], full["path"]))
        assertEquals("This Mini App's files and databases would pass 65536 bytes.", full["message"])
        assertEquals(listOf(listOf(1L)), view.sql("q.db", "SELECT count(*) FROM t")["rows"])
        val area = s.areas.get(dir).files
        assertEquals(1000L + File(dir, "files/q.db").length(), area.usage)
        val fresh = AppFileArea(dir, JvmFileAccess).also { it.measure() }
        assertEquals(fresh.usage, area.usage)
        assertEquals(fresh.entries, area.entries)
        noSideFiles()
    }

    @Test
    fun `a new database can't grow when the files already fill the quota`() {
        val s = storage(AppStorageLimits.Values(quota = 64 * 1024))
        val dir = dataDir()
        val view = s.view(dir)
        view.value("morph0.files.write", mapOf("path" to "full.bin", "data" to Base64.getEncoder().encodeToString(ByteArray(64 * 1024)), "encoding" to "base64", "append" to false))
        view.value("morph0.sqlite.open", mapOf("db" to "late"))
        val full = view.error("morph0.sqlite.exec", mapOf("db" to "late.db", "sql" to "CREATE TABLE t (b BLOB); INSERT INTO t VALUES (zeroblob(200000))"))
        assertEquals("quota", full["code"])
        assertTrue(File(dir, "files/late.db").length() <= 4096)
        assertTrue(s.areas.get(dir).files.usage <= 64 * 1024 + 4096)
    }

    @Test
    fun `writing over, deleting or moving an open database's file closes it first`() {
        val s = storage()
        val dir = dataDir()
        val view = s.view(dir)
        view.value("morph0.sqlite.open", mapOf("db" to "notes"))
        view.value("morph0.sqlite.exec", mapOf("db" to "notes.db", "sql" to "CREATE TABLE n (x)"))
        assertEquals(setOf("notes.db"), s.areas.get(dir).open)
        assertEquals(true, view.value("morph0.files.delete", mapOf("path" to "notes.db", "recursive" to false)))
        assertEquals(emptySet<String>(), s.areas.get(dir).open)
        val gone = view.error("morph0.sqlite.query", mapOf("db" to "notes.db", "sql" to "SELECT * FROM n", "params" to emptyList<Any>(), "rows" to "all"))
        assertTrue(gone["message"].toString(), gone["message"].toString().contains("no such table: n"))
        view.value("morph0.sqlite.open", mapOf("db" to "dbs/inner"))
        view.value("morph0.sqlite.exec", mapOf("db" to "dbs/inner.db", "sql" to "CREATE TABLE i (x)"))
        assertTrue("dbs/inner.db" in s.areas.get(dir).open)
        view.value("morph0.files.move", mapOf("from" to "dbs", "to" to "old-dbs"))
        assertFalse("dbs/inner.db" in s.areas.get(dir).open)
        assertEquals(listOf(listOf("i")), view.sql("old-dbs/inner.db", "SELECT name FROM sqlite_master")["rows"])
        view.write("old-dbs/inner.db", "not a database")
        assertEquals("sqlite", view.error("morph0.sqlite.query", mapOf("db" to "old-dbs/inner.db", "sql" to "SELECT 1 FROM i", "params" to emptyList<Any>(), "rows" to "all"))["code"])
        assertEquals("not a database", File(dir, "files/old-dbs/inner.db").readText())
    }

    @Test
    fun `at most 16 databases open per data folder`() {
        val view = storage().view(dataDir())
        for (i in 1..16) view.value("morph0.sqlite.open", mapOf("db" to "d$i"))
        assertEquals("quota", view.error("morph0.sqlite.open", mapOf("db" to "d17"))["code"])
        view.value("morph0.sqlite.close", mapOf("db" to "d1.db"))
        view.value("morph0.sqlite.open", mapOf("db" to "d17"))
    }

    @Test
    fun `close refuses later calls, closes the databases and holds io until it has`() {
        val s = storage()
        val dir = dataDir()
        val view = s.view(dir)
        view.value("morph0.sqlite.open", mapOf("db" to "c"))
        assertEquals(1, s.areas.inUse().size)
        view.close()
        view.close()
        assertEquals(emptySet<String>(), s.areas.inUse())
        assertEquals(listOf("io"), ioRan)
        assertEquals("closed", view.error("morph0.files.stat", mapOf("path" to "c.db"))["code"])
        assertEquals("closed", view.error("morph0.sqlite.query", mapOf("db" to "c.db", "sql" to "SELECT 1", "params" to emptyList<Any>(), "rows" to "all"))["code"])
        // A view that never used storage acquires nothing.
        val idle = s.view(dir)
        idle.close()
        assertEquals(emptySet<String>(), s.areas.inUse())
    }

    @Test
    fun `two views of one folder share its area and its connection, the last one out closes it`() {
        val s = storage()
        val dir = dataDir("budget/draft-data")
        val shown = s.view(dir)
        val hidden = s.view(dir)
        shown.value("morph0.sqlite.open", mapOf("db" to "n"))
        shown.value("morph0.sqlite.exec", mapOf("db" to "n.db", "sql" to "CREATE TABLE n (x); INSERT INTO n VALUES (1)"))
        hidden.value("morph0.sqlite.open", mapOf("db" to "n"))
        assertEquals(listOf(listOf(1L)), hidden.sql("n.db", "SELECT count(*) FROM n")["rows"])
        assertEquals(setOf("n.db"), s.areas.get(dir).open)
        hidden.close()
        assertEquals(setOf("n.db"), s.areas.get(dir).open)
        assertEquals(listOf(listOf(1L)), shown.sql("n.db", "SELECT count(*) FROM n")["rows"])
        shown.close()
        assertEquals(emptySet<String>(), s.areas.inUse())
    }

    @Test
    fun `Draft data is a copy - the Draft's writes never reach Stable data, nor Stable's the Draft's`() {
        val s = storage()
        val stableDir = dataDir("budget/data")
        val stable = s.view(stableDir)
        stable.write("notes.txt", "stable")
        stable.value("morph0.sqlite.open", mapOf("db" to "db"))
        stable.value("morph0.sqlite.exec", mapOf("db" to "db.db", "sql" to "CREATE TABLE t (x); INSERT INTO t VALUES ('s')"))
        stable.close()
        val draftDir = File(apps, "budget/draft-data")
        assertTrue(stableDir.copyRecursively(draftDir))
        val before = snapshot(stableDir)
        val draft = s.view(draftDir)
        draft.write("notes.txt", " draft", append = true)
        draft.write("new.txt", "n")
        draft.sql("db.db", "INSERT INTO t VALUES (?)", listOf("d"), "none")
        draft.value("morph0.sqlite.exec", mapOf("db" to "db.db", "sql" to "CREATE TABLE u (y); DROP TABLE u"))
        draft.value("morph0.files.delete", mapOf("path" to "new.txt", "recursive" to false))
        assertEquals("stable draft", draft.read("notes.txt"))
        assertEquals(listOf(listOf(2L)), draft.sql("db.db", "SELECT count(*) FROM t")["rows"])
        draft.close()
        assertEquals(before, snapshot(stableDir))
        val draftBefore = snapshot(draftDir)
        val stable2 = s.view(stableDir)
        stable2.write("notes.txt", "changed")
        stable2.sql("db.db", "DELETE FROM t", rows = "none")
        stable2.close()
        assertEquals(draftBefore, snapshot(draftDir))
        noSideFiles()
    }

    private fun snapshot(dir: File): Map<String, String> =
        dir.walkTopDown().filter { it.isFile }.associate { it.relativeTo(dir).path to Base64.getEncoder().encodeToString(it.readBytes()) }

    @Test
    fun `byte arrays and texts over the per-call cap are refused`() {
        val view = storage(AppStorageLimits.Values(maxCallBytes = 4)).view(dataDir())
        assertEquals("too_large", view.error("morph0.files.write", mapOf("path" to "a", "data" to "12345", "encoding" to "utf8", "append" to false))["code"])
        assertEquals("too_large", view.error("morph0.files.write", mapOf("path" to "a", "data" to Base64.getEncoder().encodeToString(ByteArray(5)), "encoding" to "base64", "append" to false))["code"])
        view.write("a", "1234")
        view.write("a", "5678", append = true)
        assertEquals("too_large", view.error("morph0.files.read", mapOf("path" to "a", "encoding" to "utf8"))["code"])
        assertArrayEquals("5678".toByteArray(), Base64.getDecoder().decode(view.value("morph0.files.read", mapOf("path" to "a", "encoding" to "base64", "offset" to 4, "length" to 4)) as String))
    }
}
