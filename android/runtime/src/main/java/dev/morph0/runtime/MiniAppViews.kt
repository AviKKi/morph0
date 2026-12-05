package dev.morph0.runtime

import java.io.File

/** A Mini App's view as the runtime drives it: an `NshView` in the app, a fake in JVM tests. */
interface MiniAppView {
    /** `loadBundleFile`: false when NSH refuses the bundle. */
    fun load(bundle: File): Boolean
    /** Handles the view's JS `host.post(name, data)` (and calls of it, answered null). Set before [load]. */
    fun onPost(name: String, listener: (Any?) -> Unit)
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
    /** What its app.json declares, for the Bridge's consent (#33). */
    val capabilities: List<String> = emptyList(),
    /**
     * The Host draws its Draft strip over the top of the screen (#31): the view starts below it. From
     * `chrome.json` beside the bundle, which the Host's runtime writes before `runtime.open`.
     */
    val draftStrip: Boolean = false,
)

/** Where views come from and go: full screen over the Host's view in the app. */
interface MiniAppScreen {
    fun create(spec: ViewSpec, onError: (String) -> Unit): MiniAppView
    fun show(view: MiniAppView)
    fun hide(view: MiniAppView)
    /** run_draft (#30, [HiddenRuns]): lays a view out screen-sized where the user never sees it. */
    fun showHidden(view: MiniAppView) {}
    fun hideHidden(view: MiniAppView) {}
    /** Save a preview of a successful hidden run, if supported by the screen. */
    fun captureHidden(view: MiniAppView, spec: ViewSpec) {}
}

/**
 * The Kotlin side of `runtime.open`, `runtime.close` and `runtime.restart`: one Mini App shown at a
 * time, full screen, no Host header. Back goes to the view first, then closes it (`runtime.action`
 * `back` tells the Host).
 *
 * Console and crashes (#29): the console shim in every bundle posts `morph0.console`; the lines go to
 * [console] (the last [ConsoleBuffers.LINES] per app and version) and, batched by [schedule], to the
 * Host as `runtime.console`. A view's first error hides it (the Host's crash screen shows underneath)
 * and goes to the Host as `runtime.crashed` with the version's last console lines; the Host maps the
 * stack. The crashed view is kept, out of Back's way, until Restart reloads and shows it, or close.
 *
 * [resolve] turns a Host path (`apps/<id>/build/stable`) into its folder in the Host's private storage
 * and refuses any path that could leave it. [send] sends an event to the Host's view.
 */
class MiniAppViews(
    private val screen: MiniAppScreen,
    private val resolve: (String) -> File,
    private val send: (String, Map<String, Any?>) -> Unit,
    /** Runs a flush of console lines later (the UI thread's queue in the app); at once by default. */
    private val schedule: (Runnable) -> Unit = { it.run() },
    private val console: ConsoleBuffers = ConsoleBuffers(),
) {
    private class Shown(val spec: ViewSpec) {
        lateinit var view: MiniAppView
        var crashed = false
    }

    private var shown: Shown? = null
    /** Console lines not yet sent to the Host, in order. */
    private val pending = ArrayDeque<Pair<Shown, Map<String, Any>>>()
    private var flushScheduled = false

    /** The app id and version of the shown Mini App, if any. */
    val current: Pair<String, String>? get() = shown?.let { it.spec.app to it.spec.version }

    fun open(data: Any?) {
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("runtime.open takes an object")
        val spec = spec(request)
        shown?.let { close(it) }
        val opened = Shown(spec)
        val view = screen.create(spec) { message -> crashed(opened, message) }
        opened.view = view
        view.onPost(CONSOLE) { data -> logged(opened, data) }
        // NSH runs the JS after loadBundleFile returns: its posts and errors come once it is shown. A
        // refused bundle's error comes during load and is dropped; open fails instead.
        if (!view.load(spec.bundle)) {
            view.destroy()
            throw IllegalStateException("bundle refused")
        }
        screen.show(view)
        shown = opened
    }

    fun close(data: Any?) {
        val app = appOf(data)
        shown?.takeIf { it.spec.app == app }?.let { close(it) }
    }

    fun restart(data: Any?) {
        val app = appOf(data)
        val current = shown?.takeIf { it.spec.app == app } ?: throw IllegalStateException("not shown")
        check(current.view.load(current.spec.bundle)) { "bundle refused" }
        if (current.crashed) {
            current.crashed = false
            screen.show(current.view)
        }
    }

    /**
     * The floating "Edit with chat" button over the shown Mini App (#31): tells the Host, which opens a
     * new Conversation about it. Nothing when no app is shown or it crashed (the crash screen is up).
     */
    fun editWithChat() {
        val current = shown?.takeIf { !it.crashed } ?: return
        send("runtime.action", mapOf("app" to current.spec.app, "version" to current.spec.version, "action" to "edit_with_chat"))
    }

    /** The system Back. True when a Mini App took it; a crashed one leaves it to the Host's crash screen. */
    fun back(): Boolean {
        val current = shown?.takeIf { !it.crashed } ?: return false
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
        if (!it.crashed) screen.hide(it.view)
        it.view.destroy()
        if (shown === it) shown = null
    }

    private fun crashed(view: Shown, error: String) {
        if (shown !== view || view.crashed) return
        view.crashed = true
        screen.hide(view.view)
        flush()
        val (app, version) = view.spec.app to view.spec.version
        val message = error.lineSequence().firstOrNull { it.isNotBlank() }?.trim() ?: "Mini App error"
        send(
            "runtime.crashed",
            mapOf(
                "app" to app,
                "version" to version,
                "error" to mapOf("message" to message, "stack" to error),
                "console" to console.last(app, version),
            ),
        )
    }

    /** A `morph0.console` post: its well-formed lines, kept and queued for the Host. Others are dropped. */
    private fun logged(view: Shown, data: Any?) {
        if (shown !== view) return
        val lines = ((data as? Map<*, *>)?.get("lines") as? List<*>).orEmpty().mapNotNull(ConsoleBuffers::line)
        if (lines.isEmpty()) return
        for (line in lines) {
            console.add(view.spec.app, view.spec.version, line)
            pending.addLast(view to line)
            if (pending.size > MAX_PENDING) pending.removeFirst()
        }
        if (!flushScheduled) {
            flushScheduled = true
            schedule(Runnable { flush() })
        }
    }

    /** Sends the queued console lines, one `runtime.console` per run of lines from the same view. */
    private fun flush() {
        flushScheduled = false
        while (pending.isNotEmpty()) {
            val from = pending.first().first
            val lines = mutableListOf<Map<String, Any>>()
            while (pending.isNotEmpty() && pending.first().first === from) lines += pending.removeFirst().second
            send("runtime.console", mapOf("app" to from.spec.app, "version" to from.spec.version, "lines" to lines))
        }
    }

    /** A view request's spec (`runtime.open`, and `runtime.runHidden` through [HiddenRuns]). Throws for a bad one. */
    fun spec(request: Map<*, *>): ViewSpec {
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
        return ViewSpec(app, version, grants, storageId, dataDir, bundle, capabilities, draftStrip(File(bundleDir, CHROME)))
    }

    /** `{"draftStrip": true}` in [file]; anything else (no file, not JSON) is no strip. */
    private fun draftStrip(file: File): Boolean = try {
        file.isFile && org.json.JSONObject(file.readText()).optBoolean("draftStrip", false)
    } catch (e: org.json.JSONException) {
        false
    }

    private fun appOf(data: Any?): String {
        val app = (data as? Map<*, *>)?.get("app") as? String ?: throw IllegalArgumentException("missing app")
        require(APP_ID.matches(app) && app.length <= MAX_APP_ID_LENGTH) { "bad app id" }
        return app
    }

    private companion object {
        /** The console shim's post (packages/runtime/src/console-shim.ts), granted to every view. */
        const val CONSOLE = "morph0.console"
        /** Beside the bundle: the Host chrome over the view (packages/runtime CHROME_FILE). */
        const val CHROME = "chrome.json"
        /** Console lines kept for the Host between flushes; older ones are dropped (still in [console]). */
        const val MAX_PENDING = 1000
        /** `APP_ID` and `MAX_APP_ID_LENGTH` of packages/contracts (src/apps.ts). */
        val APP_ID = Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$")
        const val MAX_APP_ID_LENGTH = 40
    }
}
