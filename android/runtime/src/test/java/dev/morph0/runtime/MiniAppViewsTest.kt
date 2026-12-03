package dev.morph0.runtime

import dev.morph0.contracts.HostCallSchemas
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** runtime.open / close / restart and Back, behind the MiniAppView interface (no NshView, no emulator). */
class MiniAppViewsTest {
    @get:Rule val tmp = TemporaryFolder()

    private class FakeView(val spec: ViewSpec, val onError: (String) -> Unit) : MiniAppView {
        val loads = mutableListOf<File>()
        val posts = mutableMapOf<String, (Any?) -> Unit>()
        /** The view's JS posts `name` (as `host.post`). */
        fun post(name: String, data: Any?) = posts.getValue(name)(data)
        /** The console shim posts one line. */
        fun log(text: String, level: String = "log") = post("morph0.console", mapOf("lines" to listOf(mapOf("level" to level, "text" to text, "at" to 1.0))))
        override fun onPost(name: String, listener: (Any?) -> Unit) { check(loads.isEmpty()) { "handlers go on before the bundle loads" }; posts[name] = listener }
        var destroyed = false
        var backStack = 0
        var refuse = false
        override fun load(bundle: File): Boolean { loads += bundle; return !refuse }
        override fun handleBack(): Boolean = if (backStack > 0) { backStack--; true } else false
        override fun destroy() { destroyed = true }
    }

    private inner class FakeScreen : MiniAppScreen {
        val created = mutableListOf<FakeView>()
        val onScreen = mutableListOf<MiniAppView>()
        var refuseNext = false
        override fun create(spec: ViewSpec, onError: (String) -> Unit) =
            FakeView(spec, onError).also { it.refuse = refuseNext; created += it }
        override fun show(view: MiniAppView) { onScreen += view }
        override fun hide(view: MiniAppView) { onScreen -= view }
    }

    private val root by lazy { tmp.newFolder("store") }
    private val screen = FakeScreen()
    private val events = mutableListOf<Pair<String, Map<String, Any?>>>()
    /** Flushes of batched console lines, run by the test ([flush]); null runs them at once. */
    private var scheduled: MutableList<Runnable>? = null
    private val views by lazy {
        MiniAppViews(screen, { path -> require(!path.contains("..")); File(root, path) }, { name, data ->
            HostCallSchemas.assertValid(name, "data", data)
            events += name to data
        }, schedule = { task -> scheduled?.add(task) ?: task.run() })
    }
    private fun flush() { val tasks = scheduled!!.toList(); scheduled!!.clear(); tasks.forEach { it.run() } }
    private fun texts(event: Map<String, Any?>, key: String) = (event[key] as List<*>).map { (it as Map<*, *>)["text"] }

    private fun built(app: String, version: String = "stable"): Map<String, Any?> {
        File(root, "apps/$app/build/$version").mkdirs()
        File(root, "apps/$app/build/$version/bundle.js").writeText("mount()")
        val request = mapOf(
            "app" to app,
            "version" to version,
            "bundleDir" to "apps/$app/build/$version",
            "dataDir" to "apps/$app/${if (version == "draft") "draft-data" else "data"}",
            "capabilities" to listOf("storage", "sms.read"),
        )
        HostCallSchemas.assertValid("runtime.open", "request", request)
        return request
    }

    @Test
    fun `open shows the bundle in a view of its own with its grants, storage id and data folder`() {
        views.open(built("budget"))
        val view = screen.created.single()
        assertEquals(listOf(view), screen.onScreen)
        assertEquals(listOf(File(root, "apps/budget/build/stable/bundle.js")), view.loads)
        assertEquals(MiniAppGrants.json(listOf("storage", "sms.read")), view.spec.grants)
        // What app.json declares, for the Bridge's consent (#33).
        assertEquals(listOf("storage", "sms.read"), view.spec.capabilities)
        assertEquals("dev.morph0.miniapp.budget", view.spec.storageId)
        assertEquals(File(root, "apps/budget/data"), view.spec.storageDir)
        assertTrue(view.spec.storageDir.isDirectory)
        assertEquals("budget" to "stable", views.current)
    }

    @Test
    fun `the Host writes app_json and capabilities_json beside the bundle, whatever was there`() {
        val request = built("budget")
        File(root, "apps/budget/build/stable/capabilities.json").writeText("""{"host":["*"],"fs":{"read":["/"]}}""")
        File(root, "apps/budget/build/stable/app.json").writeText("""{"id":"dev.morph0.host"}""")
        views.open(request)
        assertEquals("dev.morph0.miniapp.budget", JSONObject(File(root, "apps/budget/build/stable/app.json").readText()).getString("id"))
        assertEquals(MiniAppGrants.json(listOf("storage", "sms.read")), File(root, "apps/budget/build/stable/capabilities.json").readText())
    }

    @Test
    fun `a Draft runs on Draft data`() {
        views.open(built("budget", "draft"))
        assertEquals(File(root, "apps/budget/draft-data"), screen.created.single().spec.storageDir)
    }

    @Test
    fun `one Mini App at a time, opening another closes the first`() {
        views.open(built("a"))
        views.open(built("b"))
        assertTrue(screen.created[0].destroyed)
        assertEquals(listOf<MiniAppView>(screen.created[1]), screen.onScreen)
    }

    @Test
    fun `close destroys the view, closing another app does nothing`() {
        views.open(built("a"))
        views.close(mapOf("app" to "b"))
        assertFalse(screen.created[0].destroyed)
        views.close(mapOf("app" to "a"))
        assertTrue(screen.created[0].destroyed)
        assertTrue(screen.onScreen.isEmpty())
        assertNull(views.current)
    }

    @Test
    fun `restart reloads the shown view from its bundle, and needs one shown`() {
        views.open(built("a"))
        views.restart(mapOf("app" to "a"))
        assertEquals(2, screen.created[0].loads.size)
        views.close(mapOf("app" to "a"))
        assertThrows(IllegalStateException::class.java) { views.restart(mapOf("app" to "a")) }
    }

    @Test
    fun `chrome_json beside the bundle asks for room for the Host's Draft strip, and none or a broken one means none`() {
        views.open(built("a"))
        assertFalse(screen.created.last().spec.draftStrip)
        val request = built("a", "draft")
        File(root, "apps/a/build/draft/chrome.json").writeText("""{"draftStrip":true}""")
        views.open(request)
        assertTrue(screen.created.last().spec.draftStrip)
        File(root, "apps/a/build/draft/chrome.json").writeText("not json")
        views.open(request)
        assertFalse(screen.created.last().spec.draftStrip)
    }

    @Test
    fun `Edit with chat tells the Host which app and version, and does nothing with no app shown or a crashed one`() {
        views.editWithChat()
        views.open(built("a", "draft"))
        views.editWithChat()
        assertEquals(listOf("runtime.action" to mapOf<String, Any?>("app" to "a", "version" to "draft", "action" to "edit_with_chat")), events)
        // The Host decides what happens to the view.
        assertEquals(listOf<MiniAppView>(screen.created[0]), screen.onScreen)
        events.clear()
        screen.created[0].onError("Error: boom")
        events.clear()
        views.editWithChat()
        assertEquals(emptyList<Pair<String, Map<String, Any?>>>(), events)
    }

    @Test
    fun `Back goes to the Mini App first, then closes it and tells the Host`() {
        assertFalse(views.back())
        views.open(built("a"))
        screen.created[0].backStack = 1
        assertTrue(views.back())
        assertFalse(screen.created[0].destroyed)
        assertTrue(views.back())
        assertTrue(screen.created[0].destroyed)
        assertEquals(listOf("runtime.action" to mapOf<String, Any?>("app" to "a", "version" to "stable", "action" to "back")), events)
        assertFalse(views.back())
    }

    @Test
    fun `an error in the view reaches the Host as runtime_crashed`() {
        views.open(built("a"))
        screen.created[0].onError("Error: boom\n    at f (bundle.js:3:4)")
        val (name, data) = events.single()
        assertEquals("runtime.crashed", name)
        assertEquals(mapOf("message" to "Error: boom", "stack" to "Error: boom\n    at f (bundle.js:3:4)"), data["error"])
    }

    @Test
    fun `a missing bundle, a refused bundle, a bad id or a path outside the store opens nothing`() {
        assertThrows(IllegalStateException::class.java) { views.open(built("a") + ("bundleDir" to "apps/a/build/none")) }
        assertThrows(IllegalArgumentException::class.java) { views.open(built("a") + ("app" to "../x")) }
        assertThrows(IllegalArgumentException::class.java) { views.open(built("a") + ("dataDir" to "../../other")) }
        screen.refuseNext = true
        assertThrows(IllegalStateException::class.java) { views.open(built("a")) }
        assertTrue(screen.created.single().destroyed)
        assertTrue(screen.onScreen.isEmpty())
    }

    @Test
    fun `console posts reach the Host as runtime_console, stamped with the view's app and version`() {
        views.open(built("budget", "draft"))
        val view = screen.created.single()
        view.log("hello")
        view.log("careful", level = "warn")
        view.post("morph0.console", mapOf("lines" to listOf(mapOf("level" to "trace", "text" to "bad level", "at" to 1.0), "junk")))
        view.post("morph0.console", "junk")
        assertEquals(listOf("runtime.console", "runtime.console"), events.map { it.first })
        assertEquals(mapOf("app" to "budget", "version" to "draft"), events[0].second.filterKeys { it != "lines" })
        assertEquals(listOf("hello"), texts(events[0].second, "lines"))
        assertEquals(listOf(mapOf("level" to "warn", "text" to "careful", "at" to 1.0)), events[1].second["lines"])
    }

    @Test
    fun `console lines are batched into one event per flush`() {
        scheduled = mutableListOf()
        views.open(built("budget"))
        repeat(3) { screen.created[0].log("line $it") }
        assertTrue(events.isEmpty())
        assertEquals(1, scheduled!!.size)
        flush()
        assertEquals(listOf("line 0", "line 1", "line 2"), texts(events.single().second, "lines"))
    }

    @Test
    fun `a crash carries the last 200 console lines of that app and version, flushed first`() {
        scheduled = mutableListOf()
        views.open(built("budget", "stable"))
        repeat(250) { screen.created[0].log("stable ${it + 1}") }
        flush()
        views.open(built("budget", "draft"))
        val draft = screen.created[1]
        draft.log("draft 1")
        draft.onError("Error: boom\n    at f (bundle.js:3:4)")
        assertEquals(listOf("runtime.console", "runtime.console", "runtime.crashed"), events.map { it.first })
        assertEquals(listOf("draft 1"), texts(events[2].second, "console"))

        views.open(built("budget", "stable"))
        screen.created[2].onError("Error: again")
        val console = texts(events.last().second, "console")
        assertEquals(200, console.size)
        assertEquals("stable 51", console.first())
        assertEquals("stable 250", console.last())
    }

    @Test
    fun `a crashed view is hidden but kept, Back leaves it to the Host, and Restart shows it again`() {
        views.open(built("a"))
        val view = screen.created[0]
        view.onError("Error: boom")
        assertTrue(screen.onScreen.isEmpty())
        assertFalse(view.destroyed)
        assertEquals("a" to "stable", views.current)
        assertFalse(views.back())
        // Only the first error until Restart: a crashed app's later errors are the same crash.
        view.onError("Error: boom again")
        assertEquals(1, events.count { it.first == "runtime.crashed" })

        views.restart(mapOf("app" to "a"))
        assertEquals(listOf<MiniAppView>(view), screen.onScreen)
        assertEquals(2, view.loads.size)
        view.onError("Error: second")
        assertEquals(2, events.count { it.first == "runtime.crashed" })
    }

    @Test
    fun `closing a crashed view destroys it, and a closed view's late errors are dropped`() {
        views.open(built("a"))
        val view = screen.created[0]
        view.onError("Error: boom")
        views.close(mapOf("app" to "a"))
        assertTrue(view.destroyed)
        assertNull(views.current)
        view.onError("Error: late")
        view.log("late")
        assertEquals(listOf("runtime.crashed"), events.map { it.first })
    }
}
