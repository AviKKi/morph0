package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import dev.morph0.contracts.Json
import dev.morph0.runtime.PythonEngine
import dev.morph0.runtime.PythonPaths
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** The `execution.*` host.calls (plan A2 §4.2, tests 15–19), with a fake engine and test-driven executors. */
class ExecutionCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    /** Runs its tasks when the test says. */
    private class Queue : Executor {
        val tasks = ArrayDeque<Runnable>()
        override fun execute(command: Runnable) {
            tasks.add(command)
        }
        fun drain() {
            while (tasks.isNotEmpty()) tasks.removeFirst().run()
        }
    }

    /** Plays Python: [python] edits the mounts of the request; records runs, cancels and the threads it ran on. */
    private class FakeEngine(var python: (JSONObject) -> String = { OK }) : PythonEngine {
        val runs = mutableListOf<JSONObject>()
        val cancels = mutableListOf<String>()
        val threads = mutableListOf<String>()
        var prepares = 0
        var prepareOk = true
        override fun prepare(cwasmPath: String): String {
            prepares++
            return if (prepareOk) """{"ok":true,"wasmtime":"48.0.11","loadMs":1}""" else """{"ok":false,"error":"bad"}"""
        }
        override fun run(requestJson: String): String {
            threads += Thread.currentThread().name
            val request = JSONObject(requestJson)
            synchronized(runs) { runs += request }
            return python(request)
        }
        override fun cancel(runId: String): Boolean {
            cancels += runId
            return true
        }
    }

    private val files by lazy { tmp.newFolder("files") }
    private val store by lazy { HostFileStore(File(files, "store")) }
    private val engine = FakeEngine()
    private var prepareCalls = 0
    private val paths by lazy { PythonPaths(File(tmp.root, "python.cwasm"), File(tmp.root, "stdlib")) }

    private fun broker() = ExecutionWorkspace(store.root, AttachmentStore(File(files, "attachments"), FakeProbe()), File(files, "workspaces"), File(tmp.root, "cache/execution"))

    private fun view(io: Executor, python: Executor, workspace: ExecutionWorkspace = broker(), prepare: () -> PythonPaths = { prepareCalls++; paths }): Pair<FakeHostView, ExecutionRuns> {
        val runs = ExecutionRuns(workspace, engine, prepare, io, python)
        val view = FakeHostView()
        HostCallRouter().apply { registerExecutionCalls(this, runs, workspace, io) }.installOn(view)
        return view to runs
    }

    private fun request(runId: String, conversationId: String = CONV, app: String? = null, code: String = "print(1)") = buildMap<String, Any?> {
        put("runId", runId); put("conversationId", conversationId); put("code", code)
        app?.let { put("app", it) }
    }

    private fun call(view: FakeHostView, name: String, data: Any?): FakeReply {
        HostCallSchemas.assertValid(name, "request", data)
        return view.call(name, data)
    }

    @Suppress("UNCHECKED_CAST")
    private fun result(reply: FakeReply): Map<String, Any?> {
        assertNull(reply.rejected)
        val value = reply.resolved as Map<String, Any?>
        HostCallSchemas.assertValid("execution.runPython", "reply", Json.parse(Json.stringify(value)))
        assertFalse("no native path: $value", Json.stringify(value).contains(tmp.root.absolutePath))
        return value
    }

    private fun makeApp(id: String = "budget") {
        store.write("apps/$id/app.json", """{"id":"$id"}""")
        store.write("apps/$id/draft/App.tsx", "v1")
    }

    // 15
    @Test
    fun `one run per scope - a second on the same Conversation or the same app is denied until the first ends`() {
        makeApp()
        val io = Queue()
        val python = Queue()
        val (view, _) = view(io, python)
        val first = call(view, "execution.runPython", request("py-a-1", app = "budget"))
        assertNull(first.resolved)
        val sameConversation = call(view, "execution.runPython", request("py-a-2"))
        val sameApp = call(view, "execution.runPython", request("py-a-3", conversationId = "mabc10-other1", app = "budget"))
        for (denied in listOf(sameConversation, sameApp)) {
            assertEquals("denied", result(denied)["status"])
            assertTrue((result(denied)["message"] as String).contains("Another Python run"))
        }
        // Other scopes aren't blocked; they queue behind it on the python thread.
        val other = call(view, "execution.runPython", request("py-a-4", conversationId = "mabc10-other1"))
        assertNull(other.resolved)
        io.drain(); python.drain(); io.drain(); python.drain(); io.drain()
        assertEquals("ok", result(first)["status"])
        assertEquals("ok", result(other)["status"])

        // Released after success, and after failure.
        engine.python = { throw IllegalStateException("engine broke") }
        val failing = call(view, "execution.runPython", request("py-a-5", app = "budget"))
        io.drain(); python.drain(); io.drain()
        assertEquals("error", result(failing)["status"])
        engine.python = { OK }
        val after = call(view, "execution.runPython", request("py-a-6", app = "budget"))
        io.drain(); python.drain(); io.drain()
        assertEquals("ok", result(after)["status"])
    }

    // 16
    @Test
    fun `the engine never runs on the handler's thread - staging and commit on io, the run on python`() {
        makeApp()
        val io = Executors.newSingleThreadExecutor { Thread(it, "test-io") }
        val python = Executors.newSingleThreadExecutor { Thread(it, "test-python") }
        val seen = mutableListOf<String>()
        val workspace = object : ExecutionWorkspace(store.root, AttachmentStore(File(files, "attachments"), FakeProbe()), File(files, "workspaces"), File(tmp.root, "cache/execution")) {
            override fun stage(runId: String, conversationId: String, app: String?) = super.stage(runId, conversationId, app).also { seen += "stage ${Thread.currentThread().name}" }
            override fun finish(staged: Staged, outcome: EngineOutcome, cancelled: Boolean) = super.finish(staged, outcome, cancelled).also { seen += "finish ${Thread.currentThread().name}" }
        }
        try {
            val (view, _) = view(io, python, workspace)
            val reply = call(view, "execution.runPython", request("py-t-1", app = "budget"))
            await { reply.resolved != null }
            assertEquals("ok", result(reply)["status"])
            assertEquals(listOf("test-python"), engine.threads)
            assertEquals(listOf("stage test-io", "finish test-io"), seen)
            assertNotEquals(Thread.currentThread().name, engine.threads.single())
        } finally {
            io.shutdownNow(); python.shutdownNow()
        }
    }

    // 17
    @Test
    fun `cancel before the engine starts runs nothing - during the run it stops the engine and commits nothing`() {
        makeApp()
        val io = Queue()
        val python = Queue()
        val (view, _) = view(io, python)
        val before = call(view, "execution.runPython", request("py-c-1", app = "budget"))
        io.drain()
        assertEquals(true, call(view, "execution.cancel", mapOf("runId" to "py-c-1")).resolved)
        python.drain(); io.drain()
        assertEquals("cancelled", result(before)["status"])
        assertEquals("skipped", (result(before)["draft"] as Map<*, *>)["status"])
        assertTrue(engine.runs.isEmpty())

        // During: the engine sees the cancel (by runId) and answers cancelled; the Draft it wrote stays out.
        val running = CountDownLatch(1)
        val stop = CountDownLatch(1)
        engine.python = { request ->
            File(request.getJSONObject("mounts").getString("workspace"), "App.tsx").writeText("python")
            running.countDown()
            stop.await(5, TimeUnit.SECONDS)
            """{"status":"cancelled","stdout":"","stderr":"","truncated":false,"durationMs":3}"""
        }
        val realIo = Executors.newSingleThreadExecutor()
        val realPython = Executors.newSingleThreadExecutor()
        try {
            val (view2, _) = view(realIo, realPython)
            // Prepared by a first run, so cancel reaches the engine.
            engine.python.let { running2 ->
                engine.python = { OK }
                val warm = call(view2, "execution.runPython", request("py-c-2"))
                await { warm.resolved != null }
                engine.python = running2
            }
            val during = call(view2, "execution.runPython", request("py-c-3", app = "budget"))
            assertTrue(running.await(5, TimeUnit.SECONDS))
            assertEquals(true, call(view2, "execution.cancel", mapOf("runId" to "py-c-3")).resolved)
            assertEquals(listOf("py-c-3"), engine.cancels)
            stop.countDown()
            await { during.resolved != null }
            assertEquals("cancelled", result(during)["status"])
            assertEquals("skipped", (result(during)["draft"] as Map<*, *>)["status"])
            assertEquals("v1", store.read("apps/budget/draft/App.tsx"))
            assertEquals(false, call(view2, "execution.cancel", mapOf("runId" to "py-nope-1")).resolved)
        } finally {
            realIo.shutdownNow(); realPython.shutdownNow()
        }
    }

    // 17b
    @Test
    fun `a cancel during the first prepare keeps the engine from running`() {
        makeApp()
        val io = Queue()
        val python = Queue()
        lateinit var cancel: () -> Unit
        val (view, _) = view(io, python, prepare = { cancel(); paths })
        cancel = { assertEquals(true, call(view, "execution.cancel", mapOf("runId" to "py-p-1")).resolved) }
        val reply = call(view, "execution.runPython", request("py-p-1", app = "budget"))
        io.drain(); python.drain(); io.drain()
        assertEquals("cancelled", result(reply)["status"])
        assertTrue(engine.runs.isEmpty())
        assertEquals("v1", store.read("apps/budget/draft/App.tsx"))
    }

    // 18
    @Test
    fun `a guest that won't prepare answers unsupported, and a good one prepares once across runs`() {
        val io = Queue()
        val python = Queue()
        engine.prepareOk = false
        val (view, _) = view(io, python)
        val failed = call(view, "execution.runPython", request("py-p-1", app = null))
        io.drain(); python.drain(); io.drain()
        assertEquals("unsupported", result(failed)["status"])
        assertTrue(engine.runs.isEmpty())

        engine.prepareOk = true
        val (view2, _) = view(io, python, prepare = { prepareCalls++; paths })
        for (id in listOf("py-p-2", "py-p-3")) {
            val reply = call(view2, "execution.runPython", request(id))
            io.drain(); python.drain(); io.drain()
            assertEquals("ok", result(reply)["status"])
        }
        assertEquals(1, engine.prepares - 1)
        assertEquals(2, prepareCalls)

        // A missing library (LinkageError) is unsupported too, not a crash.
        val (view3, _) = view(io, python, prepare = { throw UnsatisfiedLinkError("no libmorph0_execution") })
        val missing = call(view3, "execution.runPython", request("py-p-4"))
        io.drain(); python.drain(); io.drain()
        assertEquals("unsupported", result(missing)["status"])
    }

    // 19
    @Test
    fun `requests are checked as the schema does, and every reply validates with no native path`() {
        makeApp()
        val io = Queue()
        val python = Queue()
        val (view, _) = view(io, python)
        engine.python = { request ->
            val mounts = request.getJSONObject("mounts")
            // The engine gets absolute host paths; none comes back.
            File(mounts.getString("outputs"), "r.csv").writeText("a")
            File(mounts.getString("workspace"), "lib/x.ts").apply { parentFile.mkdirs() }.writeText("x")
            """{"status":"ok","exitCode":0,"stdout":"cwd ${mounts.getString("workspace")}\n","stderr":"","truncated":false,"durationMs":12}"""
        }
        val reply = call(view, "execution.runPython", request("py-s-1", app = "budget") + mapOf("args" to listOf("a"), "timeoutMs" to 2000L))
        io.drain(); python.drain(); io.drain()
        val value = result(reply)
        assertEquals("cwd /workspace\n", value["stdout"])
        assertEquals(listOf(mapOf("path" to "lib/x.ts", "change" to "added")), (value["draft"] as Map<*, *>)["changes"])
        assertEquals(mapOf("path" to "/outputs/r.csv", "sizeBytes" to 1L, "name" to "r.csv", "mimeType" to "text/csv"), (value["outputs"] as List<*>).map { (it as Map<*, *>).filterKeys { k -> k in setOf("path", "sizeBytes", "name", "mimeType") } }.single())
        val sent = engine.runs.single()
        assertEquals(2000L, sent.getLong("timeoutMs"))
        assertEquals(25L * 1024 * 1024, sent.getLong("writeQuotaBytes"))
        assertEquals("a", sent.getJSONArray("args").getString(0))
        assertEquals(paths.pythonHome.absolutePath, sent.getJSONObject("mounts").getString("python"))

        for (bad in listOf(
            request("py-s-2", conversationId = "../c"),
            request("x"),
            request("py-s-3", app = "../x"),
            request("py-s-4", code = ""),
            request("py-s-5") + mapOf("timeoutMs" to 120_001L),
            request("py-s-6") + mapOf("mounts" to mapOf("workspace" to "/")),
        )) {
            assertTrue(HostCallSchemas.validate("execution.runPython", "request", bad).isNotEmpty())
            assertEquals("execution.runPython failed", view.call("execution.runPython", bad).rejected)
        }
        assertEquals("execution.cancel failed", view.call("execution.cancel", mapOf("runId" to "../x")).rejected)
        val deleted = call(view, "execution.deleteConversation", mapOf("conversationId" to CONV))
        io.drain()
        assertNull(deleted.rejected)
        HostCallSchemas.assertValid("execution.deleteConversation", "reply", deleted.resolved)
        assertFalse(File(files, "workspaces/$CONV").exists())
        for (name in view.handlers.keys) assertEquals(name, "android-shell", HostCallSchemas.owner(name))
    }

    private fun await(check: () -> Boolean) {
        val end = System.currentTimeMillis() + 10_000
        while (!check()) {
            check(System.currentTimeMillis() < end) { "timed out" }
            Thread.sleep(5)
        }
    }

    private companion object {
        const val CONV = "mabc10-abc123"
        const val OK = """{"status":"ok","exitCode":0,"stdout":"1\n","stderr":"","truncated":false,"durationMs":5}"""
    }
}
