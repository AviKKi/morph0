package dev.morph0.spike

import android.app.Activity
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import com.longbridge.nsh.NshView
import java.io.File

private const val TAG = "morph0"

/**
 * Login spike (#12). One Host NshView runs Host.tsx (compiled on device) with
 * the Host TS bundle (assets/host/host.js: Codex device-code auth + Pi) prepended.
 * Kotlin only provides the Host-only token store and logging.
 *
 * Modes (intent extra "mode"): full (login if needed, turns A-D, one refresh,
 * a turn on the refreshed tokens), turns, refresh, verify (one turn on stored tokens).
 * Logcat tag "morph0": LOGIN_CODE, SPIKE_LOG, SPIKE_RESULT. Never tokens.
 */
class MainActivity : Activity() {
    private lateinit var view: NshView
    private lateinit var store: TokenStore

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        store = TokenStore(this)
        view = NshView(this)
        setContentView(view)
        val mode = intent.getStringExtra("mode") ?: "full"
        if (intent.getBooleanExtra("signOut", false)) store.clear()

        view.setErrorListener { Log.e(TAG, "NSH error: $it") }
        val caps = """{"host":["auth.*","spike.*"],"network":{"hosts":["auth.openai.com","chatgpt.com"]}}"""
        check(view.setGrantedCapabilities(caps))

        view.handle("spike.config") { _, reply -> reply.resolve(mapOf("mode" to mode)) }
        view.handle("spike.log") { data, _ -> Log.i(TAG, "SPIKE_LOG $data") }
        view.handle("spike.code") { data, _ -> Log.i(TAG, "LOGIN_CODE $data") }
        view.handle("spike.result") { data, _ ->
            File(filesDir, "spike-result.json").writeText(data.toString())
            Log.i(TAG, "SPIKE_RESULT $data")
        }
        view.handle("auth.tokens.load") { _, reply ->
            val t = SystemClock.elapsedRealtimeNanos()
            try {
                val s = store.load()
                Log.i(TAG, "STORE load present=${s != null} in %.1f ms".format((SystemClock.elapsedRealtimeNanos() - t) / 1e6))
                reply.resolve(s)
            } catch (e: Exception) {
                reply.reject("store load failed: ${e.javaClass.simpleName}")
            }
        }
        view.handle("auth.tokens.save") { data, reply ->
            val t = SystemClock.elapsedRealtimeNanos()
            try {
                store.save(data as String)
                Log.i(TAG, "STORE save in %.1f ms".format((SystemClock.elapsedRealtimeNanos() - t) / 1e6))
                reply.resolve(true)
            } catch (e: Exception) {
                reply.reject("store save failed: ${e.javaClass.simpleName}")
            }
        }
        view.handle("auth.tokens.clear") { _, reply ->
            store.clear()
            reply.resolve(true)
        }

        val t = SystemClock.elapsedRealtimeNanos()
        val tsx = assets.open("tsx/Host.tsx").bufferedReader().readText()
        val hostJs = assets.open("host/host.js").bufferedReader().readText()
        // Import declarations are hoisted, so the IIFE runs first in module order
        // and Host.tsx's body finds globalThis.__morph0.
        val js = hostJs + "\n" + Compiler.compileModule("Host.tsx", tsx)
        val dir = File(filesDir, "apps/host").apply { mkdirs() }
        File(dir, "bundle.js").writeText(js)
        File(dir, "capabilities.json").writeText(caps)
        File(dir, "app.json").writeText("""{"id": "dev.morph0.host"}""")
        check(view.loadBundleFile(File(dir, "bundle.js")))
        Log.i(TAG, "LOADED mode=$mode bundle ${js.length} chars, compile+write %.1f ms".format((SystemClock.elapsedRealtimeNanos() - t) / 1e6))
    }

    override fun onDestroy() {
        view.destroy()
        super.onDestroy()
    }
}
