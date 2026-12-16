package dev.morph0.shell

import org.sqlite.SQLiteErrorCode
import org.sqlite.SQLiteException
import java.io.File
import java.sql.Connection
import java.sql.DriverManager
import java.sql.SQLException

/**
 * [SqlEngine] for JVM tests: sqlite-jdbc with the device's open settings (DELETE journal, foreign keys on), typed
 * binds, and the same failures as [AndroidSqlEngine]. It proves the engine-agnostic code, not Android's SQLite:
 * AndroidStorageTest does that on a device.
 */
object JdbcSqlEngine : SqlEngine {
    override fun open(file: File): SqlConnection = try {
        val connection = DriverManager.getConnection("jdbc:sqlite:${file.path}")
        connection.createStatement().use { s ->
            s.executeQuery("PRAGMA journal_mode=DELETE").close()
            s.execute("PRAGMA foreign_keys=ON")
            s.execute("PRAGMA synchronous=FULL")
        }
        JdbcConnection(connection)
    } catch (e: SQLException) {
        throw mapped(e)
    }

    private class JdbcConnection(private val connection: Connection) : SqlConnection {
        override val isOpen: Boolean get() = !connection.isClosed

        override fun statement(sql: String, params: List<SqlValue>, limits: ResultLimits, cancel: SqlCancel): StatementResult {
            try {
                val before = longFor("SELECT total_changes()")
                val rows = ResultRows(limits)
                var columns = emptyList<String>()
                connection.prepareStatement(sql).use { statement ->
                    cancel.onCancel { statement.cancel() }
                    try {
                        for ((i, value) in params.withIndex()) {
                            val at = i + 1
                            when (value) {
                                SqlValue.Null -> statement.setNull(at, java.sql.Types.NULL)
                                is SqlValue.Integer -> statement.setLong(at, value.v)
                                is SqlValue.Real -> statement.setDouble(at, value.v)
                                is SqlValue.Text -> statement.setString(at, value.v)
                                is SqlValue.Blob -> statement.setBytes(at, value.v)
                            }
                        }
                        if (statement.execute()) {
                            statement.resultSet.use { rs ->
                                val meta = rs.metaData
                                columns = (1..meta.columnCount).map { meta.getColumnLabel(it) }
                                while (rows.wantsMore() && rs.next()) {
                                    val row = (1..columns.size).map { i ->
                                        when (val v = rs.getObject(i)) {
                                            null -> SqlValue.Null
                                            is Int -> SqlValue.Integer(v.toLong())
                                            is Long -> SqlValue.Integer(v)
                                            is Double -> SqlValue.Real(v)
                                            is Float -> SqlValue.Real(v.toDouble())
                                            is ByteArray -> SqlValue.Blob(v)
                                            else -> SqlValue.Text(v.toString())
                                        }
                                    }
                                    if (!rows.add(row)) break
                                }
                            }
                        }
                    } finally {
                        cancel.onCancel(null)
                    }
                }
                val changes = longFor("SELECT total_changes()") - before
                return StatementResult(columns, rows.rows, changes, longFor("SELECT last_insert_rowid()"), rows.truncated)
            } catch (e: SQLException) {
                throw mapped(e)
            }
        }

        override fun <T> transaction(work: () -> T): T {
            try {
                connection.autoCommit = false
            } catch (e: SQLException) {
                throw mapped(e)
            }
            try {
                val result = work()
                connection.commit()
                return result
            } catch (e: Throwable) {
                try {
                    connection.rollback()
                } catch (_: SQLException) {
                }
                throw if (e is SQLException) mapped(e) else e
            } finally {
                try {
                    connection.autoCommit = true
                } catch (_: SQLException) {
                }
            }
        }

        override fun setMaxBytes(bytes: Long) {
            val pageSize = longFor("PRAGMA page_size")
            val pages = bytes / pageSize + if (bytes % pageSize != 0L) 1 else 0
            connection.createStatement().use { it.executeQuery("PRAGMA max_page_count = $pages").close() }
        }

        override fun close() = connection.close()

        private fun longFor(sql: String): Long = connection.createStatement().use { s -> s.executeQuery(sql).use { it.next(); it.getLong(1) } }
    }

    private fun mapped(e: SQLException): StorageError {
        val code = (e as? SQLiteException)?.resultCode?.code?.and(0xff)
        return when (code) {
            SQLiteErrorCode.SQLITE_FULL.code -> StorageError("quota", "The database is full.")
            SQLiteErrorCode.SQLITE_INTERRUPT.code -> StorageError("closed", "This Mini App is closing: the statement was stopped.")
            SQLiteErrorCode.SQLITE_NOTADB.code, SQLiteErrorCode.SQLITE_CORRUPT.code -> StorageError("sqlite", "The database is damaged or isn't a SQLite database.")
            else -> StorageError("sqlite", sqliteMessage(e))
        }
    }

    /** "[SQLITE_ERROR] SQL error or missing database (no such table: t)" → "no such table: t", as Android words it. */
    private fun sqliteMessage(e: SQLException): String {
        val text = e.message ?: "SQLite refused the statement."
        val inner = Regex("\\((.*)\\)\\s*$", RegexOption.DOT_MATCHES_ALL).find(text)?.groupValues?.get(1)
        return inner ?: text
    }
}
