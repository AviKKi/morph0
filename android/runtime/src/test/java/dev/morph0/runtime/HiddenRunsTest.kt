package dev.morph0.runtime

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** runtime.runHidden (run_draft, #30) behind the MiniAppView interface: no NshView, no emulator, a fake clock. */
class HiddenRunsTest {
    @get:Rule val tmp = TemporaryFolder()

    private class FakeView(val spec: ViewSpec, val onError: (String) -> Unit) : MiniAppView {
        val posts = mutableMapOf<String, (Any?) -> Unit>()
        var loaded = false
        var destroyed = false
        /** What the bundle does while it loads (NSH reports a refused bundle's error then). */
        var onLoad: (FakeView) -> Boolean = { true }
        fun log(text: String, level: String = "log") = posts.getValue("morph0.console")(mapOf("lines" to listOf(mapOf("level" to level, "text" to text, "at" to 1.0))))
        override fun load(bundle: File): Boolean { check(posts.isNotEmpty()) { "handlers go on before the bundle loads" }; loaded = true; return onLoad(this) }
        override fun onPost(name: String, listener: (Any?) -> Unit) { posts[name] = listener }
        override fun handleBack() = false
        override fun destroy() { destroyed = true }
    }

    private inner class FakeScreen : MiniAppScreen {
        val created = mutableListOf<FakeView>()
        val hidden = mutableListOf<MiniAppView>()
        val shown = mutableListOf<MiniAppView>()
        val captured = mutableListOf<MiniAppView>()
        var onLoad: (FakeView) -> Boolean = { true }
        override fun create(spec: ViewSpec, onError: (String) -> Unit) = FakeView(spec, onError).also { it.onLoad = onLoad; created += it }
        override fun show(view: MiniAppView) { shown += view }
        override fun hide(view: MiniAppView) { shown -= view }
        override fun showHidden(view: MiniAppView) { hidden += view }
        override fun hideHidden(view: MiniAppView) { hidden -= view }
        override fun captureHidden(view: MiniAppView, spec: ViewSpec) { assertTrue(view in hidden); captured += view }
    }

    /** A clock the test moves: tasks due at a time, run by [advance]. */
    private inner class Clock {
        var now = 0L
        val tasks = mutableListOf<Pair<Long, Runnable>>()
        fun delay(ms: Long, task: Runnable): () -> Unit {
            val entry = (now + ms) to task
            tasks += entry
            return { tasks.remove(entry) }
        }
        fun advance(ms: Long) {
            now += ms
            for (entry in tasks.filter { it.first <= now }) { tasks.remove(entry); entry.second.run() }
        }
    }

    private val root by lazy { tmp.newFolder("store") }
    private val screen = FakeScreen()
    private val clock = Clock()
    private val views by lazy { MiniAppViews(screen, { path -> require(!path.contains("..")); File(root, path) }, { _, _ -> }) }
    /** NSH's own warnings (logcat in the app): what it "logged" and the window the run asked about. */
    private val nativeLog = mutableListOf<String>()
    private val asked = mutableListOf<Pair<Long, Long>>()
    private val warnings = NativeWarnings { since, until, done -> asked += since to until; done(nativeLog.toList()) }
    private val runs by lazy { HiddenRuns(screen, views::spec, clock::delay, warnings, now = { 1_000_000 + clock.now }) }
    private val replies = mutableListOf<Map<String, Any?>>()

    private fun request(app: String = "budget", durationMs: Int = 3000): Map<String, Any?> {
        File(root, "apps/$app/build/draft").mkdirs()
        File(root, "apps/$app/build/draft/bundle.js").writeText("mount()")
        val request = mapOf(
            "app" to app,
            "version" to "draft",
            "bundleDir" to "apps/$app/build/draft",
            "dataDir" to "apps/$app/draft-data",
            "capabilities" to listOf("storage"),
            "durationMs" to durationMs,
        )
        HostCallSchemas.assertValid("runtime.runHidden", "request", request)
        return request
    }

    private fun run(request: Map<String, Any?> = request()) = runs.run(request) { reply ->
        HostCallSchemas.assertValid("runtime.runHidden", "reply", reply)
        replies += reply
    }

    @Test
    fun `runs the Draft in a hidden view set up as runtime open sets one, for durationMs, then reports its console`() {
        run()
        val view = screen.created.single()
        assertEquals(listOf(view), screen.hidden)
        assertEquals(emptyList<MiniAppView>(), screen.shown)
        assertEquals(MiniAppGrants.json(listOf("storage")), view.spec.grants)
        assertEquals(File(root, "apps/budget/draft-data"), view.spec.storageDir)
        assertEquals(File(root, "apps/budget/build/draft/bundle.js"), view.spec.bundle)

        view.log("started")
        view.log("total is NaN", "warn")
        clock.advance(2999)
        assertEquals(emptyList<Map<String, Any?>>(), replies)
        clock.advance(1)
        val reply = replies.single()
        assertNull(reply["runtimeError"])
        assertEquals(listOf("started", "total is NaN"), (reply["console"] as List<*>).map { (it as Map<*, *>)["text"] })
        assertEquals(listOf("log", "warn"), (reply["console"] as List<*>).map { (it as Map<*, *>)["level"] })
        assertTrue(view.destroyed)
        assertEquals(listOf(view), screen.captured)
        assertEquals(emptyList<MiniAppView>(), screen.hidden)
        assertEquals(0, runs.active)
    }

    @Test
    fun `a thrown error ends the run at once with its raw stack and the console before it`() {
        run()
        val view = screen.created.single()
        view.log("about to fail", "error")
        view.onError("TypeError: cannot read property 'map' of undefined\n    at List (bundle.js:12:5)\n")
        val reply = replies.single()
        assertTrue(screen.captured.isEmpty())
        assertEquals(
            mapOf("message" to "TypeError: cannot read property 'map' of undefined", "stack" to "TypeError: cannot read property 'map' of undefined\n    at List (bundle.js:12:5)\n"),
            reply["runtimeError"],
        )
        assertEquals(1, (reply["console"] as List<*>).size)
        assertTrue(view.destroyed)
        assertEquals(emptyList<Pair<Long, Runnable>>(), clock.tasks)
        // Nothing after the end counts.
        view.onError("second")
        view.log("late")
        clock.advance(5000)
        assertEquals(1, replies.size)
    }

    @Test
    fun `a bundle NSH refuses reports the error it gave while loading, and is never shown`() {
        screen.onLoad = { view -> view.onError("SyntaxError: unexpected token\n    at bundle.js:3:1"); false }
        run()
        assertEquals("SyntaxError: unexpected token", (replies.single()["runtimeError"] as Map<*, *>)["message"])
        assertEquals(emptyList<MiniAppView>(), screen.hidden)
        assertTrue(screen.created.single().destroyed)

        screen.onLoad = { false }
        run()
        assertEquals("The Draft's bundle was refused", (replies[1]["runtimeError"] as Map<*, *>)["message"])
    }

    @Test
    fun `an error while loading a bundle NSH accepts is still the report`() {
        screen.onLoad = { view -> view.onError("ReferenceError: x is not defined"); true }
        run()
        assertEquals("ReferenceError: x is not defined", (replies.single()["runtimeError"] as Map<*, *>)["message"])
        assertEquals(emptyList<MiniAppView>(), screen.hidden)
    }

    @Test
    fun `a bad request is refused before any view exists`() {
        assertThrows(IllegalArgumentException::class.java) { runs.run(request() + ("durationMs" to 50)) {} }
        assertThrows(IllegalArgumentException::class.java) { runs.run(request() - "durationMs") {} }
        assertThrows(IllegalArgumentException::class.java) { runs.run(request() + ("app" to "../x")) {} }
        assertThrows(IllegalArgumentException::class.java) { runs.run(request() + ("dataDir" to "../../etc")) {} }
        assertEquals(emptyList<FakeView>(), screen.created)
    }

    @Test
    fun `runs of two Mini Apps go side by side, and destroy ends them without replying`() {
        run(request("budget"))
        run(request("steps", durationMs = 1000))
        assertEquals(2, screen.hidden.size)
        clock.advance(1000)
        assertEquals(1, replies.size)
        runs.destroy()
        assertEquals(1, replies.size)
        assertTrue(screen.created.all { it.destroyed })
        assertEquals(emptyList<MiniAppView>(), screen.hidden)
        assertEquals(0, runs.active)
    }

    @Test
    fun `a chatty Draft's console keeps its last 500 lines`() {
        run()
        val view = screen.created.single()
        repeat(600) { view.log("line $it") }
        clock.advance(3000)
        val console = replies.single()["console"] as List<*>
        assertEquals(500, console.size)
        assertEquals("line 100", (console.first() as Map<*, *>)["text"])
    }

    @Test
    fun `NSH's own warnings while the Draft ran come after its console, as warn lines`() {
        run()
        val view = screen.created.single()
        view.log("started")
        nativeLog += "[nsh] unknown classes: shadow-glow"
        clock.advance(3000)
        val console = replies.single()["console"] as List<*>
        assertEquals(listOf("log" to "started", "warn" to "[nsh] unknown classes: shadow-glow"), console.map { (it as Map<*, *>)["level"] to it["text"] })
        assertEquals(listOf(1_000_000L to 1_003_000L), asked)
    }

    @Test
    fun `a run that threw still reports NSH's warnings, and one ended by destroy never asks`() {
        nativeLog += "[nsh] native component `Chart` is not registered"
        run()
        screen.created.single().onError("Error: boom")
        assertEquals(1, (replies.single()["console"] as List<*>).size)
        run()
        runs.destroy()
        assertEquals(1, asked.size)
    }
}
