package dev.morph0.shell

import java.io.Closeable
import java.io.File

/** One SQLite value, engine-agnostic. */
sealed interface SqlValue {
    object Null : SqlValue
    data class Integer(val v: Long) : SqlValue
    data class Real(val v: Double) : SqlValue
    data class Text(val v: String) : SqlValue
    class Blob(val v: ByteArray) : SqlValue
}

/** Which rows a statement's caller wants: every one (run as a query), the first (get), or none (run). */
enum class RowMode { ALL, FIRST, NONE }

/**
 * How many rows and bytes of values ([SqlValue] text in UTF-8 bytes, blobs their bytes, others 8) a statement
 * may answer. Past either: `too_large`, or with [truncate] the rows so far and [StatementResult.truncated].
 */
data class ResultLimits(val mode: RowMode, val maxRows: Int, val maxBytes: Long, val truncate: Boolean = false)

class StatementResult(
    val columns: List<String>,
    val rows: List<List<SqlValue>>,
    val changes: Long,
    val lastInsertRowid: Long,
    val truncated: Boolean = false,
)

/** Ends a running statement from another thread (a view closing): it then fails `closed`. */
class SqlCancel {
    private var cancelled = false
    private var onCancel: (() -> Unit)? = null

    @Synchronized
    fun cancel() {
        if (cancelled) return
        cancelled = true
        onCancel?.invoke()
    }

    /** The engine's way to stop its statement; called at once if already cancelled. */
    @Synchronized
    fun onCancel(stop: (() -> Unit)?) {
        onCancel = stop
        if (cancelled && stop != null) stop()
    }

    val isCancelled: Boolean @Synchronized get() = cancelled
}

/** SQLite databases: Android's platform SQLite on the device ([AndroidSqlEngine]), sqlite-jdbc in JVM tests. */
interface SqlEngine {
    /**
     * Opens (or creates) the database at [file]: rollback journal DELETE (no -wal/-shm kept beside it), foreign
     * keys on, and a damaged file never deleted.
     */
    fun open(file: File): SqlConnection
}

/**
 * One open database. Engines map their failures to [StorageError]: `quota` (the page cap of [setMaxBytes]),
 * `too_large` (a row too big to read), `closed` (cancelled), `sqlite` (SQLite's own message).
 */
interface SqlConnection : Closeable {
    /** Runs one statement with its positional parameters. Its changes are SQLite's total_changes() difference. */
    fun statement(sql: String, params: List<SqlValue>, limits: ResultLimits, cancel: SqlCancel): StatementResult
    /** [work] in one transaction: committed when it returns, rolled back when it throws. */
    fun <T> transaction(work: () -> T): T
    /** The database may grow to about this many bytes (SQLite's max_page_count). */
    fun setMaxBytes(bytes: Long)
    val isOpen: Boolean
}

/** Collects a statement's rows within its [ResultLimits]. Shared by the engines. */
class ResultRows(private val limits: ResultLimits) {
    val rows = mutableListOf<List<SqlValue>>()
    private var bytes = 0L
    var truncated = false
        private set

    /** Whether to read another row. */
    fun wantsMore(): Boolean = when (limits.mode) {
        RowMode.NONE -> false
        RowMode.FIRST -> rows.isEmpty()
        RowMode.ALL -> !truncated
    }

    /** Adds a row; past the limits, `too_large` or (truncating) the end. Returns false when no more rows fit. */
    fun add(row: List<SqlValue>): Boolean {
        val size = row.sumOf { sizeOf(it) }
        if (rows.size >= limits.maxRows || bytes + size > limits.maxBytes) {
            if (limits.truncate) {
                truncated = true
                return false
            }
            throw StorageError(
                "too_large",
                if (rows.size >= limits.maxRows) "The result is over ${limits.maxRows} rows: add LIMIT/OFFSET and read it in pages."
                else "The result is over ${limits.maxBytes / (1024 * 1024)} MiB: add LIMIT/OFFSET and read it in pages.",
            )
        }
        rows += row
        bytes += size
        return true
    }

    private fun sizeOf(v: SqlValue): Long = when (v) {
        is SqlValue.Text -> v.v.toByteArray(Charsets.UTF_8).size.toLong()
        is SqlValue.Blob -> v.v.size.toLong()
        else -> 8
    }
}
