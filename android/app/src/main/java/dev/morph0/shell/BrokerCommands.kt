package dev.morph0.shell

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.channels.Channels
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.time.Instant
import java.util.Base64

/** A run stopped by its deadline or a cancel: [reason] is `timeout` or `cancelled`. */
class CommandStopped(val reason: String) : Exception(reason)

/** When a command must stop: its deadline, or the turn's Stop. Every broker loop calls [check]. */
class Deadline(val atNanos: Long, private val clock: Clock, val cancelled: () -> Boolean) {
    fun check() {
        if (cancelled()) throw CommandStopped("cancelled")
        if (clock.nanoTime() >= atNanos) throw CommandStopped("timeout")
    }
}

/** What a command answered, before it becomes a `commandResult`. */
data class CommandOutcome(
    val status: String,
    val stdout: String = "",
    val stderr: String = "",
    val truncated: Boolean = false,
    val exitCode: Int? = null,
    val matched: Boolean? = null,
    val count: Long? = null,
    val files: Int? = null,
    val message: String? = null,
)

/**
 * The commands Kotlin answers itself (plan B §3.4): `ls`, `stat`, `find`, `cat`, `diff`, and the exact
 * equivalents that stand in when the probe turned a Toybox adapter off (`head`, `tail`, `wc`, `sha256sum`,
 * `base64`, fixed-string `grep`). No regex engine here: java.util.regex can't be interrupted.
 */
object BrokerCommands {
    /** What a result's stdout holds at most (`commandResult.stdout.maxLength`). */
    const val MAX_TEXT = 16_384
    const val DEFAULT_LIST = 200
    const val MAX_DIFF_BYTES = 1L shl 20
    const val MAX_DIFF_LINES = 2_000
    /** Myers' edit distance cap: beyond it a diff is "too different to show". */
    const val MAX_DIFF_EDITS = 1_000
    const val SNIFF = 8 * 1024

    // ---- Listings (computed where the scope's paths are opened, on io) ----

    fun ls(paths: ScopedPaths, roots: ScopeRoots, r: LsRequest, deadline: Deadline): CommandOutcome {
        val logical = ScopedPaths.parse(r.path ?: "/workspace")
        val depth = r.maxDepth ?: if (r.recursive) 8 else 1
        val glob = r.glob?.let(::Glob)
        val listing = paths.list(roots, logical, depth, r.maxResults ?: DEFAULT_LIST) { deadline.check(); glob == null || glob.matches(it.rel) }
        val text = listing.entries.joinToString("") { "${line(it)}\n" }
        val note = if (listing.truncated) "Listed the first ${listing.entries.size} entries; narrow it with a glob or maxDepth." else if (listing.entries.isEmpty()) "${logical.display} has no entries${if (glob != null) " matching ${r.glob}" else ""}." else null
        return clip(CommandOutcome("ok", text, exitCode = 0, count = listing.entries.size.toLong(), message = note), listing.truncated)
    }

    fun find(paths: ScopedPaths, roots: ScopeRoots, r: FindRequest, deadline: Deadline): CommandOutcome {
        val logical = ScopedPaths.parse(r.path ?: "/workspace")
        val glob = r.namePattern?.let(::Glob)
        val listing = paths.list(roots, logical, r.maxDepth ?: 8, r.maxResults ?: DEFAULT_LIST) {
            deadline.check()
            val typeOk = when (r.type) {
                "file" -> it.id.kind == FileId.Kind.FILE
                "dir" -> it.id.kind == FileId.Kind.DIR
                else -> true
            }
            typeOk && (glob == null || glob.matches(it.rel))
        }
        val base = logical.display
        val text = listing.entries.joinToString("") { "$base/${it.rel}${if (it.id.kind == FileId.Kind.DIR) "/" else ""}\n" }
        val note = if (listing.truncated) "Showing the first ${listing.entries.size} matches; narrow it with name, type or maxDepth." else if (listing.entries.isEmpty()) "Nothing under $base matches." else null
        return clip(CommandOutcome("ok", text, exitCode = 0, count = listing.entries.size.toLong(), message = note), listing.truncated)
    }

    fun stat(paths: ScopedPaths, roots: ScopeRoots, r: StatRequest): CommandOutcome {
        val logical = ScopedPaths.parse(r.path)
        val (_, id) = paths.resolve(roots, logical)
        val kind = when (id.kind) {
            FileId.Kind.FILE -> "file"
            FileId.Kind.DIR -> "directory"
            FileId.Kind.LINK -> "symbolic link"
            FileId.Kind.OTHER -> "special file"
        }
        val text = buildString {
            append("path: ${logical.display}\n")
            append("type: $kind\n")
            if (id.kind == FileId.Kind.FILE) append("size: ${id.size} bytes\n")
            if (id.mtimeMs > 0) append("modified: ${Instant.ofEpochMilli(id.mtimeMs)}\n")
        }
        return CommandOutcome("ok", text, exitCode = 0)
    }

    private fun line(e: Entry): String = when (e.id.kind) {
        FileId.Kind.DIR -> "${e.rel}/"
        FileId.Kind.FILE -> "${e.rel}  ${e.id.size}"
        FileId.Kind.LINK -> "${e.rel}  (symbolic link, not followed)"
        FileId.Kind.OTHER -> "${e.rel}  (special file)"
    }

    // ---- Reads of one open file (on the command thread) ----

    fun cat(file: OpenedFile, r: CatRequest, deadline: Deadline): CommandOutcome {
        if (isBinary(file)) return CommandOutcome("ok", exitCode = 0, message = "${file.logical.display} is a binary file (${file.size} bytes); use sha256sum, base64 or execute_python.")
        val max = minOf(r.maxBytes ?: MAX_TEXT, 65_536)
        val bytes = readUpTo(stream(file), max.toLong(), deadline)
        return clip(CommandOutcome("ok", decode(bytes), exitCode = 0), file.size > bytes.size)
    }

    fun head(file: OpenedFile, r: HeadRequest, deadline: Deadline): CommandOutcome {
        val input = stream(file)
        val out = ByteArrayOutputStream()
        if (r.bytes != null) out.write(readUpTo(input, r.bytes.toLong(), deadline)) else {
            var left = r.lines ?: 10
            forEachLine(input, deadline) { line, newline ->
                out.write(line); if (newline) out.write('\n'.code)
                --left > 0 && out.size() <= MAX_TEXT * 4
            }
        }
        return textOutcome(out.toByteArray())
    }

    /** From the end without reading the whole file (a backwards scan of the channel). */
    fun tail(file: OpenedFile, r: TailRequest, deadline: Deadline): CommandOutcome {
        val size = file.size
        if (r.fromLine != null) {
            val out = ByteArrayOutputStream()
            var n = 0
            forEachLine(stream(file), deadline) { line, newline ->
                n++
                if (n >= r.fromLine) { out.write(line); if (newline) out.write('\n'.code) }
                out.size() <= MAX_TEXT * 4
            }
            return textOutcome(out.toByteArray())
        }
        val start = if (r.bytes != null) maxOf(0L, size - r.bytes) else {
            val want = r.lines ?: 10
            var pos = size
            var newlines = 0
            val buffer = ByteBuffer.allocate(8 * 1024)
            var found = 0L
            // A final newline ends the last line; it doesn't start an empty one.
            var skipLast = size > 0 && readByte(file, size - 1) == '\n'.code.toByte()
            scan@ while (pos > 0) {
                deadline.check()
                val chunk = minOf(buffer.capacity().toLong(), pos).toInt()
                pos -= chunk
                buffer.clear().limit(chunk)
                var read = 0
                while (read < chunk) {
                    val n = file.channel.read(buffer, pos + read)
                    if (n < 0) break
                    read += n
                }
                for (i in chunk - 1 downTo 0) {
                    if (buffer.get(i) == '\n'.code.toByte()) {
                        if (skipLast) { skipLast = false; continue }
                        if (++newlines == want) { found = pos + i + 1; break@scan }
                    }
                }
            }
            found
        }
        val length = minOf(size - start, (MAX_TEXT * 4).toLong())
        val buffer = ByteBuffer.allocate(length.toInt())
        while (buffer.hasRemaining()) {
            deadline.check()
            if (file.channel.read(buffer, start + buffer.position()) < 0) break
        }
        return textOutcome(buffer.array().copyOf(buffer.position()), truncated = size - start > length)
    }

    /** Toybox's numbers: lines are `\n`s, words runs of non-space, chars UTF-8 characters, bytes the size. */
    fun wc(file: OpenedFile, r: WcRequest, deadline: Deadline): CommandOutcome {
        var lines = 0L
        var words = 0L
        var chars = 0L
        var bytes = 0L
        var inWord = false
        eachChunk(stream(file), deadline) { buffer, n ->
            bytes += n
            for (i in 0 until n) {
                val b = buffer[i].toInt() and 0xff
                if (b == '\n'.code) lines++
                if (b and 0xC0 != 0x80) chars++
                val space = b == ' '.code || b in 9..13
                if (space) inWord = false else if (!inWord) { inWord = true; words++ }
            }
        }
        val n = when (r.mode) {
            "lines" -> lines
            "words" -> words
            "bytes" -> bytes
            else -> chars
        }
        return CommandOutcome("ok", "$n\n", exitCode = 0, count = n)
    }

    fun sha256(file: OpenedFile, deadline: Deadline): CommandOutcome {
        val digest = MessageDigest.getInstance("SHA-256")
        eachChunk(stream(file), deadline) { buffer, n -> digest.update(buffer, 0, n) }
        val hex = digest.digest().joinToString("") { "%02x".format(it) }
        return CommandOutcome("ok", "$hex\n", exitCode = 0)
    }

    /** Toybox's layout: 76-character lines. Kept to [MAX_TEXT]: more is truncated. */
    fun base64(file: OpenedFile, deadline: Deadline): CommandOutcome {
        // 3 bytes per 4 characters, plus a newline per 76: enough input for the text kept.
        val wanted = (MAX_TEXT / 77 + 1) * 57L
        val bytes = readUpTo(stream(file), wanted, deadline)
        val encoded = Base64.getEncoder().encodeToString(bytes).chunked(76).joinToString("") { "$it\n" }
        return clip(CommandOutcome("ok", encoded, exitCode = 0), file.size > bytes.size)
    }

    /**
     * Fixed-string grep with Toybox's output (`N:line`, `N-context`, `--` between groups, `-c` a bare number).
     * Case folds ASCII only, as Toybox's `-i` does. Exit 0 matched, 1 no match.
     */
    fun grepFixed(file: OpenedFile, r: GrepRequest, deadline: Deadline): CommandOutcome {
        require(!r.regex) { "the broker has no regex engine" }
        val out = StringBuilder()
        var matches = 0L
        val context = if (r.count || r.onlyMatching) 0 else (r.context ?: 0)
        val before = ArrayDeque<Pair<Int, String>>()
        var afterLeft = 0
        var lastPrinted = 0
        var lineNo = 0
        var stopped = false
        fun emit(n: Int, text: String, sep: Char) {
            if (context > 0 && lastPrinted > 0 && n > lastPrinted + 1) out.append("--\n")
            if (r.lineNumbers) out.append(n).append(sep)
            out.append(text).append('\n')
            lastPrinted = n
        }
        forEachLine(stream(file), deadline) { raw, _ ->
            lineNo++
            val line = decode(raw)
            val hits = hits(line, r)
            val selected = if (r.invert) hits.isEmpty() else hits.isNotEmpty()
            if (selected && !stopped) {
                matches++
                if (!r.count) {
                    while (before.isNotEmpty()) before.removeFirst().let { emit(it.first, it.second, '-') }
                    if (r.onlyMatching) for (h in hits) emit(lineNo, line.substring(h.first, h.last + 1), ':') else emit(lineNo, line, ':')
                    afterLeft = context
                }
                if (r.maxMatches != null && matches >= r.maxMatches) stopped = true
            } else if (!r.count) {
                if (afterLeft > 0) { emit(lineNo, line, '-'); afterLeft-- }
                else if (context > 0) { before.addLast(lineNo to line); if (before.size > context) before.removeFirst() }
            }
            !(stopped && afterLeft == 0) && out.length <= MAX_TEXT * 2
        }
        if (r.count) out.append(matches).append('\n')
        return clip(
            CommandOutcome("ok", out.toString(), exitCode = if (matches > 0) 0 else 1, matched = matches > 0, count = matches),
            false,
        )
    }

    /** Where [r]'s patterns occur in [line], as fixed strings, with -w/-x/-i as Toybox applies them. */
    private fun hits(line: String, r: GrepRequest): List<IntRange> {
        val hay = if (r.ignoreCase) asciiLower(line) else line
        val found = mutableListOf<IntRange>()
        for (pattern in r.patterns) {
            val needle = if (r.ignoreCase) asciiLower(pattern) else pattern
            if (r.wholeLine) {
                if (hay == needle) found += line.indices
                continue
            }
            var from = 0
            while (from <= hay.length - needle.length) {
                val at = hay.indexOf(needle, from)
                if (at < 0) break
                val end = at + needle.length
                val ok = !r.wholeWord || ((at == 0 || !word(hay[at - 1])) && (end == hay.length || !word(hay[end])))
                if (ok) { found += at until end; from = end } else from = at + 1
                if (needle.isEmpty()) break
            }
        }
        return found.sortedBy { it.first }
    }

    private fun word(c: Char) = c.isLetterOrDigit() || c == '_'

    private fun asciiLower(s: String) = buildString(s.length) { for (c in s) append(if (c in 'A'..'Z') c + 32 else c) }

    // ---- diff ----

    /** A unified diff of two files (Myers, capped). Exit 0 identical, 1 different, as diff's. */
    fun diff(left: OpenedFile, right: OpenedFile, r: DiffRequest, deadline: Deadline): CommandOutcome {
        for (f in listOf(left, right)) {
            if (f.size > MAX_DIFF_BYTES) return CommandOutcome("error", message = "${f.logical.display} is over 1 MB; diff compares files up to 1 MB. Use execute_python.")
        }
        val a = readUpTo(stream(left), MAX_DIFF_BYTES, deadline)
        val b = readUpTo(stream(right), MAX_DIFF_BYTES, deadline)
        if (a.contentEquals(b)) return CommandOutcome("ok", exitCode = 0, message = "The files are identical.")
        if (sniff(a) || sniff(b)) return CommandOutcome("ok", exitCode = 1, message = "Binary files ${left.logical.display} and ${right.logical.display} differ.")
        val x = splitLines(decode(a))
        val y = splitLines(decode(b))
        if (x.size > MAX_DIFF_LINES || y.size > MAX_DIFF_LINES) return CommandOutcome("ok", exitCode = 1, message = "The files differ; they are over $MAX_DIFF_LINES lines, too long to diff here. Use execute_python.")
        val script = myers(x, y, deadline) ?: return CommandOutcome("ok", exitCode = 1, message = "The files differ (too different to show).")
        val text = unified(left.logical.display, right.logical.display, x, y, script, r.context ?: 3)
        return clip(CommandOutcome("ok", text, exitCode = 1), false)
    }

    private fun splitLines(s: String): List<String> {
        if (s.isEmpty()) return emptyList()
        val lines = s.split('\n')
        return if (s.endsWith('\n')) lines.dropLast(1) else lines
    }

    /** Edit script as (op, xIndex, yIndex): ' ' keep, '-' delete x, '+' insert y. Null past [MAX_DIFF_EDITS]. */
    private fun myers(x: List<String>, y: List<String>, deadline: Deadline): List<Triple<Char, Int, Int>>? {
        val n = x.size
        val m = y.size
        val max = minOf(n + m, MAX_DIFF_EDITS)
        val offset = max + 1
        val v = IntArray(2 * max + 3)
        val trace = ArrayList<IntArray>()
        var found = -1
        outer@ for (d in 0..max) {
            deadline.check()
            trace += v.copyOf()
            var k = -d
            while (k <= d) {
                var px = if (k == -d || (k != d && v[offset + k - 1] < v[offset + k + 1])) v[offset + k + 1] else v[offset + k - 1] + 1
                var py = px - k
                while (px < n && py < m && x[px] == y[py]) { px++; py++ }
                v[offset + k] = px
                if (px >= n && py >= m) { found = d; break@outer }
                k += 2
            }
        }
        if (found < 0) return null
        val script = ArrayList<Triple<Char, Int, Int>>()
        var px = n
        var py = m
        for (d in found downTo 0) {
            val vd = trace[d]
            val k = px - py
            val prevK = if (k == -d || (k != d && vd[offset + k - 1] < vd[offset + k + 1])) k + 1 else k - 1
            val prevX = if (d == 0) 0 else vd[offset + prevK]
            val prevY = prevX - prevK
            while (px > prevX && py > prevY) { px--; py--; script += Triple(' ', px, py) }
            if (d > 0) {
                if (px == prevX) { py--; script += Triple('+', px, py) } else { px--; script += Triple('-', px, py) }
            }
        }
        script.reverse()
        return script
    }

    private fun unified(leftName: String, rightName: String, x: List<String>, y: List<String>, script: List<Triple<Char, Int, Int>>, context: Int): String {
        val out = StringBuilder("--- $leftName\n+++ $rightName\n")
        val changes = script.indices.filter { script[it].first != ' ' }
        var i = 0
        while (i < changes.size) {
            val start = maxOf(0, changes[i] - context)
            var end = minOf(script.size - 1, changes[i] + context)
            var j = i
            while (j + 1 < changes.size && changes[j + 1] - context <= end + 1) { j++; end = minOf(script.size - 1, changes[j] + context) }
            val hunk = script.subList(start, end + 1)
            val xStart = hunk.first().second
            val yStart = hunk.first().third
            val xLen = hunk.count { it.first != '+' }
            val yLen = hunk.count { it.first != '-' }
            out.append("@@ -${if (xLen == 0) xStart else xStart + 1},$xLen +${if (yLen == 0) yStart else yStart + 1},$yLen @@\n")
            for ((op, xi, yi) in hunk) out.append(op).append(if (op == '+') y[yi] else x[xi]).append('\n')
            if (out.length > MAX_TEXT * 2) break
            i = j + 1
        }
        return out.toString()
    }

    // ---- Helpers ----

    /** A file is binary when its first 8 KiB hold a NUL (read at offset 0, the stream position untouched). */
    fun isBinary(file: OpenedFile): Boolean {
        val buffer = ByteBuffer.allocate(minOf(SNIFF.toLong(), file.size).toInt())
        while (buffer.hasRemaining()) if (file.channel.read(buffer, buffer.position().toLong()) < 0) break
        return sniff(buffer.array().copyOf(buffer.position()))
    }

    private fun sniff(bytes: ByteArray): Boolean {
        for (i in 0 until minOf(bytes.size, SNIFF)) if (bytes[i] == 0.toByte()) return true
        return false
    }

    /** The open descriptor from its start, as a stream (never the path again). */
    fun stream(file: OpenedFile): InputStream {
        file.channel.position(0)
        return Channels.newInputStream(file.channel)
    }

    private fun readByte(file: OpenedFile, at: Long): Byte {
        val b = ByteBuffer.allocate(1)
        file.channel.read(b, at)
        return b.get(0)
    }

    private fun readUpTo(input: InputStream, max: Long, deadline: Deadline): ByteArray {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(64 * 1024)
        var left = max
        while (left > 0) {
            deadline.check()
            val n = input.read(buffer, 0, minOf(buffer.size.toLong(), left).toInt())
            if (n < 0) break
            out.write(buffer, 0, n)
            left -= n
        }
        return out.toByteArray()
    }

    private fun eachChunk(input: InputStream, deadline: Deadline, f: (ByteArray, Int) -> Unit) {
        val buffer = ByteArray(64 * 1024)
        while (true) {
            deadline.check()
            val n = input.read(buffer)
            if (n < 0) break
            f(buffer, n)
        }
    }

    /** Each line's bytes (without its `\n`) and whether a `\n` ended it; [f] false stops. Lines over 1 MiB are cut. */
    private fun forEachLine(input: InputStream, deadline: Deadline, f: (ByteArray, Boolean) -> Boolean) {
        val line = ByteArrayOutputStream()
        val buffer = ByteArray(64 * 1024)
        while (true) {
            deadline.check()
            val n = input.read(buffer)
            if (n < 0) break
            var start = 0
            for (i in 0 until n) {
                if (buffer[i] == '\n'.code.toByte()) {
                    line.write(buffer, start, i - start)
                    val go = f(line.toByteArray(), true)
                    line.reset()
                    start = i + 1
                    if (!go) return
                }
            }
            if (line.size() < (1 shl 20)) line.write(buffer, start, minOf(n - start, (1 shl 20) - line.size()))
        }
        if (line.size() > 0) f(line.toByteArray(), false)
    }

    /** UTF-8 with replacement characters for what isn't. */
    fun decode(bytes: ByteArray): String = Charsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPLACE)
        .onUnmappableCharacter(CodingErrorAction.REPLACE)
        .decode(ByteBuffer.wrap(bytes)).toString()

    private fun textOutcome(bytes: ByteArray, truncated: Boolean = false) = clip(CommandOutcome("ok", decode(bytes), exitCode = 0), truncated)

    /** Keeps stdout and stderr within [MAX_TEXT] characters (never splitting a surrogate pair); [truncated] if cut. */
    fun clip(outcome: CommandOutcome, truncated: Boolean): CommandOutcome {
        val (out, cutOut) = cut(outcome.stdout)
        val (err, _) = cut(outcome.stderr)
        return outcome.copy(stdout = out, stderr = err, truncated = outcome.truncated || truncated || cutOut)
    }

    fun cut(text: String, max: Int = MAX_TEXT): Pair<String, Boolean> {
        if (text.length <= max) return text to false
        var end = max
        if (Character.isHighSurrogate(text[end - 1])) end--
        return text.substring(0, end) to true
    }
}
