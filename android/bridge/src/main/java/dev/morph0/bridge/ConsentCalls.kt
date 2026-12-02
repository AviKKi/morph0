package dev.morph0.bridge

/**
 * The Host's consent calls (packages/contracts schemas/host-calls.json), over the [CapabilityGate]:
 * `bridge.consent.answer` (the dialog), `bridge.grants.get` / `bridge.grants.set` (the settings
 * toggles) and `bridge.forget` (a deleted Mini App). Registered on the Host's view only: no Mini App
 * can answer its own prompt or grant itself anything.
 */
class ConsentCalls(private val gate: CapabilityGate) {
    fun answer(data: Any?): Any? {
        val request = request(data, "bridge.consent.answer")
        gate.answer(request.str("requestId"), request.str("answer"))
        return null
    }

    fun get(data: Any?): Any? {
        val app = app(request(data, "bridge.grants.get"))
        return mapOf("grants" to gate.grants(app).mapValues { it.value.wire })
    }

    fun set(data: Any?): Any? {
        val request = request(data, "bridge.grants.set")
        val capability = request.str("capability")
        require(capability in PROMPTING) { "not a prompting Capability" }
        gate.set(app(request), capability, GrantState.of(request.str("state")))
        return null
    }

    fun forget(data: Any?): Any? {
        gate.forget(app(request(data, "bridge.forget")))
        return null
    }

    private fun request(data: Any?, name: String) = data as? Map<*, *> ?: throw IllegalArgumentException("$name takes an object")

    private fun Map<*, *>.str(key: String): String = this[key] as? String ?: throw IllegalArgumentException("missing $key")

    private fun app(request: Map<*, *>): String {
        val app = request.str("app")
        require(APP_ID.matches(app) && app.length <= 40) { "bad app id" }
        return app
    }

    private companion object {
        /** packages/contracts `APP_ID`. */
        val APP_ID = Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$")
    }
}
