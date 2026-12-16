package dev.morph0.shell

import android.app.Activity
import android.content.Intent
import android.content.res.Configuration
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.view.WindowInsetsController
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import android.widget.FrameLayout
import com.longbridge.nsh.NshView
import dev.morph0.bridge.CapabilityGate
import dev.morph0.bridge.ConsentCalls
import dev.morph0.bridge.ConsentStore
import dev.morph0.bridge.UrlConnectionTransport
import dev.morph0.runtime.CompilerCalls
import dev.morph0.runtime.HiddenRuns
import dev.morph0.runtime.JniCompiler
import dev.morph0.runtime.JniPythonEngine
import dev.morph0.runtime.LogcatWarnings
import dev.morph0.runtime.MiniAppViews
import dev.morph0.runtime.PythonAssets
import dev.morph0.tokenstore.keystoreTokenStore
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

internal const val TAG = "morph0"

/**
 * The android-shell: one full-screen NshView running the prebuilt Host bundle (assets/host/), with a
 * shown Mini App's view full screen over it.
 */
class MainActivity : Activity() {
    private lateinit var view: NshView
    private lateinit var miniApps: MiniAppViews
    /** The "Morph0 is working…" service while a turn is in flight (#26). */
    private lateinit var turns: TurnForeground
    private lateinit var hiddenRuns: HiddenRuns
    /** files.* in order, off the UI thread. */
    private val io: ExecutorService = Executors.newSingleThreadExecutor()
    /** Mini Apps' own files and SQLite databases (#60), and the Agent's calls on them: one thread, apart from io. */
    private val storage: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "morph0-storage") }
    /** attachments.*: picked files' copies, commits and deletes, in order, off the UI thread. */
    private val attachmentIo: ExecutorService = Executors.newSingleThreadExecutor()
    /** attachments.inspect: previews (image decodes, PDF pages) one at a time, apart from copies, never on the UI thread. */
    private val attachmentRender: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "morph0-attachment-render") }
    private lateinit var documents: ActivityDocumentPicker
    /** Save… of an artifact (plan C3): the system's document creation. */
    private lateinit var creator: ActivityDocumentCreator
    /** execute_python's runs (plan A2): one at a time, blocking, never on the UI or JS thread. */
    private val python: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "morph0-python") }
    private lateinit var executionRuns: ExecutionRuns
    /** run_command (plan B): one command at a time, off the python thread (a long Python run never blocks a grep). */
    private val command: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "morph0-command") }
    /** A Toybox child's stdin pump and stdout/stderr drains (three per process). */
    private val pumps: ExecutorService = Executors.newCachedThreadPool { Thread(it, "morph0-command-pump").apply { isDaemon = true } }
    /** compiler.*, off the UI thread. */
    private val compile: ExecutorService = Executors.newSingleThreadExecutor()
    /** Mini Apps' fetches (#33), several at once. */
    private val network: ExecutorService = Executors.newCachedThreadPool()
    /** Mini Apps' sensor readings and location fixes (#34), off the UI thread. */
    private val devices = HandlerThread("morph0-devices").apply { start() }
    private lateinit var screen: NshMiniAppScreen
    private lateinit var osPermissions: ActivityOsPermissions
    private lateinit var gate: CapabilityGate
    /**
     * The Host's SMS onboarding is up over a shown Mini App (#35), which steps aside for it until the user
     * opens App info or goes Back. UI thread only.
     */
    private var onboarding = false

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        // A debug-only, explicitly requested fixture bundle injected with run-as. Release builds always use assets.
        val fixture = if (BuildConfig.DEBUG) {
            when (intent?.data?.toString()) {
                "morph0-debug://chat-fixture" -> File(filesDir, "chat-fixture")
                "morph0-debug://home-fixture" -> File(filesDir, "home-fixture")
                "morph0-debug://history-fixture" -> File(filesDir, "history-fixture")
                "morph0-debug://attachments-fixture" -> File(filesDir, "attachments-fixture")
                "morph0-debug://artifacts-fixture" -> File(filesDir, "artifacts-fixture")
                else -> null
            }
        } else null
        val bundleDir = if (fixture?.resolve("bundle.js")?.isFile == true) fixture else copyHostBundle()
        view = NshView(this)
        view.setErrorListener { Log.e(TAG, "Host NSH error: $it") }
        registerFonts(view)
        // The Host view's NSH grants are exactly what host/nsh.json declares (built into
        // capabilities.json): the Host namespace of host.call. Never given to a Mini App view (#8).
        val grants = File(bundleDir, "capabilities.json").readText()
        check(view.setGrantedCapabilities(grants)) { "Host grants rejected" }

        val root = FrameLayout(this)
        root.addView(view)
        // The Host's private storage: Mini Apps (apps/), Conversations. Never reachable from a Mini App.
        // Its test/ (the device checks' scripted Agent) only on a debug build.
        val store = HostFileStore(File(filesDir, "store"), allowTest = BuildConfig.DEBUG)
        // A Mini App's console reaches the Host in batches, at most every 100 ms (#29).
        val ui = Handler(Looper.getMainLooper())
        // Capability consent (#33): kept outside store/, so nothing that reaches Mini App files reaches it. A
        // prompt shows in the Host's view, so the Mini App steps aside until it's answered.
        osPermissions = ActivityOsPermissions(this)
        gate = CapabilityGate(ConsentStore(File(filesDir, "bridge/grants.tsv")), osPermissions) { name, data ->
            view.send(name, data)
            if (name == "bridge.consent.request") ui.post(::syncCover)
            // Android refused READ_SMS: the Host shows its onboarding, so the Mini App steps aside (#35).
            if (name == "bridge.osDenied" && data["capability"] == "sms.read") ui.post { if (screen.isShowing) onboarding = true; syncCover() }
        }
        val deviceHandler = Handler(devices.looper)
        val appData = AppStorage(storage, io, store.appDataLock, AndroidSqlEngine, AndroidFileAccess)
        screen = NshMiniAppScreen(
            root, io, ::miniAppShown,
            MiniAppBridge(
                gate, UrlConnectionTransport(), AndroidSensorSource(this, deviceHandler), AndroidLocationSource(this, deviceHandler),
                TelephonySmsSource(contentResolver), network,
            ),
            // Its floating "Edit with chat" (#31) tells the Host through MiniAppViews.
            onEditWithChat = { miniApps.editWithChat() },
            storage = appData,
        )
        miniApps = MiniAppViews(screen, store::resolve, { name, data -> view.send(name, data) }, schedule = { ui.postDelayed(it, 100) })
        // run_draft's hidden runs (#30): set up as runtime.open sets a view up, timed on the UI thread.
        hiddenRuns = HiddenRuns(
            screen, miniApps::spec, { ms, task -> ui.postDelayed(task, ms); { ui.removeCallbacks(task) } },
            // NSH's own warnings while a Draft runs, read from this process's logcat (#32).
            LogcatWarnings({ ui.post(it) }, android.os.Process.myPid()),
        )
        val compiler = CompilerCalls(JniCompiler()) { what, ms -> Log.i(TAG, "perf %s %.1f ms".format(what, ms)) }

        // Installed on the Host's view only: no Mini App view ever gets these handlers (auth.tokens.* above all).
        val router = HostCallRouter()
        registerShellCalls(router, BuildConfig.VERSION_NAME, BuildConfig.DEBUG, ActivityShellActions(this) { ui.post(::endOnboarding) })
        registerTokenStoreCalls(router, keystoreTokenStore(applicationContext))
        registerFileCalls(router, store, io)
        registerRuntimeCalls(router, compiler, miniApps, compile, hiddenRuns)
        registerAppDataCalls(router, store, io, screen::usesStorage)
        registerAppFileCalls(router, store, appData, screen::usesStorage)
        turns = TurnForeground(AndroidTurnService(this))
        registerTurnServiceCalls(router, turns)
        registerConsentCalls(router, ConsentCalls(gate), ::syncCover)
        // The composer's attachments: outside store/, so neither files.* nor a Mini App reaches them.
        val attachments = AttachmentStore(File(filesDir, "attachments"), AndroidAttachmentProbe())
        attachmentIo.execute { attachments.recover() }
        documents = ActivityDocumentPicker(this)
        val imports = AttachmentImports(attachments, attachmentIo) { name, data -> ui.post { view.send(name, data) } }
        registerAttachmentCalls(router, documents, imports, attachmentIo)
        // C2: list_attachments and inspect_attachment, and the current message's previews.
        val renderer = AndroidAttachmentRenderer()
        registerAttachmentInspectCalls(router, AttachmentInspector(attachments, renderer), attachmentRender) { Log.i(TAG, it) }
        // execute_python (plan A2): staging and commits on io, with files.*, so a Draft commit is atomic. Each
        // published output is snapshotted as an artifact (plan C3) beside the Conversation's workspace.
        val workspaces = File(filesDir, "workspaces")
        val artifacts = ArtifactStore(workspaces, AndroidFileAccess)
        val workspace = ExecutionWorkspace(store.root, attachments, workspaces, File(cacheDir, "execution"), artifacts, store.appDataLock)
        io.execute { workspace.recover() }
        executionRuns = ExecutionRuns(workspace, JniPythonEngine(), { PythonAssets.ensure(applicationContext) }, io, python) { Log.i(TAG, it) }
        registerExecutionCalls(router, executionRuns, workspace, io)
        // C3: artifact cards' previews, Save… and Share. Previews render on attachmentRender, copies on attachmentIo.
        creator = ActivityDocumentCreator(this)
        registerArtifactCalls(
            router, artifacts, workspace, FileInspector(renderer), creator, ActivityArtifactSharer(this), "$packageName.artifacts",
            render = attachmentRender, copy = attachmentIo, io = io,
        ) { Log.i(TAG, it) }
        // run_command (plan B): Toybox over stdin, probed once per OS build from this process (not adb's identity).
        val runner = ProcessRunner(JvmProcessExecutor(), pumps)
        val capabilities by lazy {
            val toybox = File(ArgvBuilder.TOYBOX)
            val cache = CapabilityCache(File(noBackupFilesDir, "execution/toybox-capabilities.json")) {
                "${Build.FINGERPRINT}|${toybox.length()}|${toybox.lastModified()}"
            }
            cache.load {
                if (BuildConfig.DEBUG) Log.i(TAG, "toybox probe ctx=${runCatching { File("/proc/self/attr/current").readText().trim('\u0000', '\n') }.getOrDefault("?")}")
                ToyboxProbe.probe(runner)
            }.also { Log.i(TAG, "toybox adapters ${it.adapters()}") }
        }
        val commandRuns = CommandRuns(workspace.scope, executionRuns, runner, { capabilities }, io, command, paths = ScopedPaths(AndroidFileAccess)) { Log.i(TAG, it) }
        registerCommandCalls(router, commandRuns)
        router.installOn(NshViewTarget(view))

        setContentView(root)
        // targetSdk 36 forces edge-to-edge; the Host's TSX applies the safe-area insets. System-bar icons for
        // the first frame by night mode; NSH sets them per page after that (the Host's and each Mini App's).
        if (Build.VERSION.SDK_INT >= 30) {
            val light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            window.insetsController?.setSystemBarsAppearance(if (night()) 0 else light, light)
        }
        check(view.loadBundleFile(File(bundleDir, "bundle.js"))) { "Host bundle failed to load" }
    }

    /**
     * uiMode is in configChanges, so the activity stays: the canvas behind the views follows night mode here.
     * Not the system bars: the page on screen (maybe a Mini App's) owns them.
     */
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        window.setBackgroundDrawable(ColorDrawable(getColor(R.color.canvas)))
    }

    private fun night() =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    /**
     * The Host's fonts (assets/fonts/, OFL: Inter, Hanken Grotesk, JetBrains Mono), registered before the bundle
     * loads so the first frame has them. host/theme.json names them by family ("Inter", "Hanken Grotesk",
     * "JetBrains Mono"); without them text falls back to the system font.
     */
    private fun registerFonts(target: NshView) {
        val files = assets.list("fonts").orEmpty().filter { it.endsWith(".ttf") || it.endsWith(".otf") }
        for (name in files) {
            try {
                target.registerFont(assets.open("fonts/$name").use { it.readBytes() })
            } catch (e: Exception) {
                Log.w(TAG, "font $name not registered: ${e.message}")
            }
        }
        Log.i(TAG, "fonts registered: ${files.size}")
    }

    /** NshView loads from files, with app.json and capabilities.json beside the bundle. */
    private fun copyHostBundle(): File {
        val dir = File(filesDir, "host").apply { deleteRecursively(); mkdirs() }
        for (name in assets.list("host").orEmpty()) {
            assets.open("host/$name").use { input -> File(dir, name).outputStream().use { input.copyTo(it) } }
        }
        return dir
    }

    /**
     * Back while a Mini App is shown goes to it (then closes it, back to the launcher). Android 13+
     * with predictive back never calls onBackPressed, so the Mini App's callback sits above the Host's.
     */
    private val miniAppBack: Any? = if (Build.VERSION.SDK_INT >= 33) OnBackInvokedCallback { back() } else null

    /**
     * The shown Mini App steps aside exactly while a consent prompt waits (an answer, or a settings toggle,
     * ends it) or the SMS onboarding is up.
     */
    private fun syncCover() = screen.cover(gate.prompting() || onboarding)

    /** The SMS onboarding went (Back, or off to App info): the Mini App is back. */
    private fun endOnboarding() {
        onboarding = false
        syncCover()
    }

    /**
     * Back with a Mini App shown: to the Host while it asks for consent (Back there is Not now) or shows
     * the SMS onboarding (Back there leaves it), else to the Mini App.
     */
    private fun back(): Boolean {
        if (screen.isCovered) {
            view.handleBack()
            // Back with a consent prompt over the onboarding answers the prompt; the onboarding stays.
            if (onboarding && !gate.prompting()) endOnboarding()
            return true
        }
        return miniApps.back()
    }

    private fun miniAppShown(shown: Boolean) {
        if (!shown && onboarding) endOnboarding()
        if (Build.VERSION.SDK_INT < 33) return
        val callback = miniAppBack as OnBackInvokedCallback
        if (shown) onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_OVERLAY, callback)
        else onBackInvokedDispatcher.unregisterOnBackInvokedCallback(callback)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (!documents.onResult(requestCode, resultCode, data) && !creator.onResult(requestCode, resultCode, data)) super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        osPermissions.onResult(requestCode, grantResults)
    }

    // A Mini App's sensors and location stop while Morph0 is in the background (#34).
    override fun onStart() {
        super.onStart()
        if (::screen.isInitialized) screen.foreground(true)
    }

    override fun onStop() {
        if (::screen.isInitialized) screen.foreground(false)
        super.onStop()
    }

    @Deprecated("Activity back")
    override fun onBackPressed() {
        if (back()) return
        if (!view.handleBack()) @Suppress("DEPRECATION") super.onBackPressed()
    }

    override fun onDestroy() {
        hiddenRuns.destroy()
        // The Host's view, and any turn its JS was running, go now: so does the service.
        turns.release()
        miniApps.destroy()
        // Python stops at its next epoch tick; nothing of a cancelled run is committed.
        executionRuns.cancelAll()
        // The closed views' queued calls are refused at once; their releases close the databases.
        storage.shutdown()
        // Queued calls would answer a destroyed view: drop them.
        io.shutdownNow()
        python.shutdownNow()
        // cancelAll above flagged each command: its Toybox child is killed at the runner's next poll.
        command.shutdownNow()
        pumps.shutdown()
        // Copies in flight stop; their .part files go at the next start (AttachmentStore.recover).
        attachmentIo.shutdownNow()
        attachmentRender.shutdownNow()
        compile.shutdownNow()
        network.shutdownNow()
        devices.quitSafely()
        view.destroy()
        super.onDestroy()
    }
}

/** The shell's calls, done by the Activity. [onAppInfo] hears App info opened (the SMS onboarding is done). */
private class ActivityShellActions(private val activity: Activity, private val onAppInfo: () -> Unit) : ShellActions {
    /**
     * A Custom Tab through the Custom Tabs intent protocol (the session extra), without the androidx
     * library: browsers that support it show a tab over the Host, others open as a normal browser.
     */
    override fun openCustomTab(url: String) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
            putExtras(Bundle().apply { putBinder(EXTRA_CUSTOM_TABS_SESSION, null) })
        }
        activity.startActivity(intent)
    }

    /** Where Android 15+ offers "Allow restricted settings" (its ⋮ menu) and the SMS permission. */
    override fun openAppInfo() {
        activity.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", activity.packageName, null)))
        onAppInfo()
    }

    private companion object {
        const val EXTRA_CUSTOM_TABS_SESSION = "android.support.customtabs.extra.SESSION"
    }
}

/** Installs router handlers on a real NshView (the Host's or a Mini App's), logging each call's name (never its data). */
internal class NshViewTarget(private val view: NshView, private val active: () -> Boolean = { true }) : HostCallTarget {
    override fun handle(name: String, handler: HostCallHandler) {
        view.handle(name) onCall@ { data, reply ->
            if (!active()) {
                reply.reject("$name failed")
                return@onCall
            }
            Log.i(TAG, "host.call $name")
            handler.handle(data, object : HostReply {
                override fun resolve(value: Any?) = reply.resolve(value)
                override fun reject(message: String) = reply.reject(message)
            })
        }
    }
}
