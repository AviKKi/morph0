package dev.morph0.shell

/**
 * What a Mini App's `files`/`sqlite` call (or the Agent's app_files/app_sql) failed with: one of the codes of
 * morph0.d.ts's `StorageError` (packages/contracts src/app-data.ts), plus `busy` for the Agent's calls. [path]
 * is the path or database the call named, as given. Messages name logical paths only, never a native one.
 */
class StorageError(val code: String, message: String, val path: String? = null) : Exception(message)

/**
 * A Mini App's logical file paths (#60): relative to its data folder's `files/`, `/`-separated, `""` the root.
 * [parse] checks the text only; AppFileArea then walks it with lstat.
 */
object AppFilePaths {
    const val MAX_PATH_BYTES = 1024
    const val MAX_NAME_BYTES = 255
    const val MAX_DEPTH = 32
    private val RESERVED_SUFFIXES = listOf("-journal", "-wal", "-shm")

    /**
     * [path] without its one trailing `/`, checked. The root (`""`) only where [allowRoot]; a [writeTarget]'s last
     * name can't end in -journal, -wal or -shm (SQLite's side files: a planted one could pose as a hot journal).
     * Throws [StorageError] `invalid_path`.
     */
    fun parse(path: String, allowRoot: Boolean, writeTarget: Boolean = false): String {
        fun refuse(why: String): Nothing =
            throw StorageError("invalid_path", "Invalid path ${quote(path)}: $why; paths are relative to this Mini App's files.", path)
        val p = if (path.endsWith("/")) path.dropLast(1) else path
        if (p.isEmpty()) {
            if (allowRoot) return ""
            refuse("it names the root, not a file")
        }
        if (p.startsWith("/")) refuse("absolute paths aren't allowed")
        if (p.any { it < ' ' || it == '\u007f' }) refuse("control characters aren't allowed")
        if (p.contains('\\')) refuse("backslashes aren't allowed (use /)")
        if (p.toByteArray(Charsets.UTF_8).size > MAX_PATH_BYTES) refuse("it's over $MAX_PATH_BYTES bytes")
        val segments = p.split('/')
        if (segments.size > MAX_DEPTH) refuse("it's over $MAX_DEPTH levels deep")
        for (segment in segments) {
            when {
                segment.isEmpty() -> refuse("empty names (//) aren't allowed")
                segment == "." || segment == ".." -> refuse("\"$segment\" isn't allowed")
                segment.startsWith(".") -> refuse("names starting with . are reserved")
                segment.toByteArray(Charsets.UTF_8).size > MAX_NAME_BYTES -> refuse("a name is over $MAX_NAME_BYTES bytes")
            }
        }
        if (writeTarget && RESERVED_SUFFIXES.any { segments.last().endsWith(it) }) refuse("names ending in -journal, -wal or -shm are SQLite's own")
        return p
    }

    /** The database file `sqlite.open(name)` means: [name] with ".db" added unless it ends in it. */
    fun dbPath(name: String): String {
        val p = parse(name, allowRoot = false, writeTarget = true)
        val db = if (p.endsWith(".db")) p else "$p.db"
        if (db != p) {
            try {
                parse(db, allowRoot = false, writeTarget = true)
            } catch (e: StorageError) {
                throw StorageError("invalid_path", e.message!!.replace(quote(db), quote(name)), name)
            }
        }
        return db
    }

    /** A path for a message: quoted, control characters as `?`. */
    fun quote(path: String): String = "\"" + path.map { if (it < ' ' || it == '\u007f') '?' else it }.joinToString("") + "\""
}
