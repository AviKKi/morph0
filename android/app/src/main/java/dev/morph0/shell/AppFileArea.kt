package dev.morph0.shell

import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption

/** packages/contracts src/app-data.ts: the same numbers. */
object AppStorageLimits {
    const val FILES_QUOTA_BYTES = 100L * 1024 * 1024
    const val MAX_FILE_CALL_BYTES = 8 * 1024 * 1024
    const val MAX_FILE_ENTRIES = 10_000
    const val MAX_SQL_ROWS = 10_000
    const val MAX_SQL_RESULT_BYTES = 8L * 1024 * 1024
    const val MAX_SQL_LENGTH = 1_000_000
    const val MAX_SQL_PARAMS = 999
    const val MAX_SQL_BATCH = 1000
    const val MAX_OPEN_DATABASES = 16
    const val MAX_AGENT_READ_BYTES = 64 * 1024
    const val MAX_AGENT_READ_BASE64_BYTES = 48 * 1024
    const val MAX_AGENT_LIST = 500
    const val MAX_AGENT_SQL_ROWS = 100
    const val MAX_AGENT_WRITE_CHARS = 1_048_576

    /** The limits one area enforces: tests inject small ones. */
    data class Values(
        val quota: Long = FILES_QUOTA_BYTES,
        val maxCallBytes: Int = MAX_FILE_CALL_BYTES,
        val maxEntries: Int = MAX_FILE_ENTRIES,
        val maxSqlRows: Int = MAX_SQL_ROWS,
        val maxSqlResultBytes: Long = MAX_SQL_RESULT_BYTES,
        val maxOpenDatabases: Int = MAX_OPEN_DATABASES,
    )

    val DEFAULT = Values()
}

/** One entry of a listing or a stat, as morph0.d.ts's `FileInfo`. */
data class FileInfo(val name: String, val path: String, val type: String, val size: Long, val modified: Long) {
    fun toMap(): Map<String, Any?> = mapOf("name" to name, "path" to path, "type" to type, "size" to size, "modified" to modified)
}

/**
 * A Mini App's own files (#60): everything under `[dataDir]/files/`, by logical path ([AppFilePaths]). [dataDir]
 * (`apps/<id>/data` or `draft-data`) comes from the Host only, so no call can name another app's files.
 *
 * Every path is walked from the root with lstat: a link or special file anywhere is refused, never followed, and
 * a file with another hard link is never read or written. Reads and appends open with NOFOLLOW and check the
 * opened file is the one walked to; a replace writes a hidden temp file beside the target and renames it over.
 * Listings skip hidden names (the temp files) and links.
 *
 * [usage] and [entries] (every regular file's bytes and every entry under `files/`) are measured once
 * ([measure]) and then kept exact by every change, so the quota needs no walk. Not thread-safe: the storage
 * thread only. [beforeChange] hears each logical path a write, move or delete is about to touch, so open
 * databases under it close first.
 */
class AppFileArea(val dataDir: File, private val access: FileAccess, val limits: AppStorageLimits.Values = AppStorageLimits.DEFAULT) {
    val root = File(dataDir, "files")
    var usage = 0L
        private set
    var entries = 0
        private set
    var beforeChange: (String) -> Unit = {}

    /** Walks everything under [root]: usage and entries from scratch. */
    fun measure() {
        var bytes = 0L
        var count = 0
        walkAll { _, id ->
            count++
            if (id.kind == FileId.Kind.FILE) bytes += id.size
        }
        usage = bytes
        entries = count
    }

    /** Removes the temp files a killed replace left (`.<name>.<n>.tmp`). */
    fun cleanTemps() {
        walkAll { file, id -> if (id.kind == FileId.Kind.FILE && file.name.startsWith(".") && file.name.endsWith(".tmp")) file.delete() }
    }

    fun adjust(bytesDelta: Long, entriesDelta: Int) {
        usage += bytesDelta
        entries += entriesDelta
    }

    fun quotaMessage(): String = "This Mini App's files and databases would pass ${size(limits.quota)}."

    fun readText(path: String): String = String(readBytes(path, null, null), Charsets.UTF_8)

    /** The whole file, or [length] bytes from [offset]; at most [AppStorageLimits.Values.maxCallBytes]. */
    fun readBytes(path: String, offset: Long?, length: Long?): ByteArray {
        val rel = AppFilePaths.parse(path, allowRoot = false)
        val (file, id) = lookup(rel, path)
        requireReadable(id, path)
        val start = offset ?: 0L
        val wanted = length ?: (id!!.size - start).coerceAtLeast(0)
        if (wanted > limits.maxCallBytes) {
            throw StorageError("too_large", "${AppFilePaths.quote(path)} is over ${size(limits.maxCallBytes.toLong())}: read it in parts with { offset, length }.", path)
        }
        return openChecked(file, id!!, path, StandardOpenOption.READ).use { channel ->
            val count = (channel.size() - start).coerceIn(0, wanted).toInt()
            val buffer = ByteBuffer.allocate(count)
            var at = start
            while (buffer.hasRemaining()) {
                val n = channel.read(buffer, at)
                if (n < 0) break
                at += n
            }
            if (buffer.hasRemaining()) buffer.array().copyOf(buffer.position()) else buffer.array()
        }
    }

    /** Creates or atomically replaces the file, or adds to its end; parents are made. */
    fun write(path: String, bytes: ByteArray, append: Boolean) {
        val rel = AppFilePaths.parse(path, allowRoot = false, writeTarget = true)
        if (bytes.size > limits.maxCallBytes) {
            throw StorageError("too_large", "More than ${size(limits.maxCallBytes.toLong())} in one write: write big files in parts with { append: true }.", path)
        }
        val (file, id) = lookup(rel, path)
        if (id != null) requireReadable(id, path)
        val missingDirs = missingParents(rel, path)
        val oldSize = id?.size ?: 0L
        val newEntries = missingDirs.size + (if (id == null) 1 else 0)
        if (usage - (if (append) 0 else oldSize) + bytes.size > limits.quota) throw StorageError("quota", quotaMessage(), path)
        if (entries + newEntries > limits.maxEntries) throw StorageError("quota", entriesMessage(), path)
        beforeChange(rel)
        remeasuringOnFailure {
            makeDirs(missingDirs)
            writeFile(file, id, path, bytes, append)
        }
        val now = access.lstat(file)?.size ?: 0L
        adjust(now - oldSize, newEntries)
    }

    private fun writeFile(file: File, id: FileId?, path: String, bytes: ByteArray, append: Boolean) {
        if (append && id != null) {
            openChecked(file, id, path, StandardOpenOption.WRITE, StandardOpenOption.APPEND).use { channel -> writeAll(channel, bytes) }
        } else if (append) {
            FileChannel.open(file.toPath(), StandardOpenOption.WRITE, StandardOpenOption.CREATE_NEW, LinkOption.NOFOLLOW_LINKS).use { writeAll(it, bytes) }
        } else {
            val tmp = File(file.parentFile, ".${file.name}.${System.nanoTime()}.tmp")
            try {
                FileChannel.open(tmp.toPath(), StandardOpenOption.WRITE, StandardOpenOption.CREATE_NEW, LinkOption.NOFOLLOW_LINKS).use { channel ->
                    writeAll(channel, bytes)
                    channel.force(true)
                }
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            } finally {
                tmp.delete()
            }
        }
    }

    /** A change that failed half way (storage full) leaves [usage] unknown: walk again. */
    private fun <T> remeasuringOnFailure(work: () -> T): T = try {
        work()
    } catch (e: IOException) {
        measure()
        throw e
    }

    /** A directory's entries (`""` the root), sorted by path; every level below with [recursive]. */
    fun list(path: String, recursive: Boolean): List<FileInfo> {
        val rel = AppFilePaths.parse(path, allowRoot = true)
        val (dir, id) = lookup(rel, path)
        if (id == null) {
            if (rel.isEmpty()) return emptyList()
            throw StorageError("not_found", "No directory ${AppFilePaths.quote(path)}.", path)
        }
        if (id.kind != FileId.Kind.DIR) throw StorageError("not_a_directory", "${AppFilePaths.quote(path)} is a file, not a directory.", path)
        val out = mutableListOf<FileInfo>()
        fun walk(at: File, prefix: String) {
            for (child in at.listFiles().orEmpty()) {
                if (child.name.startsWith(".")) continue
                val childId = access.lstat(child) ?: continue
                if (childId.kind != FileId.Kind.FILE && childId.kind != FileId.Kind.DIR) continue
                val childPath = prefix + child.name
                out += info(child.name, childPath, childId)
                if (recursive && childId.kind == FileId.Kind.DIR) walk(child, "$childPath/")
            }
        }
        walk(dir, if (rel.isEmpty()) "" else "$rel/")
        return out.sortedBy { it.path }
    }

    /** Null when nothing is there. */
    fun stat(path: String): FileInfo? {
        val rel = AppFilePaths.parse(path, allowRoot = true)
        val (_, id) = lookup(rel, path)
        if (rel.isEmpty()) return FileInfo("", "", "directory", 0, id?.mtimeMs ?: 0)
        return id?.let { info(rel.substringAfterLast('/'), rel, it) }
    }

    /** The directory and its missing parents; nothing happens if it exists. */
    fun mkdir(path: String) {
        val rel = AppFilePaths.parse(path, allowRoot = true, writeTarget = true)
        val (_, id) = lookup(rel, path)
        if (id != null) {
            if (id.kind == FileId.Kind.DIR) return
            throw StorageError("exists", "A file is in the way: ${AppFilePaths.quote(path)}.", path)
        }
        if (rel.isEmpty()) {
            requireRoot()
            return
        }
        val missing = missingParents(rel, path) + rel
        if (entries + missing.size > limits.maxEntries) throw StorageError("quota", entriesMessage(), path)
        makeDirs(missing)
        adjust(0, missing.size)
    }

    /** Renames a file or directory, replacing a file at [to] (POSIX rename); parents of [to] are made. */
    fun move(from: String, to: String) {
        val source = AppFilePaths.parse(from, allowRoot = false)
        val target = AppFilePaths.parse(to, allowRoot = false, writeTarget = true)
        val (sourceFile, sourceId) = lookup(source, from)
        if (sourceId == null) throw StorageError("not_found", "Nothing at ${AppFilePaths.quote(from)}.", from)
        if (target == source) return
        if (target.startsWith("$source/")) throw StorageError("invalid_path", "Can't move ${AppFilePaths.quote(from)} into itself.", to)
        val (targetFile, targetId) = lookup(target, to)
        if (targetId != null) {
            if (targetId.kind == FileId.Kind.DIR) throw StorageError("exists", "A directory is in the way: ${AppFilePaths.quote(to)}.", to)
            if (sourceId.kind == FileId.Kind.DIR) throw StorageError("exists", "A file is in the way: ${AppFilePaths.quote(to)}.", to)
        }
        val missing = missingParents(target, to)
        if (entries + missing.size > limits.maxEntries) throw StorageError("quota", entriesMessage(), to)
        beforeChange(source)
        beforeChange(target)
        remeasuringOnFailure {
            makeDirs(missing)
            Files.move(sourceFile.toPath(), targetFile.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        }
        adjust(-(targetId?.size ?: 0L), missing.size - (if (targetId != null) 1 else 0))
    }

    /** A file or an empty directory (any directory with [recursive]); false when nothing was there. */
    fun delete(path: String, recursive: Boolean): Boolean {
        val rel = AppFilePaths.parse(path, allowRoot = false)
        val (file, id) = lookup(rel, path)
        if (id == null) return false
        if (id.kind == FileId.Kind.DIR && !recursive && file.list().orEmpty().isNotEmpty()) {
            throw StorageError("not_empty", "${AppFilePaths.quote(path)} isn't empty: delete it with { recursive: true }.", path)
        }
        beforeChange(rel)
        var bytes = 0L
        var count = 0
        fun remove(at: File, atId: FileId) {
            if (atId.kind == FileId.Kind.DIR) {
                for (child in at.listFiles().orEmpty()) access.lstat(child)?.let { remove(child, it) }
            }
            if (!at.delete()) throw IOException("could not delete")
            count++
            if (atId.kind == FileId.Kind.FILE) bytes += atId.size
        }
        try {
            remove(file, id)
        } finally {
            adjust(-bytes, -count)
        }
        return true
    }

    /**
     * The database file at [rel] (a logical path from [AppFilePaths.dbPath]), checked as any file is. Missing:
     * created empty (with its parents) when [create], else `not_found`.
     */
    fun dbFile(rel: String, name: String, create: Boolean): File {
        val (file, id) = lookup(rel, name)
        if (id != null) {
            requireReadable(id, name)
            return file
        }
        if (!create) throw StorageError("not_found", "No database ${AppFilePaths.quote(rel)}.", name)
        val missing = missingParents(rel, name)
        if (entries + missing.size + 1 > limits.maxEntries) throw StorageError("quota", entriesMessage(), name)
        makeDirs(missing)
        Files.createFile(file.toPath())
        adjust(0, missing.size + 1)
        return file
    }

    /** What lstat says at [rel] (null when nothing is there), every component walked, never followed. */
    fun lstat(rel: String): FileId? = lookup(rel, rel).second

    /** The native file at a checked logical path. */
    fun fileOf(rel: String): File = if (rel.isEmpty()) root else File(root, rel)

    /**
     * The file at [rel] and its lstat (null when it, or a directory above it, is missing). A link or special
     * file on the way is `invalid_path`; a file where a directory must be is `not_a_directory`.
     */
    private fun lookup(rel: String, path: String): Pair<File, FileId?> {
        requireData()
        val rootId = access.lstat(root)
        if (rootId != null && rootId.kind != FileId.Kind.DIR) throw StorageError("io", "This Mini App's files folder isn't a directory.", path)
        if (rel.isEmpty()) return root to rootId
        val segments = rel.split('/')
        if (rootId == null) return fileOf(rel) to null
        var file = root
        var id: FileId = rootId
        for ((i, segment) in segments.withIndex()) {
            if (id.kind != FileId.Kind.DIR) {
                val walked = segments.take(i).joinToString("/")
                throw StorageError("not_a_directory", "${AppFilePaths.quote(walked)} is a file, not a directory.", path)
            }
            file = File(file, segment)
            id = access.lstat(file) ?: return fileOf(rel) to null
            val walked = segments.take(i + 1).joinToString("/")
            if (id.kind == FileId.Kind.LINK) throw StorageError("invalid_path", "${AppFilePaths.quote(walked)} is a link; Mini App files never follow links.", path)
            if (id.kind == FileId.Kind.OTHER) throw StorageError("invalid_path", "${AppFilePaths.quote(walked)} is a special file, not a file or directory.", path)
        }
        return file to id
    }

    /** The directories above [rel] that don't exist yet, outermost first ([lookup] already refused links). */
    private fun missingParents(rel: String, path: String): List<String> {
        val segments = rel.split('/').dropLast(1)
        val missing = mutableListOf<String>()
        for (i in segments.indices) {
            val dir = segments.take(i + 1).joinToString("/")
            val id = access.lstat(fileOf(dir))
            if (id == null) missing += dir
            else if (id.kind != FileId.Kind.DIR) throw StorageError("not_a_directory", "${AppFilePaths.quote(dir)} is a file, not a directory.", path)
        }
        return missing
    }

    private fun makeDirs(dirs: List<String>) {
        requireRoot()
        for (dir in dirs) {
            val file = fileOf(dir)
            if (!file.mkdir() && access.lstat(file)?.kind != FileId.Kind.DIR) throw IOException("could not make a directory")
        }
    }

    /** `files/` itself, made under an existing data folder only: a data folder Keep or Discard removed stays gone. */
    private fun requireRoot() {
        requireData()
        if (access.lstat(root) == null && !root.mkdir()) throw IOException("could not make files/")
    }

    private fun requireData() {
        if (!dataDir.isDirectory) throw StorageError("closed", "This version's data is gone (its Draft was kept or discarded, or the Mini App deleted).")
    }

    private fun requireReadable(id: FileId?, path: String) {
        if (id == null) throw StorageError("not_found", "No file ${AppFilePaths.quote(path)}.", path)
        if (id.kind == FileId.Kind.DIR) throw StorageError("not_a_file", "${AppFilePaths.quote(path)} is a directory, not a file.", path)
        if (id.nlink > 1) throw StorageError("invalid_path", "${AppFilePaths.quote(path)} has another hard link; Mini App files never share one.", path)
    }

    /** Opens the file [lookup] found, never through a link, and checks it's still that file. */
    private fun openChecked(file: File, before: FileId, path: String, vararg options: StandardOpenOption): FileChannel {
        val channel = try {
            FileChannel.open(file.toPath(), setOf(*options, LinkOption.NOFOLLOW_LINKS))
        } catch (e: IOException) {
            throw StorageError("invalid_path", "${AppFilePaths.quote(path)} changed while it was opened, or is a link.", path)
        }
        val now = try {
            access.lstat(file)
        } catch (e: IOException) {
            null
        }
        if (now == null || now.kind != FileId.Kind.FILE || now.dev != before.dev || now.ino != before.ino || now.nlink > 1) {
            channel.close()
            throw StorageError("invalid_path", "${AppFilePaths.quote(path)} changed while it was opened.", path)
        }
        return channel
    }

    private fun writeAll(channel: FileChannel, bytes: ByteArray) {
        val buffer = ByteBuffer.wrap(bytes)
        while (buffer.hasRemaining()) channel.write(buffer)
    }

    private fun info(name: String, path: String, id: FileId) =
        FileInfo(name, path, if (id.kind == FileId.Kind.DIR) "directory" else "file", if (id.kind == FileId.Kind.DIR) 0 else id.size, id.mtimeMs)

    private fun entriesMessage() = "This Mini App would have more than ${limits.maxEntries} files and directories."

    /** Every entry under [root], lstat'd, links reported but never followed. */
    private fun walkAll(visit: (File, FileId) -> Unit) {
        if (!dataDir.isDirectory || access.lstat(root)?.kind != FileId.Kind.DIR) return
        fun walk(dir: File) {
            for (child in dir.listFiles().orEmpty()) {
                val id = access.lstat(child) ?: continue
                visit(child, id)
                if (id.kind == FileId.Kind.DIR) walk(child)
            }
        }
        walk(root)
    }

    private companion object {
        const val MIB = 1024L * 1024

        fun size(bytes: Long) = if (bytes % MIB == 0L) "${bytes / MIB} MiB" else "$bytes bytes"
    }
}
