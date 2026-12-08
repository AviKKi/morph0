@file:Suppress("DEPRECATION") // InstrumentationTestCase: AndroidX's replacement would be the first AndroidX dependency.

package dev.morph0.runtime

import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.test.InstrumentationTestCase
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import kotlin.concurrent.thread

/**
 * Gate A Android smoke (Morph0_Harness_Expansion_Spec.md §4): the APK's guest assets and
 * libmorph0_execution.so through JNI, on the instrumentation thread (never the main thread).
 * Timings go to logcat under the `Morph0Python` tag. JUnit 3 on the platform runner, so no AndroidX.
 *
 *   cd android && ./gradlew :runtime:connectedDebugAndroidTest
 */
class NativeExecutionTest : InstrumentationTestCase() {
    private val context get() = instrumentation.targetContext

    private fun mounts(paths: PythonPaths): JSONObject {
        val scope = File(context.cacheDir, "python-smoke").apply { deleteRecursively() }
        val dir = { n: String -> File(scope, n).apply { mkdirs() }.absolutePath }
        return JSONObject()
            .put("workspace", dir("workspace")).put("inputs", dir("inputs")).put("outputs", dir("outputs"))
            .put("tmp", dir("tmp")).put("python", paths.pythonHome.absolutePath)
    }

    private fun run(mounts: JSONObject, id: String, code: String, timeoutMs: Long = 30_000): JSONObject =
        JSONObject(
            NativeExecution.run(
                JSONObject().put("runId", id).put("code", code).put("args", JSONArray())
                    .put("timeoutMs", timeoutMs).put("mounts", mounts).toString(),
            ),
        )

    fun testRunsPythonThroughJni() {
        assertNotSame(Looper.getMainLooper().thread, Thread.currentThread())
        var t = SystemClock.elapsedRealtime()
        val paths = PythonAssets.ensure(context)
        val extractMs = SystemClock.elapsedRealtime() - t
        t = SystemClock.elapsedRealtime()
        val prepared = JSONObject(NativeExecution.prepare(paths.cwasm.absolutePath))
        val prepareMs = SystemClock.elapsedRealtime() - t
        assertEquals(prepared.toString(), true, prepared.getBoolean("ok"))
        val mounts = mounts(paths)
        File(mounts.getString("workspace"), "data.csv").writeText("a,b\n1,2\n3,4\n")

        val code = """
            import json, csv, pathlib
            rows = list(csv.DictReader(open('data.csv')))
            pathlib.Path('out.json').write_text(json.dumps({'sum': sum(int(r['b']) for r in rows)}))
            print(json.loads(pathlib.Path('out.json').read_text())['sum'], pathlib.Path.cwd())
        """.trimIndent()
        t = SystemClock.elapsedRealtime()
        val cold = run(mounts, "cold", code)
        val coldMs = SystemClock.elapsedRealtime() - t
        assertEquals(cold.toString(), "ok", cold.getString("status"))
        assertEquals("6 /workspace\n", cold.getString("stdout"))
        assertEquals("""{"sum": 6}""", File(mounts.getString("workspace"), "out.json").readText())

        val warm = (1..20).map { i ->
            val s = SystemClock.elapsedRealtime()
            val r = run(mounts, "warm-$i", code)
            assertEquals(r.toString(), "ok", r.getString("status"))
            SystemClock.elapsedRealtime() - s
        }.sorted()

        t = SystemClock.elapsedRealtime()
        val loop = run(mounts, "loop", "while True: pass", timeoutMs = 1000)
        val loopMs = SystemClock.elapsedRealtime() - t
        assertEquals(loop.toString(), "timeout", loop.getString("status"))
        assertTrue("timeout took $loopMs ms", loopMs < 2500)

        val canceller = thread { SystemClock.sleep(300); NativeExecution.cancel("spin") }
        t = SystemClock.elapsedRealtime()
        val cancelled = run(mounts, "spin", "import time\ntime.sleep(60)")
        val cancelMs = SystemClock.elapsedRealtime() - t
        canceller.join()
        assertEquals(cancelled.toString(), "cancelled", cancelled.getString("status"))
        assertTrue("cancel took $cancelMs ms", cancelMs < 2000)

        assertEquals("ok", run(mounts, "after", "print('alive')").getString("status"))
        Log.i(
            "Morph0Python",
            "extract=${extractMs}ms prepare=${prepareMs}ms (load ${prepared.getLong("loadMs")}ms) cold=${coldMs}ms " +
                "(guest ${cold.getLong("durationMs")}ms) warm p50=${warm[9]}ms p95=${warm[18]}ms max=${warm[19]}ms " +
                "timeout(1s)=${loopMs}ms cancel(300ms)=${cancelMs}ms",
        )
    }
}
