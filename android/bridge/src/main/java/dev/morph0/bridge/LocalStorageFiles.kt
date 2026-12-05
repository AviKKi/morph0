package dev.morph0.bridge

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.Base64

/**
 * One Mini App version's `localStorage` on disk: one file per key in [dir], the folder the Host chose
 * for the view from the app id (`apps/<id>/data`, or `apps/<id>/draft-data` for a Draft). A key's file
 * is `k` + base64url(UTF-8 key), unpadded (packages/app-store `dataKeyFile`), so any key names a file
 * inside [dir] and the app-store reads the same data back for the Agent. Other files in [dir] (NSH's
 * own `storage.json`) are left alone.
 *
 * [quota] bytes (UTF-8, keys and values) per folder. The Mini App's JS checks it first and throws
 * `QuotaExceededError`; this checks again for a Mini App that calls `host.call` itself. Usage is
 * measured on disk at each write, so views sharing a folder, and the Host copying Draft data into it,
 * never leave it stale.
 *
 * [dir] is made by the runtime when it opens the view. Once it is gone (Keep or Discard threw the Draft
 * data away, the Mini App was deleted), writes are refused rather than bringing it back.
 *
 * The shell runs every call on its one I/O thread; `@Synchronized` covers any other caller.
 */
class LocalStorageFiles(private val dir: File, private val quota: Long = QUOTA_BYTES) {
    /** A write refused: past the quota, a key too long to name a file, or the folder gone. */
    class Refused(message: String) : IOException(message)

    /** Every key and its value. */
    @Synchronized
    fun load(): Map<String, String> {
        val items = linkedMapOf<String, String>()
        for ((key, file) in keyFiles()) items[key] = file.readText()
        return items
    }

    /** A Host edit compares and updates one key on the same I/O queue as the Mini App. */
    @Synchronized
    fun update(key: String, expected: String?, value: String?): Boolean {
        checkKey(key)
        val file = File(dir, fileName(key))
        val current = if (file.isFile) file.readText() else null
        // A retry after a saved update can succeed without writing the same value again.
        if (current == value) return true
        if (current != expected) return false
        if (value == null) {
            remove(key)
        } else {
            if (!dir.isDirectory && !dir.mkdirs()) throw IOException("could not create a localStorage directory")
            set(key, value)
        }
        return true
    }

    @Synchronized
    fun set(key: String, value: String) {
        checkKey(key)
        val keyBytes = utf8(key)
        if (!dir.isDirectory) throw Refused("this view's data folder is gone")
        val file = File(dir, fileName(key))
        val bytes = value.toByteArray(Charsets.UTF_8)
        val before = keyFiles().sumOf { (k, f) -> utf8(k) + f.length() }
        val next = before - (if (file.isFile) keyBytes + file.length() else 0L) + keyBytes + bytes.size
        if (next > quota && next > before) throw Refused("past this Mini App's $quota byte localStorage quota")
        // Written beside it, then renamed over it: a crash leaves the old value or the new, never half.
        val tmp = File(dir, ".${file.name.take(32)}.${System.nanoTime()}.tmp")
        try {
            tmp.writeBytes(bytes)
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        } finally {
            tmp.delete()
        }
    }

    @Synchronized
    fun remove(key: String) {
        val file = File(dir, fileName(key))
        if (file.isFile && !file.delete()) throw IOException("could not remove a localStorage key")
    }

    @Synchronized
    fun clear() {
        for ((_, file) in keyFiles()) if (!file.delete()) throw IOException("could not clear localStorage")
    }

    private fun checkKey(key: String) {
        if (utf8(key) > MAX_KEY_BYTES) throw Refused("localStorage keys are at most $MAX_KEY_BYTES bytes")
    }

    /** The key files in [dir], by key; other files (NSH's `storage.json`, temp files) left out. */
    private fun keyFiles(): List<Pair<String, File>> =
        dir.listFiles().orEmpty().filter { it.isFile }.mapNotNull { f -> keyOf(f.name)?.let { it to f } }.sortedBy { it.second.name }

    companion object {
        /** packages/contracts `STORAGE_QUOTA_BYTES`. */
        const val QUOTA_BYTES = 5L * 1024 * 1024
        /** The longest key (UTF-8 bytes) whose file name fits in 255 bytes. */
        const val MAX_KEY_BYTES = 190

        private val KEY_FILE = Regex("^k[A-Za-z0-9_-]*$")

        fun fileName(key: String): String = "k" + Base64.getUrlEncoder().withoutPadding().encodeToString(key.toByteArray(Charsets.UTF_8))

        /** The key a file name holds, or null for any other file. */
        fun keyOf(name: String): String? {
            if (!KEY_FILE.matches(name) || name.length % 4 == 2) return null
            val key = try {
                String(Base64.getUrlDecoder().decode(name.substring(1)), Charsets.UTF_8)
            } catch (e: IllegalArgumentException) {
                return null
            }
            // Only the one name a key has: no second file for the same key.
            return key.takeIf { fileName(it) == name }
        }

        private fun utf8(text: String): Long = text.toByteArray(Charsets.UTF_8).size.toLong()
    }
}

/**
 * The Kotlin side of one Mini App view's `morph0.storage.*` calls (packages/contracts
 * schemas/host-calls.json), over its [LocalStorageFiles]. Storage is always granted: no consent, no
 * Capability check, no settings toggle. Replies are the Bridge's shaped JSON (`{ ok: true, value }`);
 * a refused write throws, which the shell turns into a rejection carrying only the call's name.
 */
class StorageCalls(private val files: LocalStorageFiles) {
    fun load(data: Any?): Any? = ok(files.load())

    fun set(data: Any?): Any? {
        val request = request(data, "morph0.storage.set")
        files.set(request.str("key"), request.str("value"))
        return ok(null)
    }

    fun remove(data: Any?): Any? {
        files.remove(request(data, "morph0.storage.remove").str("key"))
        return ok(null)
    }

    fun clear(data: Any?): Any? {
        files.clear()
        return ok(null)
    }

    private fun ok(value: Any?) = mapOf("ok" to true, "value" to value)

    private fun request(data: Any?, name: String) = data as? Map<*, *> ?: throw IllegalArgumentException("$name takes an object")

    private fun Map<*, *>.str(key: String): String = this[key] as? String ?: throw IllegalArgumentException("missing $key")
}
