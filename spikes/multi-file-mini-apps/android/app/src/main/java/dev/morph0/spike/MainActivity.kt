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
 * The #15 spike, run automatically on launch (results go to logcat, tag "morph0").
 * A 6-file Mini App (assets/app) is built on device two ways and shown side by side:
 *  - left:  route (b), the Host-side linker (each file through compile_module, then a module registry)
 *  - right: route (a), NSH's own bundler (nsh_bundler::bundle, rolldown) on the files written to disk,
 *           when the .so was built with it (./build.sh, the default)
 * Then: warm timings, an edit of one file and a rebuild, compile/link error samples, and a runtime error sample.
 */
class MainActivity : Activity() {
    private lateinit var left: NshView
    private lateinit var right: NshView
    private val main = Handler(Looper.getMainLooper())
    private val loadStartedAt = mutableMapOf<String, Long>()

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        left = view("link")
        right = view("rolldown")
        val row = LinearLayout(this)
        row.addView(left, LinearLayout.LayoutParams(0, -1, 1f))
        row.addView(right, LinearLayout.LayoutParams(0, -1, 1f))
        setContentView(row)

        val files = readAssets("app")
        Log.i(TAG, "APP ${files.size} files, ${files.values.sumOf { it.length }} chars: ${files.keys}")
        Log.i(TAG, "ROLLDOWN in this .so: ${Compiler.hasRolldown}")

        // 1. Build and load both routes (cold: first compile in this process).
        buildLink(files.edit("v1", "route b: Host-side linker"), cold = true)?.let { load(left, "link", it) }
        if (Compiler.hasRolldown) buildRolldown(files.edit("v1", "route a: NSH bundler (rolldown)"), cold = true)?.let { load(right, "rolldown", it) }

        // 2. Warm timings, then one file edited and rebuilt.
        main.postDelayed({
            bench(files)
            val green = files.toMutableMap()
            green["lib/theme.ts"] = files.getValue("lib/theme.ts").replace("#dbeafe", "#dcfce7")
            buildLink(green.edit("v2: theme.ts edited", "route b: Host-side linker"))?.let { load(left, "link", it) }
            if (Compiler.hasRolldown) buildRolldown(green.edit("v2: theme.ts edited", "route a: NSH bundler (rolldown)"))?.let { load(right, "rolldown", it) }
            errorSamples(files)
        }, 3000)

        // 3. A runtime error thrown in components/Header.tsx: what stack trace does the Agent get?
        main.postDelayed({
            buildLink(files.edit("THROW", "x"))?.let { load(left, "link", it) }
            if (Compiler.hasRolldown) buildRolldown(files.edit("THROW", "x"))?.let { load(right, "rolldown", it) }
        }, 8000)
        // 4. Back to a good build for the final screenshot.
        main.postDelayed({
            buildLink(files.edit("v3: after the runtime error", "route b: Host-side linker"))?.let { load(left, "link", it) }
            if (Compiler.hasRolldown) buildRolldown(files.edit("v3: after the runtime error", "route a: NSH bundler (rolldown)"))?.let { load(right, "rolldown", it) }
            Log.i(TAG, "DONE")
        }, 11000)
    }

    private fun Map<String, String>.edit(label: String, route: String) =
        mapValues { (_, s) -> s.replace("LABEL", label).replace("ROUTE", route) }

    private fun readAssets(dir: String, prefix: String = ""): Map<String, String> {
        val out = sortedMapOf<String, String>()
        for (name in assets.list(dir).orEmpty()) {
            val path = "$dir/$name"
            val children = assets.list(path).orEmpty()
            if (children.isNotEmpty()) out.putAll(readAssets(path, "$prefix$name/"))
            else out["$prefix$name"] = assets.open(path).bufferedReader().readText()
        }
        return out
    }

    private fun view(name: String) = NshView(this).also { v ->
        v.setErrorListener { Log.e(TAG, "[$name] NSH_ERROR $it") }
        check(v.setGrantedCapabilities("""{"host": ["bridge.*"]}"""))
        v.handle("bridge.deviceInfo") { _, reply ->
            reply.resolve(mapOf("model" to Build.MODEL, "sdk" to Build.VERSION.SDK_INT, "via" to "kotlin"))
        }
        v.handle("bridge.loaded") { data, _ ->
            Log.i(TAG, "[$name] LOADED js running ${SystemClock.elapsedRealtime() - loadStartedAt.getValue(name)} ms after load call, data=$data")
        }
    }

    private fun appDir(route: String) = File(filesDir, "apps/$route").apply { mkdirs() }

    /** Route (b): link in memory, write bundle.js. Returns the app dir, or null after logging the error. */
    private fun buildLink(files: Map<String, String>, cold: Boolean = false): File? {
        val t = SystemClock.elapsedRealtimeNanos()
        val linked = try {
            Compiler.link(files, "App.tsx")
        } catch (e: Compiler.CompileError) {
            Log.i(TAG, "[link] BUILD_ERROR\n${e.message}")
            return null
        }
        val ms = (SystemClock.elapsedRealtimeNanos() - t) / 1e6
        val dir = appDir("link")
        File(dir, "bundle.js").writeText(linked.js)
        File(dir, "bundle.js.map").writeText(linked.sourceMap) // NshView.loadBundleFile reads it: stack traces name the .tsx
        Log.i(TAG, "[link] BUILD ${if (cold) "cold" else "warm"} ${files.size} files -> ${linked.js.length} chars (+ map ${linked.sourceMap.length}) in %.2f ms (compile %.2f ms, link %.2f ms in Rust); modules %s"
            .format(ms, linked.compileUs / 1e3, linked.linkUs / 1e3, linked.moduleLines))
        return dir
    }

    /** Route (a): write the files under src/, run NSH's bundler, which writes bundle.js + bundle.js.map. */
    private fun buildRolldown(files: Map<String, String>, cold: Boolean = false): File? {
        val t = SystemClock.elapsedRealtimeNanos()
        val src = File(filesDir, "src/rolldown")
        src.deleteRecursively()
        for ((path, source) in files) File(src, path).apply { parentFile!!.mkdirs() }.writeText(source)
        val dir = appDir("rolldown")
        val bundleMs = try {
            Compiler.bundle(File(src, "App.tsx").path, dir.path)
        } catch (e: Compiler.CompileError) {
            Log.i(TAG, "[rolldown] BUILD_ERROR\n${e.message}")
            return null
        }
        val ms = (SystemClock.elapsedRealtimeNanos() - t) / 1e6
        Log.i(TAG, "[rolldown] BUILD ${if (cold) "cold" else "warm"} ${files.size} files -> ${File(dir, "bundle.js").length()} bytes (+ map ${File(dir, "bundle.js.map").length()} bytes) in %.2f ms (bundle() %.2f ms, rest is writing the files)"
            .format(ms, bundleMs))
        return dir
    }

    private fun load(v: NshView, route: String, dir: File) {
        File(dir, "capabilities.json").writeText("""{"host": ["bridge.*"]}""")
        File(dir, "app.json").writeText("""{"id": "dev.morph0.mini.$route"}""")
        loadStartedAt[route] = SystemClock.elapsedRealtime()
        check(v.loadBundleFile(File(dir, "bundle.js")))
    }

    private fun bench(files: Map<String, String>) {
        fun stats(name: String, block: () -> Unit) {
            val times = (1..20).map {
                val t = SystemClock.elapsedRealtimeNanos()
                block()
                (SystemClock.elapsedRealtimeNanos() - t) / 1e6
            }.sorted()
            Log.i(TAG, "BENCH $name x20 warm: min %.2f p50 %.2f max %.2f ms".format(times.first(), times[10], times.last()))
        }
        val app = files.edit("bench", "bench")
        stats("single compile_module(App.tsx)") { Compiler.compileModule("App.tsx", app.getValue("App.tsx")) }
        stats("link (6 files)") { Compiler.link(app, "App.tsx") }
        if (Compiler.hasRolldown) {
            val src = File(filesDir, "src/bench").apply { deleteRecursively() }
            for ((path, source) in app) File(src, path).apply { parentFile!!.mkdirs() }.writeText(source)
            val out = File(filesDir, "apps/bench").apply { mkdirs() }
            stats("rolldown bundle() (6 files, already on disk)") { Compiler.bundle(File(src, "App.tsx").path, out.path) }
        }
    }

    /** The error text each route gives the Agent for common mistakes. */
    private fun errorSamples(files: Map<String, String>) {
        val counter = files.getValue("components/Counter.tsx")
        val app = files.getValue("App.tsx")
        val samples = linkedMapOf(
            "syntax error in components/Counter.tsx (</Viewx>)" to files + ("components/Counter.tsx" to counter.replace("</View>", "</Viewx>")),
            "two files broken (Counter.tsx + Header.tsx)" to files + mapOf(
                "components/Counter.tsx" to counter.replace("</View>", "</Viewx>"),
                "components/Header.tsx" to files.getValue("components/Header.tsx").replace("return (", "return (;"),
            ),
            "missing file ./components/Countr" to files + ("App.tsx" to app.replace("./components/Counter", "./components/Countr")),
            "missing export Countr" to files + ("App.tsx" to app.replace("import { Counter }", "import { Countr as Counter }")),
            "import cycle format.ts <-> index.ts" to files + ("lib/format.ts" to "import { theme } from \"./index\";\nexport const accent = () => theme.text;\n" + files.getValue("lib/format.ts")),
            "unknown nsh/base component <Buton>" to files + ("components/Counter.tsx" to counter.replace("Button", "Buton")),
        )
        for ((what, broken) in samples) {
            Log.i(TAG, "ERROR_SAMPLE ---- $what")
            buildLink(broken.edit("err", "err"))
            if (Compiler.hasRolldown) buildRolldown(broken.edit("err", "err"))
        }
    }

    override fun onDestroy() {
        left.destroy()
        right.destroy()
        super.onDestroy()
    }
}
