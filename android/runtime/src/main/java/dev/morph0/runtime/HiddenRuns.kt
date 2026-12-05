package dev.morph0.runtime

/**
 * The Kotlin side of `runtime.runHidden`, run_draft's run (#30): loads a Draft's bundle in a view of its
 * own, screen-sized but where the user never sees it ([MiniAppScreen.showHidden]: under the Host's view,
 * out of the accessibility tree), lets it run for `durationMs`, then destroys it and reports what it saw:
 * the first error the view threw (raw: the Host maps the stack) and its console lines.
 *
 * The view is set up exactly as `runtime.open` sets one up ([specOf], [MiniAppViews.spec]): the same grant
 * list (only the declared `morph0.*` calls), the same storage (Draft data for a Draft) and the console
 * shim's `morph0.console` posts. A first error ends the run at once: there is nothing more to wait for.
 * A bundle NSH refuses reports its error (or "bundle refused"). Runs are independent; [destroy] ends any
 * still going (the Activity is going away) without replying.
 *
 * NSH's own warnings (#32), which never reach the JS console, are asked of [warnings] for the run's
 * time once it ends, and come after the console lines as `warn` lines.
 *
 * [delay] runs a task later on the thread the views live on and returns its cancel. [now] is the clock
 * the warnings' times are on (ms since epoch).
 */
class HiddenRuns(
    private val screen: MiniAppScreen,
    private val specOf: (Map<*, *>) -> ViewSpec,
    private val delay: (Long, Runnable) -> () -> Unit,
    private val warnings: NativeWarnings = NativeWarnings.NONE,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private inner class Run(val spec: ViewSpec, val done: (Map<String, Any?>) -> Unit) {
        lateinit var view: MiniAppView
        var cancelTimer: () -> Unit = {}
        var error: Map<String, Any>? = null
        val console = mutableListOf<Map<String, Any>>()
        var finished = false
        var shown = false
        val startedAt = now()

        fun finish() {
            if (finished) return
            finished = true
            cancelTimer()
            if (shown && error == null) screen.captureHidden(view, spec)
            if (shown) screen.hideHidden(view)
            view.destroy()
            running.remove(this)
            val lines = console.toList()
            warnings.during(startedAt, now()) { native ->
                if (destroyed) return@during
                val at = now().toDouble()
                val all = (lines + native.map { mapOf("level" to "warn", "text" to it.take(ConsoleBuffers.MAX_TEXT), "at" to at) }).takeLast(MAX_LINES)
                done(mapOf("runtimeError" to error, "console" to all))
            }
        }
    }

    private val running = mutableSetOf<Run>()
    /** The Activity went: replies still waiting on NSH's warnings are dropped. */
    private var destroyed = false

    /** How many runs are going. */
    val active: Int get() = running.size

    /**
     * Starts a run for a `runtime.runHidden` request; [done] gets the reply once it ends (on the views'
     * thread). Throws for a bad request, before any view exists.
     */
    fun run(data: Any?, done: (Map<String, Any?>) -> Unit) {
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("runtime.runHidden takes an object")
        val durationMs = (request["durationMs"] as? Number)?.toLong() ?: throw IllegalArgumentException("missing durationMs")
        require(durationMs in MIN_MS..MAX_MS) { "durationMs out of range" }
        val spec = specOf(request)
        // A failed or interrupted run must not leave an earlier image presented as its result.
        java.io.File(spec.bundle.parentFile, "preview.txt").delete()
        val run = Run(spec, done)
        run.view = screen.create(spec) { message -> errored(run, message) }
        run.view.onPost(CONSOLE) { posted -> logged(run, posted) }
        running += run
        if (!run.view.load(spec.bundle)) {
            if (run.error == null) run.error = mapOf("message" to "The Draft's bundle was refused", "stack" to "")
            run.finish()
            return
        }
        if (run.finished) return
        // An error while it loaded: that is the report.
        if (run.error != null) {
            run.finish()
            return
        }
        screen.showHidden(run.view)
        run.shown = true
        run.cancelTimer = delay(durationMs, Runnable { run.finish() })
    }

    /** Ends every run without a reply: the Activity and its views are going away. */
    fun destroy() {
        destroyed = true
        for (run in running.toList()) {
            run.finished = true
            run.cancelTimer()
            if (run.shown) screen.hideHidden(run.view)
            run.view.destroy()
        }
        running.clear()
    }

    private fun errored(run: Run, error: String) {
        if (run.finished || run.error != null) return
        val message = error.lineSequence().firstOrNull { it.isNotBlank() }?.trim() ?: "Mini App error"
        run.error = mapOf("message" to message, "stack" to error)
        // During load, `run` finishes once load returns; after, at once.
        if (run.shown) run.finish()
    }

    private fun logged(run: Run, data: Any?) {
        if (run.finished) return
        val lines = ((data as? Map<*, *>)?.get("lines") as? List<*>).orEmpty().mapNotNull(ConsoleBuffers::line)
        for (line in lines) {
            if (run.console.size >= MAX_LINES) run.console.removeAt(0)
            run.console += line
        }
    }

    private companion object {
        /** The console shim's post (packages/runtime/src/console-shim.ts), granted to every view. */
        const val CONSOLE = "morph0.console"
        /** The `durationMs` range of `runtime.runHidden` (schemas/host-calls.json). */
        const val MIN_MS = 100L
        const val MAX_MS = 30_000L
        /** Console lines a run keeps: the last ones. */
        const val MAX_LINES = 500
    }
}
