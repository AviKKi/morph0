package dev.morph0.proto.hostchat

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.util.Log
import com.longbridge.nsh.NshView
import java.io.File

private const val TAG = "morph0proto"

/**
 * PROTOTYPE shell (issue #9). Loads the prebuilt TSX bundle (assets/app/, built on the Mac by
 * `nsh build`) into one full-screen NshView. No Agent, no network, no persistence.
 *
 * Screenshot automation: `am start ... --es variant B --es screen chat` jumps the prototype to a
 * screen by sending `proto.go` to JS (the in-app screens menu does the same by hand).
 */
class MainActivity : Activity() {
    private lateinit var view: NshView

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        view = NshView(this)
        view.setErrorListener { Log.e(TAG, "NSH error: $it") }
        check(view.setGrantedCapabilities("""{"host": ["proto.*"]}"""))
        view.handle("proto.ready") { _, _ ->
            Log.i(TAG, "JS ready")
            jump(intent)
        }
        setContentView(view)
        // light UI: dark status-bar icons
        if (android.os.Build.VERSION.SDK_INT >= 30) window.insetsController?.setSystemBarsAppearance(
            android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS,
            android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS,
        )
        val dir = File(filesDir, "app").apply { deleteRecursively(); mkdirs() }
        for (name in assets.list("app")!!) {
            assets.open("app/$name").use { input -> File(dir, name).outputStream().use { input.copyTo(it) } }
        }
        check(view.loadBundleFile(File(dir, "bundle.js")))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        jump(intent)
    }

    private fun jump(intent: Intent?) {
        val variant = intent?.getStringExtra("variant") ?: return
        val screen = intent.getStringExtra("screen") ?: "home"
        Log.i(TAG, "proto.go $variant/$screen")
        view.send("proto.go", mapOf("variant" to variant, "screen" to screen))
    }

    @Deprecated("Activity back")
    override fun onBackPressed() {
        if (!view.handleBack()) super.onBackPressed()
    }

    override fun onDestroy() {
        view.destroy()
        super.onDestroy()
    }
}
