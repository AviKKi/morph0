package dev.morph0.bridge

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean

/** One inbox SMS as a Mini App gets it (host-calls.json `smsMessage`): [date] is ms since epoch. */
data class Sms(val id: String, val from: String, val date: Long, val body: String)

/**
 * The SMS inbox: Android's Telephony provider in the app, a fake in tests. Read-only: Morph0 never sends
 * an SMS and never listens for new ones.
 */
interface SmsSource {
    /**
     * Hands [read] the inbox (never sent, draft or outbox messages) dated from [since] to [until] (ms,
     * both inclusive, either open), newest first, read lazily: [read] stops reading where it stops
     * iterating. The rows are only valid inside [read]. Throws [SecurityException] when Android refuses
     * READ_SMS.
     */
    fun <T> inbox(since: Long?, until: Long?, read: (Sequence<Sms>) -> T): T
}

/** A parsed `morph0.sms.query` request. */
data class SmsQuery(val from: String?, val since: Long?, val until: Long?, val contains: String?, val limit: Int) {
    fun matches(sms: Sms): Boolean =
        (from == null || sms.from == from) &&
            (since == null || sms.date >= since) &&
            (until == null || sms.date <= until) &&
            (contains == null || sms.body.contains(contains, ignoreCase = true))

    companion object {
        const val MAX_LIMIT = 1000

        private val KEYS = setOf("from", "since", "until", "contains", "limit")

        /** Throws [IllegalArgumentException] for anything host-calls.json's request schema refuses. */
        fun parse(data: Any?): SmsQuery {
            val request = data as? Map<*, *> ?: throw IllegalArgumentException("morph0.sms.query takes an object")
            require(request.keys.all { it in KEYS }) { "unknown keys in morph0.sms.query" }
            val limit = request["limit"] as? Number ?: throw IllegalArgumentException("missing limit")
            require(limit.toDouble() == limit.toLong().toDouble() && limit.toLong() in 1..MAX_LIMIT) { "limit must be a whole number from 1 to $MAX_LIMIT" }
            return SmsQuery(
                from = string(request, "from"),
                since = date(request, "since"),
                until = date(request, "until"),
                contains = string(request, "contains"),
                limit = limit.toInt(),
            )
        }

        private fun string(request: Map<*, *>, key: String): String? {
            val value = request[key] ?: return null
            return value as? String ?: throw IllegalArgumentException("$key must be a string")
        }

        private fun date(request: Map<*, *>, key: String): Long? {
            val value = request[key] ?: return null
            val number = value as? Number ?: throw IllegalArgumentException("$key must be ms since epoch")
            require(number.toDouble().isFinite()) { "$key must be ms since epoch" }
            return number.toLong()
        }
    }
}

/**
 * The Kotlin side of one view's `morph0.sms.query` (#35). Each query asks the view's [session] for
 * `sms.read` first (which may prompt and wait, then check Android's READ_SMS: refused, including by
 * Android 15+ restricted settings, it's `os_denied` and the Host shows its onboarding). Allowed, it reads
 * the inbox on [executor] and stays tracked: turning `sms.read` off in settings answers it `revoked` at
 * once. Every query is answered exactly once: with [query]'s `reply`, or its `fail` when reading the
 * inbox breaks some other way (the call rejects, as any failed host.call does).
 */
class SmsCalls(private val session: MiniAppSession, private val source: SmsSource, private val executor: Executor) {
    private val calls = ConcurrentHashMap.newKeySet<InFlight>()

    private inner class InFlight(val reply: (Any?) -> Unit, val fail: (String) -> Unit) {
        private val answered = AtomicBoolean(false)
        @Volatile var untrack: () -> Unit = {}
        val done: Boolean get() = answered.get()

        fun finish(value: Map<String, Any?>) {
            if (!answered.compareAndSet(false, true)) return
            calls.remove(this)
            untrack()
            reply(value)
        }

        fun failed(message: String) {
            if (!answered.compareAndSet(false, true)) return
            calls.remove(this)
            untrack()
            fail(message)
        }
    }

    /**
     * `morph0.sms.query`. [reply] gets the shaped reply, or [fail] a message when the provider breaks:
     * one of them, once, on any thread. Throws for a malformed request.
     */
    fun query(data: Any?, reply: (Any?) -> Unit, fail: (String) -> Unit) {
        val query = SmsQuery.parse(data)
        val call = InFlight(reply, fail)
        calls += call
        session.check(CAPABILITY) { failure ->
            if (failure != null) return@check call.finish(failure.reply())
            call.untrack = session.track(CAPABILITY) { revoked -> call.finish(revoked.reply()) }
            if (call.done) return@check call.untrack()
            executor.execute {
                if (call.done) return@execute
                val value = try {
                    source.inbox(query.since, query.until) { rows -> rows.filter(query::matches).take(query.limit).map(::shape).toList() }
                } catch (e: SecurityException) {
                    return@execute call.finish(session.osDenied(CAPABILITY).reply())
                } catch (e: Exception) {
                    // Never the message itself: it may carry message text or provider internals.
                    return@execute call.failed("morph0.sms.query failed")
                }
                call.finish(mapOf("ok" to true, "value" to value))
            }
        }
    }

    /** The view is gone: its queries end (with `revoked`; nobody hears it). */
    fun close() {
        for (call in calls.toList()) call.finish(CapabilityFailure.revoked(CAPABILITY).reply())
    }

    private fun shape(sms: Sms): Map<String, Any?> = mapOf("id" to sms.id, "from" to sms.from, "date" to sms.date, "body" to sms.body)

    private companion object {
        const val CAPABILITY = "sms.read"
    }
}
