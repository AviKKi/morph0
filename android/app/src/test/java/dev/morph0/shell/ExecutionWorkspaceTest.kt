package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import dev.morph0.contracts.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.RandomAccessFile
import java.nio.file.Files

/**
 * The workspace broker behind execute_python (plan A2 §4.2, tests 1–14 and 20): staging, the Draft commit, its
 * rules and fingerprint, /inputs, /outputs, quotas, links and recovery. The engine is played by the test, which
 * writes into the staged mounts as Python would.
 */
class ExecutionWorkspaceTest {
    @get:Rule val tmp = TemporaryFolder()

    private val files by lazy { tmp.newFolder("files") }
    private val storeRoot by lazy { File(files, "store").apply { mkdirs() } }
    private val store by lazy { HostFileStore(storeRoot) }
    private val attachments by lazy { AttachmentStore(File(files, "attachments"), FakeProbe()) }
    private val workspaces by lazy { File(files, "workspaces") }
    private val scratch by lazy { File(tmp.root, "cache/execution") }
    private val broker by lazy { ExecutionWorkspace(storeRoot, attachments, workspaces, scratch) }
    private val conv = "mabc10-abc123"
    private val app = "budget"
    private var n = 0
    private fun runId() = "py-test-${n++}"
    private val ok = EngineOutcome("ok", exitCode = 0, stdout = "done\n")

    private fun appRoot(id: String = app) = File(storeRoot, "apps/$id")

    /** A Mini App with app.json and the given Draft (or Stable) files. */
    private fun makeApp(id: String = app, draft: Map<String, String>? = mapOf("App.tsx" to "v1", "lib/a.ts" to "a"), stable: Map<String, String>? = null) {
        store.write("apps/$id/app.json", """{"id":"$id"}""")
        draft?.forEach { (p, c) -> store.write("apps/$id/draft/$p", c) }
        stable?.forEach { (p, c) -> store.write("apps/$id/stable/$p", c) }
    }

    private fun tree(dir: File): Map<String, String> =
        dir.walkTopDown().filter { it.isFile }.associate { it.relativeTo(dir).path to it.readText() }.toSortedMap()

    private fun run(appId: String? = app, conversation: String = conv, outcome: EngineOutcome = ok, cancelled: Boolean = false, python: (ExecutionWorkspace.Staged) -> Unit = {}): Map<String, Any?> {
        val staged = broker.stage(runId(), conversation, appId)
        try {
            python(staged)
            val reply = broker.finish(staged, outcome, cancelled).reply
            HostCallSchemas.assertValid("execution.runPython", "reply", Json.parse(Json.stringify(reply)))
            return reply
        } finally {
            broker.discard(staged)
        }
    }

    @Suppress("UNCHECKED_CAST")
    private fun draftOf(reply: Map<String, Any?>) = reply["draft"] as Map<String, Any?>

    @Suppress("UNCHECKED_CAST")
    private fun changes(reply: Map<String, Any?>) = (draftOf(reply)["changes"] as List<Map<String, Any?>>).map { "${it["change"]} ${it["path"]}" }

    @Suppress("UNCHECKED_CAST")
    private fun outputs(reply: Map<String, Any?>) = (reply["outputs"] as List<Map<String, Any?>>).map { it["path"] }

    private fun commitAttachment(conversation: String, name: String, size: Long = 1000): AttachmentRefData {
        val doc = FakeDocument(name, size)
        val begun = attachments.begin(doc, conversation, 0, 0)
        attachments.import(begun.id, doc, { false }) {}
        return (attachments.commit(conversation, listOf(begun.id)) as CommitOutcome.Committed).refs.single()
    }

    private fun sparse(file: File, size: Long) {
        file.parentFile.mkdirs()
        RandomAccessFile(file, "rw").use { it.setLength(size) }
    }

    // 1
    @Test
    fun `staging copies the Draft, or Stable without one, and the fingerprint follows bytes, paths and base kind`() {
        makeApp()
        val staged = broker.stage(runId(), conv, app)
        assertEquals(mapOf("App.tsx" to "v1", "lib/a.ts" to "a"), tree(staged.workspace))
        assertEquals("draft", staged.baseKind)
        assertTrue(staged.workspace.startsWith(scratch))
        val again = broker.stage(runId(), conv, app)
        assertEquals(staged.baseFingerprint, again.baseFingerprint)

        makeApp("other", draft = null, stable = mapOf("App.tsx" to "v1", "lib/a.ts" to "a"))
        val stable = broker.stage(runId(), conv, "other")
        assertEquals("stable", stable.baseKind)
        assertEquals(mapOf("App.tsx" to "v1", "lib/a.ts" to "a"), tree(stable.workspace))
        assertNotEquals("same files, other base kind", staged.baseFingerprint, stable.baseFingerprint)

        store.write("apps/$app/draft/lib/a.ts", "b")
        assertNotEquals(staged.baseFingerprint, broker.stage(runId(), conv, app).baseFingerprint)
        store.write("apps/$app/draft/lib/a.ts", "a")
        assertEquals(staged.baseFingerprint, broker.stage(runId(), conv, app).baseFingerprint)
        store.move("apps/$app/draft/lib/a.ts", "apps/$app/draft/lib/b.ts")
        assertNotEquals(staged.baseFingerprint, broker.stage(runId(), conv, app).baseFingerprint)
    }

    // 2
    @Test
    fun `a successful run commits modified, added and deleted files at once and touches nothing else`() {
        makeApp(draft = mapOf("App.tsx" to "v1", "lib/a.ts" to "a", "lib/old.ts" to "old"), stable = mapOf("App.tsx" to "s"))
        store.write("apps/$app/data/kx", "real")
        store.write("apps/$app/draft-data/kx", "preview")
        makeApp("other")
        val reply = run { s ->
            File(s.workspace, "App.tsx").writeText("v2")
            File(s.workspace, "lib/data.ts").writeText("export const d = 1;")
            File(s.workspace, "lib/old.ts").delete()
        }
        assertEquals("ok", reply["status"])
        assertEquals("committed", draftOf(reply)["status"])
        assertEquals(listOf("modified App.tsx", "added lib/data.ts", "deleted lib/old.ts"), changes(reply))
        assertEquals(mapOf("App.tsx" to "v2", "lib/a.ts" to "a", "lib/data.ts" to "export const d = 1;"), tree(File(appRoot(), "draft")))
        assertEquals("preview", store.read("apps/$app/draft-data/kx"))
        assertEquals("real", store.read("apps/$app/data/kx"))
        assertEquals("s", store.read("apps/$app/stable/App.tsx"))
        assertEquals("""{"id":"$app"}""", store.read("apps/$app/app.json"))
        assertEquals(mapOf("App.tsx" to "v1", "lib/a.ts" to "a"), tree(File(appRoot("other"), "draft")))
        // No swap leftovers, and AppStore's listing sees exactly the app's parts.
        assertEquals(listOf("app.json", "data/", "draft-data/", "draft/", "stable/"), store.list("apps/$app"))
        assertTrue(appRoot().listFiles()!!.none { it.name.startsWith(".draft-") })
    }

    // 3
    @Test
    fun `a commit on a Stable-only app starts the Draft as AppStore does, with Draft data a copy of the data`() {
        makeApp(draft = null, stable = mapOf("App.tsx" to "s", "lib/a.ts" to "a"))
        store.write("apps/$app/data/kx", "real")
        val reply = run { s -> File(s.workspace, "App.tsx").writeText("v2") }
        assertEquals("committed", draftOf(reply)["status"])
        assertEquals(listOf("modified App.tsx"), changes(reply))
        assertEquals(mapOf("App.tsx" to "v2", "lib/a.ts" to "a"), tree(File(appRoot(), "draft")))
        assertEquals(mapOf("App.tsx" to "s", "lib/a.ts" to "a"), tree(File(appRoot(), "stable")))
        assertEquals("real", store.read("apps/$app/draft-data/kx"))
    }

    // 4
    @Test
    fun `a run that changes nothing is unchanged and starts no Draft`() {
        makeApp(draft = null, stable = mapOf("App.tsx" to "s"))
        val reply = run { s -> File(s.workspace, "App.tsx").readText() }
        assertEquals("unchanged", draftOf(reply)["status"])
        assertFalse(File(appRoot(), "draft").exists())
        assertFalse(File(appRoot(), "draft-data").exists())
    }

    // 5
    @Test
    fun `a Draft written, kept or deleted while Python ran is a conflict, and stays as it is`() {
        makeApp()
        val written = run { s ->
            File(s.workspace, "App.tsx").writeText("python")
            store.write("apps/$app/draft/App.tsx", "agent")
        }
        assertEquals("conflict", draftOf(written)["status"])
        assertEquals(mapOf("App.tsx" to "agent", "lib/a.ts" to "a"), tree(File(appRoot(), "draft")))
        assertEquals(emptyList<String>(), changes(written))

        val kept = run { s ->
            File(s.workspace, "App.tsx").writeText("python")
            store.move("apps/$app/draft", "apps/$app/stable")
        }
        assertEquals("conflict", draftOf(kept)["status"])
        assertFalse(File(appRoot(), "draft").exists())
        assertEquals(mapOf("App.tsx" to "agent", "lib/a.ts" to "a"), tree(File(appRoot(), "stable")))

        val deleted = run { s ->
            File(s.workspace, "App.tsx").writeText("python")
            store.remove("apps/$app")
        }
        assertEquals("conflict", draftOf(deleted)["status"])
        assertFalse(appRoot().exists())
    }

    // 6
    @Test
    fun `a failed, timed-out or cancelled run commits and publishes nothing, and the next run commits`() {
        makeApp()
        val failures = listOf(
            EngineOutcome("error", stderr = "Traceback"),
            EngineOutcome("ok", exitCode = 1),
            EngineOutcome("timeout"),
            EngineOutcome("cancelled"),
        )
        for (outcome in failures) {
            val reply = run(outcome = outcome) { s ->
                File(s.workspace, "App.tsx").writeText("broken")
                File(s.outputs, "r.csv").writeText("x")
            }
            assertEquals(outcome.toString(), "skipped", draftOf(reply)["status"])
            assertEquals(emptyList<Any?>(), outputs(reply))
        }
        // Cancelled after the engine answered ok: still nothing.
        val late = run(cancelled = true) { s -> File(s.workspace, "App.tsx").writeText("late") }
        assertEquals("cancelled", late["status"])
        assertEquals("skipped", draftOf(late)["status"])
        assertEquals(mapOf("App.tsx" to "v1", "lib/a.ts" to "a"), tree(File(appRoot(), "draft")))
        assertFalse(File(workspaces, "$conv/outputs/r.csv").exists())

        val next = run { s -> File(s.workspace, "App.tsx").writeText("v2") }
        assertEquals("committed", draftOf(next)["status"])
    }

    // 7
    @Test
    fun `a result breaking the Draft rules is invalid, names the rule, and commits nothing`() {
        makeApp()
        val cases = mapOf<String, (File) -> Unit>(
            "at most 50 files" to { w -> for (i in 0 until 50) File(w, "lib/f$i.ts").writeText("x") },
            "bytes of source" to { w -> File(w, "lib/big.ts").writeText("x".repeat(500 * 1024)) },
            "notes.txt" to { w -> File(w, "notes.txt").writeText("x") },
            "can't be deleted" to { w -> File(w, "App.tsx").delete() },
            "-x.ts" to { w -> File(w, "-x.ts").writeText("x") },
            ".hidden.ts" to { w -> File(w, ".hidden.ts").writeText("x") },
            "not UTF-8" to { w -> File(w, "lib/bin.ts").writeBytes(byteArrayOf(0xC3.toByte(), 0x28)) },
        )
        for ((rule, python) in cases) {
            val reply = run { s -> python(s.workspace) }
            assertEquals(rule, "invalid", draftOf(reply)["status"])
            assertTrue("$rule: ${draftOf(reply)["message"]}", (draftOf(reply)["message"] as String).contains(rule))
            assertEquals(mapOf("App.tsx" to "v1", "lib/a.ts" to "a"), tree(File(appRoot(), "draft")))
        }
        // Exactly at the limits is fine: 50 files, 500 KB.
        val atLimit = run { s ->
            for (i in 0 until 47) File(s.workspace, "lib/f$i.ts").writeText("x")
            File(s.workspace, "lib/pad.ts").writeText("x".repeat(500 * 1024 - 2 - 1 - 47))
        }
        assertEquals(draftOf(atLimit)["message"]?.toString() ?: "", "committed", draftOf(atLimit)["status"])
    }

    // 8
    @Test
    fun `links - in a staged Draft it is invalid, in outputs it isn't published, in a Draft base the run is denied`() {
        makeApp()
        val sentinel = File(tmp.root, "sentinel.txt").apply { writeText("keep") }
        val linked = run { s -> Files.createSymbolicLink(File(s.workspace, "lib/link.ts").toPath(), sentinel.toPath()) }
        assertEquals("invalid", draftOf(linked)["status"])
        assertTrue((draftOf(linked)["message"] as String).contains("link"))

        val outputs = run { s ->
            File(s.workspace, "App.tsx").writeText("v2")
            Files.createSymbolicLink(File(s.outputs, "escape.txt").toPath(), sentinel.toPath())
            File(s.outputs, "fine.txt").writeText("ok")
        }
        assertEquals(listOf("/outputs/fine.txt"), outputs(outputs))
        assertTrue((outputs["message"] as String).contains("escape.txt"))
        assertFalse(Files.exists(File(workspaces, "$conv/outputs/escape.txt").toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS))
        assertEquals("keep", sentinel.readText())

        Files.createSymbolicLink(File(appRoot(), "draft/lib/evil.ts").toPath(), sentinel.toPath())
        val denied = assertThrows(ExecutionDenied::class.java) { broker.stage(runId(), conv, app) }
        assertTrue(denied.message!!.contains("link"))
    }

    // 9
    @Test
    fun `ids that could leave the roots are refused before any I-O`() {
        makeApp()
        val outside = File(tmp.root, "x").apply { mkdirs() }
        for (bad in listOf("../x", "A", "a".repeat(41), "a/b", "")) {
            assertThrows(bad, IllegalArgumentException::class.java) { broker.stage(runId(), conv, bad) }
        }
        for (bad in listOf("../c", "abc", "A-B", "a-b/../c")) {
            assertThrows(bad, IllegalArgumentException::class.java) { broker.stage(runId(), bad, null) }
        }
        assertThrows(IllegalArgumentException::class.java) { broker.stage("py-../x", conv, null) }
        assertThrows(IllegalArgumentException::class.java) { broker.deleteConversation("../files") }
        assertFalse(scratch.exists())
        assertFalse(workspaces.exists())
        assertEquals(0, outside.list()!!.size)
        assertTrue(files.exists() && storeRoot.exists())
    }

    // 10
    @Test
    fun `inputs hold exactly this Conversation's attachments under their names, and the originals never change`() {
        val ref = commitAttachment(conv, "sales.csv")
        commitAttachment("mabc10-other1", "secret.txt")
        val original = attachments.originalOf(conv, ref.id)
        val sha = ExecutionWorkspace.sha256(original)
        val reply = run(appId = null) { s ->
            assertEquals(listOf("sales.csv"), s.inputs.list()!!.toList())
            assertEquals(sha, ExecutionWorkspace.sha256(File(s.inputs, "sales.csv")))
            // The engine mounts /inputs read-only; a broker-side delete only unlinks.
            File(s.inputs, "sales.csv").delete()
        }
        assertEquals("ok", reply["status"])
        assertEquals(sha, ExecutionWorkspace.sha256(original))
        assertEquals(ref.sha256, sha)
    }

    // 11
    @Test
    fun `the write quota is what is left of 100 MB after attachments, working files and outputs`() {
        val MiB = 1024L * 1024
        commitAttachment(conv, "a.txt", 1000)
        assertEquals(25 * MiB, broker.stage(runId(), conv, null).writeQuotaBytes)
        sparse(File(workspaces, "$conv/work/big.bin"), 90 * MiB)
        sparse(File(workspaces, "$conv/outputs/out.bin"), 5 * MiB)
        assertEquals(5 * MiB - 1000, broker.stage(runId(), conv, null).writeQuotaBytes)
        sparse(File(workspaces, "$conv/work/big.bin"), 95 * MiB)
        assertThrows(ExecutionDenied::class.java) { broker.stage(runId(), conv, null) }
        // Another Conversation has its own 100 MB.
        assertEquals(25 * MiB, broker.stage(runId(), "mabc10-other1", null).writeQuotaBytes)

        val over = run(conversation = "mabc10-other1", appId = null) { s -> sparse(File(s.outputs, "huge.bin"), 25 * MiB + 1) }
        assertEquals(emptyList<Any?>(), outputs(over))
        assertTrue((over["message"] as String).contains("over 25 MB"))
        assertFalse(File(workspaces, "mabc10-other1/outputs/huge.bin").exists())
    }

    // 12
    @Test
    fun `outputs - earlier ones are visible, success publishes new and changed ones and mirrors deletions, failure nothing`() {
        val kept = File(workspaces, "$conv/outputs")
        val first = run(appId = null) { s ->
            File(s.outputs, "report.csv").writeText("a,b")
            File(s.outputs, "charts/one.txt").apply { parentFile.mkdirs() }.writeText("1")
        }
        assertEquals(listOf("/outputs/charts/one.txt", "/outputs/report.csv"), outputs(first))
        val second = run(appId = null) { s ->
            assertEquals("a,b", File(s.outputs, "report.csv").readText())
            File(s.outputs, "report.csv").writeText("a,b,c")
            File(s.outputs, "charts/one.txt").delete()
            File(s.outputs, "new.txt").writeText("n")
        }
        assertEquals(listOf("/outputs/new.txt", "/outputs/report.csv"), outputs(second))
        assertEquals(mapOf("new.txt" to "n", "report.csv" to "a,b,c"), tree(kept))
        val failed = run(appId = null, outcome = EngineOutcome("ok", exitCode = 2)) { s -> File(s.outputs, "report.csv").writeText("broken") }
        assertEquals(emptyList<Any?>(), outputs(failed))
        assertEquals("a,b,c", File(kept, "report.csv").readText())
        assertTrue(kept.walkTopDown().none { it.name.endsWith(".part") })
    }

    // 13
    @Test
    fun `scratch goes after every run, and recover wipes it and finishes or undoes an interrupted swap`() {
        makeApp()
        run { s -> File(s.workspace, "App.tsx").writeText("v2") }
        run(outcome = EngineOutcome("timeout"))
        val staged = broker.stage(runId(), conv, app)
        try {
            File(staged.workspace, "lib").deleteRecursively()
            Files.createSymbolicLink(File(staged.workspace, "lib").toPath(), tmp.root.toPath())
            broker.finish(staged, ok, false)
        } finally {
            broker.discard(staged)
        }
        assertEquals(0, scratch.list()?.size ?: 0)
        // The link was dropped, never followed.
        assertTrue(files.isDirectory && storeRoot.isDirectory && File(appRoot(), "app.json").isFile)

        // A kill between moving draft/ aside and moving the next one in: the old Draft comes back.
        File(scratch, "py-old-1/work").mkdirs()
        Files.move(File(appRoot(), "draft").toPath(), File(appRoot(), ".draft-old-5.tmp").toPath())
        File(appRoot(), ".draft-next-5.tmp/App.tsx").apply { parentFile.mkdirs() }.writeText("half")
        broker.recover()
        assertFalse(scratch.exists())
        assertEquals(mapOf("App.tsx" to "v2", "lib/a.ts" to "a"), tree(File(appRoot(), "draft")))
        assertEquals(listOf("app.json", "draft"), appRoot().list()!!.sorted())

        // A kill after the swap, before the old one went: the new Draft stays.
        File(appRoot(), ".draft-old-6.tmp/App.tsx").apply { parentFile.mkdirs() }.writeText("older")
        broker.recover()
        assertEquals(mapOf("App.tsx" to "v2", "lib/a.ts" to "a"), tree(File(appRoot(), "draft")))
        assertEquals(listOf("app.json", "draft"), appRoot().list()!!.sorted())
    }

    // 14
    @Test
    fun `deleteConversation removes that Conversation's workspace only`() {
        File(workspaces, "$conv/work/a.txt").apply { parentFile.mkdirs() }.writeText("a")
        File(workspaces, "mabc10-other1/outputs/b.txt").apply { parentFile.mkdirs() }.writeText("b")
        commitAttachment(conv, "keep.txt")
        broker.deleteConversation(conv)
        broker.deleteConversation(conv)
        assertFalse(File(workspaces, conv).exists())
        assertTrue(File(workspaces, "mabc10-other1/outputs/b.txt").isFile)
        assertEquals(1, attachments.committedRefs(conv).size)
    }

    @Test
    fun `without an app the working files are live, and a run's result has no draft`() {
        val reply = run(appId = null) { s -> File(s.workspace, "notes.txt").writeText("n") }
        assertNull(reply["draft"])
        assertEquals("n", File(workspaces, "$conv/work/notes.txt").readText())
        run(appId = null) { s -> assertEquals("n", File(s.workspace, "notes.txt").readText()) }
        // A failed run's partial writes stay there (only a Draft is rolled back).
        run(appId = null, outcome = EngineOutcome("error")) { s -> File(s.workspace, "half.txt").writeText("h") }
        assertTrue(File(workspaces, "$conv/work/half.txt").isFile)
    }

    @Test
    fun `no native path reaches a reply`() {
        makeApp()
        val reply = run {}
        val staged = broker.stage(runId(), conv, app)
        val leaky = broker.finish(staged, EngineOutcome("error", stderr = "File \"${staged.workspace.absolutePath}/x.py\", ${staged.tmp.absolutePath}"), false).reply
        broker.discard(staged)
        assertFalse(Json.stringify(leaky).contains(tmp.root.absolutePath))
        assertTrue((leaky["stderr"] as String).contains("/workspace/x.py"))
        assertFalse(Json.stringify(reply).contains(tmp.root.absolutePath))
    }

    // C3: artifacts

    @Suppress("UNCHECKED_CAST")
    private fun published(reply: Map<String, Any?>) = reply["outputs"] as List<Map<String, Any?>>

    @Test
    fun `a published output carries its snapshot - id, name, type and sha256 - and an unchanged one gets none`() {
        val first = run(appId = null) { s ->
            File(s.outputs, "report.csv").writeText("a,b\n1,2\n")
            File(s.outputs, "chart.png").writeBytes(PNG_HEAD)
        }
        val (chart, report) = published(first)
        assertEquals(mapOf("path" to "/outputs/report.csv", "sizeBytes" to 8L, "name" to "report.csv", "mimeType" to "text/csv"), report.filterKeys { it in setOf("path", "sizeBytes", "name", "mimeType") })
        assertEquals("image/png", chart["mimeType"])
        val id = report["artifactId"] as String
        assertTrue(ArtifactStore.isId(id))
        assertEquals(ExecutionWorkspace.sha256(File(workspaces, "$conv/outputs/report.csv")), report["sha256"])
        assertEquals(listOf("/outputs/chart.png", "/outputs/report.csv"), broker.artifacts.list(conv).map { it.path }.sorted())
        // Run again without changing them: nothing is published, so nothing is snapshotted.
        val again = run(appId = null) {}
        assertEquals(emptyList<Any?>(), published(again))
        assertEquals(2, broker.artifacts.list(conv).size)
    }

    @Test
    fun `a failed, cancelled or Draft-conflict run snapshots nothing`() {
        makeApp()
        run(appId = null, outcome = EngineOutcome("error", exitCode = 1)) { s -> File(s.outputs, "a.csv").writeText("a") }
        run(appId = null, cancelled = true) { s -> File(s.outputs, "b.csv").writeText("b") }
        val conflict = run { s ->
            File(s.outputs, "c.csv").writeText("c")
            File(s.workspace, "lib/a.ts").writeText("changed")
            store.write("apps/$app/draft/App.tsx", "someone else")
        }
        assertEquals("conflict", draftOf(conflict)["status"])
        assertEquals(emptyList<ArtifactRefData>(), broker.artifacts.list(conv))
    }

    @Test
    fun `two runs writing different report_csv give two snapshots, and the first keeps its bytes`() {
        val first = published(run(appId = null) { s -> File(s.outputs, "report.csv").writeText("v1") }).single()
        val second = published(run(appId = null) { s -> File(s.outputs, "report.csv").writeText("version 2") }).single()
        assertNotEquals(first["artifactId"], second["artifactId"])
        assertNotEquals(first["sha256"], second["sha256"])
        assertEquals("v1", broker.artifacts.fileOf(conv, first["artifactId"] as String)!!.readText())
        assertEquals("version 2", broker.artifacts.fileOf(conv, second["artifactId"] as String)!!.readText())
        // A deletion only unlinks the output: the snapshots stay.
        run(appId = null) { s -> File(s.outputs, "report.csv").delete() }
        assertFalse(File(workspaces, "$conv/outputs/report.csv").exists())
        assertEquals("version 2", broker.artifacts.fileOf(conv, second["artifactId"] as String)!!.readText())
    }

    @Test
    fun `superseded snapshots count against the 100 MB, so a run at the limit is denied`() {
        val MiB = 1024L * 1024
        sparse(File(workspaces, "$conv/work/big.bin"), 70 * MiB)
        run(appId = null) { s -> sparse(File(s.outputs, "out.bin"), 20 * MiB) }
        // The current output's snapshot shares its inode: not counted twice.
        assertEquals(10 * MiB, broker.stage(runId(), conv, null).writeQuotaBytes)
        run(appId = null) { s -> File(s.outputs, "out.bin").apply { delete() }; sparse(File(s.outputs, "out.bin"), 9 * MiB) }
        // 70 + 9 current + 20 superseded: 1 MiB left.
        assertEquals(1 * MiB, broker.stage(runId(), conv, null).writeQuotaBytes)
        run(appId = null) { s -> File(s.outputs, "out.bin").apply { delete() }; sparse(File(s.outputs, "out.bin"), 1 * MiB) }
        val denied = assertThrows(ExecutionDenied::class.java) { broker.stage(runId(), conv, null) }
        assertTrue(denied.message!!.contains("delete the Conversation"))
    }

    @Test
    fun `a snapshot that fails is reported, and the output is still published`() {
        val failing = ExecutionWorkspace(storeRoot, attachments, workspaces, scratch, ArtifactStore(workspaces, clock = { throw java.io.IOException("disk") }))
        val staged = failing.stage(runId(), conv, null)
        File(staged.outputs, "report.csv").writeText("a")
        val reply = failing.finish(staged, ok, false).reply
        failing.discard(staged)
        HostCallSchemas.assertValid("execution.runPython", "reply", Json.parse(Json.stringify(reply)))
        assertEquals(listOf(mapOf("path" to "/outputs/report.csv", "sizeBytes" to 1L)), published(reply))
        assertTrue((reply["message"] as String).contains("not snapshotted"))
        assertEquals("a", File(workspaces, "$conv/outputs/report.csv").readText())
    }

    // 20
    @Test
    fun `the Draft rules match the shared examples TS runs too`() {
        @Suppress("UNCHECKED_CAST")
        val rules = Json.parse(javaClass.classLoader!!.getResource("draft-rules.examples.json")!!.readText()) as Map<String, Any?>
        assertEquals(rules["entryFile"], DraftRules.ENTRY_FILE)
        assertEquals((rules["maxFiles"] as Number).toLong(), DraftRules.MAX_FILES.toLong())
        assertEquals((rules["maxSourceBytes"] as Number).toLong(), DraftRules.MAX_SOURCE_BYTES)
        @Suppress("UNCHECKED_CAST")
        val paths = rules["paths"] as Map<String, List<String>>
        for (p in paths.getValue("valid")) assertTrue(p, DraftRules.SOURCE_PATH.matches(p))
        for (p in paths.getValue("invalid")) assertFalse(p, DraftRules.SOURCE_PATH.matches(p))
    }
}
