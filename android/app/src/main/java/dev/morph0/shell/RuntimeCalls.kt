package dev.morph0.shell

import android.util.Log
import android.view.ViewTreeObserver
import android.widget.FrameLayout
import com.longbridge.nsh.NshView
import dev.morph0.runtime.CompilerCalls
import dev.morph0.runtime.MiniAppScreen
import dev.morph0.runtime.MiniAppView
import dev.morph0.runtime.MiniAppViews
import dev.morph0.runtime.ViewSpec
import java.io.File
import java.util.concurrent.Executor

/**
 * The runtime's host.calls: `compiler.*` on [compile] (off the UI thread), `runtime.*` on the UI thread
 * where NSH's handlers run (views are made and shown there).
 */
fun registerRuntimeCalls(router: HostCallRouter, compiler: CompilerCalls, views: MiniAppViews, compile: Executor) {
    fun background(name: String, work: (Any?) -> Any?) {
        router.register(name) { data, reply ->
            compile.execute {
                val result = try {
                    Result.success(work(data))
                } catch (e: Exception) {
                    Result.failure(e)
                }
                result.fold({ reply.resolve(it) }, { reply.reject("$name failed") })
            }
        }
    }
    background("compiler.compile", compiler::compile)
    background("compiler.link", compiler::link)
    router.register("runtime.open") { data, reply -> views.open(data); reply.resolve(null) }
    router.register("runtime.close") { data, reply -> views.close(data); reply.resolve(null) }
    router.register("runtime.restart") { data, reply -> views.restart(data); reply.resolve(null) }
}

/** Mini App views full screen over the Host's view, in [container]. [onShown] hears whether one is shown. */
class NshMiniAppScreen(private val container: FrameLayout, private val onShown: (Boolean) -> Unit = {}) : MiniAppScreen {
    private class View(val nsh: NshView) : MiniAppView {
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
        override fun handleBack() = nsh.handleBack()
        override fun destroy() = nsh.destroy()
    }

    override fun create(spec: ViewSpec, onError: (String) -> Unit): MiniAppView {
        val nsh = NshView(container.context)
        nsh.setErrorListener { message ->
            Log.e(TAG, "Mini App ${spec.app} (${spec.version}) error")
            onError(message)
        }
        // Grants first, before anything can run: only the Mini App's morph0.* calls (MiniAppGrants).
        check(nsh.setGrantedCapabilities(spec.grants)) { "Mini App grants rejected" }
        nsh.setStorageDirectory(spec.storageDir)
        return View(nsh)
    }

    override fun show(view: MiniAppView) {
        container.addView((view as View).nsh, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        onShown(true)
    }

    override fun hide(view: MiniAppView) {
        container.removeView((view as View).nsh)
        onShown(false)
    }
}
