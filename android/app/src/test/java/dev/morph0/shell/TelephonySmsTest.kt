package dev.morph0.shell

import android.database.Cursor
import dev.morph0.bridge.CapabilityGate
import dev.morph0.bridge.ConsentStore
import dev.morph0.bridge.GrantState
import dev.morph0.bridge.NoOsPermissions
import dev.morph0.bridge.SmsCalls
import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.lang.reflect.Proxy

/**
 * The Telephony adapter (#35) against a fake SMS provider: a store of every box (inbox, sent, draft),
 * answering `content://sms/<box>` queries with the selection, arguments and order Android's provider
 * understands, through a cursor. What it's asked for (the inbox, four columns, the dates as arguments,
 * newest first) and how its rows become messages, read lazily, the cursor always closed.
 */
class TelephonySmsTest {
    @get:Rule val tmp = TemporaryFolder()

    private data class Row(val id: Long, val box: String, val address: String?, val date: Long, val body: String?)

    /** Android's SMS provider, faked: the date selections Morph0 sends, `date DESC, _id DESC`, a cursor over the rows. */
    private class FakeSmsProvider(vararg rows: Row) : ProviderQuery {
        val rows = rows.toList()
        val asked = mutableListOf<List<Any?>>()
        var rowsRead = 0
        var closed = 0
        var refuse = false

        override fun query(uri: String, columns: Array<String>, selection: String?, args: Array<String>?, order: String): Cursor? {
            asked += listOf(uri, columns.toList(), selection, args?.toList(), order)
            if (refuse) throw SecurityException("Permission Denial: opening provider com.android.providers.telephony.SmsProvider requires android.permission.READ_SMS")
            val box = uri.removePrefix("content://sms/").ifEmpty { "all" }
            var selected = rows.filter { box == "all" || it.box == box }
            val clauses = selection?.split(" AND ").orEmpty()
            for ((i, clause) in clauses.withIndex()) {
                val bound = args!![i].toLong()
                selected = when (clause) {
                    "date >= ?" -> selected.filter { it.date >= bound }
                    "date <= ?" -> selected.filter { it.date <= bound }
                    else -> error("the fake provider doesn't know $clause")
                }
            }
            check(order == "date DESC, _id DESC") { "unexpected order $order" }
            return cursor(columns, selected.sortedWith(compareByDescending<Row> { it.date }.thenByDescending { it.id }))
        }

        /** A Cursor over [rows] (android.database.Cursor is an interface: a proxy implements what the adapter uses). */
        private fun cursor(columns: Array<String>, rows: List<Row>): Cursor {
            var at = -1
            fun value(column: Int): Any? = rows[at].let { r -> when (columns[column]) { "_id" -> r.id; "address" -> r.address; "date" -> r.date; "body" -> r.body; else -> null } }
            return Proxy.newProxyInstance(Cursor::class.java.classLoader, arrayOf(Cursor::class.java)) { _, method, a ->
                when (method.name) {
                    "getColumnIndexOrThrow" -> columns.indexOf(a!![0]).also { require(it >= 0) { "no column ${a[0]}" } }
                    "moveToNext" -> (++at < rows.size).also { if (it) rowsRead++ }
                    "getLong" -> value(a!![0] as Int) as Long
                    "getString" -> value(a!![0] as Int) as String?
                    "close" -> { closed++; null }
                    else -> throw UnsupportedOperationException(method.name)
                }
            } as Cursor
        }
    }

    private val day = 86_400_000L
    private val t0 = 1_760_000_000_000L
    private val provider = FakeSmsProvider(
        Row(11, "inbox", "HDFCBK", t0 + day, "Rs 250.00 debited at SWIGGY"),
        Row(12, "sent", "+15550001111", t0 + 2 * day, "On my way"),
        Row(13, "inbox", "+15550001111", t0 + 3 * day, "Dinner at 8?"),
        Row(14, "inbox", null, t0 + 3 * day, null),
        Row(15, "draft", "", t0 + 4 * day, "unsent"),
        Row(16, "inbox", "ICICIB", t0 + 5 * day, "Your OTP is 123456"),
    )
    private val source = TelephonySmsSource(provider)

    private fun all(since: Long? = null, until: Long? = null) = source.inbox(since, until) { it.toList() }

    @Test
    fun `asks for the inbox, four columns, newest first, and makes messages of its rows`() {
        val messages = all()
        assertEquals(listOf("16", "14", "13", "11"), messages.map { it.id })
        assertEquals(listOf("content://sms/inbox", listOf("_id", "address", "date", "body"), null, null, "date DESC, _id DESC"), provider.asked.single())
        // A row with no address or body (some MMS-ish notifications) still reads.
        assertEquals(dev.morph0.bridge.Sms("14", "", t0 + 3 * day, ""), messages[1])
        assertEquals(dev.morph0.bridge.Sms("11", "HDFCBK", t0 + day, "Rs 250.00 debited at SWIGGY"), messages[3])
        assertEquals(1, provider.closed)
    }

    @Test
    fun `since and until go as inclusive bounds in the selection's arguments, never in its text`() {
        assertEquals(listOf("14", "13"), all(t0 + 3 * day, t0 + 3 * day).map { it.id })
        assertEquals("date >= ? AND date <= ?", provider.asked.last()[2])
        assertEquals(listOf("${t0 + 3 * day}", "${t0 + 3 * day}"), provider.asked.last()[3])
        assertEquals(listOf("16"), all(since = t0 + 4 * day).map { it.id })
        assertEquals("date >= ?", provider.asked.last()[2])
        assertEquals(listOf("11"), all(until = t0 + 2 * day).map { it.id })
        assertEquals("date <= ?", provider.asked.last()[2])
        TelephonySmsSource.inboxQuery(1, 2).let {
            assertEquals("date >= ? AND date <= ?", it.selection)
            assertArrayEquals(arrayOf("1", "2"), it.args)
        }
        assertNull(TelephonySmsSource.inboxQuery(null, null).selection)
    }

    @Test
    fun `rows are read only as far as the Bridge reads, and the cursor is closed even when reading throws`() {
        assertEquals(listOf("16"), source.inbox(null, null) { it.take(1).map { m -> m.id }.toList() })
        assertEquals(1, provider.rowsRead)
        assertThrows(IllegalStateException::class.java) { source.inbox(null, null) { error("the reader broke") } }
        assertEquals(2, provider.closed)
    }

    @Test
    fun `through the Bridge, a query answers the inbox only, filtered and capped, a refusal is os_denied`() {
        val events = mutableListOf<String>()
        val gate = CapabilityGate(ConsentStore(File(tmp.root, "grants.tsv")), NoOsPermissions) { name, _ -> events += name }
        gate.set("spend", "sms.read", GrantState.GRANTED)
        val calls = SmsCalls(gate.session("spend", listOf("sms.read")), source) { it.run() }
        val replies = mutableListOf<Any?>()
        val request = mapOf("contains" to "debited", "limit" to 5)
        HostCallSchemas.assertValid("morph0.sms.query", "request", request)
        calls.query(request, { replies += it }, { replies += "failed: $it" })
        HostCallSchemas.assertValid("morph0.sms.query", "reply", replies.single())
        assertEquals(mapOf("ok" to true, "value" to listOf(mapOf("id" to "11", "from" to "HDFCBK", "date" to t0 + day, "body" to "Rs 250.00 debited at SWIGGY"))), replies.single())

        provider.refuse = true
        calls.query(mapOf("limit" to 5), { replies += it }, { replies += "failed: $it" })
        assertEquals("os_denied", ((replies.last() as Map<*, *>)["error"] as Map<*, *>)["code"])
        assertTrue("bridge.osDenied" in events)
    }
}
