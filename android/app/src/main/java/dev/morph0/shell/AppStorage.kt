package dev.morph0.shell

import java.io.File
import java.io.IOException
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Mini Apps' files and SQLite databases (#60), for their views ([view]) and the Agent ([withArea]).
 *
 * Everything runs on [executor], one thread (`morph0-storage`): calls run in the order made, and the areas, their
 * usage counts and SQLite's per-thread sessions need no other locking. A long query never holds up [io] (the
 * Host's saves). Each operation holds [lock], which the Host's copies, moves and removes of `apps/` take on [io]
 * too (HostFileStore, ExecutionWorkspace): a Draft copy sees each operation done or not started, never half way,
 * and a DELETE-journal database between operations is exactly its file.
 */
class AppStorage(
    val executor: Executor,
    internal val io: Executor,
    val lock: ReentrantLock,
    engine: SqlEngine,
    access: FileAccess,
    limits: AppStorageLimits.Values = AppStorageLimits.DEFAULT,
) {
    internal val areas = AppDataAreas(engine, access, limits)

    /** One view's storage over its data folder: its calls, and [ViewStorage.close] when it goes. */
    fun view(dataDir: File): ViewStorage = ViewStorage(this, dataDir)

    /** [work] on [dataDir]'s area, acquired for it alone (a view may share it). The storage thread, [lock] held. */
    fun <T> withArea(dataDir: File, work: (AppDataArea) -> T): T {
        val area = areas.acquire(dataDir)
        try {
            return work(area)
        } finally {
            areas.release(dataDir)
        }
    }
}

/** The areas in use, by data folder; views of one folder (a shown Draft and run_draft's) share one. Storage thread only. */
internal class AppDataAreas(private val engine: SqlEngine, private val access: FileAccess, private val limits: AppStorageLimits.Values) {
    private val areas = HashMap<String, AppDataArea>()

    fun acquire(dir: File): AppDataArea {
        val key = dir.absoluteFile.normalize().path
        val area = areas.getOrPut(key) {
            AppDataArea(AppFileArea(dir, access, limits), engine).also {
                it.files.cleanTemps()
                it.files.measure()
            }
        }
        area.users++
        return area
    }

    /** An area acquired before. */
    fun get(dir: File): AppDataArea = areas.getValue(dir.absoluteFile.normalize().path)

    fun release(dir: File) {
        val key = dir.absoluteFile.normalize().path
        val area = areas[key] ?: return
        if (--area.users > 0) return
        area.closeAll()
        areas.remove(key)
    }

    /** For tests: the folders in use. */
    fun inUse(): Set<String> = areas.keys.toSet()
}

/** One data folder's files and its open databases (at most one connection per file). */
class AppDataArea internal constructor(val files: AppFileArea, private val engine: SqlEngine) {
    internal var users = 0
    private val dbs = LinkedHashMap<String, SqlConnection>()

    init {
        files.beforeChange = ::closeUnder
    }

    /** The databases open now, by logical path. */
    val open: Set<String> get() = dbs.filterValues { it.isOpen }.keys

    /** The connection to the database at [rel] (a [AppFilePaths.dbPath]), opened if needed; created when [create]. */
    fun connection(rel: String, name: String, create: Boolean): SqlConnection {
        dbs[rel]?.let { if (it.isOpen) return it else dbs.remove(rel) }
        if (dbs.size >= files.limits.maxOpenDatabases) {
            throw StorageError("quota", "More than ${files.limits.maxOpenDatabases} databases open: close one with db.close().", name)
        }
        val file = files.dbFile(rel, name, create)
        val connection = try {
            engine.open(file)
        } catch (e: StorageError) {
            throw located(e, rel, name)
        }
        dbs[rel] = connection
        return connection
    }

    /** Closes the database at [rel], if open. */
    fun close(rel: String) {
        dbs.remove(rel)?.close()
    }

    /** Closes the databases at [rel] or under it: a file write, move or delete is about to touch them. */
    fun closeUnder(rel: String) {
        for (key in dbs.keys.filter { rel.isEmpty() || it == rel || it.startsWith("$rel/") }) close(key)
    }

    fun closeAll() {
        for (key in dbs.keys.toList()) close(key)
    }

    /** `exec`: the statements of [sql], several in one transaction (one alone runs as is, so VACUUM works). */
    fun exec(rel: String, name: String, sql: String, cancel: SqlCancel, create: Boolean = true): StatementResult? = naming(rel, name) {
        val statements = checkedScript(sql)
        if (statements.isEmpty()) return@naming null
        withDb(rel, name, create) { db ->
            val none = ResultLimits(RowMode.NONE, 0, 0)
            if (statements.size == 1) db.statement(statements[0], emptyList(), none, cancel)
            else db.transaction { statements.map { db.statement(it, emptyList(), none, cancel) }.last() }
        }
    }

    /** One statement with its parameters (run, query, get). */
    fun query(rel: String, name: String, sql: String, params: List<SqlValue>, limits: ResultLimits, cancel: SqlCancel, create: Boolean = true): StatementResult = naming(rel, name) {
        val statement = single(sql, params)
        withDb(rel, name, create) { it.statement(statement, params, limits, cancel) }
    }

    /** Several statements in one transaction: all of them, or none. */
    fun batch(rel: String, name: String, statements: List<Pair<String, List<SqlValue>>>, limits: ResultLimits, cancel: SqlCancel): List<StatementResult> = naming(rel, name) {
        if (statements.size > AppStorageLimits.MAX_SQL_BATCH) throw StorageError("too_large", "A batch is over ${AppStorageLimits.MAX_SQL_BATCH} statements.")
        val checked = statements.map { (sql, params) -> single(sql, params) to params }
        if (checked.isEmpty()) return@naming emptyList()
        withDb(rel, name, true) { db -> db.transaction { checked.map { (sql, params) -> db.statement(sql, params, limits, cancel) } } }
    }

    /**
     * The Agent's SQL: several statements without [params] in one transaction, or one with them. The last statement's
     * rows (within [limits]) or changes. A missing database is created only when a statement is a CREATE.
     */
    fun script(rel: String, name: String, sql: String, params: List<SqlValue>?, limits: ResultLimits, cancel: SqlCancel): StatementResult = naming(rel, name) {
        val statements = if (params != null) listOf(single(sql, params)) else checkedScript(sql)
        if (statements.isEmpty()) throw StorageError("sqlite", "No SQL statement to run.", name)
        val create = statements.any { it.trimStart().startsWith("CREATE", ignoreCase = true) }
        withDb(rel, name, create) { db ->
            if (statements.size == 1) db.statement(statements[0], params.orEmpty(), limits, cancel)
            else db.transaction {
                val none = ResultLimits(RowMode.NONE, 0, 0)
                statements.dropLast(1).forEach { db.statement(it, emptyList(), none, cancel) }
                db.statement(statements.last(), emptyList(), limits, cancel)
            }
        }
    }

    /** Failures name the database; SQLite's messages never carry the native path. */
    private inline fun <T> naming(rel: String, name: String, work: () -> T): T = try {
        work()
    } catch (e: StorageError) {
        throw located(e, rel, name)
    }

    private fun checkedScript(sql: String): List<String> {
        checkLength(sql)
        return SqlScript.split(sql).onEach(SqlScript::check)
    }

    private fun single(sql: String, params: List<SqlValue>): String {
        checkLength(sql)
        if (params.size > AppStorageLimits.MAX_SQL_PARAMS) throw StorageError("too_large", "More than ${AppStorageLimits.MAX_SQL_PARAMS} parameters.")
        val statements = SqlScript.split(sql)
        if (statements.size != 1) {
            throw StorageError("unsupported", if (statements.isEmpty()) "No SQL statement to run." else "One statement per call: use exec or batch for several.")
        }
        SqlScript.check(statements[0])
        return statements[0]
    }

    private fun checkLength(sql: String) {
        if (sql.length > AppStorageLimits.MAX_SQL_LENGTH) throw StorageError("too_large", "The SQL is over ${AppStorageLimits.MAX_SQL_LENGTH} characters.")
    }

    /** [work] on the open database, its growth capped by what's left of the quota, and its size change counted. */
    private fun <T> withDb(rel: String, name: String, create: Boolean, work: (SqlConnection) -> T): T {
        val db = connection(rel, name, create)
        val file = files.fileOf(rel)
        val journal = File(file.path + "-journal")
        val before = file.length() + journal.length()
        val hadJournal = journal.exists()
        // At least one page: SQLite takes a max_page_count of 0 as "leave the cap as it is", unlimited on a new connection.
        db.setMaxBytes((files.limits.quota - (files.usage - file.length())).coerceAtLeast(1))
        try {
            return work(db)
        } finally {
            files.adjust(file.length() + journal.length() - before, (if (journal.exists()) 1 else 0) - (if (hadJournal) 1 else 0))
        }
    }

    private fun located(e: StorageError, rel: String, name: String): StorageError {
        var message = (e.message ?: e.code).replace(files.root.absolutePath + "/", "").replace(files.root.absolutePath, "")
        if (e.code == "quota" && e.path == null) message = files.quotaMessage()
        if (message.length > 500) message = message.take(500)
        return StorageError(e.code, message, e.path ?: name)
    }
}

/**
 * One Mini App view's `files` and `sqlite` calls, over the data folder the Host chose for it ([dataDir]: Draft data
 * for a Draft). The area is acquired at the first call, so a view that never touches files never walks them.
 * [close] (the view going) refuses every later call, ends a running statement, releases the area (its databases
 * close) and holds [AppStorage.io] until that's done: every later Host file operation (Keep, Discard, a Draft copy,
 * delete) finds the databases closed.
 */
class ViewStorage internal constructor(private val storage: AppStorage, private val dataDir: File) {
    private val closed = AtomicBoolean(false)
    /** Storage thread only. */
    private var acquired = false
    private val inFlight = AtomicReference<SqlCancel?>()

    /** Answers one `morph0.files.*`/`morph0.sqlite.*` call on the storage thread. A malformed request rejects. */
    fun handle(name: String, data: Any?, reply: HostReply) {
        storage.executor.execute {
            val result = try {
                Result.success(storage.lock.withLock { process(name, data) })
            } catch (e: Exception) {
                Result.failure(e)
            }
            result.fold({ reply.resolve(it) }, { reply.reject("$name failed") })
        }
    }

    /** The view is going: synchronous, never blocking (the UI thread). */
    fun close() {
        if (!closed.compareAndSet(false, true)) return
        inFlight.get()?.cancel()
        val released = CountDownLatch(1)
        try {
            storage.executor.execute {
                try {
                    if (acquired) storage.lock.withLock { storage.areas.release(dataDir) }
                    acquired = false
                } finally {
                    released.countDown()
                }
            }
        } catch (e: RejectedExecutionException) {
            released.countDown()
        }
        try {
            storage.io.execute { released.await(10, TimeUnit.SECONDS) }
        } catch (e: RejectedExecutionException) {
        }
    }

    internal fun process(name: String, data: Any?): Map<String, Any?> {
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("$name takes an object")
        if (closed.get()) return StorageWire.failure(StorageError("closed", "This Mini App is closing."))
        val area = if (acquired) storage.areas.get(dataDir) else storage.areas.acquire(dataDir).also { acquired = true }
        val path = request["path"] as? String ?: request["from"] as? String ?: request["db"] as? String
        return try {
            StorageWire.ok(run(area, name, request))
        } catch (e: StorageError) {
            StorageWire.failure(e)
        } catch (e: IOException) {
            StorageWire.failure(StorageError("io", "Couldn't read or write ${AppFilePaths.quote(path ?: "")}.", path))
        } catch (e: SecurityException) {
            StorageWire.failure(StorageError("io", "Couldn't read or write ${AppFilePaths.quote(path ?: "")}.", path))
        }
    }

    private fun run(area: AppDataArea, name: String, r: Map<*, *>): Any? {
        val files = area.files
        val limits = files.limits
        return when (name) {
            "morph0.files.read" -> {
                val bytes = files.readBytes(r.str("path"), r.long("offset"), r.long("length"))
                if (r["encoding"] == "base64") Base64.getEncoder().encodeToString(bytes) else String(bytes, Charsets.UTF_8)
            }
            "morph0.files.write" -> {
                val path = r.str("path")
                val text = r.str("data")
                if (r["encoding"] == "utf8" && text.length > limits.maxCallBytes) throw tooLargeWrite(files, path)
                val bytes = if (r["encoding"] == "base64") Base64.getDecoder().decode(text) else text.toByteArray(Charsets.UTF_8)
                files.write(path, bytes, r["append"] == true)
                null
            }
            "morph0.files.list" -> files.list(r.str("path"), r["recursive"] == true).map { it.toMap() }
            "morph0.files.stat" -> files.stat(r.str("path"))?.toMap()
            "morph0.files.mkdir" -> files.mkdir(r.str("path")).let { null }
            "morph0.files.move" -> files.move(r.str("from"), r.str("to")).let { null }
            "morph0.files.delete" -> files.delete(r.str("path"), r["recursive"] == true)
            "morph0.sqlite.open" -> {
                val db = r.str("db")
                val rel = AppFilePaths.dbPath(db)
                area.connection(rel, db, create = true)
                mapOf("name" to rel)
            }
            "morph0.sqlite.exec" -> sql { cancel -> area.exec(dbPath(r), r.str("db"), r.str("sql"), cancel) }.let { null }
            "morph0.sqlite.query" -> {
                val mode = when (r["rows"]) {
                    "all" -> RowMode.ALL
                    "first" -> RowMode.FIRST
                    "none" -> RowMode.NONE
                    else -> throw IllegalArgumentException("rows")
                }
                val params = StorageWire.params(r["params"])
                StorageWire.result(sql { cancel -> area.query(dbPath(r), r.str("db"), r.str("sql"), params, ResultLimits(mode, limits.maxSqlRows, limits.maxSqlResultBytes), cancel) })
            }
            "morph0.sqlite.batch" -> {
                val statements = (r["statements"] as? List<*> ?: throw IllegalArgumentException("statements")).map {
                    val s = it as? Map<*, *> ?: throw IllegalArgumentException("statement")
                    s.str("sql") to StorageWire.params(s["params"])
                }
                val all = ResultLimits(RowMode.ALL, limits.maxSqlRows, limits.maxSqlResultBytes)
                sql { cancel -> area.batch(dbPath(r), r.str("db"), statements, all, cancel) }.map(StorageWire::result)
            }
            "morph0.sqlite.close" -> area.close(dbPath(r)).let { null }
            else -> throw IllegalArgumentException("unknown call $name")
        }
    }

    /** A statement run cancellable by [close]. */
    private fun <T> sql(work: (SqlCancel) -> T): T {
        val cancel = SqlCancel()
        inFlight.set(cancel)
        try {
            if (closed.get()) cancel.cancel()
            return work(cancel)
        } finally {
            inFlight.set(null)
        }
    }

    private fun dbPath(r: Map<*, *>) = AppFilePaths.dbPath(r.str("db"))

    private fun tooLargeWrite(files: AppFileArea, path: String) =
        StorageError("too_large", "More than ${files.limits.maxCallBytes / (1024 * 1024)} MiB in one write: write big files in parts with { append: true }.", path)
}

internal fun Map<*, *>.str(key: String): String = this[key] as? String ?: throw IllegalArgumentException("missing $key")

internal fun Map<*, *>.long(key: String): Long? {
    val n = this[key] ?: return null
    require(n is Number && n.toDouble() >= 0 && n.toDouble() == Math.floor(n.toDouble())) { "invalid $key" }
    return n.toLong()
}
