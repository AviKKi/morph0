package dev.morph0.runtime

/**
 * Each Mini App's recent console, per app and version (Stable and Draft apart): the last [LINES] lines,
 * oldest first, for crash reports. Lines are `consoleLine`s of packages/contracts (`level`, `text`, `at`).
 */
class ConsoleBuffers(private val capacity: Int = LINES) {
    private val buffers = HashMap<Pair<String, String>, ArrayDeque<Map<String, Any>>>()

    fun add(app: String, version: String, line: Map<String, Any>) {
        val buffer = buffers.getOrPut(app to version) { ArrayDeque() }
        buffer.addLast(line)
        while (buffer.size > capacity) buffer.removeFirst()
    }

    /** The kept lines of a version, oldest first. */
    fun last(app: String, version: String): List<Map<String, Any>> = buffers[app to version]?.toList().orEmpty()

    companion object {
        /** `CRASH_CONSOLE_LINES` of packages/contracts (src/runtime.ts). */
        const val LINES = 200
        /** The most characters of a line kept (the shim cuts at 4000 already). */
        const val MAX_TEXT = 4000
        private val LEVELS = setOf("debug", "log", "info", "warn", "error")

        /** A well-formed `consoleLine` from a view's post, or null. */
        fun line(raw: Any?): Map<String, Any>? {
            val map = raw as? Map<*, *> ?: return null
            val level = map["level"] as? String ?: return null
            val text = map["text"] as? String ?: return null
            val at = (map["at"] as? Number)?.toDouble() ?: return null
            if (level !in LEVELS) return null
            return mapOf("level" to level, "text" to text.take(MAX_TEXT), "at" to at)
        }
    }
}
