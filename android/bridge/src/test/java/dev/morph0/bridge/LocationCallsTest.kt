package dev.morph0.bridge

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * A Mini App's `location.current` and `location.watch` on the Kotlin side (#34): `morph0.location.*` as
 * a view calls them and the events it gets, each checked against packages/contracts
 * schemas/host-calls.json. Consent comes from a real [CapabilityGate] with Android's permissions faked;
 * the device's location is a [FakeLocation].
 */
class LocationCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    /** The device's location: on or off, precise or approximate, and the requests made of it. */
    private class FakeLocation : LocationSource {
        var on = true
        var fine = true
        /** Pending `current` requests: whether precise was asked, and how to answer. */
        val currents = mutableListOf<Pair<Boolean, (LocationFix?) -> Unit>>()
        var cancelled = 0
        val watching = mutableListOf<Pair<Boolean, (LocationFix) -> Unit>>()
        var denyWith: SecurityException? = null
        override fun enabled() = on
        override fun precise() = fine
        override fun current(precise: Boolean, done: (LocationFix?) -> Unit): () -> Unit {
            denyWith?.let { throw it }
            val entry = precise to done
            currents += entry
            return { if (currents.remove(entry)) cancelled++ }
        }
        override fun watch(precise: Boolean, listener: (LocationFix) -> Unit): () -> Unit {
            denyWith?.let { throw it }
            val entry = precise to listener
            watching += entry
            return { watching.remove(entry) }
        }
        fun answer(fix: LocationFix?) = currents.removeAt(0).second(fix)
        fun move(fix: LocationFix) = watching.toList().forEach { it.second(fix) }
    }

    private class FakeOs : OsPermissions {
        var granted = false
        var dialogAnswer = true
        val requests = mutableListOf<String>()
        override fun needs(capability: String) = capability == "location"
        override fun granted(capability: String) = granted
        override fun request(capability: String, done: (Boolean) -> Unit) {
            requests += capability
            granted = dialogAnswer
            done(dialogAnswer)
        }
    }

    private val os = FakeOs()
    private val hostEvents = mutableListOf<Pair<String, Map<String, Any?>>>()
    private val gate by lazy { CapabilityGate(ConsentStore(File(tmp.root, "grants.tsv")), os) { name, data -> hostEvents += name to data } }
    private val device = FakeLocation()
    private val events = mutableListOf<Pair<String, Map<String, Any?>>>()

    private val here = LocationFix(52.52, 13.405, 12.0, 34.0, 1_700_000_000_000)
    private val there = LocationFix(48.8566, 2.3522, 30.0, null, 1_700_000_001_000)

    private fun calls(declared: List<String> = listOf("location"), grant: Boolean = true): LocationCalls {
        if (grant) {
            gate.set("map", "location", GrantState.GRANTED)
            os.granted = true
        }
        return LocationCalls(gate.session("map", declared), device) { name, data ->
            HostCallSchemas.assertValid(name, "data", data)
            events += name to data
        }.also { it.shown(true) }
    }

    private fun LocationCalls.currentCall(precise: Boolean = true): MutableList<Map<*, *>> {
        val data = mapOf("precise" to precise)
        HostCallSchemas.assertValid("morph0.location.current", "request", data)
        val replies = mutableListOf<Map<*, *>>()
        current(data) {
            HostCallSchemas.assertValid("morph0.location.current", "reply", it)
            replies += it as Map<*, *>
        }
        return replies
    }

    private fun LocationCalls.watchCall(id: String): MutableList<Map<*, *>> {
        val data = mapOf("watchId" to id)
        HostCallSchemas.assertValid("morph0.location.watch", "request", data)
        val replies = mutableListOf<Map<*, *>>()
        watch(data) {
            HostCallSchemas.assertValid("morph0.location.watch", "reply", it)
            replies += it as Map<*, *>
        }
        return replies
    }

    private fun LocationCalls.unwatchCall(id: String) {
        val data = mapOf("watchId" to id)
        HostCallSchemas.assertValid("morph0.location.unwatch", "request", data)
        HostCallSchemas.assertValid("morph0.location.unwatch", "reply", unwatch(data))
    }

    private fun errorOf(reply: Map<*, *>) = reply["error"] as Map<*, *>
    private fun fixes(id: String) = events.filter { it.first == "morph0.location.fix" && it.second["watchId"] == id }.map { it.second["fix"] as Map<*, *> }
    private val ok = mapOf("ok" to true, "value" to null)

    @Test
    fun `current answers one precise fix`() {
        val c = calls()
        val replies = c.currentCall()
        assertEquals(listOf(true), device.currents.map { it.first })
        device.answer(here)
        assertEquals(
            listOf(mapOf("ok" to true, "value" to mapOf("latitude" to 52.52, "longitude" to 13.405, "accuracy" to 12.0, "altitude" to 34.0, "timestamp" to 1_700_000_000_000L, "precise" to true))),
            replies,
        )
    }

    @Test
    fun `an approximate-only grant still answers, marked not precise`() {
        val c = calls()
        device.fine = false
        val replies = c.currentCall(precise = true)
        // Without fine location the device can only be asked for an approximate fix.
        assertEquals(listOf(false), device.currents.map { it.first })
        device.answer(there)
        val fix = replies.single()["value"] as Map<*, *>
        assertEquals(false, fix["precise"])
        assertEquals(null, fix["altitude"])
    }

    @Test
    fun `current asked imprecise asks the device for an approximate fix`() {
        val c = calls()
        c.currentCall(precise = false)
        assertEquals(listOf(false), device.currents.map { it.first })
        device.answer(here)
    }

    @Test
    fun `the first call asks for consent, then Android's coarse and fine together, and waits for both`() {
        val c = calls(grant = false)
        val replies = c.currentCall()
        assertEquals("bridge.consent.request", hostEvents.single().first)
        assertTrue(device.currents.isEmpty())
        gate.answer(hostEvents.single().second["requestId"] as String, "allow")
        assertEquals(listOf("location"), os.requests)
        device.answer(here)
        assertEquals(true, replies.single()["ok"])
    }

    @Test
    fun `Android refusing location is os_denied, and its permission is checked again on every call`() {
        gate.set("map", "location", GrantState.GRANTED)
        os.dialogAnswer = false
        val c = calls(grant = false)
        assertEquals("os_denied", errorOf(c.currentCall().single())["code"])
        assertEquals("os_denied", errorOf(c.watchCall("w1").single())["code"])
        assertEquals(listOf("location", "location"), os.requests)
        os.dialogAnswer = true
        c.currentCall()
        assertEquals(1, device.currents.size)
    }

    @Test
    fun `location services off is a clear error, for current and for watch`() {
        val c = calls()
        device.on = false
        val current = errorOf(c.currentCall().single())
        assertEquals("os_denied", current["code"])
        assertTrue(current["message"] as String, (current["message"] as String).contains("Location is turned off"))
        val watch = errorOf(c.watchCall("w1").single())
        assertTrue((watch["message"] as String).contains("Location is turned off"))
        assertTrue(device.currents.isEmpty() && device.watching.isEmpty())
    }

    @Test
    fun `no fix in time is a clear error`() {
        val c = calls()
        val replies = c.currentCall()
        device.answer(null)
        val error = errorOf(replies.single())
        assertEquals("os_denied", error["code"])
        assertTrue(error["message"] as String, (error["message"] as String).contains("no location fix"))
    }

    @Test
    fun `a SecurityException from Android is os_denied`() {
        val c = calls()
        device.denyWith = SecurityException("no")
        assertEquals("os_denied", errorOf(c.currentCall().single())["code"])
        assertEquals("os_denied", errorOf(c.watchCall("w1").single())["code"])
    }

    @Test
    fun `undeclared is refused at once with no prompt`() {
        val c = calls(declared = listOf("storage"))
        assertEquals("undeclared", errorOf(c.currentCall().single())["code"])
        assertEquals("undeclared", errorOf(c.watchCall("w1").single())["code"])
        assertTrue(hostEvents.isEmpty())
    }

    @Test
    fun `a watch sends each fix until unwatched`() {
        val c = calls()
        assertEquals(listOf(ok), c.watchCall("w1"))
        device.move(here)
        device.move(there)
        assertEquals(listOf(52.52, 48.8566), fixes("w1").map { it["latitude"] })
        c.unwatchCall("w1")
        assertTrue(device.watching.isEmpty())
        device.move(here)
        assertEquals(2, fixes("w1").size)
        c.unwatchCall("unknown")
    }

    @Test
    fun `watches pause while the Mini App is hidden and resume when it's shown`() {
        val c = calls()
        c.watchCall("w1")
        c.watchCall("w2")
        assertEquals(2, device.watching.size)
        c.shown(false)
        assertTrue(device.watching.isEmpty())
        c.shown(true)
        assertEquals(2, device.watching.size)
        device.move(here)
        assertEquals(1, fixes("w2").size)
    }

    @Test
    fun `a watch shown again with location turned off ends with the clear error`() {
        val c = calls()
        c.watchCall("w1")
        c.shown(false)
        device.on = false
        c.shown(true)
        assertTrue(device.watching.isEmpty())
        val ended = events.single { it.first == "morph0.watch.ended" }.second
        assertEquals("w1", ended["watchId"])
        assertTrue(((ended["error"] as Map<*, *>)["message"] as String).contains("Location is turned off"))
    }

    @Test
    fun `current waits while the Mini App is hidden and asks the device once it's shown`() {
        val c = calls()
        c.shown(false)
        val replies = c.currentCall()
        assertTrue(device.currents.isEmpty())
        c.shown(true)
        device.answer(here)
        assertEquals(true, replies.single()["ok"])
    }

    @Test
    fun `turning location off in settings ends watches and in-flight fixes with revoked`() {
        val c = calls()
        c.watchCall("w1")
        val pending = c.currentCall()
        gate.set("map", "location", GrantState.DENIED)
        assertTrue(device.watching.isEmpty())
        assertEquals(1, device.cancelled)
        assertEquals("revoked", errorOf(pending.single())["code"])
        val ended = events.single { it.first == "morph0.watch.ended" }.second
        assertEquals("revoked", (ended["error"] as Map<*, *>)["code"])
    }

    @Test
    fun `a closed view stops its watches and cancels its fixes`() {
        val c = calls()
        c.watchCall("w1")
        val pending = c.currentCall()
        c.close()
        assertTrue(device.watching.isEmpty())
        assertEquals(1, device.cancelled)
        assertEquals("revoked", errorOf(pending.single())["code"])
        assertTrue(events.none { it.first == "morph0.watch.ended" })
    }

    @Test
    fun `a malformed request is rejected`() {
        val c = calls()
        assertThrows(IllegalArgumentException::class.java) { c.current(mapOf("precise" to "yes")) {} }
        assertThrows(IllegalArgumentException::class.java) { c.watch(mapOf("watchId" to "")) {} }
    }
}
