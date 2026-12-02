package dev.morph0.bridge

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * A Mini App's `sensors.watch` and `sensors.steps` on the Kotlin side (#34): `morph0.sensors.*` as a view
 * calls them and the events it gets, each checked against packages/contracts schemas/host-calls.json.
 * Consent comes from a real [CapabilityGate]; the device's sensors are a [FakeSensors].
 */
class SensorCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    /** The device's sensors: which exist, which are running (and at what rate), and the step counter. */
    private class FakeSensors(val present: Set<String> = setOf("accelerometer", "gyroscope", "light")) : SensorSource {
        val running = linkedMapOf<String, Pair<Double, (SensorSample) -> Unit>>()
        val starts = mutableListOf<String>()
        var stepCounter = true
        var steps: Long? = 1234
        var stepsAsked = 0
        override fun has(sensor: String) = sensor in present
        override fun start(sensor: String, hz: Double, listener: (SensorSample) -> Unit): () -> Unit {
            check(sensor !in running) { "$sensor started twice" }
            running[sensor] = hz to listener
            starts += sensor
            return { running.remove(sensor) }
        }
        override fun hasStepCounter() = stepCounter
        override fun steps(done: (Long?) -> Unit) {
            stepsAsked++
            done(steps)
        }
        fun emit(sensor: String, timestamp: Long, vararg values: Float) = running[sensor]?.second?.invoke(SensorSample(values, timestamp))
    }

    private class FakeOs(val needing: Set<String> = emptySet()) : OsPermissions {
        val granted = mutableSetOf<String>()
        var dialogAnswer = true
        val requests = mutableListOf<String>()
        override fun needs(capability: String) = capability in needing
        override fun granted(capability: String) = capability in granted
        override fun request(capability: String, done: (Boolean) -> Unit) {
            requests += capability
            if (dialogAnswer) granted += capability
            done(dialogAnswer)
        }
    }

    private val os = FakeOs(needing = setOf(STEPS_PERMISSION))
    private val hostEvents = mutableListOf<Pair<String, Map<String, Any?>>>()
    private val gate by lazy { CapabilityGate(ConsentStore(File(tmp.root, "grants.tsv")), os) { name, data -> hostEvents += name to data } }
    private val sensors = FakeSensors()
    /** Events to the Mini App's view, schema-checked. */
    private val events = mutableListOf<Pair<String, Map<String, Any?>>>()

    private fun calls(declared: List<String> = listOf("sensors"), grant: Boolean = true): SensorCalls {
        if (grant) gate.set("level", "sensors", GrantState.GRANTED)
        return SensorCalls(gate.session("level", declared), sensors) { name, data ->
            HostCallSchemas.assertValid(name, "data", data)
            events += name to data
        }.also { it.shown(true) }
    }

    private fun SensorCalls.watchCall(id: String, sensor: String, hz: Double? = null): MutableList<Map<*, *>> {
        val data = buildMap { put("watchId", id); put("sensor", sensor); if (hz != null) put("hz", hz) }
        HostCallSchemas.assertValid("morph0.sensors.watch", "request", data)
        val replies = mutableListOf<Map<*, *>>()
        watch(data) {
            HostCallSchemas.assertValid("morph0.sensors.watch", "reply", it)
            replies += it as Map<*, *>
        }
        return replies
    }

    private fun SensorCalls.unwatchCall(id: String) {
        val data = mapOf("watchId" to id)
        HostCallSchemas.assertValid("morph0.sensors.unwatch", "request", data)
        HostCallSchemas.assertValid("morph0.sensors.unwatch", "reply", unwatch(data))
    }

    private fun SensorCalls.stepsCall(): MutableList<Map<*, *>> {
        HostCallSchemas.assertValid("morph0.sensors.steps", "request", null)
        val replies = mutableListOf<Map<*, *>>()
        steps(null) {
            HostCallSchemas.assertValid("morph0.sensors.steps", "reply", it)
            replies += it as Map<*, *>
        }
        return replies
    }

    private val ok = mapOf("ok" to true, "value" to null)
    private fun errorOf(reply: Map<*, *>) = reply["error"] as Map<*, *>
    private fun readings(id: String) = events.filter { it.first == "morph0.sensors.reading" && it.second["watchId"] == id }.map { it.second["reading"] }

    @Test
    fun `a watch answers ok and sends readings of its sensor, motion as x y z and light as lux`() {
        val c = calls()
        assertEquals(listOf(ok), c.watchCall("w1", "accelerometer"))
        assertEquals(listOf(ok), c.watchCall("w2", "light"))
        sensors.emit("accelerometer", 1_000, 0.1f, 9.8f, -0.5f)
        sensors.emit("light", 1_000, 320f)
        assertEquals(listOf(mapOf("x" to 0.1f.toDouble(), "y" to 9.8f.toDouble(), "z" to (-0.5f).toDouble(), "timestamp" to 1_000L)), readings("w1"))
        assertEquals(listOf(mapOf("lux" to 320.0, "timestamp" to 1_000L)), readings("w2"))
    }

    @Test
    fun `readings arrive at most at the asked rate, 10 Hz when none is asked`() {
        val c = calls()
        c.watchCall("w1", "gyroscope", hz = 2.0)
        assertEquals(2.0, sensors.running["gyroscope"]!!.first, 0.0)
        for (t in 0L..2_000L step 100) sensors.emit("gyroscope", 10_000 + t, 0f, 0f, 1f)
        // 0, 500, 1000, 1500, 2000 ms.
        assertEquals(5, readings("w1").size)

        c.watchCall("w2", "accelerometer")
        assertEquals(10.0, sensors.running["accelerometer"]!!.first, 0.0)
    }

    @Test
    fun `two watches of one sensor share it at the faster rate, each at its own`() {
        val c = calls()
        c.watchCall("slow", "accelerometer", hz = 1.0)
        c.watchCall("fast", "accelerometer", hz = 5.0)
        assertEquals(5.0, sensors.running["accelerometer"]!!.first, 0.0)
        for (t in 0L until 1_000L step 100) sensors.emit("accelerometer", 50_000 + t, 1f, 2f, 3f)
        assertEquals(1, readings("slow").size)
        assertEquals(5, readings("fast").size)
        c.unwatchCall("fast")
        assertEquals(1.0, sensors.running["accelerometer"]!!.first, 0.0)
        c.unwatchCall("slow")
        assertTrue(sensors.running.isEmpty())
    }

    @Test
    fun `unwatch stops the sensor, an unknown id is ignored`() {
        val c = calls()
        c.watchCall("w1", "light")
        c.unwatchCall("w1")
        assertTrue(sensors.running.isEmpty())
        sensors.emit("light", 1, 5f)
        assertEquals(emptyList<Any?>(), readings("w1"))
        c.unwatchCall("nope")
    }

    @Test
    fun `watches pause while the Mini App is hidden and resume when it's shown again`() {
        val c = calls()
        c.watchCall("w1", "accelerometer")
        c.watchCall("w2", "light")
        c.shown(false)
        assertTrue(sensors.running.isEmpty())
        c.shown(false)
        c.shown(true)
        assertEquals(setOf("accelerometer", "light"), sensors.running.keys)
        sensors.emit("light", 5, 1f)
        assertEquals(1, readings("w2").size)
    }

    @Test
    fun `a watch made while hidden starts only once the Mini App is shown`() {
        val c = calls()
        c.shown(false)
        assertEquals(listOf(ok), c.watchCall("w1", "gyroscope"))
        assertTrue(sensors.running.isEmpty())
        c.shown(true)
        assertEquals(setOf("gyroscope"), sensors.running.keys)
    }

    @Test
    fun `the first watch asks for consent and waits, unwatched meanwhile it never starts`() {
        val c = calls(grant = false)
        val replies = c.watchCall("w1", "accelerometer")
        assertEquals(emptyList<Any?>(), replies)
        assertEquals("bridge.consent.request", hostEvents.single().first)
        c.unwatchCall("w1")
        gate.answer(hostEvents.single().second["requestId"] as String, "allow")
        assertEquals(listOf(ok), replies)
        assertTrue(sensors.running.isEmpty())
        // No Android permission for a watch.
        assertEquals(emptyList<String>(), os.requests)
    }

    @Test
    fun `undeclared and denied watches answer their CapabilityError and start nothing`() {
        val undeclared = calls(declared = listOf("storage")).watchCall("w1", "light").single()
        assertEquals("undeclared", errorOf(undeclared)["code"])
        gate.set("level", "sensors", GrantState.DENIED)
        val denied = SensorCalls(gate.session("level", listOf("sensors")), sensors) { n, d -> events += n to d }.also { it.shown(true) }.watchCall("w2", "light").single()
        assertEquals("denied", errorOf(denied)["code"])
        assertTrue(sensors.running.isEmpty())
    }

    @Test
    fun `a sensor the device lacks is a clear os_denied`() {
        val missing = FakeSensors(present = setOf("accelerometer"))
        gate.set("level", "sensors", GrantState.GRANTED)
        val c = SensorCalls(gate.session("level", listOf("sensors")), missing) { n, d -> events += n to d }.also { it.shown(true) }
        val error = errorOf(c.watchCall("w1", "gyroscope").single())
        assertEquals("os_denied", error["code"])
        assertTrue(error["message"] as String, (error["message"] as String).contains("no gyroscope"))
    }

    @Test
    fun `turning sensors off in settings ends every watch with revoked, the Mini App keeps running`() {
        val c = calls()
        c.watchCall("w1", "accelerometer")
        c.watchCall("w2", "light")
        gate.set("level", "sensors", GrantState.DENIED)
        assertTrue(sensors.running.isEmpty())
        val ended = events.filter { it.first == "morph0.watch.ended" }.map { it.second }
        assertEquals(listOf("w1", "w2"), ended.map { it["watchId"] })
        assertEquals(listOf("revoked", "revoked"), ended.map { (it["error"] as Map<*, *>)["code"] })
        // Hidden and shown again, nothing restarts.
        c.shown(false)
        c.shown(true)
        assertTrue(sensors.running.isEmpty())
    }

    @Test
    fun `a closed view's watches stop without events`() {
        val c = calls()
        c.watchCall("w1", "accelerometer")
        c.close()
        assertTrue(sensors.running.isEmpty())
        c.shown(true)
        assertTrue(sensors.running.isEmpty())
        assertEquals(emptyList<Any?>(), events.filter { it.first == "morph0.watch.ended" })
    }

    @Test
    fun `a watch id used again replaces its watch`() {
        val c = calls()
        c.watchCall("w1", "accelerometer")
        c.watchCall("w1", "light")
        assertEquals(setOf("light"), sensors.running.keys)
    }

    @Test
    fun `a malformed watch is rejected`() {
        val c = calls()
        assertThrows(IllegalArgumentException::class.java) { c.watch(mapOf("watchId" to "w1", "sensor" to "barometer")) {} }
        assertThrows(IllegalArgumentException::class.java) { c.watch(mapOf("watchId" to "w1", "sensor" to "light", "hz" to 500.0)) {} }
        assertThrows(IllegalArgumentException::class.java) { c.watch(mapOf("sensor" to "light")) {} }
        assertTrue(sensors.running.isEmpty())
    }

    @Test
    fun `steps asks Android for Physical activity after Allow and answers the count since boot`() {
        val c = calls(grant = false)
        val replies = c.stepsCall()
        gate.answer(hostEvents.single().second["requestId"] as String, "allow")
        assertEquals(listOf(mapOf("ok" to true, "value" to 1234L)), replies)
        assertEquals(listOf(STEPS_PERMISSION), os.requests)
    }

    @Test
    fun `steps refused by Android is os_denied, and Android's permission is checked again on every call`() {
        val c = calls()
        os.dialogAnswer = false
        val refused = errorOf(c.stepsCall().single())
        assertEquals("os_denied", refused["code"])
        assertTrue(refused["message"] as String, (refused["message"] as String).contains("Physical activity"))
        assertEquals(0, sensors.stepsAsked)
        os.dialogAnswer = true
        assertEquals(1234L, c.stepsCall().single()["value"])
        assertEquals(1234L, c.stepsCall().single()["value"])
        assertEquals(listOf(STEPS_PERMISSION, STEPS_PERMISSION), os.requests)
    }

    @Test
    fun `steps without a step counter, or without an answer from it, is a clear os_denied`() {
        val c = calls()
        os.granted += STEPS_PERMISSION
        sensors.steps = null
        val silent = errorOf(c.stepsCall().single())
        assertEquals("os_denied", silent["code"])
        sensors.stepCounter = false
        val none = errorOf(c.stepsCall().single())
        assertTrue(none["message"] as String, (none["message"] as String).contains("no step counter"))
        assertEquals(1, sensors.stepsAsked)
    }

    @Test
    fun `a sensor watch never asks Android for a permission`() {
        val c = calls()
        c.watchCall("w1", "accelerometer")
        assertNull(os.requests.firstOrNull())
    }
}
