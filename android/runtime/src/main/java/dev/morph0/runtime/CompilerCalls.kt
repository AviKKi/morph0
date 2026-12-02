package dev.morph0.runtime

import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

/**
 * The Kotlin side of `compiler.compile` and `compiler.link`: unpacks the request NSH hands the handler,
 * runs the [Compiler], and returns its JSON reply as the values a reply resolves with (maps, lists,
 * strings, numbers). Bad source is never a failure: it comes back as diagnostics in the reply.
 * [timing] hears each call's duration, for the performance log (never the source).
 */
class CompilerCalls(private val compiler: Compiler, private val timing: (String, Double) -> Unit = { _, _ -> }) {
    fun compile(data: Any?): Any? {
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("compiler.compile takes an object")
        val path = request["path"] as? String ?: throw IllegalArgumentException("missing path")
        val source = request["source"] as? String ?: throw IllegalArgumentException("missing source")
        val start = System.nanoTime()
        val reply = compiler.compile(path, source)
        timing("compiler.compile $path", (System.nanoTime() - start) / 1e6)
        return parseJson(reply)
    }

    fun link(data: Any?): Any? {
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("compiler.link takes an object")
        val modules = (request["modules"] as? List<*> ?: throw IllegalArgumentException("missing modules")).map {
            val m = it as? Map<*, *> ?: throw IllegalArgumentException("a module is an object")
            fun field(key: String) = m[key] as? String ?: throw IllegalArgumentException("a module's $key is missing")
            Triple(field("path"), field("code"), field("map"))
        }
        val start = System.nanoTime()
        val reply = compiler.link(
            modules.map { it.first }.toTypedArray(),
            modules.map { it.second }.toTypedArray(),
            modules.map { it.third }.toTypedArray(),
        )
        timing("compiler.link ${modules.size} modules", (System.nanoTime() - start) / 1e6)
        return parseJson(reply)
    }
}

/** JSON text → `Map<String, Any?>` / `List<Any?>` / `String` / `Number` / `Boolean` / `null`. */
fun parseJson(text: String): Any? = plain(JSONTokener(text).nextValue())

private fun plain(value: Any?): Any? = when (value) {
    is JSONObject -> value.keys().asSequence().associateWith { plain(value.get(it)) }
    is JSONArray -> (0 until value.length()).map { plain(value.get(it)) }
    JSONObject.NULL -> null
    else -> value
}
