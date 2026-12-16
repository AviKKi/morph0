package dev.morph0.shell

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.util.Base64
import java.io.ByteArrayOutputStream
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewTreeObserver
import android.view.WindowInsets
import android.widget.FrameLayout
import android.widget.TextView
import com.longbridge.nsh.NshView
import dev.morph0.runtime.MiniAppScreen
import dev.morph0.runtime.MiniAppView
import dev.morph0.runtime.ViewSpec
import java.io.File
import java.util.concurrent.Executor

/**
 * Mini App views full screen over the Host's view, in [container]. [onShown] hears whether one is shown.
 * Each view answers its Bridge calls on [io] ([miniAppRouter]); with a [bridge], its `fetch` too, behind
 * consent (#33); with [storage], its `files` and `sqlite` (#60).
 *
 * Over a shown view floats the "Edit with chat" button ([onEditWithChat], #31). A view with the Draft
 * strip ([ViewSpec.draftStrip]) starts [DRAFT_STRIP_DP] below the status bar: the Host's view underneath
 * draws the amber strip (Keep, Discard, reset Draft data, or Try Draft) in that gap, and NSH gives the
 * Mini App no top safe area there, since no system bar overlaps it.
 */
class NshMiniAppScreen(
    private val container: FrameLayout,
    private val io: Executor,
    private val onShown: (Boolean) -> Unit = {},
    private val bridge: MiniAppBridge? = null,
    private val onEditWithChat: () -> Unit = {},
    private val storage: AppStorage? = null,
) : MiniAppScreen {
    /** The views on screen, with their Bridge (whose sensors and location run only while seen). */
    private val shown = linkedMapOf<NshView, ViewBridge?>()
    private var covered = false
    private var foreground = true
    private val ui = Handler(Looper.getMainLooper())
    private val editButton: TextView by lazy { editWithChatButton() }
    private val liveViews = mutableSetOf<View>()

    private inner class View(val nsh: NshView, val bridge: ViewBridge?, val spec: ViewSpec, val storage: ViewStorage?) : MiniAppView {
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
            // Its databases close before anything the Host does to its data folder next (Keep, Discard, a Draft copy).
            storage?.close()
            bridge?.close()
            // An NSH BackHandler can decline Back and call the Activity while NSH is applying
            // a batch. The screen is already detached. Keep its native handle through afterBatch.
            ui.post {
                try {
                    nsh.destroy()
                } finally {
                    liveViews.remove(this)
                }
            }
        }
    }

    /**
     * While the Host asks for consent (its dialog is in the Host's view, under the Mini App's), the shown
     * Mini App steps aside; it keeps running, its call waiting for the answer.
     */
    fun cover(covered: Boolean) {
        this.covered = covered
        for (nsh in shown.keys) nsh.visibility = if (covered) android.view.View.INVISIBLE else android.view.View.VISIBLE
        editButton.visibility = if (covered) android.view.View.INVISIBLE else android.view.View.VISIBLE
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

    /** Both shown and hidden views cache this storage in memory until destroyed. */
    fun usesStorage(dir: File): Boolean = liveViews.any { it.spec.storageDir == dir }

    override fun create(spec: ViewSpec, onError: (String) -> Unit): MiniAppView {
        val nsh = NshView(container.context)
        nsh.setErrorListener { message ->
            Log.e(TAG, "Mini App ${spec.app} (${spec.version}) error")
            onError(message)
        }
        // Grants first, before anything can run: only the Mini App's morph0.* calls (MiniAppGrants).
        check(nsh.setGrantedCapabilities(spec.grants)) { "Mini App grants rejected" }
        nsh.setStorageDirectory(spec.storageDir)
        // Its own router, over its own data folder: localStorage (#28), fetch behind consent (#33), files and
        // SQLite (#60), and nothing of the Host's.
        val viewBridge = bridge?.open(spec.app, spec.capabilities) { name, data -> nsh.send(name, data) }
        val viewStorage = storage?.view(spec.storageDir)
        val view = View(nsh, viewBridge, spec, viewStorage)
        miniAppRouter(spec.storageDir, io, viewBridge?.network, viewBridge?.sensors, viewBridge?.location, viewBridge?.sms, viewStorage)
            .installOn(NshViewTarget(nsh) { view in liveViews })
        liveViews.add(view)
        return view
    }

    override fun show(view: MiniAppView) {
        val nsh = (view as View).nsh
        nsh.visibility = if (covered) android.view.View.INVISIBLE else android.view.View.VISIBLE
        val params = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        if (view.spec.draftStrip) params.topMargin = systemBars().top + dp(DRAFT_STRIP_DP)
        container.addView(nsh, params)
        shown[nsh] = view.bridge
        view.bridge?.shown(!covered && foreground)
        showEditButton()
        onShown(true)
    }

    override fun hide(view: MiniAppView) {
        container.removeView((view as View).nsh)
        shown.remove(view.nsh)
        view.bridge?.shown(false)
        if (shown.isEmpty()) container.removeView(editButton)
        onShown(false)
    }

    /** "Edit with chat", bottom right above the navigation bar, over the shown view. */
    private fun showEditButton() {
        container.removeView(editButton)
        styleEditButton()
        editButton.visibility = if (covered) android.view.View.INVISIBLE else android.view.View.VISIBLE
        val params = FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.END)
        params.rightMargin = dp(16) + systemBars().right
        params.bottomMargin = dp(16) + systemBars().bottom
        container.addView(editButton, params)
    }

    /** The primary button: Hanken Grotesk 500, 14sp, 6dp corners, 40dp high; colours set per show. */
    private fun editWithChatButton() = object : TextView(container.context) {
        // uiMode is in the activity's configChanges: follow night mode while shown.
        override fun onConfigurationChanged(newConfig: android.content.res.Configuration?) {
            super.onConfigurationChanged(newConfig)
            styleEditButton()
        }
    }.apply {
        text = "Edit with chat"
        contentDescription = "Edit with chat"
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        letterSpacing = 0.02f
        typeface = try {
            Typeface.createFromAsset(context.assets, "fonts/HankenGrotesk-Medium.ttf")
        } catch (e: RuntimeException) {
            Typeface.create("sans-serif-medium", Typeface.NORMAL)
        }
        gravity = Gravity.CENTER
        minHeight = dp(40)
        setPadding(dp(12), dp(8), dp(12), dp(8))
        elevation = dp(2).toFloat()
        isClickable = true
        isFocusable = true
        setOnClickListener { onEditWithChat() }
    }

    /** Near-black with light text by day, ink-light with near-black text at night. */
    private fun styleEditButton() {
        val context = container.context
        editButton.setTextColor(context.getColor(R.color.on_primary))
        editButton.background = GradientDrawable().apply {
            cornerRadius = dp(6).toFloat()
            setColor(context.getColor(R.color.primary))
        }
    }

    /** The system bars and cutout over the window, in px, as NSH measures its safe area. */
    private fun systemBars(): Rect {
        val insets = container.rootWindowInsets ?: return Rect()
        return if (Build.VERSION.SDK_INT >= 30) {
            val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            Rect(bars.left, bars.top, bars.right, bars.bottom)
        } else {
            @Suppress("DEPRECATION")
            Rect(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
        }
    }

    private fun dp(value: Int) = (value * container.resources.displayMetrics.density).toInt()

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

    override fun captureHidden(view: MiniAppView, spec: ViewSpec) {
        val nsh = (view as View).nsh
        if (nsh.width <= 0 || nsh.height <= 0) return
        try {
            val width = minOf(nsh.width, 480)
            // Show the top of the app at card width, rather than centering a portrait screen in a landscape crop.
            val height = minOf(nsh.height * width / nsh.width, width * 3 / 4)
            val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bitmap)
            canvas.drawColor(Color.WHITE)
            val scale = width.toFloat() / nsh.width
            canvas.scale(scale, scale)
            nsh.draw(canvas)
            val bytes = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, bytes)
            bitmap.recycle()
            File(spec.bundle.parentFile, "preview.txt").writeText("data:image/png;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP))
        } catch (e: Exception) {
            Log.w(TAG, "Could not capture Mini App preview", e)
        }
    }

    override fun hideHidden(view: MiniAppView) {
        container.removeView((view as View).nsh)
    }
}

/** The Host's Draft strip under the status bar (host/ui/DraftStrip.tsx DRAFT_STRIP_HEIGHT): the same height. */
const val DRAFT_STRIP_DP = 48
