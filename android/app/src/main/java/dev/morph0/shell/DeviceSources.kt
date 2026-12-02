package dev.morph0.shell

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.location.LocationRequest
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.SystemClock
import android.util.Log
import dev.morph0.bridge.LocationFix
import dev.morph0.bridge.LocationSource
import dev.morph0.bridge.SensorSample
import dev.morph0.bridge.SensorSource
import java.util.concurrent.atomic.AtomicBoolean

/**
 * [SensorSource] on Android's SensorManager (#34): samples arrive on [handler]'s thread. Event times are
 * nanoseconds since boot; Mini Apps get ms since epoch.
 */
class AndroidSensorSource(context: Context, private val handler: Handler) : SensorSource {
    private val manager = context.getSystemService(SensorManager::class.java)

    private fun sensorOf(name: String): Sensor? = manager?.getDefaultSensor(
        when (name) {
            "accelerometer" -> Sensor.TYPE_ACCELEROMETER
            "gyroscope" -> Sensor.TYPE_GYROSCOPE
            "light" -> Sensor.TYPE_LIGHT
            else -> throw IllegalArgumentException("unknown sensor")
        },
    )

    override fun has(sensor: String) = sensorOf(sensor) != null

    override fun start(sensor: String, hz: Double, listener: (SensorSample) -> Unit): () -> Unit {
        val device = sensorOf(sensor) ?: return {}
        val callback = object : SensorEventListener {
            override fun onSensorChanged(event: SensorEvent) = listener(SensorSample(event.values.clone(), epochMs(event.timestamp)))
            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}
        }
        manager.registerListener(callback, device, (1_000_000 / hz).toInt(), handler)
        Log.i(TAG, "sensors: $sensor started at $hz Hz")
        return {
            manager.unregisterListener(callback)
            Log.i(TAG, "sensors: $sensor stopped")
        }
    }

    override fun hasStepCounter() = manager?.getDefaultSensor(Sensor.TYPE_STEP_COUNTER) != null

    /** The step counter reports its count since boot when listened to: the first report answers. */
    override fun steps(done: (Long?) -> Unit) {
        val counter = manager?.getDefaultSensor(Sensor.TYPE_STEP_COUNTER) ?: return done(null)
        val answered = AtomicBoolean(false)
        lateinit var callback: SensorEventListener
        val timeout = Runnable {
            if (answered.compareAndSet(false, true)) {
                manager.unregisterListener(callback)
                done(null)
            }
        }
        callback = object : SensorEventListener {
            override fun onSensorChanged(event: SensorEvent) {
                if (!answered.compareAndSet(false, true)) return
                handler.removeCallbacks(timeout)
                manager.unregisterListener(this)
                done(event.values[0].toLong().coerceAtLeast(0))
            }
            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}
        }
        if (!manager.registerListener(callback, counter, SensorManager.SENSOR_DELAY_NORMAL, handler)) return done(null)
        handler.postDelayed(timeout, STEPS_TIMEOUT_MS)
    }

    private fun epochMs(eventNanos: Long): Long = System.currentTimeMillis() - (SystemClock.elapsedRealtimeNanos() - eventNanos) / 1_000_000

    private companion object {
        const val STEPS_TIMEOUT_MS = 5_000L
    }
}

/**
 * [LocationSource] on Android's platform LocationManager (#34), no Play services: the fused provider
 * (Android 12+), falling back to GPS (precise only) or network. Fixes arrive on [handler]'s thread.
 * Foreground only: the Bridge stops every request while the Mini App is hidden.
 */
class AndroidLocationSource(private val context: Context, private val handler: Handler) : LocationSource {
    private val manager = context.getSystemService(LocationManager::class.java)

    override fun enabled(): Boolean {
        val m = manager ?: return false
        if (Build.VERSION.SDK_INT >= 28 && !m.isLocationEnabled) return false
        return m.getProviders(true).any { it != LocationManager.PASSIVE_PROVIDER }
    }

    override fun precise() = context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    /** The providers to ask, best first, of those on: GPS needs precise location. */
    private fun providers(precise: Boolean): List<String> {
        val on = manager.getProviders(true)
        val order = buildList {
            if (Build.VERSION.SDK_INT >= 31) add(LocationManager.FUSED_PROVIDER)
            if (precise) add(LocationManager.GPS_PROVIDER)
            add(LocationManager.NETWORK_PROVIDER)
        }
        return order.filter { it in on }
    }

    /**
     * Every provider at once, the first fix wins (a fused provider with nothing to fuse can take its
     * whole timeout); none, then the freshest fix any of them remembers.
     */
    override fun current(precise: Boolean, done: (LocationFix?) -> Unit): () -> Unit {
        val candidates = providers(precise)
        if (candidates.isEmpty()) {
            done(null)
            return {}
        }
        val lock = Any()
        var finished = false
        var waiting = candidates.size
        val cancels = mutableListOf<() -> Unit>()
        val cancelAll = { synchronized(lock) { cancels.toList() }.forEach { it() } }
        val answer: (Location?) -> Unit = { location ->
            val outcome = synchronized(lock) {
                waiting--
                when {
                    finished -> null
                    location != null -> { finished = true; fixOf(location) }
                    waiting == 0 -> { finished = true; lastKnown(candidates)?.let(::fixOf) ?: NONE }
                    else -> null
                }
            }
            if (outcome != null) {
                cancelAll()
                done(outcome.takeIf { it !== NONE })
            }
        }
        try {
            for (provider in candidates) {
                val cancel = askOne(provider, precise, answer)
                // A fix that already won leaves nothing for this one to do.
                val late = synchronized(lock) { cancels += cancel; finished }
                if (late) cancel()
            }
        } catch (e: SecurityException) {
            // Android's permission went mid-way: what was asked is cancelled, the Bridge answers os_denied.
            synchronized(lock) { finished = true }
            cancelAll()
            throw e
        }
        return {
            synchronized(lock) { finished = true }
            cancelAll()
        }
    }

    /** Asks [provider] for one fix; returns its cancel. */
    private fun askOne(provider: String, precise: Boolean, answer: (Location?) -> Unit): () -> Unit {
        if (Build.VERSION.SDK_INT < 30) return singleUpdate(provider, answer)
        val signal = CancellationSignal()
        if (Build.VERSION.SDK_INT >= 31) {
            val quality = if (precise) LocationRequest.QUALITY_HIGH_ACCURACY else LocationRequest.QUALITY_BALANCED_POWER_ACCURACY
            val request = LocationRequest.Builder(0).setQuality(quality).setDurationMillis(CURRENT_TIMEOUT_MS).build()
            manager.getCurrentLocation(provider, request, signal, { handler.post(it) }, answer)
        } else {
            manager.getCurrentLocation(provider, signal, { handler.post(it) }, answer)
        }
        return { signal.cancel() }
    }

    override fun watch(precise: Boolean, listener: (LocationFix) -> Unit): () -> Unit {
        val provider = providers(precise).firstOrNull() ?: return {}
        val callback = object : LocationListener {
            override fun onLocationChanged(location: Location) = listener(fixOf(location))
            override fun onProviderEnabled(provider: String) {}
            override fun onProviderDisabled(provider: String) {}
            @Deprecated("Android's") override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
        }
        if (Build.VERSION.SDK_INT >= 31) {
            // A fused provider asked without a quality answers at balanced power: no GPS, so often nothing.
            val quality = if (precise) LocationRequest.QUALITY_HIGH_ACCURACY else LocationRequest.QUALITY_BALANCED_POWER_ACCURACY
            val request = LocationRequest.Builder(WATCH_INTERVAL_MS).setQuality(quality).build()
            manager.requestLocationUpdates(provider, request, { handler.post(it) }, callback)
        } else {
            manager.requestLocationUpdates(provider, WATCH_INTERVAL_MS, 0f, callback, handler.looper)
        }
        Log.i(TAG, "location: watching $provider${if (precise) " (precise)" else ""}")
        return {
            manager.removeUpdates(callback)
            Log.i(TAG, "location: stopped watching $provider")
        }
    }

    /** Before Android 11: one update, or null after [CURRENT_TIMEOUT_MS]. */
    private fun singleUpdate(provider: String, answer: (Location?) -> Unit): () -> Unit {
        val answered = AtomicBoolean(false)
        lateinit var callback: LocationListener
        val timeout = Runnable {
            if (answered.compareAndSet(false, true)) {
                manager.removeUpdates(callback)
                answer(null)
            }
        }
        callback = object : LocationListener {
            override fun onLocationChanged(location: Location) {
                if (!answered.compareAndSet(false, true)) return
                handler.removeCallbacks(timeout)
                manager.removeUpdates(this)
                answer(location)
            }
            override fun onProviderEnabled(provider: String) {}
            override fun onProviderDisabled(provider: String) {}
            @Deprecated("Android's") override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
        }
        manager.requestLocationUpdates(provider, 0L, 0f, callback, handler.looper)
        handler.postDelayed(timeout, CURRENT_TIMEOUT_MS)
        return {
            answered.set(true)
            handler.removeCallbacks(timeout)
            manager.removeUpdates(callback)
        }
    }

    /** The freshest remembered fix, if it's recent enough to stand for "current". */
    private fun lastKnown(providers: List<String>): Location? = providers
        .mapNotNull { try { manager.getLastKnownLocation(it) } catch (e: SecurityException) { null } }
        .filter { System.currentTimeMillis() - it.time < LAST_KNOWN_MAX_AGE_MS }
        .maxByOrNull { it.time }

    private fun fixOf(location: Location) = LocationFix(
        latitude = location.latitude,
        longitude = location.longitude,
        accuracy = if (location.hasAccuracy()) location.accuracy.toDouble() else 0.0,
        altitude = if (location.hasAltitude()) location.altitude else null,
        timestamp = location.time,
    )

    private companion object {
        const val WATCH_INTERVAL_MS = 1_000L
        const val CURRENT_TIMEOUT_MS = 30_000L
        const val LAST_KNOWN_MAX_AGE_MS = 2 * 60_000L
        /** "No fix" inside [current]'s lock. */
        val NONE = LocationFix(0.0, 0.0, 0.0, null, 0)
    }
}
