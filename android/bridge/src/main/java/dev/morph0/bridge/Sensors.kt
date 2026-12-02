package dev.morph0.bridge

/**
 * The [OsPermissions] key of `sensors.steps`' own Android permission (ACTIVITY_RECOGNITION, "Physical
 * activity"). A sensor watch needs none.
 */
const val STEPS_PERMISSION = "sensors.steps"

/** The sensors a Mini App can watch (host-calls.json `morph0.sensors.watch`). */
val WATCHABLE_SENSORS: List<String> = listOf("accelerometer", "gyroscope", "light")

/** One sample from the device: Android's values (m/s², rad/s or lux), [timestamp] in ms since epoch. */
class SensorSample(val values: FloatArray, val timestamp: Long)

/** The device's sensors: Android's SensorManager in the app, a fake in tests. */
interface SensorSource {
    /** Whether the device has [sensor] (one of [WATCHABLE_SENSORS]). */
    fun has(sensor: String): Boolean

    /** Starts [sensor] at about [hz], [listener] hearing each sample on any thread. Returns its stop. */
    fun start(sensor: String, hz: Double, listener: (SensorSample) -> Unit): () -> Unit

    fun hasStepCounter(): Boolean

    /** Steps since the device booted, once: null when the step counter didn't answer in time. */
    fun steps(done: (Long?) -> Unit)
}

/**
 * The Kotlin side of one view's `morph0.sensors.*` (#34). Each call asks the view's [session] for
 * `sensors` first (a prompt, then the call waits); `steps` also needs Android's Physical activity
 * permission ([STEPS_PERMISSION]), checked again on every call.
 *
 * A watch runs only while the view is [shown]: hidden, every sensor stops; shown again, they start
 * again. Watches of one sensor share it, at the fastest rate any asks, and each hears at most its own
 * rate. Turning `sensors` off in settings ends every watch with `morph0.watch.ended` (`revoked`).
 *
 * Thread-safe: calls come on the UI thread, samples on the sensors' thread.
 */
class SensorCalls(
    private val session: MiniAppSession,
    private val source: SensorSource,
    /** An event to this view (`morph0.sensors.reading`, `morph0.watch.ended`). */
    private val send: (String, Map<String, Any?>) -> Unit,
) {
    private inner class Watch(val id: String, val sensor: String, val hz: Double) {
        /** Consent given: it runs while the view is shown. */
        var active = false
        var untrack: () -> Unit = {}
        private var last = Long.MIN_VALUE

        /** One sample, kept when at least 1/hz has passed since the last one sent (5% slack for jitter). */
        fun hear(sample: SensorSample) {
            // JSON has no NaN or Infinity: a garbled sample is skipped.
            if (sample.values.size < (if (sensor == "light") 1 else 3) || sample.values.any { !it.isFinite() }) return
            synchronized(this) {
                if (last != Long.MIN_VALUE && sample.timestamp - last < 950.0 / hz) return
                last = sample.timestamp
            }
            send("morph0.sensors.reading", mapOf("watchId" to id, "reading" to reading(sensor, sample)))
        }
    }

    private class Feed(val hz: Double, val stop: () -> Unit)

    private val lock = Any()
    private val watches = linkedMapOf<String, Watch>()
    private val feeds = mutableMapOf<String, Feed>()
    private var shown = false
    private var closed = false

    /** `morph0.sensors.watch`. [reply] gets the shaped reply once. Throws for a malformed request. */
    fun watch(data: Any?, reply: (Any?) -> Unit) {
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("morph0.sensors.watch takes an object")
        val id = request["watchId"] as? String ?: throw IllegalArgumentException("missing watchId")
        require(id.isNotEmpty()) { "empty watchId" }
        val sensor = request["sensor"] as? String ?: throw IllegalArgumentException("missing sensor")
        require(sensor in WATCHABLE_SENSORS) { "unknown sensor" }
        val hz = (request["hz"] as? Number)?.toDouble() ?: DEFAULT_HZ
        require(hz in 0.1..200.0) { "hz out of range" }

        val watch = Watch(id, sensor, hz)
        synchronized(lock) {
            if (closed) return reply(CapabilityFailure.revoked("sensors").reply())
            watches.remove(id)?.let { end(it) }
            watches[id] = watch
        }
        session.check("sensors") { failure ->
            if (failure != null) {
                synchronized(lock) { if (watches[id] === watch) watches.remove(id) }
                return@check reply(failure.reply())
            }
            if (!source.has(sensor)) {
                synchronized(lock) { if (watches[id] === watch) watches.remove(id) }
                return@check reply(missing(sensor).reply())
            }
            synchronized(lock) {
                // Unwatched (or the view closed) while the user was asked: nothing starts.
                if (watches[id] !== watch) return@synchronized
                watch.untrack = session.track("sensors") { revoked -> revoke(watch, revoked) }
                watch.active = true
                sync(sensor)
            }
            reply(OK)
        }
    }

    /** `morph0.sensors.unwatch`. Unknown ids are ignored. */
    fun unwatch(data: Any?): Any? {
        val id = (data as? Map<*, *>)?.get("watchId") as? String ?: throw IllegalArgumentException("missing watchId")
        synchronized(lock) { watches.remove(id)?.let { end(it) } }
        return null
    }

    /** `morph0.sensors.steps`. [reply] gets the shaped reply once. */
    fun steps(@Suppress("UNUSED_PARAMETER") data: Any?, reply: (Any?) -> Unit) {
        session.check("sensors", STEPS_PERMISSION) { failure ->
            if (failure != null) return@check reply((if (failure.code == "os_denied") stepsRefused() else failure).reply())
            if (!source.hasStepCounter()) return@check reply(noStepCounter().reply())
            val once = Once(reply)
            val untrack = session.track("sensors") { revoked -> once(revoked.reply()) }
            try {
                source.steps { count ->
                    untrack()
                    once(if (count == null) silentStepCounter().reply() else mapOf("ok" to true, "value" to count))
                }
            } catch (e: SecurityException) {
                untrack()
                once(CapabilityFailure.osDenied("sensors").reply())
            }
        }
    }

    /** Whether the view is on screen: its watches run only while it is. */
    fun shown(shown: Boolean) {
        synchronized(lock) {
            if (closed || this.shown == shown) return
            this.shown = shown
            for (sensor in WATCHABLE_SENSORS) sync(sensor)
        }
    }

    /** The view is gone: every sensor stops, no event is sent. */
    fun close() {
        synchronized(lock) {
            closed = true
            for (watch in watches.values.toList()) end(watch)
            watches.clear()
        }
    }

    private fun revoke(watch: Watch, revoked: CapabilityFailure) {
        synchronized(lock) {
            if (watches[watch.id] !== watch) return
            watches.remove(watch.id)
            watch.active = false
            sync(watch.sensor)
        }
        send("morph0.watch.ended", mapOf("watchId" to watch.id, "error" to revoked.reply()["error"]))
    }

    /** Under [lock]: [watch] is over. */
    private fun end(watch: Watch) {
        watch.active = false
        watch.untrack()
        sync(watch.sensor)
    }

    /** Under [lock]: [sensor] runs at the fastest rate of its active watches while shown, else stops. */
    private fun sync(sensor: String) {
        val listening = watches.values.filter { it.active && it.sensor == sensor }
        val hz = if (shown && !closed) listening.maxOfOrNull { it.hz } else null
        val feed = feeds[sensor]
        if (feed?.hz == hz) return
        feed?.stop?.invoke()
        feeds.remove(sensor)
        if (hz == null) return
        val stop = try {
            source.start(sensor, hz) { sample -> heard(sensor, sample) }
        } catch (e: SecurityException) {
            return
        }
        feeds[sensor] = Feed(hz, stop)
    }

    private fun heard(sensor: String, sample: SensorSample) {
        val listening = synchronized(lock) { if (shown) watches.values.filter { it.active && it.sensor == sensor } else emptyList() }
        for (watch in listening) watch.hear(sample)
    }

    /** Answers a reply at most once. */
    private class Once(private val reply: (Any?) -> Unit) {
        private var done = false
        operator fun invoke(value: Any?) {
            synchronized(this) {
                if (done) return
                done = true
            }
            reply(value)
        }
    }

    companion object {
        /** A watch's rate when it asks none. */
        const val DEFAULT_HZ = 10.0
        private val OK = mapOf("ok" to true, "value" to null)

        private fun reading(sensor: String, sample: SensorSample): Map<String, Any?> =
            if (sensor == "light") mapOf("lux" to sample.values[0].toDouble().coerceAtLeast(0.0), "timestamp" to sample.timestamp)
            else mapOf("x" to sample.values[0].toDouble(), "y" to sample.values[1].toDouble(), "z" to sample.values[2].toDouble(), "timestamp" to sample.timestamp)

        private fun missing(sensor: String) = CapabilityFailure(
            "os_denied", "sensors",
            "This device has no $sensor sensor, so it can't be watched. Work without it, or watch another sensor.",
        )
        private fun stepsRefused() = CapabilityFailure(
            "os_denied", "sensors",
            "Android refused Physical activity, which sensors.steps() needs. The user can allow it in Android's App info for Morph0; sensor watches still work.",
        )
        private fun noStepCounter() = CapabilityFailure(
            "os_denied", "sensors",
            "This device has no step counter, so sensors.steps() can't count steps. Work without it.",
        )
        private fun silentStepCounter() = CapabilityFailure(
            "os_denied", "sensors",
            "The device's step counter didn't answer in time. Try sensors.steps() again later.",
        )
    }
}
