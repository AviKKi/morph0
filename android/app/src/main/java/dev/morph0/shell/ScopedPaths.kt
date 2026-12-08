package dev.morph0.shell

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.BasicFileAttributes

/** run_command refused this before anything ran: the reason, for the Agent (logical paths only). */
class CommandDenied(message: String) : Exception(message)

/** The path is inside the scope but nothing is there (or it isn't what the command needs): an `error`. */
class CommandNotFound(message: String) : Exception(message)

/** A path inside a scope's logical roots, checked by [ScopedPaths.parse]. */
sealed class Logical {
    abstract val display: String

    /** Under `/workspace`; `rel` is empty for the root. */
    data class Workspace(val rel: String) : Logical() {
        override val display get() = if (rel.isEmpty()) "/workspace" else "/workspace/$rel"
    }

    /** `/inputs` (a flat directory) or one of its names. */
    data class Input(val name: String?) : Logical() {
        override val display get() = if (name == null) "/inputs" else "/inputs/$name"
    }

    /** Under `/outputs`; `rel` is empty for the root. */
    data class Output(val rel: String) : Logical() {
        override val display get() = if (rel.isEmpty()) "/outputs" else "/outputs/$rel"
    }

    /** A child of this directory (not for `/inputs`'s names, which have no children). */
    fun child(rel: String): Logical = when (this) {
        is Workspace -> Workspace(if (this.rel.isEmpty()) rel else "${this.rel}/$rel")
        is Output -> Output(if (this.rel.isEmpty()) rel else "${this.rel}/$rel")
        is Input -> Input(rel)
    }
}

/** What `lstat` (links not followed) or `fstat` (an open descriptor) says about a file. */
data class FileId(val dev: Long, val ino: Long, val kind: Kind, val size: Long, val nlink: Long, val mtimeMs: Long) {
    enum class Kind { FILE, DIR, LINK, OTHER }
}

/** An open regular file: its channel (positioned reads for tail) and what fstat said of the descriptor. */
class OpenedFile(val logical: Logical, val channel: FileChannel, val id: FileId, private val onClose: () -> Unit) : Closeable {
    val size: Long get() = id.size
    override fun close() {
        try {
            channel.close()
        } catch (_: IOException) {
        }
        onClose()
    }
}

/**
 * The file system as run_command sees it: `lstat` without following links, and an open that refuses a final
 * link and reports the descriptor's own identity. On the device: `Os.lstat`, `Os.open(O_NOFOLLOW|O_NONBLOCK)`
 * and `Os.fstat` (AndroidFileAccess); on the JVM: [JvmFileAccess].
 */
interface FileAccess {
    /** Null when nothing is there. */
    fun lstat(file: File): FileId?

    /** Opens [file] read-only, never through a final link; [OpenedFile.id] is the descriptor's fstat. */
    fun open(file: File, logical: Logical): OpenedFile
}

/**
 * JVM [FileAccess] for tests and the host: `unix:` attributes (dev, ino, nlink) without following links, and
 * `O_NOFOLLOW` opens. The JVM has no fstat, so an open's identity is the path's `lstat` just after the open: the
 * device's AndroidFileAccess checks the descriptor itself.
 */
object JvmFileAccess : FileAccess {
    override fun lstat(file: File): FileId? {
        val path = file.toPath()
        if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) return null
        val basic = Files.readAttributes(path, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
        val kind = when {
            basic.isSymbolicLink -> FileId.Kind.LINK
            basic.isDirectory -> FileId.Kind.DIR
            basic.isRegularFile -> FileId.Kind.FILE
            else -> FileId.Kind.OTHER
        }
        val unix = try {
            Files.readAttributes(path, "unix:dev,ino,nlink", LinkOption.NOFOLLOW_LINKS)
        } catch (e: UnsupportedOperationException) {
            null
        } catch (e: IllegalArgumentException) {
            null
        }
        val dev = (unix?.get("dev") as? Number)?.toLong() ?: 0L
        val ino = (unix?.get("ino") as? Number)?.toLong() ?: (basic.fileKey()?.hashCode()?.toLong() ?: 0L)
        val nlink = (unix?.get("nlink") as? Number)?.toLong() ?: 1L
        return FileId(dev, ino, kind, basic.size(), nlink, basic.lastModifiedTime().toMillis())
    }

    override fun open(file: File, logical: Logical): OpenedFile {
        val channel = FileChannel.open(file.toPath(), StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)
        val id = try {
            lstat(file) ?: throw IOException("gone")
        } catch (e: Exception) {
            channel.close()
            throw e
        }
        return OpenedFile(logical, channel, id) {}
    }
}

/** One entry of a listing: its path relative to the listed directory, and what lstat said. */
data class Entry(val rel: String, val id: FileId)

class Listing(val entries: List<Entry>, val truncated: Boolean)

/**
 * The model's paths, inside the scope only (spec §5; plan B §1.3). [parse] checks the text (no `..`, `.`, empty
 * or hidden segments, no control characters or backslashes, a known root); [resolve] walks every component with
 * lstat and refuses a link or special file anywhere; [open] opens the final file, then compares the descriptor's
 * identity with the path's lstat (a swap between the two is refused) and refuses a hard link (nlink > 1). The open
 * descriptor is what gets read, so a later swap or rename can't redirect it. No native path ever leaves here in a
 * message: only the logical one.
 */
class ScopedPaths(private val access: FileAccess = JvmFileAccess) {
    /** The native file at [logical] (which exists, every component neither a link nor special) and its lstat. */
    fun resolve(roots: ScopeRoots, logical: Logical): Pair<File, FileId> {
        if (logical is Logical.Input) {
            if (logical.name == null) return File("/inputs") to FileId(0, 0, FileId.Kind.DIR, 0, 1, 0)
            val file = roots.inputs[logical.name] ?: throw CommandNotFound("No attachment ${quote(logical.display)} in this Conversation.")
            val id = access.lstat(file) ?: throw CommandNotFound("No attachment ${quote(logical.display)} in this Conversation.")
            if (id.kind != FileId.Kind.FILE) throw CommandDenied("${quote(logical.display)} is not a regular file.")
            return file to id
        }
        val (root, rel) = when (logical) {
            is Logical.Workspace -> roots.workspace to logical.rel
            is Logical.Output -> roots.outputs to logical.rel
            is Logical.Input -> error("unreachable")
        }
        val rootName = if (logical is Logical.Workspace) "/workspace" else "/outputs"
        var id = access.lstat(root) ?: FileId(0, 0, FileId.Kind.DIR, 0, 1, 0).also {
            // An empty Conversation has no work/ or outputs/ yet: an empty directory.
            if (rel.isNotEmpty()) throw CommandNotFound("No such file: ${quote(logical.display)}.")
        }
        if (id.kind == FileId.Kind.LINK || id.kind == FileId.Kind.OTHER) throw CommandDenied("$rootName is a link or special file here; run_command won't read it.")
        var file = root
        var walked = rootName
        if (rel.isEmpty()) return file to id
        for (segment in rel.split('/')) {
            if (id.kind != FileId.Kind.DIR) throw CommandNotFound("${quote(walked)} is not a directory.")
            file = File(file, segment)
            walked = "$walked/$segment"
            id = access.lstat(file) ?: throw CommandNotFound("No such file: ${quote(walked)}.")
            if (id.kind == FileId.Kind.LINK) throw CommandDenied("${quote(walked)} is a symbolic link; run_command never follows links.")
            if (id.kind == FileId.Kind.OTHER) throw CommandDenied("${quote(walked)} is a special file (a FIFO, socket or device); run_command reads only regular files.")
        }
        return file to id
    }

    /** Opens the regular file at [logical], checked as [ScopedPaths] says. */
    fun open(roots: ScopeRoots, logical: Logical): OpenedFile {
        val (file, before) = resolve(roots, logical)
        if (before.kind == FileId.Kind.DIR) throw CommandNotFound("${quote(logical.display)} is a directory.")
        // An attachment's original is the file the broker picked by name; a Python run's scratch /inputs (or one
        // a crash left before the startup cleanup) hard-links it, so its nlink says nothing about scope.
        val linksAllowed = logical is Logical.Input
        if (!linksAllowed && before.nlink > 1) throw CommandDenied("${quote(logical.display)} is a hard link; run_command won't read it.")
        val opened = try {
            access.open(file, logical)
        } catch (e: IOException) {
            throw CommandDenied("${quote(logical.display)} couldn't be opened (it changed, or is a link).")
        }
        val now = opened.id
        if (now.kind != FileId.Kind.FILE || now.dev != before.dev || now.ino != before.ino || (!linksAllowed && now.nlink > 1)) {
            opened.close()
            throw CommandDenied("${quote(logical.display)} changed while it was opened; run_command won't read it.")
        }
        return opened
    }

    /**
     * The entries under the directory at [logical], sorted, links and special files reported, never followed.
     * [depth] 1 is the directory's own entries. Stops after [max] entries ([Listing.truncated]).
     */
    fun list(roots: ScopeRoots, logical: Logical, depth: Int, max: Int, keep: (Entry) -> Boolean = { true }): Listing {
        if (logical is Logical.Input) {
            if (logical.name != null) throw CommandNotFound("${quote(logical.display)} is a file.")
            val entries = mutableListOf<Entry>()
            for ((name, file) in roots.inputs) {
                val id = access.lstat(file) ?: continue
                val entry = Entry(name, id)
                if (!keep(entry)) continue
                if (entries.size >= max) return Listing(entries, true)
                entries += entry
            }
            return Listing(entries, false)
        }
        val (dir, id) = resolve(roots, logical)
        if (id.kind != FileId.Kind.DIR) throw CommandNotFound("${quote(logical.display)} is not a directory.")
        val entries = mutableListOf<Entry>()
        var truncated = false
        fun walk(at: File, prefix: String, level: Int) {
            for (child in at.listFiles().orEmpty().sortedBy { it.name }) {
                if (truncated) return
                val childId = access.lstat(child) ?: continue
                val entry = Entry(prefix + child.name, childId)
                if (keep(entry)) {
                    if (entries.size >= max) {
                        truncated = true
                        return
                    }
                    entries += entry
                }
                if (childId.kind == FileId.Kind.DIR && level < depth) walk(child, "${entry.rel}/", level + 1)
            }
        }
        walk(dir, "", 1)
        return Listing(entries, truncated)
    }

    companion object {
        const val MAX_PATH = 500

        /**
         * The model's path as a [Logical]: `/workspace/…`, `/inputs/<name>`, `/outputs/…`, or relative to
         * `/workspace`. One trailing `/` is allowed. Throws [CommandDenied].
         */
        fun parse(path: String): Logical {
            fun deny(): Nothing = throw CommandDenied("${quote(printable(path))} is outside this Conversation's files: use /workspace/…, /inputs/<name> or /outputs/….")
            if (path.isEmpty() || path.length > MAX_PATH) deny()
            if (path.any { it < ' ' || it == '\u007f' || it == '\\' }) deny()
            val trimmed = if (path.length > 1 && path.endsWith("/")) path.dropLast(1) else path
            val absolute = trimmed.startsWith("/")
            val segments = (if (absolute) trimmed.drop(1) else trimmed).split('/')
            if (!absolute) {
                if (!segments.all { WorkspaceScope.SEGMENT.matches(it) }) deny()
                return Logical.Workspace(segments.joinToString("/"))
            }
            val rest = segments.drop(1)
            if (!rest.all { WorkspaceScope.SEGMENT.matches(it) }) deny()
            return when (segments[0]) {
                "workspace" -> Logical.Workspace(rest.joinToString("/"))
                "outputs" -> Logical.Output(rest.joinToString("/"))
                "inputs" -> when {
                    rest.isEmpty() -> Logical.Input(null)
                    rest.size == 1 && WorkspaceScope.INPUT_NAME.matches(rest[0]) -> Logical.Input(rest[0])
                    rest.size == 1 -> throw CommandNotFound("No attachment ${quote(trimmed)} in this Conversation.")
                    else -> deny()
                }
                else -> deny()
            }
        }

        private fun printable(text: String) = text.map { if (it < ' ' || it == '\u007f') '?' else it }.joinToString("")
    }
}

/**
 * A glob over `/`-separated paths: `*` and `?` within a segment, `**` across segments (`**` + `/` also matches
 * no directory), `[abc]`, `[a-z]`, `[!a]`. Compiled to a linear regex of quoted literals; at most 200 characters.
 */
class Glob(pattern: String) {
    private val regex: Regex
    val crossesSegments = pattern.contains('/')

    init {
        require(pattern.isNotEmpty() && pattern.length <= 200) { "glob" }
        val out = StringBuilder()
        var i = 0
        while (i < pattern.length) {
            val c = pattern[i]
            when {
                c == '*' && pattern.startsWith("**/", i) -> { out.append("(?:.*/)?"); i += 3; continue }
                c == '*' && pattern.startsWith("**", i) -> { out.append(".*"); i += 2; continue }
                c == '*' -> out.append("[^/]*")
                c == '?' -> out.append("[^/]")
                c == '[' -> {
                    val end = pattern.indexOf(']', i + 2)
                    if (end < 0) out.append(Regex.escape("[")) else {
                        var body = pattern.substring(i + 1, end)
                        val negate = body.startsWith("!")
                        if (negate) body = body.drop(1)
                        out.append('[')
                        if (negate) out.append('^')
                        for ((k, ch) in body.withIndex()) {
                            when {
                                ch == '-' && k > 0 && k < body.length - 1 -> out.append('-')
                                ch.isLetterOrDigit() -> out.append(ch)
                                else -> out.append("\\").append(ch)
                            }
                        }
                        out.append(']')
                        i = end + 1
                        continue
                    }
                }
                else -> out.append(Regex.escape(c.toString()))
            }
            i++
        }
        regex = Regex(out.toString())
    }

    /** Matches [rel] (a relative path) whole when the pattern has a `/`, else its last segment. */
    fun matches(rel: String): Boolean = regex.matches(if (crossesSegments) rel else rel.substringAfterLast('/'))
}
