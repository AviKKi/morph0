package dev.morph0.shell

import android.app.Activity
import android.content.pm.PackageManager
import dev.morph0.bridge.CapabilityGate
import dev.morph0.bridge.ConsentCalls
import android.os.Build
import dev.morph0.bridge.HttpTransport
import dev.morph0.bridge.LocationCalls
import dev.morph0.bridge.LocationSource
import dev.morph0.bridge.MiniAppSession
import dev.morph0.bridge.NetworkCalls
import dev.morph0.bridge.OsPermissions
import dev.morph0.bridge.STEPS_PERMISSION
import dev.morph0.bridge.SensorCalls
import dev.morph0.bridge.SensorSource
import dev.morph0.bridge.SmsCalls
import dev.morph0.bridge.SmsSource
import java.util.concurrent.Executor

/**
 * The Bridge's Host calls (#33), on the Host's view only: the consent dialog's answer and the settings
 * toggles. [onAnswered] hears each answer and toggle (either can end a prompt: the shell uncovers the
 * Mini App once none is left).
 */
fun registerConsentCalls(router: HostCallRouter, consent: ConsentCalls, onAnswered: () -> Unit = {}) {
    router.register("bridge.consent.answer") { data, reply ->
        consent.answer(data)
        onAnswered()
        reply.resolve(null)
    }
    router.register("bridge.grants.get") { data, reply -> reply.resolve(consent.get(data)) }
    router.register("bridge.grants.set") { data, reply ->
        consent.set(data)
        onAnswered()
        reply.resolve(null)
    }
    router.register("bridge.forget") { data, reply -> reply.resolve(consent.forget(data)) }
}

/**
 * What one Mini App view gets of the Bridge: its run's consent, its `fetch`, its sensors and location
 * (#34), which run only while the view is [shown], and its `sms.query` (#35).
 */
class ViewBridge(
    val session: MiniAppSession,
    val network: NetworkCalls,
    val sensors: SensorCalls? = null,
    val location: LocationCalls? = null,
    val sms: SmsCalls? = null,
) {
    /** Whether the view is on screen (shown, not covered, the Activity started): sensors and location pause while it isn't. */
    fun shown(shown: Boolean) {
        sensors?.shown(shown)
        location?.shown(shown)
    }

    /** The view is gone: its fetches, queries and watches end and its waits are dropped. */
    fun close() {
        network.close()
        sensors?.close()
        location?.close()
        sms?.close()
        session.close()
    }
}

/**
 * The Bridge for every Mini App view: one consent gate, one transport, fetches and SMS queries on
 * [executor], and the device's [sensors], [location] and SMS inbox ([sms], #35) when the Host has them.
 */
class MiniAppBridge(
    val gate: CapabilityGate,
    private val transport: HttpTransport,
    private val sensors: SensorSource? = null,
    private val location: LocationSource? = null,
    private val sms: SmsSource? = null,
    private val executor: Executor,
) {
    /** [send] is an event to the view (sensor readings, location fixes, a watch ended). */
    fun open(app: String, capabilities: List<String>, send: (String, Map<String, Any?>) -> Unit = { _, _ -> }): ViewBridge {
        val session = gate.session(app, capabilities)
        return ViewBridge(
            session,
            NetworkCalls(session, transport, executor),
            sensors?.let { SensorCalls(session, it, send) },
            location?.let { LocationCalls(session, it, send) },
            sms?.let { SmsCalls(session, it, executor) },
        )
    }
}

/**
 * Android's permissions behind each Capability, asked through the Activity. `network` needs none (the
 * manifest's INTERNET). Morph0 never revokes an Android permission: that kills the Host's process.
 * A permission missing from the manifest is refused by Android without a dialog, so a Capability is only
 * usable once its ticket declares it.
 */
class ActivityOsPermissions(private val activity: Activity) : OsPermissions {
    private val waiting = mutableMapOf<Int, (Boolean) -> Unit>()
    private var nextCode = 0x3300

    override fun needs(capability: String) = permissions(capability).isNotEmpty()

    /** Any of them: approximate location alone is enough. */
    override fun granted(capability: String) =
        permissions(capability).any { activity.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    override fun request(capability: String, done: (Boolean) -> Unit) {
        val permissions = permissions(capability)
        if (permissions.isEmpty()) return done(true)
        activity.runOnUiThread {
            val code = nextCode++
            waiting[code] = done
            activity.requestPermissions(permissions.toTypedArray(), code)
        }
    }

    /** From the Activity's `onRequestPermissionsResult`. */
    fun onResult(code: Int, results: IntArray) {
        val done = waiting.remove(code) ?: return
        done(results.any { it == PackageManager.PERMISSION_GRANTED })
    }

    private companion object {
        /** Physical activity became a runtime permission in Android 10; before, steps need none. */
        fun permissions(capability: String): List<String> =
            if (capability == STEPS_PERMISSION && Build.VERSION.SDK_INT < 29) emptyList() else PERMISSIONS[capability].orEmpty()

        val PERMISSIONS = mapOf(
            "network" to emptyList(),
            "sms.read" to listOf("android.permission.READ_SMS"),
            "sensors" to emptyList(),
            "location" to listOf("android.permission.ACCESS_COARSE_LOCATION", "android.permission.ACCESS_FINE_LOCATION"),
            STEPS_PERMISSION to listOf("android.permission.ACTIVITY_RECOGNITION"),
        )
    }
}
