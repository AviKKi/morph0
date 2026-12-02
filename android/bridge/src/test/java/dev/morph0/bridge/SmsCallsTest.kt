package dev.morph0.bridge

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * A Mini App's `sms.query` on the Kotlin side (#35): `morph0.sms.query` as a view calls it, each request
 * and reply checked against packages/contracts schemas/host-calls.json. Consent comes from a real
 * [CapabilityGate]; the inbox is a fake SMS provider that keeps the [SmsSource] promise (inbox only,
 * within the dates asked, newest first) over messages stored in any order.
 */
class SmsCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    private val events = mutableListOf<Pair<String, Map<String, Any?>>>()
    private val direct = Executor { it.run() }

    /** Android's READ_SMS, faked: [granted] now, and what its dialog would answer. */
    private class FakeOs(var granted: Boolean = true, var dialogAnswers: Boolean = false) : OsPermissions {
        val asked = mutableListOf<String>()
        override fun needs(capability: String) = capability == "sms.read"
        override fun granted(capability: String) = granted
        override fun request(capability: String, done: (Boolean) -> Unit) {
            asked += capability
            granted = dialogAnswers
            done(dialogAnswers)
        }
    }

    private val os = FakeOs()
    private val gate by lazy {
        CapabilityGate(ConsentStore(File(tmp.root, "grants.tsv")), os) { name, data ->
            HostCallSchemas.assertValid(name, "data", data)
            events += name to data
        }
    }

    /** The Telephony provider, faked: the whole store (inbox and not), in no particular order. */
    private class FakeSmsProvider(vararg messages: Pair<String, Sms>) : SmsSource {
        val stored = messages.toList()
        var refuse = false
        var breaks = false
        var reads = 0
        var rowsRead = 0
        override fun <T> inbox(since: Long?, until: Long?, read: (Sequence<Sms>) -> T): T {
            if (refuse) throw SecurityException("Permission Denial: reading com.android.providers.telephony.SmsProvider requires android.permission.READ_SMS")
            if (breaks) throw IllegalStateException("database disk image is malformed: Rs 250 debited")
            reads++
            val rows = stored.filter { (box, _) -> box == "inbox" }.map { it.second }
                .filter { (since == null || it.date >= since) && (until == null || it.date <= until) }
                .sortedByDescending { it.date }
            return read(rows.asSequence().onEach { rowsRead++ })
        }
    }

    private val day = 86_400_000L
    private val t0 = 1_760_000_000_000L
    private val provider = FakeSmsProvider(
        "inbox" to Sms("11", "HDFCBK", t0 + 1 * day, "Rs 250.00 debited from a/c XX1234 at SWIGGY"),
        "sent" to Sms("12", "+15550001111", t0 + 2 * day, "On my way"),
        "inbox" to Sms("13", "+15550001111", t0 + 3 * day, "Dinner at 8?"),
        "inbox" to Sms("14", "HDFCBK", t0 + 5 * day, "Rs 1,200.00 debited from a/c XX1234 at AMAZON"),
        "inbox" to Sms("15", "ICICIB", t0 + 4 * day, "Your OTP is 123456"),
        "draft" to Sms("16", "", t0 + 6 * day, "unsent draft"),
    )

    /** A query whose reply may come later: [value] waits for it (schema-checked). */
    private class Pending {
        val replies = LinkedBlockingQueue<Any?>()
        fun value(): Map<*, *> {
            val reply = replies.poll(5, TimeUnit.SECONDS) ?: throw AssertionError("no reply")
            HostCallSchemas.assertValid("morph0.sms.query", "reply", reply)
            return reply as Map<*, *>
        }
        fun answered() = replies.isNotEmpty()
    }

    private fun SmsCalls.call(data: Map<String, Any?>): Pending {
        HostCallSchemas.assertValid("morph0.sms.query", "request", data)
        val pending = Pending()
        query(data, { pending.replies.add(it) }, { pending.replies.add("failed: $it") })
        return pending
    }

    private fun granted(app: String = "spend", declared: List<String> = listOf("storage", "sms.read")): MiniAppSession {
        gate.set(app, "sms.read", GrantState.GRANTED)
        return gate.session(app, declared)
    }

    private fun Map<*, *>.messages(): List<Map<*, *>> {
        assertEquals(true, this["ok"])
        return (this["value"] as List<*>).map { it as Map<*, *> }
    }

    private fun Map<*, *>.ids() = messages().map { it["id"] }

    private fun Map<*, *>.error(): Map<*, *> {
        assertEquals(false, this["ok"])
        return this["error"] as Map<*, *>
    }

    @Test
    fun `once granted, a query answers the inbox only, newest first, as id, from, date, body`() {
        val reply = SmsCalls(granted(), provider, direct).call(mapOf("limit" to 100)).value()
        assertEquals(listOf("14", "15", "13", "11"), reply.ids())
        assertEquals(
            mapOf("id" to "14", "from" to "HDFCBK", "date" to t0 + 5 * day, "body" to "Rs 1,200.00 debited from a/c XX1234 at AMAZON"),
            reply.messages().first(),
        )
    }

    @Test
    fun `from is an exact sender match, contains a case-insensitive substring of the body`() {
        val calls = SmsCalls(granted(), provider, direct)
        assertEquals(listOf("14", "11"), calls.call(mapOf("from" to "HDFCBK", "limit" to 100)).value().ids())
        assertEquals(emptyList<Any>(), calls.call(mapOf("from" to "HDFC", "limit" to 100)).value().ids())
        assertEquals(listOf("14", "11"), calls.call(mapOf("contains" to "DEBITED FROM", "limit" to 100)).value().ids())
        assertEquals(listOf("14"), calls.call(mapOf("from" to "HDFCBK", "contains" to "amazon", "limit" to 100)).value().ids())
    }

    @Test
    fun `since and until bound the date, both inclusive, ms since epoch`() {
        val calls = SmsCalls(granted(), provider, direct)
        assertEquals(listOf("14", "15", "13"), calls.call(mapOf("since" to t0 + 3 * day, "limit" to 100)).value().ids())
        assertEquals(listOf("13", "11"), calls.call(mapOf("until" to t0 + 3 * day, "limit" to 100)).value().ids())
        // JSON numbers may arrive as doubles.
        assertEquals(listOf("15", "13"), calls.call(mapOf("since" to (t0 + 3 * day).toDouble(), "until" to (t0 + 4 * day).toDouble(), "limit" to 100)).value().ids())
        assertEquals(emptyList<Any>(), calls.call(mapOf("since" to t0 + 4 * day, "until" to t0 + 3 * day, "limit" to 100)).value().ids())
    }

    @Test
    fun `limit caps the answer and stops reading the inbox there`() {
        val calls = SmsCalls(granted(), provider, direct)
        assertEquals(listOf("14", "15"), calls.call(mapOf("limit" to 2)).value().ids())
        assertEquals(2, provider.rowsRead)
        assertEquals(listOf("14"), calls.call(mapOf("contains" to "debited", "limit" to 1)).value().ids())
    }

    @Test
    fun `a malformed query is refused before anything is read`() {
        val calls = SmsCalls(granted(), provider, direct)
        for (bad in listOf(
            null, "x", emptyMap<String, Any?>(), mapOf("limit" to 0), mapOf("limit" to 1001), mapOf("limit" to 1.5),
            mapOf("limit" to "10"), mapOf("limit" to 10, "from" to 5), mapOf("limit" to 10, "since" to "yesterday"),
            mapOf("limit" to 10, "contains" to listOf("a")), mapOf("limit" to 10, "since" to Double.POSITIVE_INFINITY),
            mapOf("limit" to 10, "type" to "sent"),
        )) {
            assertThrows("$bad", IllegalArgumentException::class.java) { calls.query(bad, {}, {}) }
        }
        assertEquals(0, provider.reads)
    }

    @Test
    fun `undeclared sms read is refused at once with undeclared, no prompt, nothing read`() {
        val error = SmsCalls(gate.session("spend", listOf("storage")), provider, direct).call(mapOf("limit" to 10)).value().error()
        assertEquals("undeclared", error["code"])
        assertEquals("sms.read", error["capability"])
        assertTrue((error["message"] as String).contains("add \"sms.read\""))
        assertEquals(emptyList<Any>(), events)
        assertEquals(0, provider.reads)
    }

    @Test
    fun `the first query waits for the prompt, Allow then Android's dialog reads it, Deny reads nothing`() {
        os.granted = false
        os.dialogAnswers = true
        val first = SmsCalls(gate.session("spend", listOf("sms.read")), provider, direct).call(mapOf("limit" to 1))
        assertFalse("waits for the user", first.answered())
        assertEquals(mapOf("requestId" to "c1", "app" to "spend", "capability" to "sms.read"), events.single().second)
        gate.answer("c1", "allow")
        assertEquals(listOf("sms.read"), os.asked)
        assertEquals(listOf("14"), first.value().ids())

        val refused = SmsCalls(gate.session("other", listOf("sms.read")), provider, direct).call(mapOf("limit" to 1))
        gate.answer(events.last().second["requestId"] as String, "deny")
        assertEquals("denied", refused.value().error()["code"])
        assertEquals(1, provider.reads)
    }

    @Test
    fun `Android refusing READ_SMS (restricted settings) answers os_denied and tells the Host to show its onboarding`() {
        os.granted = false
        os.dialogAnswers = false
        val error = SmsCalls(granted(), provider, direct).call(mapOf("limit" to 10)).value().error()
        assertEquals("os_denied", error["code"])
        assertEquals("sms.read", error["capability"])
        assertEquals("bridge.osDenied" to mapOf<String, Any?>("app" to "spend", "capability" to "sms.read"), events.single())
        assertEquals(0, provider.reads)
    }

    @Test
    fun `the provider refusing despite the check (permission pulled meanwhile) is os_denied too, and the Host hears it`() {
        provider.refuse = true
        val error = SmsCalls(granted(), provider, direct).call(mapOf("limit" to 10)).value().error()
        assertEquals("os_denied", error["code"])
        assertEquals("sms.read", error["capability"])
        assertEquals(listOf("bridge.osDenied"), events.map { it.first })
    }

    @Test
    fun `the provider breaking any other way fails the call (it rejects) with only its name, once`() {
        provider.breaks = true
        val replies = mutableListOf<Any?>()
        val failures = mutableListOf<String>()
        SmsCalls(granted(), provider, direct).query(mapOf("limit" to 10), { replies += it }, { failures += it })
        assertEquals(emptyList<Any?>(), replies)
        assertEquals(listOf("morph0.sms.query failed"), failures)
        assertEquals(emptyList<Any>(), events)
    }

    @Test
    fun `turning sms read off in settings ends an in-flight query with revoked, later ones are denied`() {
        val reading = CountDownLatch(1)
        val release = CountDownLatch(1)
        val slow = object : SmsSource {
            override fun <T> inbox(since: Long?, until: Long?, read: (Sequence<Sms>) -> T): T {
                reading.countDown()
                release.await(5, TimeUnit.SECONDS)
                return read(provider.stored.map { it.second }.asSequence())
            }
        }
        val pool = Executors.newSingleThreadExecutor()
        try {
            val calls = SmsCalls(granted(), slow, pool)
            val inFlight = calls.call(mapOf("limit" to 10))
            assertTrue(reading.await(5, TimeUnit.SECONDS))
            gate.set("spend", "sms.read", GrantState.DENIED)
            assertEquals("revoked", inFlight.value().error()["code"])
            release.countDown()
            Thread.sleep(50)
            assertFalse("answered once", inFlight.answered())
            assertEquals("denied", calls.call(mapOf("limit" to 10)).value().error()["code"])
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun `closing the view ends its queries`() {
        val release = CountDownLatch(1)
        val slow = object : SmsSource {
            override fun <T> inbox(since: Long?, until: Long?, read: (Sequence<Sms>) -> T): T {
                release.await(5, TimeUnit.SECONDS)
                return read(emptySequence())
            }
        }
        val pool = Executors.newSingleThreadExecutor()
        try {
            val calls = SmsCalls(granted(), slow, pool)
            val inFlight = calls.call(mapOf("limit" to 10))
            calls.close()
            assertEquals("revoked", inFlight.value().error()["code"])
            release.countDown()
        } finally {
            pool.shutdownNow()
        }
    }
}
