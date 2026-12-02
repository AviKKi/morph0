package dev.morph0.contracts

/**
 * The JSON Schema subset of the host.call schemas, the same as TS's `src/schema.ts` (same keywords,
 * same error texts): type, properties, required, additionalProperties, items, minItems, maxItems, enum,
 * const, minimum, maximum, minLength, maxLength, pattern, oneOf, anyOf, $ref (`#/$defs/<name>`).
 * Annotations are ignored; any other keyword throws, so a schema never silently means less.
 *
 * Values are what NSH hands handlers and handlers reply: maps, lists, strings, numbers, booleans, null.
 */
object SchemaValidator {
    private val annotations = setOf("description", "title", "\$comment", "\$defs", "\$schema", "\$id", "examples")
    private val keywords = setOf(
        "type", "properties", "required", "additionalProperties", "items", "minItems", "maxItems", "enum", "const",
        "minimum", "maximum", "minLength", "maxLength", "pattern", "oneOf", "anyOf", "\$ref",
    )

    /** Every way [value] breaks [schema], as `"<path>: <problem>"`; empty when it conforms. */
    fun validate(schema: Any?, value: Any?, root: Any? = schema): List<String> =
        mutableListOf<String>().also { check(schema, value, "$", root, it) }

    @Suppress("UNCHECKED_CAST")
    private fun check(schema: Any?, value: Any?, path: String, root: Any?, errors: MutableList<String>) {
        if (schema == true) return
        if (schema == false) { errors += "$path: not allowed"; return }
        val s = schema as? Map<String, Any?> ?: throw IllegalArgumentException("schema at $path is not an object")
        for (key in s.keys) require(key in keywords || key in annotations) { "unsupported schema keyword $key at $path" }
        s["\$ref"]?.let { return check(resolve(it as String, root), value, path, root, errors) }

        s["type"]?.let { type ->
            val types = if (type is List<*>) type.map { it as String } else listOf(type as String)
            if (types.none { isType(value, it) }) { errors += "$path: expected ${types.joinToString(" or ")}"; return }
        }
        (s["enum"] as List<*>?)?.let { options ->
            if (options.none { equal(it, value) }) errors += "$path: expected one of ${options.joinToString(", ") { Json.stringify(it) }}"
        }
        if ("const" in s && !equal(s["const"], value)) errors += "$path: expected ${Json.stringify(s["const"])}"

        if (value is String) {
            val length = value.codePointCount(0, value.length)
            num(s, "minLength")?.let { if (length < it) errors += "$path: shorter than ${fmt(it)}" }
            num(s, "maxLength")?.let { if (length > it) errors += "$path: longer than ${fmt(it)}" }
            (s["pattern"] as String?)?.let { if (!Regex(it).containsMatchIn(value)) errors += "$path: does not match $it" }
        }
        if (value is Number) {
            val v = value.toDouble()
            num(s, "minimum")?.let { if (v < it) errors += "$path: less than ${fmt(it)}" }
            num(s, "maximum")?.let { if (v > it) errors += "$path: more than ${fmt(it)}" }
        }
        if (value is List<*>) {
            num(s, "minItems")?.let { if (value.size < it) errors += "$path: fewer than ${fmt(it)} items" }
            num(s, "maxItems")?.let { if (value.size > it) errors += "$path: more than ${fmt(it)} items" }
            if ("items" in s) value.forEachIndexed { i, item -> check(s["items"], item, "$path[$i]", root, errors) }
        }
        if (value is Map<*, *>) {
            for (key in (s["required"] as List<*>?).orEmpty()) if (key !in value) errors += "$path: missing $key"
            val properties = s["properties"] as Map<String, Any?>? ?: emptyMap()
            val additional = s["additionalProperties"]
            for ((key, item) in value) {
                when {
                    key in properties -> check(properties[key], item, "$path.$key", root, errors)
                    additional == false -> errors += "$path: unexpected property $key"
                    additional != null -> check(additional, item, "$path.$key", root, errors)
                }
            }
        }
        (s["anyOf"] as List<*>?)?.let { options ->
            if (options.none { validate(it, value, root).isEmpty() }) errors += "$path: matches none of anyOf"
        }
        (s["oneOf"] as List<*>?)?.let { options ->
            when (options.count { validate(it, value, root).isEmpty() }) {
                0 -> errors += "$path: matches none of oneOf"
                1 -> {}
                else -> errors += "$path: matches more than one of oneOf"
            }
        }
    }

    @Suppress("UNCHECKED_CAST")
    private fun resolve(ref: String, root: Any?): Any? {
        val name = Regex("^#/\\\$defs/([^/]+)\$").find(ref)?.groupValues?.get(1)
        val defs = (root as? Map<String, Any?>)?.get("\$defs") as Map<String, Any?>?
        require(name != null && defs != null && name in defs) { "unresolvable \$ref $ref" }
        return defs[name]
    }

    private fun isType(value: Any?, type: String): Boolean = when (type) {
        "null" -> value == null
        "boolean" -> value is Boolean
        "string" -> value is String
        "number" -> value is Number && value.toDouble().isFinite()
        "integer" -> value is Number && value.toDouble().let { it.isFinite() && it % 1.0 == 0.0 }
        "array" -> value is List<*>
        "object" -> value is Map<*, *>
        else -> throw IllegalArgumentException("unsupported schema type $type")
    }

    private fun equal(a: Any?, b: Any?): Boolean = when {
        a is Number && b is Number -> a.toDouble() == b.toDouble()
        a is List<*> && b is List<*> -> a.size == b.size && a.indices.all { equal(a[it], b[it]) }
        a is Map<*, *> && b is Map<*, *> -> a.size == b.size && a.keys.all { it in b && equal(a[it], b[it]) }
        else -> a == b
    }

    private fun num(s: Map<String, Any?>, key: String): Double? = (s[key] as Number?)?.toDouble()

    private fun fmt(n: Double): String = if (n % 1.0 == 0.0) n.toLong().toString() else n.toString()
}
