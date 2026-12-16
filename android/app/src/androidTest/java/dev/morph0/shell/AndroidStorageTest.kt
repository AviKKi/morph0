@file:Suppress("DEPRECATION") // InstrumentationTestCase: AndroidX's replacement would be the first AndroidX dependency.

package dev.morph0.shell

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.test.InstrumentationTestCase
import java.io.File
import kotlin.concurrent.thread

/**
 * Mini App storage (#60) on Android itself: the platform SQLite through [AndroidSqlEngine] (DELETE journal, typed
 * binds, changes, the page cap, a damaged file kept) and [AppFileArea] with [AndroidFileAccess]. The JVM tests run
 * the same code over sqlite-jdbc; this proves what only the device can. JUnit 3 on the platform runner.
 *
 *   cd android && ANDROID_SERIAL=emulator-5560 ./gradlew :app:connectedDebugAndroidTest
 */
class AndroidStorageTest : InstrumentationTestCase() {
    private lateinit var dir: File

    override fun setUp() {
        super.setUp()
        dir = File(instrumentation.targetContext.cacheDir, "storage-test").apply { deleteRecursively(); mkdirs() }
    }

    override fun tearDown() {
        dir.deleteRecursively()
        super.tearDown()
    }

    private val all = ResultLimits(RowMode.ALL, AppStorageLimits.MAX_SQL_ROWS, AppStorageLimits.MAX_SQL_RESULT_BYTES)
    private val none = ResultLimits(RowMode.NONE, 0, 0)

    private fun SqlConnection.run(sql: String, vararg params: SqlValue) = statement(sql, params.toList(), none, SqlCancel())
    private fun SqlConnection.rows(sql: String, vararg params: SqlValue) = statement(sql, params.toList(), all, SqlCancel()).rows

    private fun refused(code: String, work: () -> Unit) {
        try {
            work()
        } catch (e: StorageError) {
            assertEquals(e.message, code, e.code)
            return
        }
        fail("expected $code")
    }

    private fun sideFiles() = dir.walkTopDown().filter { f -> listOf("-journal", "-wal", "-shm").any { f.name.endsWith(it) } }.map { it.name }.toList()

    fun testDeleteJournalNoMetadataNoSideFiles() {
        val db = AndroidSqlEngine.open(File(dir, "a.db"))
        try {
            assertEquals(listOf(SqlValue.Text("delete")), db.rows("PRAGMA journal_mode")[0])
            assertEquals(listOf(SqlValue.Integer(1)), db.rows("PRAGMA foreign_keys")[0])
            db.run("CREATE TABLE t (x)")
            db.run("INSERT INTO t VALUES (1)")
            db.transaction { db.run("INSERT INTO t VALUES (2)"); db.run("INSERT INTO t VALUES (3)") }
            assertEquals(emptyList<List<SqlValue>>(), db.rows("SELECT name FROM sqlite_master WHERE name = 'android_metadata'"))
            assertEquals(emptyList<String>(), sideFiles())
        } finally {
            db.close()
        }
    }

    fun testTypedBindsRoundTrip() {
        val db = AndroidSqlEngine.open(File(dir, "b.db"))
        try {
            db.run("CREATE TABLE v (a, b, c, d, e)")
            val big = 9007199254740993L
            val r = db.run("INSERT INTO v VALUES (?, ?, ?, ?, ?)", SqlValue.Integer(big), SqlValue.Real(1.5), SqlValue.Blob(byteArrayOf(0, 1, -1)), SqlValue.Null, SqlValue.Text("tëxt"))
            assertEquals(1L, r.changes)
            assertEquals(1L, r.lastInsertRowid)
            val row = db.rows("SELECT a, b, c, d, e FROM v")[0]
            assertEquals(SqlValue.Integer(big), row[0])
            assertEquals(SqlValue.Real(1.5), row[1])
            assertEquals(listOf<Byte>(0, 1, -1), (row[2] as SqlValue.Blob).v.toList())
            assertEquals(SqlValue.Null, row[3])
            assertEquals(SqlValue.Text("tëxt"), row[4])
            val types = db.rows("SELECT typeof(a), typeof(b), typeof(c), typeof(d), typeof(e) FROM v")[0]
            assertEquals(listOf("integer", "real", "blob", "null", "text").map { SqlValue.Text(it) }, types)
            // A statement setting a PRAGMA runs through the same path.
            db.run("PRAGMA user_version = 7")
            assertEquals(listOf(SqlValue.Integer(7)), db.rows("PRAGMA user_version")[0])
            db.run("VACUUM")
        } finally {
            db.close()
        }
    }

    fun testReturningAndChanges() {
        val db = AndroidSqlEngine.open(File(dir, "c.db"))
        try {
            db.run("CREATE TABLE t (id INTEGER PRIMARY KEY, x)")
            db.run("INSERT INTO t (x) VALUES (1), (2), (3)")
            assertEquals(3L, db.run("UPDATE t SET x = x + 1").changes)
            assertEquals(0L, db.statement("SELECT * FROM t", emptyList(), all, SqlCancel()).changes)
            val version = (db.rows("SELECT sqlite_version()")[0][0] as SqlValue.Text).v.split('.').map { it.toInt() }
            if (version[0] > 3 || (version[0] == 3 && version[1] >= 35)) {
                val returned = db.statement("INSERT INTO t (x) VALUES (?) RETURNING id", listOf(SqlValue.Integer(9)), all, SqlCancel())
                assertEquals(listOf(listOf(SqlValue.Integer(4))), returned.rows)
                assertEquals(1L, returned.changes)
            }
        } finally {
            db.close()
        }
    }

    fun testPageCapIsQuota() {
        val db = AndroidSqlEngine.open(File(dir, "d.db"))
        try {
            db.run("CREATE TABLE t (b BLOB)")
            db.setMaxBytes(64 * 1024)
            refused("quota") { db.run("INSERT INTO t VALUES (zeroblob(200000))") }
            assertEquals(listOf(SqlValue.Integer(0)), db.rows("SELECT count(*) FROM t")[0])
        } finally {
            db.close()
        }
    }

    fun testRowOverCursorWindowIsTooLarge() {
        val db = AndroidSqlEngine.open(File(dir, "e.db"))
        try {
            db.run("CREATE TABLE t (b BLOB)")
            db.run("INSERT INTO t VALUES (zeroblob(3000000))")
            refused("too_large") { db.rows("SELECT b FROM t") }
            assertEquals(listOf(SqlValue.Integer(3000000)), db.rows("SELECT length(b) FROM t")[0])
        } finally {
            db.close()
        }
    }

    fun testDamagedFileIsKept() {
        val bad = File(dir, "bad.db").apply { writeText("this is not a database, not at all, not even a little") }
        refused("sqlite") {
            val db = AndroidSqlEngine.open(bad)
            try {
                db.rows("SELECT * FROM sqlite_master")
            } finally {
                db.close()
            }
        }
        assertTrue(bad.exists())
        assertEquals("this is not a database, not at all, not even a little", bad.readText())
    }

    fun testCancelEndsALongQuery() {
        val db = AndroidSqlEngine.open(File(dir, "f.db"))
        try {
            val cancel = SqlCancel()
            val stopper = thread {
                Thread.sleep(300)
                cancel.cancel()
            }
            refused("closed") {
                db.statement("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 2000000000) SELECT count(*) FROM c", emptyList(), all, cancel)
            }
            stopper.join()
        } finally {
            db.close()
        }
    }

    fun testAreaRefusesLinksOnDevice() {
        val data = File(dir, "data").apply { mkdirs() }
        val area = AppFileArea(data, AndroidFileAccess).also { it.measure() }
        area.write("a.txt", "hello".toByteArray(), false)
        area.write("a.txt", " there".toByteArray(), true)
        assertEquals("hello there", area.readText("a.txt"))
        val outside = File(dir, "outside.txt").apply { writeText("secret") }
        Os.symlink(outside.path, File(data, "files/link.txt").path)
        refused("invalid_path") { area.readText("link.txt") }
        refused("invalid_path") { area.write("link.txt", "x".toByteArray(), true) }
        assertEquals("secret", outside.readText())
        try {
            Os.link(File(data, "files/a.txt").path, File(data, "files/b.txt").path)
            refused("invalid_path") { area.readText("a.txt") }
        } catch (e: ErrnoException) {
            // SELinux may refuse hard links in app data (EPERM/EACCES): nothing to check then.
            assertTrue(e.errno == OsConstants.EPERM || e.errno == OsConstants.EACCES)
        }
    }

    fun testViewStorageOnDevice() {
        val storage = AppStorage({ it.run() }, { it.run() }, java.util.concurrent.locks.ReentrantLock(), AndroidSqlEngine, AndroidFileAccess)
        val data = File(dir, "apps/a/data").apply { mkdirs() }
        val view = storage.view(data)
        val reply = object : HostReply {
            var value: Any? = null
            override fun resolve(value: Any?) { this.value = value }
            override fun reject(message: String) = fail(message)
        }
        view.handle("morph0.sqlite.open", mapOf("db" to "notes"), reply)
        view.handle("morph0.sqlite.exec", mapOf("db" to "notes.db", "sql" to "CREATE TABLE n (x); INSERT INTO n VALUES (1); INSERT INTO n VALUES (2)"), reply)
        view.handle("morph0.sqlite.query", mapOf("db" to "notes.db", "sql" to "SELECT count(*) AS c FROM n", "params" to emptyList<Any>(), "rows" to "all"), reply)
        assertEquals(listOf(listOf(2L)), ((reply.value as Map<*, *>)["value"] as Map<*, *>)["rows"])
        view.close()
        assertEquals(emptyList<String>(), sideFiles())
        assertEquals(emptySet<String>(), storage.areas.inUse())
    }
}
