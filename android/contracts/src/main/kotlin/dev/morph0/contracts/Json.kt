package dev.morph0.contracts

/**
 * Minimal JSON for the contract: parses into the values NSH hands Kotlin handlers and they hand back
 * (`Map<String, Any?>`, `List<Any?>`, `String`, `Long`/`Double`, `Boolean`, `null`). Test-side only;
 * keeps the JVM tests free of Android's stubbed `org.json`.
 */
object Json {
    /** Throws [IllegalArgumentException] for anything that isn't one whole JSON value. */
    fun parse(text: String): Any? = Parser(text).run {
        val value = try {
            value()
        } catch (e: IndexOutOfBoundsException) {
            throw IllegalArgumentException("unexpected end of JSON", e)
        }
        skipSpace()
        require(at == text.length) { "trailing characters at $at" }
        value
    }

    fun stringify(value: Any?): String = when (value) {
        null -> "null"
        is String -> buildString {
            append('"')
            for (c in value) when (c) {
                '"' -> append("\\\""); '\\' -> append("\\\\"); '\n' -> append("\\n"); '\r' -> append("\\r"); '\t' -> append("\\t")
                else -> if (c < ' ') append("\\u%04x".format(c.code)) else append(c)
            }
            append('"')
        }
        is Double -> if (value % 1.0 == 0.0 && kotlin.math.abs(value) < 1e15) value.toLong().toString() else value.toString()
        is Float -> stringify(value.toDouble())
        is Number, is Boolean -> value.toString()
        is Map<*, *> -> value.entries.joinToString(",", "{", "}") { (k, v) -> stringify(k.toString()) + ":" + stringify(v) }
        is Iterable<*> -> value.joinToString(",", "[", "]") { stringify(it) }
        is Array<*> -> stringify(value.toList())
        else -> throw IllegalArgumentException("not a JSON value: ${value::class.java.name}")
    }

    private class Parser(val s: String) {
        var at = 0

        fun skipSpace() { while (at < s.length && s[at].isWhitespace()) at++ }

        fun value(): Any? {
            skipSpace()
            require(at < s.length) { "unexpected end" }
            return when (val c = s[at]) {
                '{' -> obj()
                '[' -> arr()
                '"' -> str()
                't' -> word("true", true)
                'f' -> word("false", false)
                'n' -> word("null", null)
                else -> if (c == '-' || c.isDigit()) num() else throw IllegalArgumentException("unexpected '$c' at $at")
            }
        }

        fun word(w: String, v: Any?): Any? {
            require(s.startsWith(w, at)) { "expected $w at $at" }
            at += w.length
            return v
        }

        fun obj(): Map<String, Any?> {
            val out = LinkedHashMap<String, Any?>()
            at++
            skipSpace()
            if (s[at] == '}') { at++; return out }
            while (true) {
                skipSpace()
                val key = str()
                skipSpace()
                require(s[at++] == ':') { "expected : at ${at - 1}" }
                out[key] = value()
                skipSpace()
                when (s[at++]) { ',' -> continue; '}' -> return out; else -> throw IllegalArgumentException("expected , or } at ${at - 1}") }
            }
        }

        fun arr(): List<Any?> {
            val out = ArrayList<Any?>()
            at++
            skipSpace()
            if (s[at] == ']') { at++; return out }
            while (true) {
                out += value()
                skipSpace()
                when (s[at++]) { ',' -> continue; ']' -> return out; else -> throw IllegalArgumentException("expected , or ] at ${at - 1}") }
            }
        }

        fun str(): String {
            require(s[at++] == '"') { "expected string at ${at - 1}" }
            val out = StringBuilder()
            while (true) {
                when (val c = s[at++]) {
                    '"' -> return out.toString()
                    '\\' -> when (val e = s[at++]) {
                        'n' -> out.append('\n'); 't' -> out.append('\t'); 'r' -> out.append('\r'); 'b' -> out.append('\b')
                        'f' -> out.append('\u000c'); 'u' -> { out.append(s.substring(at, at + 4).toInt(16).toChar()); at += 4 }
                        else -> out.append(e)
                    }
                    else -> out.append(c)
                }
            }
        }

        fun num(): Number {
            val start = at
            while (at < s.length && (s[at].isDigit() || s[at] in "+-.eE")) at++
            val text = s.substring(start, at)
            return if (text.any { it in ".eE" }) text.toDouble() else text.toLongOrNull() ?: text.toDouble()
        }
    }
}
