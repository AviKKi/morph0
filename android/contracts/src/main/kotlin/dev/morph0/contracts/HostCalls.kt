package dev.morph0.contracts

/**
 * Every host.call message (packages/contracts/schemas/host-calls.json, on the classpath), for the
 * native seam's JVM tests: a Kotlin handler's reply, or the request a test plays, must conform.
 *
 * Parts: `request` and `reply` for calls, `data` for events Kotlin sends.
 */
object HostCallSchemas {
    @Suppress("UNCHECKED_CAST")
    private val document: Map<String, Any?> by lazy {
        val text = HostCallSchemas::class.java.classLoader!!.getResource("host-calls.json")!!.readText()
        Json.parse(text) as Map<String, Any?>
    }

    @Suppress("UNCHECKED_CAST")
    private val messages: Map<String, Map<String, Any?>> get() = document["messages"] as Map<String, Map<String, Any?>>

    val names: Set<String> get() = messages.keys

    /** `call` or `event`. */
    fun kind(name: String): String = message(name)["kind"] as String

    /** The component that implements the Kotlin side (`android-shell`, `tokenstore`, `runtime`, `bridge`). */
    fun owner(name: String): String = message(name)["owner"] as String

    fun validate(name: String, part: String, value: Any?): List<String> {
        val message = message(name)
        require(part in message && part in setOf("request", "reply", "data")) { "$name has no $part" }
        return SchemaValidator.validate(message[part], value, document)
    }

    /** Throws [IllegalArgumentException] listing every problem when [value] breaks the schema. */
    fun assertValid(name: String, part: String, value: Any?) {
        val errors = validate(name, part, value)
        require(errors.isEmpty()) { "$name $part: ${errors.joinToString("; ")}" }
    }

    private fun message(name: String) = messages[name] ?: throw IllegalArgumentException("unknown host.call message $name")
}
