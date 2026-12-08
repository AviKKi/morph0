package dev.morph0.shell

import java.util.concurrent.ConcurrentHashMap

/** A `cut` range, 1-based; `to` null is to the end of the line. */
data class FieldRange(val from: Int, val to: Int?)

/**
 * One run_command request, checked ([parseCommand]): `$defs.commandRequest` of the host.call schemas, mirrored
 * from packages/contracts src/command.ts (`COMMAND_FIELDS`); command-requests.examples.json keeps them agreeing.
 */
sealed interface CommandRequest {
    val name: String
}

data class LsRequest(val path: String?, val recursive: Boolean, val maxDepth: Int?, val glob: String?, val maxResults: Int?) : CommandRequest { override val name get() = "ls" }
data class StatRequest(val path: String) : CommandRequest { override val name get() = "stat" }
data class FindRequest(val path: String?, val namePattern: String?, val type: String?, val maxDepth: Int?, val maxResults: Int?) : CommandRequest { override val name get() = "find" }
data class CatRequest(val path: String, val maxBytes: Int?) : CommandRequest { override val name get() = "cat" }
data class HeadRequest(val path: String, val lines: Int?, val bytes: Int?) : CommandRequest { override val name get() = "head" }
data class TailRequest(val path: String, val lines: Int?, val bytes: Int?, val fromLine: Int?) : CommandRequest { override val name get() = "tail" }
data class GrepRequest(
    val path: String,
    val patterns: List<String>,
    val regex: Boolean = false,
    val ignoreCase: Boolean = false,
    val invert: Boolean = false,
    val wholeWord: Boolean = false,
    val wholeLine: Boolean = false,
    val count: Boolean = false,
    val onlyMatching: Boolean = false,
    val lineNumbers: Boolean = true,
    val maxMatches: Int? = null,
    val context: Int? = null,
    val glob: String? = null,
    val recursive: Boolean = false,
) : CommandRequest { override val name get() = "grep" }
data class WcRequest(val path: String, val mode: String) : CommandRequest { override val name get() = "wc" }
data class SortRequest(
    val path: String,
    val reverse: Boolean = false,
    val numeric: Boolean = false,
    val version: Boolean = false,
    val ignoreCase: Boolean = false,
    val unique: Boolean = false,
    val stable: Boolean = false,
    val separator: Char? = null,
    val keyField: Int? = null,
) : CommandRequest { override val name get() = "sort" }
data class UniqRequest(val path: String, val mode: String = "all", val count: Boolean = false, val ignoreCase: Boolean = false) : CommandRequest { override val name get() = "uniq" }
data class CutRequest(val path: String, val delimiter: Char?, val fields: List<FieldRange>?, val chars: List<FieldRange>?, val onlyDelimited: Boolean) : CommandRequest { override val name get() = "cut" }
data class TrRequest(val path: String, val from: String, val to: String?, val delete: Boolean, val squeeze: Boolean, val complement: Boolean) : CommandRequest { override val name get() = "tr" }
data class Sha256Request(val path: String) : CommandRequest { override val name get() = "sha256sum" }
data class Base64Request(val path: String) : CommandRequest { override val name get() = "base64" }
data class DiffRequest(val left: String, val right: String, val context: Int?) : CommandRequest { override val name get() = "diff" }

object CommandLimits {
    const val MAX_PATTERNS = 16
    const val MAX_PATTERN = 1000
    const val MAX_PATH = 500
    const val MAX_GLOB = 200
    const val MAX_SET = 256
    const val MIN_TIMEOUT_MS = 1_000L
    const val MAX_TIMEOUT_MS = 30_000L
    const val DEFAULT_TIMEOUT_MS = 10_000L
}

private val FIELDS: Map<String, Set<String>> = mapOf(
    "ls" to setOf("path", "recursive", "maxDepth", "glob", "maxResults"),
    "stat" to setOf("path"),
    "find" to setOf("path", "name", "type", "maxDepth", "maxResults"),
    "cat" to setOf("path", "maxBytes"),
    "head" to setOf("path", "lines", "bytes"),
    "tail" to setOf("path", "lines", "bytes", "fromLine"),
    "grep" to setOf("path", "patterns", "mode", "ignoreCase", "invert", "wholeWord", "wholeLine", "count", "onlyMatching", "lineNumbers", "maxMatches", "context", "glob", "recursive"),
    "wc" to setOf("path", "mode"),
    "sort" to setOf("path", "reverse", "numeric", "version", "ignoreCase", "unique", "stable", "separator", "keyField"),
    "uniq" to setOf("path", "mode", "count", "ignoreCase"),
    "cut" to setOf("path", "delimiter", "fields", "chars", "onlyDelimited"),
    "tr" to setOf("path", "from", "to", "delete", "squeeze", "complement"),
    "sha256sum" to setOf("path"),
    "base64" to setOf("path"),
    "diff" to setOf("left", "right", "context"),
)

val COMMAND_NAMES: Set<String> = FIELDS.keys

/** Checks a run_command request as `$defs.commandRequest` (and TS's validateCommandRequest) does. Throws [IllegalArgumentException]. */
fun parseCommand(data: Any?): CommandRequest {
    val map = data as? Map<*, *> ?: throw IllegalArgumentException("a command request is an object")
    val name = map["command"] as? String ?: throw IllegalArgumentException("command")
    val allowed = FIELDS[name] ?: throw IllegalArgumentException("unknown command")
    require(map.keys.all { it == "command" || it in allowed }) { "unexpected property" }
    val f = Fields(map)
    return when (name) {
        "ls" -> LsRequest(f.path("path", false), f.bool("recursive"), f.int("maxDepth", 1, 8), f.glob("glob"), f.int("maxResults", 1, 1000))
        "stat" -> StatRequest(f.path("path")!!)
        "find" -> FindRequest(f.path("path", false), f.glob("name"), f.enum("type", setOf("file", "dir")), f.int("maxDepth", 1, 8), f.int("maxResults", 1, 1000))
        "cat" -> CatRequest(f.path("path")!!, f.int("maxBytes", 1, 65_536))
        "head" -> HeadRequest(f.path("path")!!, f.int("lines", 1, 1_000_000), f.int("bytes", 1, 1_048_576)).also {
            require(it.lines == null || it.bytes == null) { "lines or bytes" }
        }
        "tail" -> TailRequest(f.path("path")!!, f.int("lines", 1, 1_000_000), f.int("bytes", 1, 1_048_576), f.int("fromLine", 1, 10_000_000)).also {
            require(listOfNotNull(it.lines, it.bytes, it.fromLine).size <= 1) { "one of lines, bytes, fromLine" }
        }
        "grep" -> GrepRequest(
            path = f.path("path")!!,
            patterns = f.patterns(),
            regex = f.enum("mode", setOf("fixed", "regex")) == "regex",
            ignoreCase = f.bool("ignoreCase"),
            invert = f.bool("invert"),
            wholeWord = f.bool("wholeWord"),
            wholeLine = f.bool("wholeLine"),
            count = f.bool("count"),
            onlyMatching = f.bool("onlyMatching"),
            lineNumbers = f.bool("lineNumbers", true),
            maxMatches = f.int("maxMatches", 1, 1000),
            context = f.int("context", 0, 5),
            glob = f.glob("glob"),
            recursive = f.bool("recursive"),
        )
        "wc" -> WcRequest(f.path("path")!!, f.enum("mode", setOf("lines", "words", "bytes", "chars")) ?: throw IllegalArgumentException("mode"))
        "sort" -> SortRequest(
            f.path("path")!!, f.bool("reverse"), f.bool("numeric"), f.bool("version"), f.bool("ignoreCase"), f.bool("unique"), f.bool("stable"),
            f.asciiChar("separator"), f.int("keyField", 1, 100),
        ).also { require(!(it.numeric && it.version)) { "numeric or version" } }
        "uniq" -> UniqRequest(f.path("path")!!, f.enum("mode", setOf("all", "duplicates", "unique")) ?: "all", f.bool("count"), f.bool("ignoreCase"))
        "cut" -> CutRequest(f.path("path")!!, f.asciiChar("delimiter"), f.ranges("fields"), f.ranges("chars"), f.bool("onlyDelimited")).also {
            require((it.fields == null) != (it.chars == null)) { "fields or chars" }
            require(it.chars == null || (it.delimiter == null && !map.containsKey("onlyDelimited"))) { "delimiter goes with fields" }
        }
        "tr" -> TrRequest(f.path("path")!!, f.asciiSet("from") ?: throw IllegalArgumentException("from"), f.asciiSet("to"), f.bool("delete"), f.bool("squeeze"), f.bool("complement")).also {
            require(!(it.delete && it.to != null)) { "delete takes only from" }
            require(it.delete || it.squeeze || it.to != null) { "to" }
        }
        "sha256sum" -> Sha256Request(f.path("path")!!)
        "base64" -> Base64Request(f.path("path")!!)
        "diff" -> DiffRequest(f.path("left")!!, f.path("right")!!, f.int("context", 0, 10))
        else -> throw IllegalArgumentException("unknown command")
    }
}

/** Typed reads of a request's fields, each as its schema says. */
private class Fields(private val map: Map<*, *>) {
    fun path(key: String, required: Boolean = true): String? {
        val value = map[key] ?: if (required) throw IllegalArgumentException(key) else return null
        val s = value as? String ?: throw IllegalArgumentException(key)
        require(s.isNotEmpty() && s.length <= CommandLimits.MAX_PATH && s.none { it < ' ' || it == '\u007f' || it == '\\' }) { key }
        return s
    }

    fun glob(key: String): String? {
        val value = map[key] ?: return null
        val s = value as? String ?: throw IllegalArgumentException(key)
        require(s.isNotEmpty() && s.length <= CommandLimits.MAX_GLOB && s.none { it < ' ' || it == '\u007f' || it == '\\' }) { key }
        return s
    }

    fun bool(key: String, default: Boolean = false): Boolean {
        val value = map[key] ?: return default
        return value as? Boolean ?: throw IllegalArgumentException(key)
    }

    fun int(key: String, min: Int, max: Int): Int? {
        val value = map[key] ?: return null
        val n = value as? Number ?: throw IllegalArgumentException(key)
        val d = n.toDouble()
        require(d == Math.floor(d) && d >= min && d <= max) { key }
        return n.toInt()
    }

    fun enum(key: String, values: Set<String>): String? {
        val value = map[key] ?: return null
        val s = value as? String ?: throw IllegalArgumentException(key)
        require(s in values) { key }
        return s
    }

    fun asciiChar(key: String): Char? {
        val value = map[key] ?: return null
        val s = value as? String ?: throw IllegalArgumentException(key)
        require(s.length == 1 && s[0] in ' '..'~') { key }
        return s[0]
    }

    fun asciiSet(key: String): String? {
        val value = map[key] ?: return null
        val s = value as? String ?: throw IllegalArgumentException(key)
        require(s.isNotEmpty() && s.length <= CommandLimits.MAX_SET && s.all { it in ' '..'~' }) { key }
        return s
    }

    fun patterns(): List<String> {
        val list = map["patterns"] as? List<*> ?: throw IllegalArgumentException("patterns")
        require(list.size in 1..CommandLimits.MAX_PATTERNS) { "patterns" }
        return list.map {
            val p = it as? String ?: throw IllegalArgumentException("patterns")
            // Characters as the schema counts them (code points).
            require(p.isNotEmpty() && p.codePointCount(0, p.length) <= CommandLimits.MAX_PATTERN && p.none { c -> c == '\n' || c == '\r' || c == '\u0000' }) { "patterns" }
            p
        }
    }

    fun ranges(key: String): List<FieldRange>? {
        val value = map[key] ?: return null
        val list = value as? List<*> ?: throw IllegalArgumentException(key)
        require(list.size in 1..20) { key }
        return list.map {
            val r = it as? Map<*, *> ?: throw IllegalArgumentException(key)
            require(r.keys.all { k -> k == "from" || k == "to" }) { key }
            val nested = Fields(r)
            val from = nested.int("from", 1, 10_000) ?: throw IllegalArgumentException(key)
            val to = nested.int("to", 1, 10_000)
            require(to == null || to >= from) { key }
            FieldRange(from, to)
        }
    }
}

/**
 * The argv of each Toybox adapter (spec §5; plan B §1.5): `[TOYBOX, applet, flags…, "--", operands…]`. Flags come
 * only from this object's per-applet sets, numbers are rendered here, and the only model strings that reach argv
 * are grep patterns (each behind `-e`), a cut delimiter and a sort separator (one ASCII character, as an option's
 * value) and tr's sets (after `--`). No path, no `--color`, `-r`, `-f`, `-o`, `-R`, `-M`, `-S`, ever.
 */
object ArgvBuilder {
    const val TOYBOX = "/system/bin/toybox"
    val APPROVED = setOf("grep", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "sha256sum", "base64")

    /** Each applet's flags; those in [VALUED] take the next element as their value. */
    private val FLAGS: Map<String, Set<String>> = mapOf(
        "grep" to setOf("-F", "-E", "-i", "-v", "-w", "-x", "-c", "-o", "-n", "-m", "-C", "-e"),
        "head" to setOf("-n", "-c", "--"),
        "tail" to setOf("-n", "-c", "--"),
        "wc" to setOf("-l", "-w", "-c", "-m", "--"),
        "sort" to setOf("-r", "-n", "-V", "-f", "-u", "-s", "-t", "-k", "--"),
        "uniq" to setOf("-c", "-d", "-u", "-i", "--"),
        "cut" to setOf("-d", "-f", "-c", "-s", "--"),
        "tr" to setOf("-d", "-s", "-c", "--"),
        "sha256sum" to setOf("--"),
        "base64" to setOf("--"),
    )
    private val VALUED: Map<String, Set<String>> = mapOf(
        "grep" to setOf("-m", "-C", "-e"),
        "head" to setOf("-n", "-c"),
        "tail" to setOf("-n", "-c"),
        "sort" to setOf("-t", "-k"),
        "cut" to setOf("-d", "-f", "-c"),
    )

    /** The Toybox applet that runs [request]; null for the broker's own commands (ls, stat, find, cat, diff). */
    fun applet(request: CommandRequest): String? = request.name.takeIf { it in APPROVED }

    /** The argv for [request]. Throws [IllegalArgumentException] for a broker-only command. */
    fun build(request: CommandRequest): List<String> {
        val args = mutableListOf<String>()
        fun flag(f: String, on: Boolean = true) {
            if (on) args += f
        }
        val applet = applet(request) ?: throw IllegalArgumentException("${request.name} has no Toybox adapter")
        when (request) {
            is GrepRequest -> {
                flag(if (request.regex) "-E" else "-F")
                flag("-i", request.ignoreCase)
                flag("-v", request.invert)
                flag("-w", request.wholeWord)
                flag("-x", request.wholeLine)
                flag("-c", request.count)
                flag("-o", request.onlyMatching)
                flag("-n", request.lineNumbers && !request.count)
                request.maxMatches?.let { args += listOf("-m", it.toString()) }
                request.context?.takeIf { it > 0 && !request.count && !request.onlyMatching }?.let { args += listOf("-C", it.toString()) }
                for (p in request.patterns) args += listOf("-e", p)
            }
            is HeadRequest -> {
                if (request.bytes != null) args += listOf("-c", request.bytes.toString()) else args += listOf("-n", (request.lines ?: 10).toString())
                args += "--"
            }
            is TailRequest -> {
                when {
                    request.bytes != null -> args += listOf("-c", request.bytes.toString())
                    request.fromLine != null -> args += listOf("-n", "+${request.fromLine}")
                    else -> args += listOf("-n", (request.lines ?: 10).toString())
                }
                args += "--"
            }
            is WcRequest -> {
                args += when (request.mode) {
                    "lines" -> "-l"
                    "words" -> "-w"
                    "bytes" -> "-c"
                    else -> "-m"
                }
                args += "--"
            }
            is SortRequest -> {
                flag("-r", request.reverse)
                flag("-n", request.numeric)
                flag("-V", request.version)
                flag("-f", request.ignoreCase)
                flag("-u", request.unique)
                flag("-s", request.stable)
                request.separator?.let { args += listOf("-t", it.toString()) }
                request.keyField?.let { args += listOf("-k", "$it,$it") }
                args += "--"
            }
            is UniqRequest -> {
                flag("-c", request.count)
                flag("-d", request.mode == "duplicates")
                flag("-u", request.mode == "unique")
                flag("-i", request.ignoreCase)
                args += "--"
            }
            is CutRequest -> {
                if (request.fields != null) {
                    request.delimiter?.let { args += listOf("-d", it.toString()) }
                    args += listOf("-f", rangeList(request.fields))
                    flag("-s", request.onlyDelimited)
                } else {
                    args += listOf("-c", rangeList(request.chars!!))
                }
                args += "--"
            }
            is TrRequest -> {
                flag("-d", request.delete)
                flag("-s", request.squeeze)
                flag("-c", request.complement)
                args += "--"
                args += request.from
                request.to?.let { args += it }
            }
            is Sha256Request, is Base64Request -> args += "--"
            else -> throw IllegalArgumentException("${request.name} has no Toybox adapter")
        }
        val argv = listOf(TOYBOX, applet) + args
        check(argv)
        return argv
    }

    /** `[{1,1},{3,null}]` → `1,3-`. */
    fun rangeList(ranges: List<FieldRange>): String = ranges.joinToString(",") {
        when (it.to) {
            null -> "${it.from}-"
            it.from -> "${it.from}"
            else -> "${it.from}-${it.to}"
        }
    }

    /**
     * The invariant every argv keeps: Toybox, an approved applet, then only that applet's flags, each valued
     * flag followed by its value, and after `--` only operands (tr's sets). Throws [IllegalStateException].
     */
    fun check(argv: List<String>) {
        check(argv.size >= 2 && argv[0] == TOYBOX && argv[1] in APPROVED) { "argv must start with toybox and an approved applet" }
        check(argv.none { it.contains('\u0000') }) { "NUL in argv" }
        val applet = argv[1]
        val flags = FLAGS.getValue(applet)
        val valued = VALUED[applet].orEmpty()
        var i = 2
        while (i < argv.size) {
            val a = argv[i]
            if (a == "--") {
                check(applet == "tr" || i == argv.size - 1) { "$applet takes no operand" }
                check(argv.size - i - 1 <= 2) { "too many operands" }
                return
            }
            check(a in flags) { "flag $a is not allowed for $applet" }
            if (a in valued) {
                check(i + 1 < argv.size) { "$a needs a value" }
                i++
            }
            i++
        }
    }
}

/**
 * Which Toybox adapters work on this device (ToyboxProbe), and those a run found broken since (an unexpected
 * "unknown option"): off for the rest of the process. Read and changed on the `command` thread.
 */
class ToyboxCapabilities(val version: String?, val applets: Set<String>, adapters: Map<String, Boolean>) {
    private val ok = ConcurrentHashMap(adapters)

    fun enabled(adapter: String): Boolean = ok[adapter] == true

    fun disable(adapter: String) {
        ok[adapter] = false
    }

    fun adapters(): Map<String, Boolean> = ok.toSortedMap()

    companion object {
        /** No Toybox at all (missing binary, exec refused): the broker's fallbacks only. */
        val NONE = ToyboxCapabilities(null, emptySet(), emptyMap())
    }
}
