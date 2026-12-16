package dev.morph0.shell

import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.BasicFileAttributes
import java.security.MessageDigest
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * The Draft rules of packages/contracts (src/apps.ts: `ENTRY_FILE`, `MAX_FILES`, `MAX_SOURCE_BYTES`,
 * `SOURCE_PATH`; `APP_ID`, `MAX_APP_ID_LENGTH`), mirrored to check a Draft execute_python wrote before it
 * is committed. packages/contracts/schemas/draft-rules.examples.json keeps both sides agreeing.
 */
object DraftRules {
    const val ENTRY_FILE = "App.tsx"
    const val MAX_FILES = 50
    const val MAX_SOURCE_BYTES = 500L * 1024
    val SOURCE_PATH = Regex("^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\\.tsx?$")
    val APP_ID = Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$")
    const val MAX_APP_ID_LENGTH = 40

    fun requireApp(id: String) = require(id.length <= MAX_APP_ID_LENGTH && APP_ID.matches(id)) { "invalid app id" }

    /** The first rule a Draft of [files] (relative path → file) breaks, for the Agent; null when it keeps them all. */
    fun problem(files: Map<String, File>): String? {
        files.keys.firstOrNull { !SOURCE_PATH.matches(it) }?.let { return "${quote(it)} is not a source path: a Draft holds only .ts/.tsx files by relative path." }
        if (files.size > MAX_FILES) return "A Mini App has at most $MAX_FILES files (this would have ${files.size})."
        if (ENTRY_FILE !in files) return "$ENTRY_FILE is the entry and can't be deleted."
        val bytes = files.values.sumOf { it.length() }
        if (bytes > MAX_SOURCE_BYTES) return "A Mini App has at most $MAX_SOURCE_BYTES bytes of source (this would have $bytes)."
        files.entries.firstOrNull { !isUtf8(it.value) }?.let { return "${quote(it.key)} is not UTF-8 text." }
        return null
    }

    private fun isUtf8(file: File): Boolean = try {
        Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(file.readBytes()))
        true
    } catch (e: CharacterCodingException) {
        false
    }
}

/** A path in a message for the Agent: cut, so the message stays short. */
internal fun quote(path: String) = if (path.length > 80) "${path.take(77)}…" else path

/** Refused before Python ran: the reason, for the Agent. */
class ExecutionDenied(message: String) : Exception(message)

/** What the engine answered (`PythonEngine.run`), or what stood in for it. */
data class EngineOutcome(
    val status: String,
    val exitCode: Int? = null,
    val stdout: String = "",
    val stderr: String = "",
    val truncated: Boolean = false,
    val durationMs: Long = 0,
)

/**
 * The workspace broker behind `execute_python` (Morph0_Harness_Expansion_Spec.md §3, §4; plan A2). Per run it
 * stages the mounts in [scratchRoot]`/<runId>/` and, once Python has run, commits or drops what it wrote. Pure
 * JVM. [stage] and [finish] run on the `files.*` thread (`io`), so they are atomic with respect to every
 * AppStore write.
 *
 *   /workspace  with `app`: a copy of `store/apps/<app>/draft` (Stable's files when there is no Draft). Committed
 *               back on success only, after the Draft rules and a Draft fingerprint check, by an atomic swap.
 *               Without `app`: `workspaces/<conv>/work`, mounted live. A failed run may leave partial files
 *               there (plan A2 open question: the simplest option; the spec asks only Draft rollback).
 *   /inputs     this Conversation's committed attachments under their logical names, hard-linked (read-only).
 *   /outputs    a copy of `workspaces/<conv>/outputs`, published back (new, changed, deleted) on success only.
 *   /tmp        empty.
 *
 * The **Draft fingerprint** (not "revision": GLOSSARY.md keeps that word away from the Draft) is a sha256 of
 * which copy the base is (draft or stable) and every file's path, size and bytes. Any AppStore write, Keep or
 * Discard while Python runs changes it, and the run then commits nothing (`conflict`).
 *
 * Every walk is NOFOLLOW: a link or special file in a staged Draft makes it `invalid`, in `/outputs` it is not
 * published, in a Draft base it denies the run. No path from a request reaches the disk before its regex.
 */
open class ExecutionWorkspace(
    private val storeRoot: File,
    attachments: AttachmentStore,
    private val workspacesRoot: File,
    private val scratchRoot: File,
    /** Snapshots of what [finish] publishes (plan C3): `workspaces/<conv>/artifacts`, counted in the quota. */
    val artifacts: ArtifactStore = ArtifactStore(workspacesRoot),
    /** HostFileStore's: the first commit's Draft data copy, like startDraft's, never catches a Mini App's storage call half done (#60). */
    private val appDataLock: ReentrantLock = ReentrantLock(),
) {
    /** Where the scope's roots are: shared with `run_command`, which reads them in place. */
    val scope = WorkspaceScope(storeRoot, attachments, workspacesRoot)

    /** A run's mounts and what its finish compares against. */
    class Staged(
        val runId: String,
        val conversationId: String,
        val app: String?,
        val dir: File,
        val workspace: File,
        val inputs: File,
        val outputs: File,
        val tmp: File,
        val writeQuotaBytes: Long,
        /** `draft` or `stable`: which copy `/workspace` was made from (with `app`). */
        val baseKind: String?,
        val baseFingerprint: String?,
        /** Relative path → sha256 of the base's files (with `app`). */
        val baseFiles: Map<String, String>,
        /** Relative path → sha256 of the Conversation's outputs when staged. */
        val outputsBefore: Map<String, String>,
    )

    /** The result of a finished run: the `executionResult` of the host.call schemas. */
    data class Finished(val reply: Map<String, Any?>)

    /** Stages a run's mounts. Throws [ExecutionDenied] (unknown app, a link in its Draft, quota spent). */
    open fun stage(runId: String, conversationId: String, app: String?): Staged {
        require(RUN_ID.matches(runId) && runId.length <= 40) { "invalid run id" }
        AttachmentStore.requireConversation(conversationId)
        app?.let(DraftRules::requireApp)
        val work = scope.work(conversationId)
        val keptOutputs = scope.outputs(conversationId)
        val before = when (val scan = scan(keptOutputs)) {
            is Scan.Files -> scan.files
            // Never published, so never there; skip whatever it is rather than follow it.
            is Scan.NonRegular -> emptyMap()
        }
        val beforeShas = before.mapValues { sha256(it.value) }
        // Snapshots of outputs since replaced count too: their bytes are no longer the current outputs'.
        val remaining = QUOTA_BYTES - scope.attachmentBytes(conversationId) - usage(work) - before.values.sumOf { it.length() } -
            artifacts.extraBytes(conversationId, beforeShas.values)
        if (remaining <= 0) throw ExecutionDenied("This Conversation's files use its 100 MB. Delete some files in /workspace or /outputs first, or delete the Conversation.")
        val dir = File(scratchRoot, runId)
        deleteTree(dir)
        try {
            val workspace = if (app == null) work else File(dir, WORK)
            val inputs = File(dir, "inputs")
            val outputs = File(dir, OUTPUTS)
            val tmp = File(dir, "tmp")
            for (d in listOf(workspace, inputs, outputs, tmp)) if (!d.isDirectory && !d.mkdirs()) throw IOException("cannot create a mount")

            var baseKind: String? = null
            var fingerprint: String? = null
            var baseFiles: Map<String, String> = emptyMap()
            if (app != null) {
                val base = scope.base(app) ?: throw ExecutionDenied("No Mini App with id $app.")
                val files = when (val scan = scan(base.second)) {
                    is Scan.NonRegular -> throw ExecutionDenied("The Draft of $app holds a link or special file (${quote(scan.path)}); Python can't use it.")
                    is Scan.Files -> scan.files
                }
                baseKind = base.first
                baseFiles = files.mapValues { sha256(it.value) }
                fingerprint = fingerprint(base.first, files, baseFiles)
                for ((path, file) in files) copyFile(file, File(workspace, path))
            }

            for ((name, original) in scope.inputs(conversationId)) {
                if (!original.isFile) continue
                val link = File(inputs, name)
                try {
                    Files.createLink(link.toPath(), original.toPath())
                } catch (e: Exception) {
                    copyFile(original, link)
                }
            }

            for ((path, file) in before) copyFile(file, File(outputs, path))

            return Staged(
                runId, conversationId, app, dir, workspace, inputs, outputs, tmp, minOf(MAX_OUTPUT_BYTES, remaining),
                baseKind, fingerprint, baseFiles, beforeShas,
            )
        } catch (e: Exception) {
            deleteTree(dir)
            throw e
        }
    }

    /**
     * After the engine: with `app`, checks the staged Draft and commits it if the run succeeded ([outcome] `ok`,
     * exit 0, not [cancelled]); then publishes `/outputs` unless the run failed or its Draft couldn't commit.
     */
    open fun finish(staged: Staged, outcome: EngineOutcome, cancelled: Boolean): Finished {
        val status = if (cancelled) "cancelled" else outcome.status
        val success = status == "ok" && outcome.exitCode == 0
        val draft = staged.app?.let { if (success) commit(staged, it) else draftResult(it, "skipped") }
        val publish = success && (draft == null || draft["status"] == "committed" || draft["status"] == "unchanged")
        val (published, rejected, unsnapshotted) = if (publish) publishOutputs(staged) else Published(emptyList(), emptyList(), emptyList())
        val message = listOfNotNull(
            rejected.takeIf { it.isNotEmpty() }?.let { "Not published: ${it.joinToString(", ")}." },
            unsnapshotted.takeIf { it.isNotEmpty() }?.let { "Published but not snapshotted (no card for the user): ${it.joinToString(", ")}." },
        ).joinToString(" ").ifEmpty { null }
        return Finished(result(status, outcome.copy(status = status), staged, draft, published, message))
    }

    /** A result for a run that never reached [finish] (denied, unsupported, failed to stage). */
    fun refused(status: String, app: String?, message: String, stderr: String = ""): Map<String, Any?> = buildMap {
        put("status", status)
        put("stdout", "")
        put("stderr", stderr)
        put("truncated", false)
        put("durationMs", 0L)
        app?.let { put("draft", draftResult(it, "skipped")) }
        put("outputs", emptyList<Any?>())
        put("message", message.take(MAX_MESSAGE))
    }

    /** Drops a run's scratch directory. */
    fun discard(staged: Staged) {
        deleteTree(staged.dir)
    }

    /** At startup: no run is in flight, so scratch goes, an interrupted Draft swap is undone or finished, and half-made snapshots go. */
    fun recover() {
        deleteTree(scratchRoot)
        artifacts.recover()
        for (app in File(storeRoot, APPS).listFiles().orEmpty()) {
            val temps = app.listFiles().orEmpty().filter { it.name.startsWith(".draft-") && it.name.endsWith(".tmp") }
            if (temps.isEmpty()) continue
            val draft = File(app, "draft")
            val old = temps.filter { it.name.startsWith(".draft-old-") }.maxByOrNull { it.name }
            if (!draft.exists() && old != null) Files.move(old.toPath(), draft.toPath(), StandardCopyOption.ATOMIC_MOVE)
            temps.forEach(::deleteTree)
        }
    }

    /** Removes a Conversation's working files, outputs and artifacts. */
    fun deleteConversation(conversationId: String) {
        AttachmentStore.requireConversation(conversationId)
        deleteTree(scope.conversation(conversationId))
    }

    /** Removes the files of every Conversation not in [keep] (one whose own delete didn't finish). Returns how many went. */
    fun prune(keep: List<String>): Int {
        keep.forEach(AttachmentStore::requireConversation)
        val kept = keep.toSet()
        var removed = 0
        for (dir in workspacesRoot.listFiles().orEmpty()) {
            if (dir.name in kept || dir.name.length > AttachmentTypes.MAX_ID_LENGTH || !AttachmentTypes.CONVERSATION_ID.matches(dir.name)) continue
            deleteTree(dir)
            removed++
        }
        return removed
    }

    /** The JSON request `PythonEngine.run` takes. */
    fun engineRequest(staged: Staged, code: String, args: List<String>, timeoutMs: Long?, pythonHome: File): String =
        org.json.JSONObject().apply {
            put("runId", staged.runId)
            put("code", code)
            put("args", org.json.JSONArray(args))
            timeoutMs?.let { put("timeoutMs", it) }
            put("writeQuotaBytes", staged.writeQuotaBytes)
            put("mounts", org.json.JSONObject().apply {
                put("workspace", staged.workspace.absolutePath)
                put("inputs", staged.inputs.absolutePath)
                put("outputs", staged.outputs.absolutePath)
                put("tmp", staged.tmp.absolutePath)
                put("python", pythonHome.absolutePath)
            })
        }.toString()

    // --- The Draft ---

    private fun commit(staged: Staged, app: String): Map<String, Any?> {
        val files = when (val scan = scan(staged.workspace)) {
            is Scan.NonRegular -> return draftResult(app, "invalid", message = "${quote(scan.path)} is a link or special file: a Draft holds only regular files.")
            is Scan.Files -> scan.files
        }
        DraftRules.problem(files)?.let { return draftResult(app, "invalid", message = it) }
        val hashes = files.mapValues { sha256(it.value) }
        val changes = (hashes.keys + staged.baseFiles.keys).sorted().mapNotNull { path ->
            val was = staged.baseFiles[path]
            val now = hashes[path]
            when {
                was == null -> mapOf("path" to path, "change" to "added")
                now == null -> mapOf("path" to path, "change" to "deleted")
                was != now -> mapOf("path" to path, "change" to "modified")
                else -> null
            }
        }
        if (changes.isEmpty()) return draftResult(app, "unchanged")
        // The check and the swap run on the files.* thread: no AppStore write can come between them.
        val current = scope.base(app)
        val currentFingerprint = current?.let { (kind, dir) ->
            when (val scan = scan(dir)) {
                is Scan.NonRegular -> null
                is Scan.Files -> fingerprint(kind, scan.files, scan.files.mapValues { sha256(it.value) })
            }
        }
        if (currentFingerprint == null || currentFingerprint != staged.baseFingerprint) {
            return draftResult(app, "conflict", message = "The Draft changed while Python ran; nothing was committed.")
        }
        swap(scope.appDir(app), files, hadDraft = current!!.first == "draft")
        return draftResult(app, "committed", changes.take(MAX_CHANGES))
    }

    /**
     * Replaces `draft/` with [files] at once: written to `.draft-next-<n>.tmp/` beside it, then two renames
     * ([recover] finishes or undoes a swap a kill interrupted). The first Draft starts as AppStore's startDraft
     * starts one: Draft data a copy of the real data.
     */
    private fun swap(root: File, files: Map<String, File>, hadDraft: Boolean) = appDataLock.withLock {
        val n = System.nanoTime()
        val next = File(root, ".draft-next-$n.tmp")
        try {
            for ((path, file) in files) copyFile(file, File(next, path))
            if (!hadDraft) {
                val data = File(root, "data")
                val draftData = File(root, "draft-data")
                deleteTree(draftData)
                if (data.exists() && !data.copyRecursively(draftData, overwrite = true)) throw IOException("cannot copy the data")
            }
            val draft = File(root, "draft")
            if (draft.exists()) {
                val old = File(root, ".draft-old-$n.tmp")
                Files.move(draft.toPath(), old.toPath(), StandardCopyOption.ATOMIC_MOVE)
                Files.move(next.toPath(), draft.toPath(), StandardCopyOption.ATOMIC_MOVE)
                deleteTree(old)
            } else {
                Files.move(next.toPath(), draft.toPath(), StandardCopyOption.ATOMIC_MOVE)
            }
        } finally {
            deleteTree(next)
        }
    }

    private fun draftResult(app: String, status: String, changes: List<Map<String, Any?>> = emptyList(), message: String? = null): Map<String, Any?> = buildMap {
        put("app", app)
        put("status", status)
        put("changes", changes)
        message?.let { put("message", it.take(MAX_MESSAGE)) }
    }

    // --- /outputs ---

    /** What [publishOutputs] did: the published outputs, the files it refused, and those it published without a snapshot. */
    private data class Published(val outputs: List<Map<String, Any?>>, val rejected: List<String>, val unsnapshotted: List<String>)

    /**
     * Publishes the staged outputs: new and changed files (each written whole, then renamed), deletions mirrored.
     * Each published file is then snapshotted as an artifact; a snapshot that fails never fails the run.
     */
    private fun publishOutputs(staged: Staged): Published {
        val kept = scope.outputs(staged.conversationId)
        val rejected = mutableListOf<String>()
        val files = sortedMapOf<String, File>()
        walk(staged.outputs, "", onFile = { path, file -> files[path] = file }, onOther = { path -> rejected += "${quote(path)} (a link or special file)" })
        // Deletions first, so a file may replace a directory of earlier outputs (or the other way round).
        for (path in staged.outputsBefore.keys) if (path !in files) File(kept, path).delete()
        val published = mutableListOf<Map<String, Any?>>()
        val unsnapshotted = mutableListOf<String>()
        for ((path, file) in files) {
            val size = file.length()
            when {
                !path.split('/').all { SEGMENT.matches(it) } || path.length > 500 -> rejected += "${quote(path)} (an unsupported name)"
                size > MAX_OUTPUT_BYTES -> rejected += "${quote(path)} (over 25 MB)"
                published.size >= MAX_PUBLISHED -> rejected += "${quote(path)} (more than $MAX_PUBLISHED files)"
                else -> {
                    val sha = sha256(file)
                    if (staged.outputsBefore[path] == sha) continue
                    val target = File(kept, path)
                    val part = File(target.parentFile, ".${target.name}.${System.nanoTime()}.part")
                    try {
                        // Every file under it was an earlier output this run deleted: an empty tree.
                        if (target.isDirectory) deleteTree(target)
                        copyFile(file, part)
                        Files.move(part.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
                    } finally {
                        part.delete()
                    }
                    val logical = "/outputs/$path"
                    val snapshot = try {
                        artifacts.record(staged.conversationId, staged.runId, logical, target, sha)
                    } catch (e: Exception) {
                        unsnapshotted += quote(path)
                        null
                    }
                    published += buildMap {
                        put("path", logical)
                        put("sizeBytes", size)
                        snapshot?.let {
                            put("artifactId", it.id); put("name", it.name); put("mimeType", it.mimeType); put("sha256", it.sha256)
                        }
                    }
                }
            }
        }
        return Published(published, rejected, unsnapshotted)
    }

    // --- Results ---

    private fun result(status: String, outcome: EngineOutcome, staged: Staged, draft: Map<String, Any?>?, outputs: List<Map<String, Any?>>, message: String?): Map<String, Any?> = buildMap {
        put("status", status)
        outcome.exitCode?.let { put("exitCode", it.toLong()) }
        put("stdout", logical(outcome.stdout, staged))
        put("stderr", logical(outcome.stderr, staged))
        put("truncated", outcome.truncated)
        put("durationMs", outcome.durationMs.coerceAtLeast(0))
        draft?.let { put("draft", it) }
        put("outputs", outputs)
        message?.let { put("message", it.take(MAX_MESSAGE)) }
    }

    /** No native path reaches JS: a mount's host path in the output becomes its logical name. */
    private fun logical(text: String, staged: Staged): String {
        var out = text
        for ((dir, name) in listOf(staged.workspace to "/workspace", staged.inputs to "/inputs", staged.outputs to "/outputs", staged.tmp to "/tmp", staged.dir to "/tmp")) {
            out = out.replace(dir.absolutePath, name)
        }
        return if (out.length > MAX_STREAM) out.take(MAX_STREAM) else out
    }

    // --- Files ---

    private sealed class Scan {
        class Files(val files: Map<String, File>) : Scan()
        class NonRegular(val path: String) : Scan()
    }

    /** Every regular file under [dir] by sorted relative path, or the first link or special file. Missing: empty. */
    private fun scan(dir: File): Scan {
        val files = sortedMapOf<String, File>()
        var other: String? = null
        walk(dir, "", onFile = { path, file -> files[path] = file }, onOther = { path -> if (other == null) other = path })
        return other?.let { Scan.NonRegular(it) } ?: Scan.Files(files)
    }

    private fun walk(dir: File, prefix: String, onFile: (String, File) -> Unit, onOther: (String) -> Unit) =
        WorkspaceScope.walk(dir, prefix, onFile, onOther)

    /** Bytes of the regular files under [dir], links not followed. */
    private fun usage(dir: File): Long {
        var total = 0L
        walk(dir, "", onFile = { _, file -> total += file.length() }, onOther = {})
        return total
    }

    private fun fingerprint(kind: String, files: Map<String, File>, hashes: Map<String, String>): String {
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update("$kind\n".toByteArray())
        for ((path, file) in files) {
            digest.update(path.toByteArray())
            digest.update(0)
            digest.update(file.length().toString().toByteArray())
            digest.update(0)
            digest.update(hashes.getValue(path).toByteArray())
            digest.update('\n'.code.toByte())
        }
        return hex(digest.digest())
    }

    companion object {
        const val APPS = WorkspaceScope.APPS
        const val WORK = WorkspaceScope.WORK
        const val OUTPUTS = WorkspaceScope.OUTPUTS
        /** A Conversation's attachments, working files and outputs together (spec §3.3). */
        const val QUOTA_BYTES = 100L * 1024 * 1024
        /** One output file, and one run's writes (spec §3.3). */
        const val MAX_OUTPUT_BYTES = 25L * 1024 * 1024
        const val MAX_PUBLISHED = 200
        const val MAX_CHANGES = 100
        const val MAX_MESSAGE = 300
        const val MAX_STREAM = 16384
        val RUN_ID = Regex("^py-[a-z0-9]+-[a-z0-9]+$")
        private val SEGMENT = WorkspaceScope.SEGMENT

        fun sha256(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            FileInputStream(file).use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    digest.update(buffer, 0, n)
                }
            }
            return hex(digest.digest())
        }

        /**
         * Deletes a file or tree without following links (File.deleteRecursively follows a link to a directory
         * and would empty its target): a link goes, never what it points at.
         */
        fun deleteTree(file: File) {
            val path = file.toPath()
            if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) return
            if (Files.readAttributes(path, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS).isDirectory) {
                file.listFiles().orEmpty().forEach(::deleteTree)
            }
            Files.deleteIfExists(path)
        }

        private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

        private fun copyFile(from: File, to: File) {
            to.parentFile?.mkdirs()
            FileInputStream(from).use { input -> FileOutputStream(to).use { input.copyTo(it, 64 * 1024) } }
        }
    }
}
