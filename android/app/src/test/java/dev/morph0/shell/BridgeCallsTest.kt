package dev.morph0.shell

import dev.morph0.bridge.CapabilityGate
import dev.morph0.bridge.ConsentCalls
import dev.morph0.bridge.ConsentStore
import dev.morph0.bridge.HttpHopResponse
import dev.morph0.bridge.GrantState
import dev.morph0.bridge.HttpTransport
import dev.morph0.bridge.LocationFix
import dev.morph0.bridge.LocationSource
import dev.morph0.bridge.NoOsPermissions
import dev.morph0.bridge.SensorSample
import dev.morph0.bridge.SensorSource
import dev.morph0.bridge.Sms
import dev.morph0.bridge.SmsSource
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
    private val inbox = object : SmsSource {
        override fun <T> inbox(since: Long?, until: Long?, read: (Sequence<Sms>) -> T): T =
            read(sequenceOf(Sms("2", "HDFCBK", 1_760_000_100_000, "Rs 90 debited"), Sms("1", "+15550001111", 1_760_000_000_000, "hi")))
    }
    private val bridge by lazy { MiniAppBridge(gate, transport, sms = inbox) { it.run() } }

    /** One accelerometer and a location, faked: what's running, and a way to move. */
    private val sensors = object : SensorSource {
        val running = mutableMapOf<String, (SensorSample) -> Unit>()
        override fun has(sensor: String) = true
        override fun start(sensor: String, hz: Double, listener: (SensorSample) -> Unit): () -> Unit {
            running[sensor] = listener
            return { running.remove(sensor) }
        }
        override fun hasStepCounter() = true
        override fun steps(done: (Long?) -> Unit) = done(42)
    }
    private val location = object : LocationSource {
        val watching = mutableListOf<(LocationFix) -> Unit>()
        override fun enabled() = true
        override fun precise() = false
        override fun current(precise: Boolean, done: (LocationFix?) -> Unit): () -> Unit {
            done(LocationFix(1.0, 2.0, 1500.0, null, 7))
            return {}
        }
        override fun watch(precise: Boolean, listener: (LocationFix) -> Unit): () -> Unit {
            watching += listener
            return { watching.remove(listener) }
        }
    }
    private val devices by lazy { MiniAppBridge(gate, transport, sensors, location) { it.run() } }

    private fun FakeHostView.ask(name: String, data: Any? = null): FakeReply {
        HostCallSchemas.assertValid(name, "request", data)
        return call(name, data).also { reply -> if (reply.rejected == null) HostCallSchemas.assertValid(name, "reply", reply.resolved) }
    }

    private fun miniApp(app: String, capabilities: List<String>) =
        FakeHostView().also { view -> bridge.open(app, capabilities).let { miniAppRouter(tmp.newFolder(), { it.run() }, it.network, sms = it.sms) }.installOn(view) }

    private fun host(onAnswered: () -> Unit = {}) = FakeHostView().also { val r = HostCallRouter(); registerConsentCalls(r, ConsentCalls(gate), onAnswered); r.installOn(it) }

    private val fetch = mapOf("requestId" to "f1", "url" to "https://api.example.com/rates", "method" to "GET", "headers" to mapOf("accept" to "*/*"))

    @Test
    fun `a Mini App view answers fetch and abort, still nothing of the Host's`() {
        val handlers = miniApp("rates", listOf("network")).handlers.keys
        assertEquals(
            setOf(
                "morph0.storage.load", "morph0.storage.set", "morph0.storage.remove", "morph0.storage.clear",
                "morph0.network.fetch", "morph0.network.abort", "morph0.sms.query",
            ),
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
    fun `a view declaring sensors and location answers their calls, its readings and fixes come as events while it's shown`() {
        gate.set("level", "sensors", GrantState.GRANTED)
        gate.set("level", "location", GrantState.GRANTED)
        val sent = mutableListOf<Pair<String, Map<String, Any?>>>()
        val viewBridge = devices.open("level", listOf("sensors", "location")) { name, data ->
            HostCallSchemas.assertValid(name, "data", data)
            sent += name to data
        }
        val view = FakeHostView().also { miniAppRouter(tmp.newFolder(), { it.run() }, viewBridge.network, viewBridge.sensors, viewBridge.location).installOn(it) }
        assertEquals(
            setOf("morph0.sensors.watch", "morph0.sensors.unwatch", "morph0.sensors.steps", "morph0.location.current", "morph0.location.watch", "morph0.location.unwatch"),
            view.handlers.keys.filter { it.startsWith("morph0.sensors.") || it.startsWith("morph0.location.") }.toSet(),
        )
        viewBridge.shown(true)
        assertEquals(mapOf("ok" to true, "value" to null), view.ask("morph0.sensors.watch", mapOf("watchId" to "s1", "sensor" to "accelerometer")).resolved)
        assertEquals(mapOf("ok" to true, "value" to null), view.ask("morph0.location.watch", mapOf("watchId" to "l1")).resolved)
        assertEquals(mapOf("ok" to true, "value" to 42L), view.ask("morph0.sensors.steps").resolved)
        val fix = (view.ask("morph0.location.current", mapOf("precise" to true)).resolved as Map<*, *>)["value"] as Map<*, *>
        assertEquals(false, fix["precise"])

        sensors.running.getValue("accelerometer")(SensorSample(floatArrayOf(0f, 0f, 9.8f), 100))
        location.watching.single()(LocationFix(3.0, 4.0, 10.0, 5.0, 200))
        assertEquals(listOf("morph0.sensors.reading", "morph0.location.fix"), sent.map { it.first })

        // Hidden (another screen, the Activity stopped, a consent prompt over it): both pause.
        viewBridge.shown(false)
        assertEquals(emptyMap<String, Any>(), sensors.running)
        assertEquals(emptyList<Any>(), location.watching)
        viewBridge.shown(true)
        assertEquals(setOf("accelerometer"), sensors.running.keys)
        assertEquals(1, location.watching.size)
        viewBridge.close()
        assertEquals(emptyMap<String, Any>(), sensors.running)
        assertEquals(emptyList<Any>(), location.watching)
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

    @Test
    fun `a Mini App view answers sms query behind consent (#35), the Host's grants follow`() {
        val view = miniApp("spend", listOf("storage", "sms.read"))
        val host = host()
        val reply = view.call("morph0.sms.query", mapOf("limit" to 1))
        assertNull("waiting for the user", reply.resolved)
        val request = events.single()
        assertEquals(mapOf("requestId" to request.second["requestId"], "app" to "spend", "capability" to "sms.read"), request.second)
        host.ask("bridge.consent.answer", mapOf("requestId" to request.second["requestId"], "answer" to "allow"))
        HostCallSchemas.assertValid("morph0.sms.query", "reply", reply.resolved)
        assertEquals(mapOf("ok" to true, "value" to listOf(mapOf("id" to "2", "from" to "HDFCBK", "date" to 1_760_000_100_000, "body" to "Rs 90 debited"))), reply.resolved)
        assertEquals("granted", ((host.ask("bridge.grants.get", mapOf("app" to "spend")).resolved as Map<*, *>)["grants"] as Map<*, *>)["sms.read"])

        val undeclared = miniApp("rates", listOf("network")).ask("morph0.sms.query", mapOf("limit" to 1)).resolved as Map<*, *>
        assertEquals("undeclared", (undeclared["error"] as Map<*, *>)["code"])
        assertEquals("morph0.sms.query failed", view.call("morph0.sms.query", mapOf("limit" to 0)).rejected)
    }
}
