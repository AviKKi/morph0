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
 * `QuotaExceededError`; this checks again for a Mini App that calls `host.call` itself.
 *
 * Not thread-safe on its own terms beyond `@Synchronized`: the shell runs every call on one I/O thread.
 */
class LocalStorageFiles(private val dir: File, private val quota: Long = QUOTA_BYTES) {
    /** A write refused: past the quota, or a key too long to name a file. */
    class Refused(message: String) : IOException(message)

    /** Bytes in use, from disk on first need and after every [load]. */
    private var used: Long? = null

    /** Every key and its value. */
    @Synchronized
    fun load(): Map<String, String> {
        val items = linkedMapOf<String, String>()
        var bytes = 0L
        for (file in keyFiles()) {
            val key = keyOf(file.name) ?: continue
            val value = file.readText()
            items[key] = value
            bytes += utf8(key) + file.length()
        }
        used = bytes
        return items
    }

    @Synchronized
    fun set(key: String, value: String) {
        val keyBytes = utf8(key)
        if (keyBytes > MAX_KEY_BYTES) throw Refused("localStorage keys are at most $MAX_KEY_BYTES bytes")
        val file = File(dir, fileName(key))
        val bytes = value.toByteArray(Charsets.UTF_8)
        val before = used()
        val next = before - (if (file.isFile) keyBytes + file.length() else 0L) + keyBytes + bytes.size
        if (next > quota && next > before) throw Refused("past this Mini App's $quota byte localStorage quota")
        dir.mkdirs()
        // Written beside it, then renamed over it: a crash leaves the old value or the new, never half.
        val tmp = File(dir, ".${file.name.take(32)}.${System.nanoTime()}.tmp")
        try {
            tmp.writeBytes(bytes)
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        } finally {
            tmp.delete()
        }
        used = next
    }

    @Synchronized
    fun remove(key: String) {
        val file = File(dir, fileName(key))
        if (!file.isFile) return
        val freed = utf8(key) + file.length()
        if (!file.delete()) throw IOException("could not remove a localStorage key")
        used = used?.minus(freed)
    }

    @Synchronized
    fun clear() {
        for (file in keyFiles()) if (keyOf(file.name) != null && !file.delete()) throw IOException("could not clear localStorage")
        used = 0
    }

    private fun used(): Long = used ?: run { load(); used!! }

    private fun keyFiles(): List<File> = dir.listFiles()?.filter { it.isFile && it.name.startsWith("k") }?.sortedBy { it.name }.orEmpty()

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

    companion object {
        /** Every call this answers: what a Mini App view's router installs. */
        val NAMES = listOf("morph0.storage.load", "morph0.storage.set", "morph0.storage.remove", "morph0.storage.clear")
    }
}
