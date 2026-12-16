package dev.morph0.shell

import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.util.Base64
import java.util.Timer
import java.util.TimerTask
import kotlin.concurrent.withLock

private val APP_ID = Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$")

/** How long the Agent's app_sql may run before it's stopped. */
internal const val AGENT_SQL_TIMEOUT_MS = 30_000L

/**
 * The Agent's app_files and app_sql (#60): `appData.*` on the Host's channel, over a Mini App's own files and
 * databases, as `runtime.writeData` is over its localStorage. `draft` is the Draft data (needs a Draft), `stable`
 * the persistent data (seed data too, for an app that has only a Draft).
 *
 * Writes, deletes and SQL are refused (`busy`) while a view uses that data folder ([usesStorage], checked on the UI
 * thread before anything is queued); lists and reads run between the view's own calls on the storage thread.
 */
internal fun registerAppFileCalls(
    router: HostCallRouter,
    store: HostFileStore,
    storage: AppStorage,
    usesStorage: (File) -> Boolean,
    sqlTimeoutMs: Long = AGENT_SQL_TIMEOUT_MS,
) {
    val sqlTimer by lazy { Timer("morph0-agent-sql", true) }
    fun on(name: String, changes: Boolean, work: (AppDataArea, Map<*, *>, String) -> Any?) {
        router.register(name) { data, reply ->
            val request = data as? Map<*, *> ?: throw IllegalArgumentException("$name takes an object")
            val app = request.str("app")
            require(app.length <= 40 && APP_ID.matches(app)) { "invalid app" }
            val draft = when (request["version"]) {
                "draft" -> true
                "stable" -> false
                else -> throw IllegalArgumentException("invalid version")
            }
            val root = "apps/$app"
            val dir = store.resolve("$root/${if (draft) "draft-data" else "data"}")
            val where = if (draft) "the Draft data" else "the persistent data"
            if (changes && usesStorage(dir)) {
                reply.resolve(StorageWire.failure(StorageError("busy", "This version is running. Close it or wait for its preview run to end, then try again.")))
                return@register
            }
            storage.executor.execute {
                val result = try {
                    storage.lock.withLock {
                        when {
                            !store.resolve("$root/app.json").isFile -> StorageWire.failure(StorageError("not_found", "No Mini App with id $app."))
                            draft && !store.resolve("$root/draft").isDirectory -> StorageWire.failure(StorageError("not_found", "This Mini App has no Draft."))
                            else -> {
                                // As LocalStorageFiles.update does: seed data for an app with only a Draft, or a Draft begun with no data.
                                dir.mkdirs()
                                StorageWire.ok(storage.withArea(dir) { work(it, request, where) })
                            }
                        }
                    }
                } catch (e: StorageError) {
                    StorageWire.failure(e)
                } catch (e: IOException) {
                    StorageWire.failure(StorageError("io", "Couldn't read or write the Mini App's files."))
                } catch (e: IllegalArgumentException) {
                    null
                }
                if (result == null) reply.reject("$name failed") else reply.resolve(result)
            }
        }
    }

    on("appData.list", changes = false) { area, r, _ ->
        val all = area.files.list(r["path"] as? String ?: "", recursive = true)
        mapOf(
            "entries" to all.take(AppStorageLimits.MAX_AGENT_LIST).map { mapOf("path" to it.path, "type" to it.type, "size" to it.size, "modified" to it.modified) },
            "truncated" to (all.size > AppStorageLimits.MAX_AGENT_LIST),
        )
    }

    on("appData.read", changes = false) { area, r, _ ->
        val path = r.str("path")
        val base64 = r["encoding"] == "base64"
        val offset = r.long("offset") ?: 0L
        val info = area.files.stat(path)
        // Nothing there, or a directory: the read's own error.
        if (info == null || info.type != "file") area.files.readBytes(path, 0, 0)
        val size = info!!.size
        val max = if (base64) AppStorageLimits.MAX_AGENT_READ_BASE64_BYTES else AppStorageLimits.MAX_AGENT_READ_BYTES
        val start = offset.coerceAtMost(size)
        var bytes = area.files.readBytes(path, start, minOf(max.toLong(), size - start))
        val data = if (base64) {
            Base64.getEncoder().encodeToString(bytes)
        } else {
            if (start + bytes.size < size) bytes = utf8Whole(bytes)
            decodeUtf8(bytes) ?: throw StorageError("unsupported", "${AppFilePaths.quote(path)} isn't UTF-8 text (from byte $start): read it with encoding base64.", path)
        }
        mapOf("data" to data, "encoding" to (if (base64) "base64" else "utf8"), "size" to size, "offset" to start, "bytesRead" to bytes.size)
    }

    on("appData.write", changes = true) { area, r, _ ->
        val content = r.str("content")
        val bytes = if (r["encoding"] == "base64") Base64.getDecoder().decode(content) else content.toByteArray(Charsets.UTF_8)
        area.files.write(r.str("path"), bytes, r["append"] == true)
        null
    }

    on("appData.delete", changes = true) { area, r, _ -> area.files.delete(r.str("path"), r["recursive"] == true) }

    on("appData.sql", changes = true) { area, r, where ->
        val db = r.str("db")
        val rel = AppFilePaths.dbPath(db)
        val params = (r["params"] as? List<*>)?.let(StorageWire::params)
        val limits = ResultLimits(RowMode.ALL, AppStorageLimits.MAX_AGENT_SQL_ROWS, AppStorageLimits.MAX_SQL_RESULT_BYTES, truncate = true)
        // The Agent's SQL has no view to close: a runaway query (a recursive CTE) would hold the storage thread, and
        // the Host's copies of apps/ behind its lock, for good. Stop it after a while; nothing of it is kept.
        val cancel = SqlCancel()
        val stop = object : TimerTask() {
            override fun run() = cancel.cancel()
        }
        sqlTimer.schedule(stop, sqlTimeoutMs)
        val result = try {
            area.script(rel, db, r.str("sql"), params, limits, cancel)
        } catch (e: StorageError) {
            if (cancel.isCancelled && e.code == "closed") {
                throw StorageError("sqlite", "The SQL ran over ${sqlTimeoutMs / 1000} s and was stopped; nothing it did was kept. Add LIMIT, or check a recursive query ends.", db)
            }
            if (e.code == "not_found" && area.files.lstat(rel) == null) {
                throw StorageError("not_found", "No database $rel in $where: list the files with app_files, or CREATE a table to make one.", db)
            }
            throw e
        } finally {
            stop.cancel()
        }
        mapOf(
            "columns" to result.columns,
            "rows" to result.rows.map { row -> row.map(StorageWire::agentCell) },
            "truncated" to result.truncated,
            "changes" to result.changes,
            "lastInsertRowid" to StorageWire.rowid(result.lastInsertRowid),
        )
    }
}

/** [bytes] without a character cut off at its end (a read stopped mid-character). */
internal fun utf8Whole(bytes: ByteArray): ByteArray {
    var i = bytes.size
    var back = 0
    while (i > 0 && back < 3 && (bytes[i - 1].toInt() and 0xC0) == 0x80) {
        i--
        back++
    }
    if (i == 0) return bytes
    val lead = bytes[i - 1].toInt() and 0xFF
    val length = when {
        lead < 0x80 -> 1
        lead >= 0xF0 -> 4
        lead >= 0xE0 -> 3
        lead >= 0xC0 -> 2
        else -> 1
    }
    return if (back + 1 < length) bytes.copyOf(i - 1) else bytes
}

private fun decodeUtf8(bytes: ByteArray): String? = try {
    Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString()
} catch (e: CharacterCodingException) {
    null
}
