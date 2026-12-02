package dev.morph0.shell

import android.content.ContentResolver
import android.net.Uri
import dev.morph0.bridge.Sms
import dev.morph0.bridge.SmsSource

/**
 * [SmsSource] on Android's Telephony provider (#35): the inbox only, read through a cursor that's closed
 * when the Bridge has read what it needs. Android checks READ_SMS on every query (a [SecurityException]
 * when it's refused). Android 17 hides one-time-code messages for their first 3 hours; nothing here
 * changes that.
 */
class TelephonySmsSource(private val resolver: ContentResolver) : SmsSource {
    /** A provider query's selection and its arguments. */
    class InboxQuery(val selection: String?, val args: Array<String>?)

    override fun <T> inbox(since: Long?, until: Long?, read: (Sequence<Sms>) -> T): T {
        val q = inboxQuery(since, until)
        val cursor = resolver.query(Uri.parse(INBOX), COLUMNS, q.selection, q.args, ORDER) ?: return read(emptySequence())
        return cursor.use { c ->
            val id = c.getColumnIndexOrThrow("_id")
            val address = c.getColumnIndexOrThrow("address")
            val date = c.getColumnIndexOrThrow("date")
            val body = c.getColumnIndexOrThrow("body")
            read(generateSequence {
                if (!c.moveToNext()) null
                else Sms(c.getLong(id).toString(), c.getString(address) ?: "", c.getLong(date), c.getString(body) ?: "")
            })
        }
    }

    companion object {
        /** `Telephony.Sms.Inbox.CONTENT_URI`: received messages only. */
        const val INBOX = "content://sms/inbox"
        val COLUMNS = arrayOf("_id", "address", "date", "body")
        /** Newest first; the id breaks ties between messages of the same millisecond. */
        const val ORDER = "date DESC, _id DESC"

        /** The date bounds (both inclusive) as a selection with arguments, never spliced into the SQL. */
        fun inboxQuery(since: Long?, until: Long?): InboxQuery {
            val clauses = mutableListOf<String>()
            val args = mutableListOf<String>()
            if (since != null) { clauses += "date >= ?"; args += since.toString() }
            if (until != null) { clauses += "date <= ?"; args += until.toString() }
            return if (clauses.isEmpty()) InboxQuery(null, null) else InboxQuery(clauses.joinToString(" AND "), args.toTypedArray())
        }
    }
}
