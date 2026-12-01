package dev.morph0.spike

import android.app.Activity
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.widget.LinearLayout
import com.longbridge.nsh.NshView
import java.io.File

private const val TAG = "morph0"

/**
 * The spike, run automatically on launch (results go to logcat, tag "morph0"):
 * 1. compile App.tsx and Stream.tsx on device, load them into two NshViews side by side
 * 2. after 3 s, edit App.tsx's source, recompile, swap it in with loadBundleFile
 * 3. compile a broken source to see the error text
 * 4. after 8 s, start streaming in the right view
 */
class MainActivity : Activity() {
    private lateinit var left: NshView
    private lateinit var right: NshView
    private val main = Handler(Looper.getMainLooper())
    private val loadStartedAt = mutableMapOf<String, Long>()

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        left = view("left")
        right = NshView(this, true).also { setup(it, "right") } // trace: logs per-commit timings
        val row = LinearLayout(this)
        row.addView(left, LinearLayout.LayoutParams(0, -1, 1f))
        row.addView(right, LinearLayout.LayoutParams(0, -1, 1f))
        setContentView(row)

        val appSource = assets.open("tsx/App.tsx").bufferedReader().readText()
        val streamSource = assets.open("tsx/Stream.tsx").bufferedReader().readText()

        load(left, "left", "App.tsx", appSource.replace("LABEL", "v1: compiled on device").replace("COLOR", "#dbeafe"))
        load(right, "right", "Stream.tsx", streamSource)

        main.postDelayed({
            val edited = appSource.replace("LABEL", "v2: edited + hot-swapped").replace("COLOR", "#dcfce7")
            load(left, "left", "App.tsx", edited)
            benchCompile(edited)
            try {
                Compiler.compileModule("Broken.tsx", "export function App() { return <View>; }\n")
            } catch (e: IllegalArgumentException) {
                Log.i(TAG, "COMPILE_ERROR text:\n${e.message}")
            }
        }, 3000)
        main.postDelayed({ right.send("stream.start", null) }, 8000)
    }

    private fun view(name: String) = NshView(this).also { setup(it, name) }

    private fun setup(v: NshView, name: String) {
        v.setErrorListener { Log.e(TAG, "[$name] NSH error: $it") }
        // Always grant explicitly: a null grant lets the app do whatever it declares.
        check(v.setGrantedCapabilities("""{"host": ["bridge.*"]}"""))
        v.handle("bridge.deviceInfo") { data, reply ->
            Log.i(TAG, "[$name] HOST_CALL bridge.deviceInfo data=$data")
            reply.resolve(mapOf("model" to Build.MODEL, "sdk" to Build.VERSION.SDK_INT, "via" to "kotlin"))
        }
        v.handle("bridge.loaded") { data, _ ->
            Log.i(TAG, "[$name] LOADED js running ${SystemClock.elapsedRealtime() - loadStartedAt.getValue(name)} ms after load call, data=$data")
        }
        v.handle("bridge.metrics") { data, _ -> Log.i(TAG, "[$name] STREAM_DONE $data") }
    }

    /** Compile [source], write it as the app's bundle.js with Host-written capabilities.json/app.json, then load it. */
    private fun load(v: NshView, app: String, name: String, source: String) {
        val t = SystemClock.elapsedRealtimeNanos()
        val js = Compiler.compileModule(name, source)
        val compileMs = (SystemClock.elapsedRealtimeNanos() - t) / 1e6
        val dir = File(filesDir, "apps/$app").apply { mkdirs() }
        File(dir, "bundle.js").writeText(js)
        File(dir, "capabilities.json").writeText("""{"host": ["bridge.*"]}""")
        File(dir, "app.json").writeText("""{"id": "dev.morph0.mini.$app"}""")
        loadStartedAt[app] = SystemClock.elapsedRealtime()
        check(v.loadBundleFile(File(dir, "bundle.js")))
        Log.i(TAG, "[$app] COMPILE $name ${source.length} chars -> ${js.length} chars in %.2f ms; loadBundleFile called".format(compileMs))
    }

    private fun benchCompile(source: String) {
        val times = (1..20).map {
            val t = SystemClock.elapsedRealtimeNanos()
            Compiler.compileModule("App.tsx", source)
            (SystemClock.elapsedRealtimeNanos() - t) / 1e6
        }.sorted()
        Log.i(TAG, "COMPILE_BENCH App.tsx x20 warm: min %.2f p50 %.2f max %.2f ms".format(times.first(), times[10], times.last()))
    }

    override fun onBackPressed() {
        if (!left.handleBack()) super.onBackPressed()
    }

    override fun onDestroy() {
        left.destroy()
        right.destroy()
        super.onDestroy()
    }
}
