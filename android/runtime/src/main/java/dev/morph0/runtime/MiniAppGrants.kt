package dev.morph0.runtime

/**
 * What a Mini App's view may do in NSH (`NshView.setGrantedCapabilities`): only the Bridge's `morph0.*`
 * calls of the Capabilities it declares, each by its exact name. Never a wildcard, never `host.*`,
 * `auth.*`, `files.*` or any other Host call, and NSH's own `fs`, `process`, network, clipboard, picker,
 * status bar and URL opening all off. `network` (fetch) goes through the Bridge's `morph0.network.*`
 * calls, granted here when declared; NSH's own network stays off, and the Bridge's consent (#33) decides
 * each request.
 */
object MiniAppGrants {
    /** The Bridge calls behind each Capability (packages/contracts/schemas/host-calls.json). */
    val CALLS: Map<String, List<String>> = mapOf(
        "storage" to listOf(
            "morph0.storage.load", "morph0.storage.set", "morph0.storage.remove", "morph0.storage.clear",
            // The Mini App's own files and SQLite databases (#60).
            "morph0.files.read", "morph0.files.write", "morph0.files.list", "morph0.files.stat", "morph0.files.mkdir", "morph0.files.move", "morph0.files.delete",
            "morph0.sqlite.open", "morph0.sqlite.exec", "morph0.sqlite.query", "morph0.sqlite.batch", "morph0.sqlite.close",
        ),
        "network" to listOf("morph0.network.fetch", "morph0.network.abort"),
        "sms.read" to listOf("morph0.sms.query"),
        "sensors" to listOf("morph0.sensors.watch", "morph0.sensors.unwatch", "morph0.sensors.steps"),
        "location" to listOf("morph0.location.current", "morph0.location.watch", "morph0.location.unwatch"),
    )

    /** Calls every Mini App view gets whatever it declares: the runtime's console shim (#29). */
    val ALWAYS: List<String> = listOf("morph0.console")

    /** The `host` grant: [ALWAYS] and `storage` (it never prompts), plus each declared Capability's calls. */
    fun hostCalls(capabilities: List<String>): List<String> =
        (ALWAYS + (listOf("storage") + capabilities).distinct().flatMap { CALLS[it].orEmpty() }).distinct().sorted()

    /** The JSON `setGrantedCapabilities` takes: everything off but [hostCalls]. */
    fun json(capabilities: List<String>): String {
        val host = hostCalls(capabilities).joinToString(",") { "\"$it\"" }
        return """{"network":{"hosts":[],"http":[]},"process":{"execute":[],"exit":false,"env":[]},""" +
            """"fs":{"read":[],"write":[]},"statusBar":false,"clipboard":false,"picker":false,"openUrl":false,"host":[$host]}"""
    }
}
