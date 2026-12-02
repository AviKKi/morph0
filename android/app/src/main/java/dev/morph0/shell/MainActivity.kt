package dev.morph0.shell

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.WindowInsetsController
import com.longbridge.nsh.NshView
import dev.morph0.tokenstore.keystoreTokenStore
import java.io.File

internal const val TAG = "morph0"

/** The android-shell: one full-screen NshView running the prebuilt Host bundle (assets/host/). */
class MainActivity : Activity() {
    private lateinit var view: NshView

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val bundleDir = copyHostBundle()
        view = NshView(this)
        view.setErrorListener { Log.e(TAG, "Host NSH error: $it") }
        // The Host view's NSH grants are exactly what host/nsh.json declares (built into
        // capabilities.json): the Host namespace of host.call. Never given to a Mini App view (#8).
        val grants = File(bundleDir, "capabilities.json").readText()
        check(view.setGrantedCapabilities(grants)) { "Host grants rejected" }

        // Installed on the Host's view only: no Mini App view ever gets these handlers (auth.tokens.* above all).
        val router = HostCallRouter()
        registerShellCalls(router, BuildConfig.VERSION_NAME, ActivityShellActions(this))
        registerTokenStoreCalls(router, keystoreTokenStore(applicationContext))
        router.installOn(NshViewTarget(view))

        setContentView(view)
        // targetSdk 36 forces edge-to-edge; the Host's TSX applies the safe-area insets. Light UI: dark icons.
        if (Build.VERSION.SDK_INT >= 30) {
            window.insetsController?.setSystemBarsAppearance(
                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS,
                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS,
            )
        }
        check(view.loadBundleFile(File(bundleDir, "bundle.js"))) { "Host bundle failed to load" }
    }

    /** NshView loads from files, with app.json and capabilities.json beside the bundle. */
    private fun copyHostBundle(): File {
        val dir = File(filesDir, "host").apply { deleteRecursively(); mkdirs() }
        for (name in assets.list("host").orEmpty()) {
            assets.open("host/$name").use { input -> File(dir, name).outputStream().use { input.copyTo(it) } }
        }
        return dir
    }

    @Deprecated("Activity back")
    override fun onBackPressed() {
        if (!view.handleBack()) @Suppress("DEPRECATION") super.onBackPressed()
    }

    override fun onDestroy() {
        view.destroy()
        super.onDestroy()
    }
}

/** The shell's calls, done by the Activity. */
private class ActivityShellActions(private val activity: Activity) : ShellActions {
    /**
     * A Custom Tab through the Custom Tabs intent protocol (the session extra), without the androidx
     * library: browsers that support it show a tab over the Host, others open as a normal browser.
     */
    override fun openCustomTab(url: String) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
            putExtras(Bundle().apply { putBinder(EXTRA_CUSTOM_TABS_SESSION, null) })
        }
        activity.startActivity(intent)
    }

    private companion object {
        const val EXTRA_CUSTOM_TABS_SESSION = "android.support.customtabs.extra.SESSION"
    }
}

/** Installs router handlers on a real NshView, logging each call's name (never its data). */
private class NshViewTarget(private val view: NshView) : HostCallTarget {
    override fun handle(name: String, handler: HostCallHandler) {
        view.handle(name) { data, reply ->
            Log.i(TAG, "host.call $name")
            handler.handle(data, object : HostReply {
                override fun resolve(value: Any?) = reply.resolve(value)
                override fun reject(message: String) = reply.reject(message)
            })
        }
    }
}
