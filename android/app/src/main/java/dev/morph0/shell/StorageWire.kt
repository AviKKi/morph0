package dev.morph0.shell

import java.util.Base64

/**
 * The JSON shapes of morph0.files.*, morph0.sqlite.* and appData.* (packages/contracts schemas/host-calls.json):
 * `{ok: true, value}` or `{ok: false, error: {code, message, path?}}`, and SQL values JSON can't carry as tagged
 * objects (`$blob`, `$bigint`, `$real`; the Agent sees blobs only as `$bytes`).
 */
object StorageWire {
    /** ±(2^53−1): a JSON number within it, and whole, is an INTEGER; JS holds it exactly. */
    const val MAX_SAFE_INTEGER = 9007199254740991L

    fun ok(value: Any?): Map<String, Any?> = mapOf("ok" to true, "value" to value)

    fun failure(e: StorageError): Map<String, Any?> =
        mapOf("ok" to false, "error" to buildMap { put("code", e.code); put("message", e.message ?: e.code); e.path?.let { put("path", it) } })

    /** A request's `params` as values. Throws [IllegalArgumentException] for a malformed one (only a hand-made host.call sends it). */
    fun params(list: Any?): List<SqlValue> {
        if (list == null) return emptyList()
        require(list is List<*>) { "params must be an array" }
        return list.map(::param)
    }

    fun param(value: Any?): SqlValue = when (value) {
        null -> SqlValue.Null
        is Boolean -> SqlValue.Integer(if (value) 1 else 0)
        is Int, is Long, is Short, is Byte -> SqlValue.Integer((value as Number).toLong())
        is Number -> {
            val d = value.toDouble()
            require(d.isFinite()) { "params: not a finite number" }
            if (d == Math.floor(d) && Math.abs(d) <= MAX_SAFE_INTEGER) SqlValue.Integer(d.toLong()) else SqlValue.Real(d)
        }
        is String -> SqlValue.Text(value)
        is Map<*, *> -> when {
            value["\$blob"] is String -> SqlValue.Blob(Base64.getDecoder().decode(value["\$blob"] as String))
            value["\$bigint"] is String -> SqlValue.Integer((value["\$bigint"] as String).toLong())
            else -> throw IllegalArgumentException("params: unknown tagged value")
        }
        else -> throw IllegalArgumentException("params: unsupported value")
    }

    /** A Mini App's cell: blobs as base64. */
    fun cell(v: SqlValue): Any? = when (v) {
        is SqlValue.Blob -> mapOf("\$blob" to Base64.getEncoder().encodeToString(v.v))
        else -> scalar(v)
    }

    /** The Agent's cell: blobs only by size. */
    fun agentCell(v: SqlValue): Any? = when (v) {
        is SqlValue.Blob -> mapOf("\$bytes" to v.v.size)
        else -> scalar(v)
    }

    fun rowid(v: Long): Any = if (Math.abs(v) <= MAX_SAFE_INTEGER) v else mapOf("\$bigint" to v.toString())

    /** A statement's result for a Mini App. */
    fun result(r: StatementResult): Map<String, Any?> = mapOf(
        "columns" to r.columns,
        "rows" to r.rows.map { row -> row.map(::cell) },
        "changes" to r.changes,
        "lastInsertRowid" to rowid(r.lastInsertRowid),
    )

    private fun scalar(v: SqlValue): Any? = when (v) {
        SqlValue.Null -> null
        is SqlValue.Integer -> rowid(v.v)
        is SqlValue.Real -> when {
            v.v.isNaN() -> mapOf("\$real" to "NaN")
            v.v == Double.POSITIVE_INFINITY -> mapOf("\$real" to "Infinity")
            v.v == Double.NEGATIVE_INFINITY -> mapOf("\$real" to "-Infinity")
            else -> v.v
        }
        is SqlValue.Text -> v.v
        is SqlValue.Blob -> error("unreachable")
    }
}
