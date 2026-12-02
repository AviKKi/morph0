package dev.morph0.runtime

import java.io.File

/** A Mini App's view as the runtime drives it: an `NshView` in the app, a fake in JVM tests. */
interface MiniAppView {
    /** `loadBundleFile`: false when NSH refuses the bundle. */
    fun load(bundle: File): Boolean
    /** The view's own Back (a screen stack, an open sheet); false when it has nothing to go back to. */
    fun handleBack(): Boolean
    fun destroy()
}

/** Everything a view is set up with before its bundle loads. All of it is the Host's choice. */
data class ViewSpec(
    val app: String,
    val version: String,
    /** `setGrantedCapabilities` JSON ([MiniAppGrants]). */
    val grants: String,
    /** The NSH storage id (in `app.json` beside the bundle). */
    val storageId: String,
    /** `setStorageDirectory`: the version's data folder. */
    val storageDir: File,
    val bundle: File,
)

/** Where views come from and go: full screen over the Host's view in the app. */
interface MiniAppScreen {
    fun create(spec: ViewSpec, onError: (String) -> Unit): MiniAppView
    fun show(view: MiniAppView)
    fun hide(view: MiniAppView)
}

/**
 * The Kotlin side of `runtime.open`, `runtime.close` and `runtime.restart`: one Mini App shown at a
 * time, full screen, no Host header. Back goes to the view first, then closes it (`runtime.action`
 * `back` tells the Host). A view's errors go to the Host as `runtime.crashed`; the Host maps the stack.
 *
 * [resolve] turns a Host path (`apps/<id>/build/stable`) into its folder in the Host's private storage
 * and refuses any path that could leave it. [send] sends an event to the Host's view.
 */
class MiniAppViews(
    private val screen: MiniAppScreen,
    private val resolve: (String) -> File,
    private val send: (String, Map<String, Any?>) -> Unit,
) {
    private class Shown(val spec: ViewSpec, val view: MiniAppView)

    private var shown: Shown? = null

    /** The app id and version of the shown Mini App, if any. */
    val current: Pair<String, String>? get() = shown?.let { it.spec.app to it.spec.version }

    fun open(data: Any?) {
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("runtime.open takes an object")
        val spec = spec(request)
        shown?.let { close(it) }
        val view = screen.create(spec) { message -> crashed(spec, message) }
        if (!view.load(spec.bundle)) {
            view.destroy()
            throw IllegalStateException("bundle refused")
        }
        screen.show(view)
        shown = Shown(spec, view)
    }

    fun close(data: Any?) {
        val app = appOf(data)
        shown?.takeIf { it.spec.app == app }?.let { close(it) }
    }

    fun restart(data: Any?) {
        val app = appOf(data)
        val current = shown?.takeIf { it.spec.app == app } ?: throw IllegalStateException("not shown")
        check(current.view.load(current.spec.bundle)) { "bundle refused" }
    }

    /** The system Back. True when a Mini App took it. */
    fun back(): Boolean {
        val current = shown ?: return false
        if (current.view.handleBack()) return true
        close(current)
        send("runtime.action", mapOf("app" to current.spec.app, "version" to current.spec.version, "action" to "back"))
        return true
    }

    /** Destroys every view (the Activity is going away). */
    fun destroy() {
        shown?.let { close(it) }
    }

    private fun close(it: Shown) {
        screen.hide(it.view)
        it.view.destroy()
        if (shown === it) shown = null
    }

    private fun crashed(spec: ViewSpec, error: String) {
        val message = error.lineSequence().firstOrNull { it.isNotBlank() }?.trim() ?: "Mini App error"
        send(
            "runtime.crashed",
            mapOf(
                "app" to spec.app,
                "version" to spec.version,
                "error" to mapOf("message" to message, "stack" to error),
                "console" to emptyList<Any>(),
            ),
        )
    }

    private fun spec(request: Map<*, *>): ViewSpec {
        val app = appOf(request)
        val version = request["version"] as? String
        require(version == "stable" || version == "draft") { "bad version" }
        val capabilities = (request["capabilities"] as? List<*> ?: throw IllegalArgumentException("missing capabilities")).map { it as String }
        val bundleDir = resolve(request["bundleDir"] as? String ?: throw IllegalArgumentException("missing bundleDir"))
        val dataDir = resolve(request["dataDir"] as? String ?: throw IllegalArgumentException("missing dataDir"))
        val bundle = File(bundleDir, "bundle.js")
        check(bundle.isFile) { "no bundle" }
        val grants = MiniAppGrants.json(capabilities)
        val storageId = "dev.morph0.miniapp.$app"
        // Beside the bundle, as NshView reads them: written by the Host on every open, whatever was there.
        File(bundleDir, "app.json").writeText("""{"id":"$storageId","name":"$app"}""")
        File(bundleDir, "capabilities.json").writeText(grants)
        dataDir.mkdirs()
        return ViewSpec(app, version, grants, storageId, dataDir, bundle)
    }

    private fun appOf(data: Any?): String {
        val app = (data as? Map<*, *>)?.get("app") as? String ?: throw IllegalArgumentException("missing app")
        require(APP_ID.matches(app) && app.length <= MAX_APP_ID_LENGTH) { "bad app id" }
        return app
    }

    private companion object {
        /** `APP_ID` and `MAX_APP_ID_LENGTH` of packages/contracts (src/apps.ts). */
        val APP_ID = Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$")
        const val MAX_APP_ID_LENGTH = 40
    }
}
