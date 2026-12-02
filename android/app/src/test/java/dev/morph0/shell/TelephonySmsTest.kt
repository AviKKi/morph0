package dev.morph0.shell

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * What the Telephony adapter asks Android's SMS provider for (#35): the inbox URI (never sent, draft or
 * outbox), only the four columns a Mini App gets, the date bounds as selection arguments (never in the
 * SQL text), newest first.
 */
class TelephonySmsTest {
    @Test
    fun `no bounds selects the whole inbox`() {
        val q = TelephonySmsSource.inboxQuery(null, null)
        assertEquals("content://sms/inbox", TelephonySmsSource.INBOX)
        assertEquals(listOf("_id", "address", "date", "body"), TelephonySmsSource.COLUMNS.toList())
        assertNull(q.selection)
        assertNull(q.args)
        assertEquals("date DESC, _id DESC", TelephonySmsSource.ORDER)
    }

    @Test
    fun `since and until become inclusive bounds, passed as arguments`() {
        TelephonySmsSource.inboxQuery(1_760_000_000_000, null).let {
            assertEquals("date >= ?", it.selection)
            assertArrayEquals(arrayOf("1760000000000"), it.args)
        }
        TelephonySmsSource.inboxQuery(null, 1_760_000_000_000).let {
            assertEquals("date <= ?", it.selection)
            assertArrayEquals(arrayOf("1760000000000"), it.args)
        }
        TelephonySmsSource.inboxQuery(1, 2).let {
            assertEquals("date >= ? AND date <= ?", it.selection)
            assertArrayEquals(arrayOf("1", "2"), it.args)
        }
    }
}
