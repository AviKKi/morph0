package dev.morph0.shell

import dev.morph0.bridge.CapabilityGate
import dev.morph0.bridge.ConsentCalls
import dev.morph0.bridge.ConsentStore
import dev.morph0.bridge.HttpHopResponse
import dev.morph0.bridge.HttpTransport
import dev.morph0.bridge.NoOsPermissions
import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * The Bridge's consent and `fetch` as the shell installs them (#33): a Mini App view's router gets
 * `morph0.network.*` (and still nothing of the Host's); the Host's router gets the consent calls. Played
 * through fake views, every request and reply checked against the host.call schemas.
 */
class BridgeCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    private val events = mutableListOf<Pair<String, Map<String, Any?>>>()
    private val gate by lazy {
        CapabilityGate(ConsentStore(File(tmp.root, "bridge/grants.tsv")), NoOsPermissions) { name, data ->
            HostCallSchemas.assertValid(name, "data", data)
            events += name to data
        }
    }
    private val transport = HttpTransport { hop, _ -> HttpHopResponse(200, "OK", mapOf("content-type" to "text/plain"), "hi from ${hop.url}".toByteArray()) }
    private val bridge by lazy { MiniAppBridge(gate, transport) { it.run() } }

    private fun FakeHostView.ask(name: String, data: Any? = null): FakeReply {
        HostCallSchemas.assertValid(name, "request", data)
        return call(name, data).also { reply -> if (reply.rejected == null) HostCallSchemas.assertValid(name, "reply", reply.resolved) }
    }

    private fun miniApp(app: String, capabilities: List<String>) =
        FakeHostView().also { miniAppRouter(tmp.newFolder(), { it.run() }, bridge.open(app, capabilities).network).installOn(it) }

    private fun host(onAnswered: () -> Unit = {}) = FakeHostView().also { val r = HostCallRouter(); registerConsentCalls(r, ConsentCalls(gate), onAnswered); r.installOn(it) }

    private val fetch = mapOf("requestId" to "f1", "url" to "https://api.example.com/rates", "method" to "GET", "headers" to mapOf("accept" to "*/*"))

    @Test
    fun `a Mini App view answers fetch and abort, still nothing of the Host's`() {
        val handlers = miniApp("rates", listOf("network")).handlers.keys
        assertEquals(
            setOf("morph0.storage.load", "morph0.storage.set", "morph0.storage.remove", "morph0.storage.clear", "morph0.network.fetch", "morph0.network.abort"),
            handlers,
        )
        for (name in handlers) assertEquals(name, "bridge", HostCallSchemas.owner(name))
        assertEquals(setOf("bridge.consent.answer", "bridge.grants.get", "bridge.grants.set", "bridge.forget"), host().handlers.keys)
    }

    @Test
    fun `the first fetch waits for the Host's dialog, then goes through, the Host hears each answer`() {
        val view = miniApp("rates", listOf("storage", "network"))
        var answered = 0
        val host = host { answered++ }
        HostCallSchemas.assertValid("morph0.network.fetch", "request", fetch)
        val reply = view.call("morph0.network.fetch", fetch)
        assertNull("waiting for the user", reply.resolved)
        val request = events.single()
        assertEquals("bridge.consent.request", request.first)
        host.ask("bridge.consent.answer", mapOf("requestId" to request.second["requestId"], "answer" to "allow"))
        assertEquals(1, answered)
        HostCallSchemas.assertValid("morph0.network.fetch", "reply", reply.resolved)
        assertEquals(true, (reply.resolved as Map<*, *>)["ok"])
        assertEquals(mapOf("grants" to mapOf("network" to "granted", "sms.read" to "ask", "sensors" to "ask", "location" to "ask")), host.ask("bridge.grants.get", mapOf("app" to "rates")).resolved)
    }

    @Test
    fun `an undeclared fetch answers undeclared, settings toggles reach every later fetch`() {
        val undeclared = miniApp("rates", listOf("storage")).ask("morph0.network.fetch", fetch).resolved as Map<*, *>
        assertEquals("undeclared", (undeclared["error"] as Map<*, *>)["code"])

        val host = host()
        host.ask("bridge.grants.set", mapOf("app" to "rates", "capability" to "network", "state" to "denied"))
        val view = miniApp("rates", listOf("network"))
        assertEquals("denied", ((view.ask("morph0.network.fetch", fetch).resolved as Map<*, *>)["error"] as Map<*, *>)["code"])
        host.ask("bridge.grants.set", mapOf("app" to "rates", "capability" to "network", "state" to "granted"))
        assertEquals(true, (view.ask("morph0.network.fetch", fetch).resolved as Map<*, *>)["ok"])
        host.ask("bridge.forget", mapOf("app" to "rates"))
        assertEquals("ask", ((host.ask("bridge.grants.get", mapOf("app" to "rates")).resolved as Map<*, *>)["grants"] as Map<*, *>)["network"])
    }

    @Test
    fun `a malformed fetch rejects with only the call's name`() {
        val view = miniApp("rates", listOf("network"))
        assertEquals("morph0.network.fetch failed", view.call("morph0.network.fetch", fetch + ("url" to "http://api.example.com/")).rejected)
        assertEquals("bridge.grants.set failed", host().call("bridge.grants.set", mapOf("app" to "rates", "capability" to "storage", "state" to "denied")).rejected)
    }

    @Test
    fun `a settings toggle also tells the shell, which uncovers the Mini App once no prompt waits`() {
        val view = miniApp("rates", listOf("network"))
        var heard = 0
        val host = host { heard++ }
        view.call("morph0.network.fetch", fetch)
        assertEquals(true, gate.prompting())
        host.ask("bridge.grants.set", mapOf("app" to "rates", "capability" to "network", "state" to "denied"))
        assertEquals(1, heard)
        assertEquals(false, gate.prompting())
    }
}
