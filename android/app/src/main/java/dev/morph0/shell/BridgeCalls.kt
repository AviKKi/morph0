package dev.morph0.shell

import android.app.Activity
import android.content.pm.PackageManager
import dev.morph0.bridge.CapabilityGate
import dev.morph0.bridge.ConsentCalls
import dev.morph0.bridge.HttpTransport
import dev.morph0.bridge.MiniAppSession
import dev.morph0.bridge.NetworkCalls
import dev.morph0.bridge.OsPermissions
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

/** What one Mini App view gets of the Bridge: its run's consent, and its `fetch`. */
class ViewBridge(val session: MiniAppSession, val network: NetworkCalls) {
    /** The view is gone: its fetches end and its waits are dropped. */
    fun close() {
        network.close()
        session.close()
    }
}

/** The Bridge for every Mini App view: one consent gate, one transport, fetches on [executor]. */
class MiniAppBridge(val gate: CapabilityGate, private val transport: HttpTransport, private val executor: Executor) {
    fun open(app: String, capabilities: List<String>): ViewBridge {
        val session = gate.session(app, capabilities)
        return ViewBridge(session, NetworkCalls(session, transport, executor))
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

    override fun needs(capability: String) = PERMISSIONS[capability].orEmpty().isNotEmpty()

    /** Any of them: approximate location alone is enough. */
    override fun granted(capability: String) =
        PERMISSIONS[capability].orEmpty().any { activity.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    override fun request(capability: String, done: (Boolean) -> Unit) {
        val permissions = PERMISSIONS[capability].orEmpty()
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
        val PERMISSIONS = mapOf(
            "network" to emptyList(),
            "sms.read" to listOf("android.permission.READ_SMS"),
            "sensors" to emptyList(),
            "location" to listOf("android.permission.ACCESS_COARSE_LOCATION", "android.permission.ACCESS_FINE_LOCATION"),
        )
    }
}
