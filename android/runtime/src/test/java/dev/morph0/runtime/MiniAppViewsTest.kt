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
    private val views by lazy {
        MiniAppViews(screen, { path -> require(!path.contains("..")); File(root, path) }) { name, data ->
            HostCallSchemas.assertValid(name, "data", data)
            events += name to data
        }
    }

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
}
