package dev.morph0.shell

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.DigestInputStream
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap

/** A file the system picker handed over: what its provider says about it, and its bytes. */
interface PickedDocument {
    val displayName: String?
    val declaredSize: Long?
    val declaredMime: String?
    fun open(): InputStream
}

/** Reads metadata off a finished copy without loading its pixels or pages. Failures return null (no metadata). */
interface AttachmentProbe {
    fun imageSize(file: File): Pair<Int, Int>?
    fun pdfPageCount(file: File): Int?
}

/** An `attachmentMetadata`. */
data class AttachmentMetadata(val width: Int? = null, val height: Int? = null, val pageCount: Int? = null, val columns: List<String>? = null) {
    fun toMap(): Map<String, Any?> = buildMap {
        width?.let { put("width", it.toLong()) }
        height?.let { put("height", it.toLong()) }
        pageCount?.let { put("pageCount", it.toLong()) }
        columns?.let { put("columns", it) }
    }

    fun toJson(): JSONObject = JSONObject().apply {
        width?.let { put("width", it) }
        height?.let { put("height", it) }
        pageCount?.let { put("pageCount", it) }
        columns?.let { put("columns", JSONArray(it)) }
    }

    companion object {
        fun fromJson(json: JSONObject?): AttachmentMetadata? {
            if (json == null) return null
            val columns = json.optJSONArray("columns")?.let { a -> (0 until a.length()).map { a.getString(it) } }
            return AttachmentMetadata(
                json.optInt("width", 0).takeIf { it > 0 }, json.optInt("height", 0).takeIf { it > 0 },
                if (json.has("pageCount")) json.getInt("pageCount") else null, columns,
            ).takeIf { it != AttachmentMetadata() }
        }
    }
}

/** A `pendingAttachment`: a file in the composer, staged and owned by no Conversation yet. */
data class PendingFile(
    val id: String,
    val displayName: String,
    val mimeType: String,
    val sizeBytes: Long,
    val copiedBytes: Long,
    val state: String,
    val sha256: String? = null,
    val metadata: AttachmentMetadata? = null,
    val error: AttachmentError? = null,
) {
    fun toMap(): Map<String, Any?> = buildMap {
        put("id", id); put("displayName", displayName); put("mimeType", mimeType)
        put("sizeBytes", sizeBytes); put("copiedBytes", copiedBytes); put("state", state)
        sha256?.let { put("sha256", it) }
        metadata?.let { put("metadata", it.toMap()) }
        error?.let { put("error", it.toMap()) }
    }
}

/** An `attachmentRef`: a committed attachment. Its `workspacePath` is logical; native paths never leave Kotlin. */
data class AttachmentRefData(
    val id: String,
    val conversationId: String,
    val displayName: String,
    val mimeType: String,
    val sizeBytes: Long,
    val sha256: String,
    val workspacePath: String,
    val metadata: AttachmentMetadata?,
) {
    fun toMap(): Map<String, Any?> = buildMap {
        put("id", id); put("conversationId", conversationId); put("displayName", displayName); put("mimeType", mimeType)
        put("sizeBytes", sizeBytes); put("sha256", sha256); put("workspacePath", workspacePath)
        metadata?.let { put("metadata", it.toMap()) }
        put("state", "ready")
    }
}

/** `attachments.commit`'s reply. */
sealed class CommitOutcome {
    abstract fun toMap(): Map<String, Any?>
    data class Committed(val refs: List<AttachmentRefData>) : CommitOutcome() {
        override fun toMap() = mapOf("ok" to true, "refs" to refs.map { it.toMap() })
    }
    data class Refused(val code: String, val message: String) : CommitOutcome() {
        override fun toMap() = mapOf("ok" to false, "code" to code, "message" to message)
    }
}

/**
 * The composer's attachments on disk, outside the Host's `store/` (so neither `files.*` nor a Mini App reaches
 * them):
 *
 *   .staging/<attId>/original.part    a copy in progress (gone on cancel, failure, or the next start)
 *   .staging/<attId>/original         a finished copy, read-only
 *   .staging/<attId>/ref.json         its metadata: name, type, size, sha256
 *   <conversationId>/<attId>/original the committed, immutable bytes
 *   <conversationId>/<attId>/ref.json its AttachmentRef, with the logical `/inputs/<name>` path
 *
 * Native file names never come from the user. Every id passes its regex before it becomes a path. The
 * copy, commit and delete run on one thread (the caller's executor), so they never interleave.
 *
 * Known gap (accepted for now): blobs committed to a Conversation stay until it is deleted, even when edit-and-resend
 * or regenerate cut the message that referred to them, or the app died between commit and logging the
 * message. They count toward the Conversation's quota.
 */
class AttachmentStore(val root: File, private val probe: AttachmentProbe, private val clock: () -> Long = System::currentTimeMillis) {
    private val random = SecureRandom()
    private val staging = File(root, STAGING)
    /** Staged files this process knows: what `attachments.state` last said of each. */
    private val pending = ConcurrentHashMap<String, Entry>()

    private class Entry(@Volatile var file: PendingFile, val kind: AttachmentKind?)

    fun pending(id: String): PendingFile? = pending[id]?.file

    /**
     * A picked file into the composer: `importing` (the caller then runs [import]), or `failed` at once (too
     * many files, an unsupported type, a declared size over a limit). Counts and bytes are those already
     * in the composer.
     */
    fun begin(doc: PickedDocument, conversationId: String?, pendingBytes: Long, pendingCount: Int): PendingFile {
        conversationId?.let { requireConversation(it) }
        val id = AttachmentTypes.newAttachmentId(clock(), random)
        val name = displayNameOf(doc.displayName)
        val declared = doc.declaredSize?.takeIf { it >= 0 } ?: 0L
        val classified = AttachmentTypes.classify(name, doc.declaredMime)
        val used = conversationId?.let { usedBytes(it) } ?: 0L
        val error = when {
            pendingCount >= AttachmentTypes.MAX_PENDING -> AttachmentError.tooMany()
            classified.error != null -> classified.error
            declared > AttachmentTypes.MAX_BYTES -> AttachmentError.tooLarge()
            used + pendingBytes + declared > AttachmentTypes.MAX_CONVERSATION_BYTES -> AttachmentError.conversationQuota()
            else -> null
        }
        val file = PendingFile(
            id, name, classified.kind?.mime ?: OCTET, declared, 0, if (error == null) IMPORTING else FAILED, error = error,
        )
        pending[id] = Entry(file, classified.kind)
        return file
    }

    /** A failed file imported again (Retry): `importing`, or failed again at once when its type isn't taken. */
    fun restart(id: String, doc: PickedDocument): PendingFile {
        requireAttachment(id)
        val entry = pending[id] ?: throw IllegalArgumentException("unknown attachment")
        check(entry.file.state == FAILED) { "not a failed attachment" }
        val classified = AttachmentTypes.classify(entry.file.displayName, doc.declaredMime)
        val declared = doc.declaredSize?.takeIf { it >= 0 } ?: 0L
        val error = classified.error ?: if (declared > AttachmentTypes.MAX_BYTES) AttachmentError.tooLarge() else null
        val file = entry.file.copy(sizeBytes = declared, copiedBytes = 0, state = if (error == null) IMPORTING else FAILED, error = error)
        pending[id] = Entry(file, classified.kind)
        return file
    }

    /**
     * Copies an `importing` file into staging, in 64 KiB chunks through SHA-256, counting what it reads (so a
     * provider's understated size can't pass 25 MiB). Then checks its type against its bytes, makes it
     * read-only and reads its metadata. Any failure or a cancel leaves nothing staged.
     */
    fun import(id: String, doc: PickedDocument, cancelled: () -> Boolean, progress: (Long) -> Unit): PendingFile {
        requireAttachment(id)
        val entry = pending[id] ?: throw IllegalArgumentException("unknown attachment")
        check(entry.file.state == IMPORTING) { "not importing" }
        val dir = File(staging, id)
        dir.deleteRecursively()
        val failure: AttachmentError? = try {
            copy(entry, doc, dir, cancelled, progress)
        } catch (e: IOException) {
            AttachmentError.io()
        }
        if (failure != null) {
            dir.deleteRecursively()
            entry.file = entry.file.copy(state = FAILED, error = failure)
        }
        return entry.file
    }

    private fun copy(entry: Entry, doc: PickedDocument, dir: File, cancelled: () -> Boolean, progress: (Long) -> Unit): AttachmentError? {
        if (!dir.mkdirs()) throw IOException("staging")
        val part = File(dir, "original.part")
        val digest = MessageDigest.getInstance("SHA-256")
        val head = java.io.ByteArrayOutputStream()
        var total = 0L
        val input = try {
            doc.open()
        } catch (e: Exception) {
            return AttachmentError.unreadable()
        }
        DigestInputStream(input, digest).use { source ->
            FileOutputStream(part).use { out ->
                val buffer = ByteArray(CHUNK)
                while (true) {
                    if (cancelled() || Thread.currentThread().isInterrupted) return AttachmentError.cancelled()
                    val n = try {
                        source.read(buffer)
                    } catch (e: IOException) {
                        return AttachmentError.unreadable()
                    }
                    if (n < 0) break
                    total += n
                    if (total > AttachmentTypes.MAX_BYTES) return AttachmentError.tooLarge()
                    if (head.size() < AttachmentTypes.HEAD_BYTES) head.write(buffer, 0, minOf(n, AttachmentTypes.HEAD_BYTES - head.size()))
                    out.write(buffer, 0, n)
                    progress(total)
                }
                out.fd.sync()
            }
        }
        val bytes = head.toByteArray()
        val complete = total <= AttachmentTypes.HEAD_BYTES
        val kind = entry.kind ?: AttachmentTypes.sniff(bytes) ?: return AttachmentError.unsupported()
        AttachmentTypes.checkContent(kind, bytes, complete)?.let { return it }
        val original = File(dir, "original")
        Files.move(part.toPath(), original.toPath(), StandardCopyOption.ATOMIC_MOVE)
        original.setReadOnly()
        val metadata = metadataOf(kind, original, bytes)
        val sha = digest.digest().joinToString("") { "%02x".format(it) }
        val file = entry.file.copy(mimeType = kind.mime, sizeBytes = total, copiedBytes = total, state = READY, sha256 = sha, metadata = metadata, error = null)
        writeAtomically(File(dir, REF), JSONObject().apply {
            put("id", file.id); put("displayName", file.displayName); put("mimeType", file.mimeType)
            put("sizeBytes", file.sizeBytes); put("sha256", sha)
            metadata?.let { put("metadata", it.toJson()) }
        }.toString())
        entry.file = file
        return null
    }

    private fun metadataOf(kind: AttachmentKind, file: File, head: ByteArray): AttachmentMetadata? {
        val metadata = try {
            when (kind) {
                AttachmentKind.PNG, AttachmentKind.JPEG, AttachmentKind.WEBP ->
                    probe.imageSize(file)?.takeIf { it.first > 0 && it.second > 0 }?.let { AttachmentMetadata(width = it.first, height = it.second) }
                AttachmentKind.PDF -> probe.pdfPageCount(file)?.takeIf { it >= 0 }?.let { AttachmentMetadata(pageCount = it) }
                AttachmentKind.CSV -> AttachmentTypes.csvColumns(head)?.let { AttachmentMetadata(columns = it) }
                else -> null
            }
        } catch (e: Exception) {
            null
        }
        return metadata
    }

    /**
     * Moves staged, ready files into the Conversation, all or none: refused when one isn't ready (or is
     * unknown), or when the Conversation's attachments would pass 100 MiB.
     */
    fun commit(conversationId: String, ids: List<String>): CommitOutcome {
        requireConversation(conversationId)
        require(ids.isNotEmpty() && ids.size == ids.toSet().size) { "ids" }
        ids.forEach(::requireAttachment)
        val staged = mutableListOf<Pair<String, JSONObject>>()
        for (id in ids) {
            val dir = File(staging, id)
            val ref = File(dir, REF)
            if (!ref.isFile || !File(dir, "original").isFile) {
                return if (pending[id]?.file?.state == IMPORTING) CommitOutcome.Refused("not_ready", "A file is still importing.")
                else CommitOutcome.Refused("missing", "A file is no longer available.")
            }
            staged += id to JSONObject(ref.readText())
        }
        val adding = staged.sumOf { it.second.getLong("sizeBytes") }
        if (usedBytes(conversationId) + adding > AttachmentTypes.MAX_CONVERSATION_BYTES) {
            return CommitOutcome.Refused("conversation_quota", "This Conversation's attachments would pass 100 MB.")
        }
        val conversation = File(root, conversationId)
        conversation.mkdirs()
        val taken = committedRefs(conversationId).map { it.workspacePath.removePrefix(INPUTS) }.toMutableSet()
        val moved = mutableListOf<String>()
        try {
            val refs = staged.map { (id, json) ->
                val kind = AttachmentKind.entries.first { it.mime == json.getString("mimeType") }
                val name = AttachmentTypes.safeName(json.getString("displayName"), kind, taken)
                taken += name
                val target = File(conversation, id)
                Files.move(File(staging, id).toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE)
                moved += id
                AttachmentRefData(
                    id, conversationId, json.getString("displayName"), kind.mime, json.getLong("sizeBytes"), json.getString("sha256"),
                    INPUTS + name, AttachmentMetadata.fromJson(json.optJSONObject("metadata")),
                )
            }
            for (ref in refs) writeAtomically(File(File(conversation, ref.id), REF), refJson(ref).toString())
            ids.forEach { pending.remove(it) }
            return CommitOutcome.Committed(refs)
        } catch (e: Exception) {
            // Partway: what moved goes back to staging, so the composer can send again.
            for (id in moved) {
                try {
                    Files.move(File(conversation, id).toPath(), File(staging, id).toPath(), StandardCopyOption.ATOMIC_MOVE)
                } catch (_: Exception) {
                }
            }
            throw e
        }
    }

    /** Drops staged files; unknown ids are ignored. */
    fun discard(ids: List<String>) {
        ids.forEach(::requireAttachment)
        for (id in ids) {
            pending.remove(id)
            File(staging, id).deleteRecursively()
        }
    }

    fun deleteConversation(conversationId: String) {
        requireConversation(conversationId)
        File(root, conversationId).deleteRecursively()
    }

    /** Removes every Conversation directory not in [keep], and everything staged. Returns how many Conversations went. */
    fun prune(keep: List<String>): Int {
        keep.forEach(::requireConversation)
        val kept = keep.toSet()
        staging.deleteRecursively()
        pending.entries.removeIf { it.value.file.state != IMPORTING }
        var removed = 0
        for (dir in root.listFiles().orEmpty()) {
            if (!dir.isDirectory || dir.name == STAGING || dir.name in kept) continue
            if (dir.deleteRecursively()) removed++
        }
        return removed
    }

    /** At startup: nothing is staged any more, and a Conversation's half-written attachment goes. */
    fun recover() {
        staging.deleteRecursively()
        for (conversation in root.listFiles().orEmpty()) {
            if (!conversation.isDirectory) {
                conversation.delete()
                continue
            }
            for (attachment in conversation.listFiles().orEmpty()) {
                val whole = AttachmentTypes.ATTACHMENT_ID.matches(attachment.name) &&
                    File(attachment, "original").isFile && File(attachment, REF).isFile
                if (!whole) attachment.deleteRecursively()
                else attachment.listFiles().orEmpty().filter { it.name != "original" && it.name != REF }.forEach { it.deleteRecursively() }
            }
        }
    }

    /** The bytes of a Conversation's committed attachments. */
    fun usedBytes(conversationId: String): Long {
        requireConversation(conversationId)
        return File(root, conversationId).listFiles().orEmpty().sumOf { File(it, "original").takeIf { f -> f.isFile }?.length() ?: 0L }
    }

    /** A Conversation's committed attachments: the id → logical path map C2's `/inputs` reads. */
    fun committedRefs(conversationId: String): List<AttachmentRefData> {
        requireConversation(conversationId)
        return File(root, conversationId).listFiles().orEmpty().sortedBy { it.name }.mapNotNull { readRef(File(it, REF)) }
    }

    /** One committed attachment's reference, or null when the Conversation has no such (whole) attachment. */
    fun refOf(conversationId: String, attachmentId: String): AttachmentRefData? {
        requireConversation(conversationId)
        requireAttachment(attachmentId)
        val dir = File(File(root, conversationId), attachmentId)
        if (!File(dir, "original").isFile) return null
        return readRef(File(dir, REF))?.takeIf { it.id == attachmentId && it.conversationId == conversationId }
    }

    private fun readRef(ref: File): AttachmentRefData? {
        if (!ref.isFile) return null
        return try {
            val json = JSONObject(ref.readText())
            AttachmentRefData(
                json.getString("id"), json.getString("conversationId"), json.getString("displayName"), json.getString("mimeType"),
                json.getLong("sizeBytes"), json.getString("sha256"), json.getString("workspacePath"),
                AttachmentMetadata.fromJson(json.optJSONObject("metadata")),
            )
        } catch (e: Exception) {
            null
        }
    }

    /** The committed bytes of a Conversation's attachment (execute_python's `/inputs`). Read-only. */
    fun originalOf(conversationId: String, attachmentId: String): File {
        requireConversation(conversationId)
        requireAttachment(attachmentId)
        return File(File(File(root, conversationId), attachmentId), "original")
    }

    private fun refJson(ref: AttachmentRefData) = JSONObject().apply {
        put("id", ref.id); put("conversationId", ref.conversationId); put("displayName", ref.displayName)
        put("mimeType", ref.mimeType); put("sizeBytes", ref.sizeBytes); put("sha256", ref.sha256)
        put("workspacePath", ref.workspacePath)
        ref.metadata?.let { put("metadata", it.toJson()) }
        put("state", "ready")
    }

    private fun writeAtomically(file: File, content: String) {
        val tmp = File(file.parentFile, ".${file.name}.${System.nanoTime()}.tmp")
        try {
            FileOutputStream(tmp).use { out ->
                out.write(content.toByteArray())
                out.fd.sync()
            }
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        } finally {
            tmp.delete()
        }
    }

    companion object {
        const val STAGING = ".staging"
        const val REF = "ref.json"
        const val INPUTS = "/inputs/"
        const val IMPORTING = "importing"
        const val READY = "ready"
        const val FAILED = "failed"
        const val OCTET = "application/octet-stream"
        private const val CHUNK = 64 * 1024

        fun requireAttachment(id: String) =
            require(id.length <= AttachmentTypes.MAX_ID_LENGTH && AttachmentTypes.ATTACHMENT_ID.matches(id)) { "invalid attachment id" }

        fun requireConversation(id: String) =
            require(id.length <= AttachmentTypes.MAX_ID_LENGTH && AttachmentTypes.CONVERSATION_ID.matches(id)) { "invalid conversation id" }

        /** What the chip shows: the provider's name on one line, 1–255 characters. */
        fun displayNameOf(name: String?): String {
            var clean = name?.substringAfterLast('/')?.filter { !it.isISOControl() }?.trim().orEmpty()
            if (clean.length > 255) clean = clean.take(255).let { if (it.last().isHighSurrogate()) it.dropLast(1) else it }
            return clean.ifEmpty { "file" }
        }
    }
}
