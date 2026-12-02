package dev.morph0.shell

import android.util.Log
import android.view.ViewTreeObserver
import android.widget.FrameLayout
import com.longbridge.nsh.NshView
import dev.morph0.runtime.MiniAppScreen
import dev.morph0.runtime.MiniAppView
import dev.morph0.runtime.ViewSpec
import java.io.File
import java.util.concurrent.Executor

/**
 * Mini App views full screen over the Host's view, in [container]. [onShown] hears whether one is shown.
 * Each view answers its Bridge calls on [io] ([miniAppRouter]); with a [bridge], its `fetch` too, behind
 * consent (#33).
 */
class NshMiniAppScreen(
    private val container: FrameLayout,
    private val io: Executor,
    private val onShown: (Boolean) -> Unit = {},
    private val bridge: MiniAppBridge? = null,
) : MiniAppScreen {
    /** The views on screen, with their Bridge (whose sensors and location run only while seen). */
    private val shown = linkedMapOf<NshView, ViewBridge?>()
    private var covered = false
    private var foreground = true

    private class View(val nsh: NshView, val bridge: ViewBridge?) : MiniAppView {
        override fun load(bundle: File): Boolean {
            val start = System.nanoTime()
            val loaded = nsh.loadBundleFile(bundle)
            Log.i(TAG, "perf runtime.load %.1f ms".format((System.nanoTime() - start) / 1e6))
            // The JS runs after loadBundleFile returns: log when its first views are laid out.
            nsh.viewTreeObserver.addOnGlobalLayoutListener(object : ViewTreeObserver.OnGlobalLayoutListener {
                override fun onGlobalLayout() {
                    if (nsh.childCount == 0) return
                    nsh.viewTreeObserver.removeOnGlobalLayoutListener(this)
                    Log.i(TAG, "perf runtime.rendered %.1f ms after load".format((System.nanoTime() - start) / 1e6))
                }
            })
            return loaded
        }
        override fun onPost(name: String, listener: (Any?) -> Unit) {
            // A post's reply goes nowhere; a call of the same name is answered null.
            nsh.handle(name) { data, reply ->
                try {
                    listener(data)
                } finally {
                    reply.resolve(null)
                }
            }
        }
        override fun handleBack() = nsh.handleBack()
        override fun destroy() {
            bridge?.close()
            nsh.destroy()
        }
    }

    /**
     * While the Host asks for consent (its dialog is in the Host's view, under the Mini App's), the shown
     * Mini App steps aside; it keeps running, its call waiting for the answer.
     */
    fun cover(covered: Boolean) {
        this.covered = covered
        for (nsh in shown.keys) nsh.visibility = if (covered) android.view.View.INVISIBLE else android.view.View.VISIBLE
        syncSeen()
    }

    /** The Activity started (true) or stopped (false): a Mini App in the background is not on screen (#34). */
    fun foreground(foreground: Boolean) {
        this.foreground = foreground
        syncSeen()
    }

    /** Sensors and location run only while their Mini App is seen: shown, not covered, the Activity started. */
    private fun syncSeen() {
        for (bridge in shown.values) bridge?.shown(!covered && foreground)
    }

    val isCovered: Boolean get() = covered && shown.isNotEmpty()

    /** Whether a Mini App is shown (covered or not). */
    val isShowing: Boolean get() = shown.isNotEmpty()

    override fun create(spec: ViewSpec, onError: (String) -> Unit): MiniAppView {
        val nsh = NshView(container.context)
        nsh.setErrorListener { message ->
            Log.e(TAG, "Mini App ${spec.app} (${spec.version}) error")
            onError(message)
        }
        // Grants first, before anything can run: only the Mini App's morph0.* calls (MiniAppGrants).
        check(nsh.setGrantedCapabilities(spec.grants)) { "Mini App grants rejected" }
        nsh.setStorageDirectory(spec.storageDir)
        // Its own router, over its own data folder: localStorage (#28), fetch behind consent (#33), and
        // nothing of the Host's.
        val viewBridge = bridge?.open(spec.app, spec.capabilities) { name, data -> nsh.send(name, data) }
        miniAppRouter(spec.storageDir, io, viewBridge?.network, viewBridge?.sensors, viewBridge?.location, viewBridge?.sms).installOn(NshViewTarget(nsh))
        return View(nsh, viewBridge)
    }

    override fun show(view: MiniAppView) {
        val nsh = (view as View).nsh
        nsh.visibility = if (covered) android.view.View.INVISIBLE else android.view.View.VISIBLE
        container.addView(nsh, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        shown[nsh] = view.bridge
        view.bridge?.shown(!covered && foreground)
        onShown(true)
    }

    override fun hide(view: MiniAppView) {
        container.removeView((view as View).nsh)
        shown.remove(view.nsh)
        view.bridge?.shown(false)
        onShown(false)
    }

    /**
     * run_draft's view (#30): full size, under the Host's view (whose opaque background covers it), out of
     * the accessibility tree and never touched. It lays out and draws as a shown one does.
     */
    override fun showHidden(view: MiniAppView) {
        val nsh = (view as View).nsh
        nsh.importantForAccessibility = android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        nsh.isFocusable = false
        container.addView(nsh, 0, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
    }

    override fun hideHidden(view: MiniAppView) {
        container.removeView((view as View).nsh)
    }
}
