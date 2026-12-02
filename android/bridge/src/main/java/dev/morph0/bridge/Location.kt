package dev.morph0.bridge

/** One fix from the device. [altitude] in metres when known, [timestamp] in ms since epoch. */
data class LocationFix(val latitude: Double, val longitude: Double, val accuracy: Double, val altitude: Double?, val timestamp: Long)

/**
 * The device's location: Android's LocationManager in the app, a fake in tests. Every method may throw
 * [SecurityException] when Android's permission is gone.
 */
interface LocationSource {
    /** Whether location is on in the device's settings (some provider can answer). */
    fun enabled(): Boolean

    /** Whether Android granted precise (fine) location; else only approximate. */
    fun precise(): Boolean

    /** One fix, [precise] or approximate: [done] gets it, or null when none came in time. Returns its cancel. */
    fun current(precise: Boolean, done: (LocationFix?) -> Unit): () -> Unit

    /** Fixes as the device moves, [precise] or approximate, until the returned stop. */
    fun watch(precise: Boolean, listener: (LocationFix) -> Unit): () -> Unit
}

/**
 * The Kotlin side of one view's `morph0.location.*` (#34). Each call asks the view's [session] for
 * `location` first (a prompt, then Android's coarse and fine together), Android's permission checked
 * again on every call. Approximate alone is enough: fixes then say `precise: false`.
 *
 * Foreground only: a watch runs while the view is [shown] and pauses while it's hidden; a `current`
 * made while hidden waits until it's shown. Location off in the device's settings is a clear
 * `os_denied`. Turning `location` off in Morph0's settings ends watches (`morph0.watch.ended`) and
 * in-flight fixes with `revoked`.
 *
 * Thread-safe: calls come on the UI thread, fixes on the location thread.
 */
class LocationCalls(
    private val session: MiniAppSession,
    private val source: LocationSource,
    /** An event to this view (`morph0.location.fix`, `morph0.watch.ended`). */
    private val send: (String, Map<String, Any?>) -> Unit,
) {
    private inner class Watch(val id: String) {
        var active = false
        var stop: (() -> Unit)? = null
        var untrack: () -> Unit = {}
    }

    /** One `current`, answered once: waiting to be shown, then asking the device. */
    private inner class Current(val precise: Boolean, private val reply: (Any?) -> Unit) {
        var cancel: (() -> Unit)? = null
        var untrack: () -> Unit = {}
        /** The device was asked (or is being asked): once only, whoever gets here first. */
        var asked = false
        private var done = false

        fun finish(value: Map<String, Any?>) {
            val cancel = synchronized(lock) {
                if (done) return
                done = true
                currents -= this
                this.cancel.also { this.cancel = null }
            }
            cancel?.invoke()
            untrack()
            reply(value)
        }
    }

    private val lock = Any()
    private val watches = linkedMapOf<String, Watch>()
    private val currents = mutableListOf<Current>()
    private var shown = false
    private var closed = false

    /** `morph0.location.current`. [reply] gets the shaped reply once. Throws for a malformed request. */
    fun current(data: Any?, reply: (Any?) -> Unit) {
        val precise = (data as? Map<*, *>)?.get("precise") as? Boolean ?: throw IllegalArgumentException("missing precise")
        session.check("location") { failure ->
            if (failure != null) return@check reply(failure.reply())
            val call = Current(precise, reply)
            val askNow = synchronized(lock) {
                if (closed) null else {
                    currents += call
                    call.asked = shown
                    shown
                }
            } ?: return@check reply(CapabilityFailure.revoked("location").reply())
            call.untrack = session.track("location") { revoked -> call.finish(revoked.reply()) }
            if (askNow) ask(call)
        }
    }

    /** `morph0.location.watch`. [reply] gets the shaped reply once. Throws for a malformed request. */
    fun watch(data: Any?, reply: (Any?) -> Unit) {
        val id = (data as? Map<*, *>)?.get("watchId") as? String ?: throw IllegalArgumentException("missing watchId")
        require(id.isNotEmpty()) { "empty watchId" }
        val watch = Watch(id)
        synchronized(lock) {
            if (closed) return reply(CapabilityFailure.revoked("location").reply())
            watches.remove(id)?.let { end(it) }
            watches[id] = watch
        }
        session.check("location") { failure ->
            val refusal = failure ?: unavailable()
            if (refusal != null) {
                synchronized(lock) { if (watches[id] === watch) watches.remove(id) }
                return@check reply(refusal.reply())
            }
            val started = synchronized(lock) {
                // Unwatched (or the view closed) while the user was asked: nothing starts.
                if (watches[id] !== watch) return@synchronized true
                watch.untrack = session.track("location") { revoked -> endWith(watch, revoked) }
                watch.active = true
                !shown || start(watch)
            }
            if (started) reply(OK)
            else {
                synchronized(lock) { if (watches[id] === watch) watches.remove(id)?.let { end(it) } }
                reply(CapabilityFailure.osDenied("location").reply())
            }
        }
    }

    /** `morph0.location.unwatch`. Unknown ids are ignored. */
    fun unwatch(data: Any?): Any? {
        val id = (data as? Map<*, *>)?.get("watchId") as? String ?: throw IllegalArgumentException("missing watchId")
        synchronized(lock) { watches.remove(id)?.let { end(it) } }
        return null
    }

    /** Whether the view is on screen: watches run, and fixes are asked for, only while it is. */
    fun shown(shown: Boolean) {
        val ended = mutableListOf<Pair<Watch, CapabilityFailure>>()
        val waiting = synchronized(lock) {
            if (closed || this.shown == shown) return
            this.shown = shown
            if (!shown) {
                for (watch in watches.values) stop(watch)
                return
            }
            // Location may have been turned off while the Mini App was away.
            val off = unavailable()
            for (watch in watches.values.filter { it.active }) {
                val failure = off ?: if (start(watch)) null else CapabilityFailure.osDenied("location")
                if (failure != null) {
                    watches.remove(watch.id)
                    end(watch)
                    ended += watch to failure
                }
            }
            currents.filter { !it.asked }.onEach { it.asked = true }
        }
        for ((watch, failure) in ended) send("morph0.watch.ended", mapOf("watchId" to watch.id, "error" to failure.reply()["error"]))
        for (call in waiting) ask(call)
    }

    /** The view is gone: watches stop with no event, fixes in flight end `revoked`. */
    fun close() {
        val pending = synchronized(lock) {
            closed = true
            for (watch in watches.values.toList()) end(watch)
            watches.clear()
            currents.toList()
        }
        for (call in pending) call.finish(CapabilityFailure.revoked("location").reply())
    }

    /** Asks the device for [call]'s fix (shown, consent given). */
    private fun ask(call: Current) {
        unavailable()?.let { return call.finish(it.reply()) }
        val precise = call.precise && precise()
        try {
            val cancel = source.current(precise) { fix ->
                call.finish(if (fix == null) noFix().reply() else mapOf("ok" to true, "value" to fix.toWire(precise)))
            }
            val late = synchronized(lock) {
                if (call in currents) {
                    call.cancel = cancel
                    false
                } else true
            }
            // Ended (revoked, closed) while the device was asked.
            if (late) cancel()
        } catch (e: SecurityException) {
            call.finish(CapabilityFailure.osDenied("location").reply())
        }
    }

    /** Under [lock]: starts [watch] with the device. False when Android refused. */
    private fun start(watch: Watch): Boolean {
        if (watch.stop != null) return true
        val precise = precise()
        return try {
            watch.stop = source.watch(precise) { fix ->
                val live = synchronized(lock) { watches[watch.id] === watch && watch.active && shown }
                if (live) send("morph0.location.fix", mapOf("watchId" to watch.id, "fix" to fix.toWire(precise)))
            }
            true
        } catch (e: SecurityException) {
            false
        }
    }

    /** Under [lock]: the device stops [watch] (hidden or over). */
    private fun stop(watch: Watch) {
        watch.stop?.invoke()
        watch.stop = null
    }

    /** Under [lock]: [watch] is over. */
    private fun end(watch: Watch) {
        watch.active = false
        stop(watch)
        watch.untrack()
    }

    private fun endWith(watch: Watch, failure: CapabilityFailure) {
        synchronized(lock) {
            if (watches[watch.id] !== watch) return
            watches.remove(watch.id)
            end(watch)
        }
        send("morph0.watch.ended", mapOf("watchId" to watch.id, "error" to failure.reply()["error"]))
    }

    private fun precise(): Boolean = try {
        source.precise()
    } catch (e: SecurityException) {
        false
    }

    /** Why the device can't give fixes now (location off, permission gone), or null when it can. */
    private fun unavailable(): CapabilityFailure? = try {
        if (source.enabled()) null else off()
    } catch (e: SecurityException) {
        CapabilityFailure.osDenied("location")
    }

    private companion object {
        val OK = mapOf("ok" to true, "value" to null)

        fun LocationFix.toWire(precise: Boolean): Map<String, Any?> = mapOf(
            "latitude" to latitude,
            "longitude" to longitude,
            "accuracy" to accuracy.coerceAtLeast(0.0),
            "altitude" to altitude,
            "timestamp" to timestamp,
            "precise" to precise,
        )

        fun off() = CapabilityFailure(
            "os_denied", "location",
            "Location is turned off on this device. Ask the user to turn on Location in Android's quick settings, then call again.",
        )
        fun noFix() = CapabilityFailure(
            "os_denied", "location",
            "The device found no location fix in time (no signal, or no provider answered). Try again, perhaps outdoors.",
        )
    }
}
