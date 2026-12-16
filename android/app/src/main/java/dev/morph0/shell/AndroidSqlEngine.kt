package dev.morph0.shell

import android.database.Cursor
import android.database.sqlite.SQLiteBlobTooBigException
import android.database.sqlite.SQLiteCursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseCorruptException
import android.database.sqlite.SQLiteException
import android.database.sqlite.SQLiteFullException
import android.database.sqlite.SQLiteQuery
import android.os.Build
import android.os.CancellationSignal
import android.os.OperationCanceledException
import java.io.File

/**
 * [SqlEngine] over Android's platform SQLite (`android.database.sqlite`). Opened with the DELETE rollback journal
 * (Android would otherwise pick "compatibility WAL" and keep -wal/-shm beside the file), no android_metadata
 * table, foreign keys on, and an error handler that does nothing: the default one deletes a damaged file.
 *
 * Statements run through `rawQueryWithFactory`, whose factory binds typed values (rawQuery binds only strings);
 * stepping the cursor once executes a statement that returns no rows too.
 */
object AndroidSqlEngine : SqlEngine {
    override fun open(file: File): SqlConnection = try {
        val db = if (Build.VERSION.SDK_INT >= 28) {
            SQLiteDatabase.openDatabase(
                file,
                SQLiteDatabase.OpenParams.Builder()
                    .addOpenFlags(SQLiteDatabase.CREATE_IF_NECESSARY or SQLiteDatabase.NO_LOCALIZED_COLLATORS)
                    .setErrorHandler { }
                    .setJournalMode("DELETE")
                    .setSynchronousMode("FULL")
                    .build(),
            )
        } else {
            SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.CREATE_IF_NECESSARY or SQLiteDatabase.NO_LOCALIZED_COLLATORS) { }.also {
                it.disableWriteAheadLogging()
                it.rawQuery("PRAGMA journal_mode=DELETE", null).use { c -> c.moveToFirst() }
            }
        }
        db.setForeignKeyConstraintsEnabled(true)
        Connection(db)
    } catch (e: Exception) {
        throw mapped(e)
    }

    private class Connection(private val db: SQLiteDatabase) : SqlConnection {
        override val isOpen: Boolean get() = db.isOpen

        override fun statement(sql: String, params: List<SqlValue>, limits: ResultLimits, cancel: SqlCancel): StatementResult {
            val signal = CancellationSignal()
            cancel.onCancel { signal.cancel() }
            try {
                val before = longFor("SELECT total_changes()")
                val factory = SQLiteDatabase.CursorFactory { _, driver, editTable, query ->
                    bind(query, params)
                    SQLiteCursor(driver, editTable, query)
                }
                val rows = ResultRows(limits)
                val columns: List<String>
                db.rawQueryWithFactory(factory, sql, emptyArray(), "", signal).use { cursor ->
                    columns = cursor.columnNames.toList()
                    var more = cursor.moveToFirst()
                    while (more && rows.wantsMore()) {
                        if (!rows.add(row(cursor))) break
                        more = cursor.moveToNext()
                    }
                }
                val changes = longFor("SELECT total_changes()") - before
                return StatementResult(columns, rows.rows, changes, longFor("SELECT last_insert_rowid()"), rows.truncated)
            } catch (e: Exception) {
                throw mapped(e)
            } finally {
                cancel.onCancel(null)
            }
        }

        override fun <T> transaction(work: () -> T): T {
            try {
                db.beginTransaction()
            } catch (e: Exception) {
                throw mapped(e)
            }
            try {
                val result = work()
                db.setTransactionSuccessful()
                return result
            } finally {
                try {
                    db.endTransaction()
                } catch (e: Exception) {
                    throw mapped(e)
                }
            }
        }

        override fun setMaxBytes(bytes: Long) {
            try {
                db.setMaximumSize(bytes)
            } catch (e: Exception) {
                throw mapped(e)
            }
        }

        override fun close() = db.close()

        private fun longFor(sql: String): Long = db.rawQuery(sql, null).use { c -> c.moveToFirst(); c.getLong(0) }

        private fun bind(query: SQLiteQuery, params: List<SqlValue>) {
            for ((i, value) in params.withIndex()) {
                val at = i + 1
                when (value) {
                    SqlValue.Null -> query.bindNull(at)
                    is SqlValue.Integer -> query.bindLong(at, value.v)
                    is SqlValue.Real -> query.bindDouble(at, value.v)
                    is SqlValue.Text -> query.bindString(at, value.v)
                    is SqlValue.Blob -> query.bindBlob(at, value.v)
                }
            }
        }

        private fun row(cursor: Cursor): List<SqlValue> = (0 until cursor.columnCount).map { i ->
            when (cursor.getType(i)) {
                Cursor.FIELD_TYPE_NULL -> SqlValue.Null
                Cursor.FIELD_TYPE_INTEGER -> SqlValue.Integer(cursor.getLong(i))
                Cursor.FIELD_TYPE_FLOAT -> SqlValue.Real(cursor.getDouble(i))
                Cursor.FIELD_TYPE_BLOB -> SqlValue.Blob(cursor.getBlob(i))
                else -> SqlValue.Text(cursor.getString(i))
            }
        }
    }

    private fun mapped(e: Exception): Exception = when {
        e is StorageError -> e
        e is SQLiteFullException -> StorageError("quota", "The database is full.")
        Build.VERSION.SDK_INT >= 28 && e is SQLiteBlobTooBigException -> tooBigRow()
        e is OperationCanceledException -> StorageError("closed", "This Mini App is closing: the statement was stopped.")
        e is SQLiteDatabaseCorruptException -> StorageError("sqlite", "The database is damaged or isn't a SQLite database.")
        e is SQLiteException -> StorageError("sqlite", sqliteMessage(e))
        e is IllegalStateException && e.message.orEmpty().contains("window", ignoreCase = true) -> tooBigRow()
        // Android's own checks: more parameters than placeholders, a closed database.
        e is IllegalArgumentException -> StorageError("sqlite", e.message ?: "The statement was refused.")
        e is IllegalStateException -> StorageError("closed", "This database is closed: open it again.")
        else -> e
    }

    private fun tooBigRow() = StorageError("too_large", "A row is over ~2 MB, too big to read: keep big data in files.")

    /** SQLite's message without Android's suffix (" (code 1 SQLITE_ERROR[1])", "while compiling: …"). */
    private fun sqliteMessage(e: SQLiteException): String {
        val text = e.message ?: "SQLite refused the statement."
        return text.substringBefore(" (code ").substringBefore(", while compiling").trim().ifEmpty { text }
    }
}
