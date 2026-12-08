package dev.morph0.shell

import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.SecureRandom
import java.util.Random

/** An artifact's metadata (`<id>.json`): the `artifactRef` of the host.call schemas. */
data class ArtifactRefData(
    val id: String,
    val conversationId: String,
    val name: String,
    val path: String,
    val mimeType: String,
    val sizeBytes: Long,
    val sha256: String,
    val runId: String,
    val createdAt: Long,
) {
    fun toMap(): Map<String, Any?> = mapOf(
        "id" to id, "conversationId" to conversationId, "name" to name, "path" to path, "mimeType" to mimeType,
        "sizeBytes" to sizeBytes, "sha256" to sha256, "runId" to runId, "createdAt" to createdAt,
    )

    fun toJson(): JSONObject = JSONObject(toMap())
}

/**
 * Immutable snapshots of published outputs (spec §6.4; plan C3 §1.1), in `workspaces/<conv>/artifacts/`: beside
 * `work/` and `outputs/`, never mounted for Python or scoped for run_command. `<id>` holds the bytes: a hard link to
 * the published file's inode, which a later publish replaces by rename (a new inode) and a deletion only unlinks,
 * so the snapshot never changes; a copy where linking fails. `<id>.json` holds its metadata, written after the bytes,
 * so a blob without one is an orphan [recover] removes. Ids are checked before any path is built. Pure JVM.
 */
class ArtifactStore(
    private val workspacesRoot: File,
    private val access: FileAccess = JvmFileAccess,
    private val clock: () -> Long = System::currentTimeMillis,
    private val random: Random = SecureRandom(),
    /** Makes [link] a hard link to [existing]; throws when it can't (the store then copies). */
    private val link: (link: File, existing: File) -> Unit = { l, e -> Files.createLink(l.toPath(), e.toPath()) },
) {
    fun dir(conversationId: String): File {
        AttachmentStore.requireConversation(conversationId)
        return File(File(workspacesRoot, conversationId), ARTIFACTS)
    }

    /**
     * Snapshots [published] (just published at the logical [path], with [sha256]) for [runId]. Throws when it
     * can't: the output stays published without a snapshot.
     */
    fun record(conversationId: String, runId: String, path: String, published: File, sha256: String): ArtifactRefData {
        val dir = dir(conversationId)
        if (!dir.isDirectory && !dir.mkdirs()) throw java.io.IOException("cannot create the artifacts directory")
        var id: String
        do id = newId() while (File(dir, id).exists() || File(dir, "$id$META").exists())
        val blob = File(dir, id)
        try {
            link(blob, published)
        } catch (e: Exception) {
            val part = File(dir, ".$id.${System.nanoTime()}$PART")
            try {
                FileInputStream(published).use { input -> FileOutputStream(part).use { input.copyTo(it, 64 * 1024) } }
                Files.move(part.toPath(), blob.toPath(), StandardCopyOption.ATOMIC_MOVE)
            } finally {
                part.delete()
            }
        }
        try {
            val size = blob.length()
            val head = headOf(blob)
            val name = path.substringAfterLast('/')
            val ref = ArtifactRefData(id, conversationId, name, path, ArtifactTypes.classify(name, head, head.size.toLong() == size), size, sha256, runId, clock())
            writeAtomically(File(dir, "$id$META"), ref.toJson().toString())
            return ref
        } catch (e: Exception) {
            blob.delete()
            throw e
        }
    }

    /** A Conversation's whole artifacts, in id (time) order. */
    fun list(conversationId: String): List<ArtifactRefData> {
        val dir = dir(conversationId)
        return dir.listFiles().orEmpty().map { it.name }.filter { it.endsWith(META) && !it.startsWith(".") }.sorted()
            .mapNotNull { name -> name.removeSuffix(META).takeIf(::isId)?.let { refOf(conversationId, it) } }
    }

    /** One artifact's metadata, or null when the Conversation has no such whole artifact. */
    fun refOf(conversationId: String, artifactId: String): ArtifactRefData? {
        requireArtifact(artifactId)
        val dir = dir(conversationId)
        if (fileOf(conversationId, artifactId) == null) return null
        return readMeta(File(dir, "$artifactId$META"))?.takeIf { it.id == artifactId && it.conversationId == conversationId }
    }

    /** The snapshot's bytes: a regular file, never followed through a link. Null when it isn't there. */
    fun fileOf(conversationId: String, artifactId: String): File? {
        requireArtifact(artifactId)
        val file = File(dir(conversationId), artifactId)
        return try {
            file.takeIf { access.lstat(it)?.kind == FileId.Kind.FILE }
        } catch (e: java.io.IOException) {
            null
        }
    }

    /**
     * Whether [ref]'s bytes are still the file at its `/outputs` path: the same inode (the snapshot is its link),
     * else the same size and sha256. Links and special files there are never followed.
     */
    fun isCurrent(ref: ArtifactRefData): Boolean {
        val output = File(File(File(workspacesRoot, ref.conversationId), WorkspaceScope.OUTPUTS), ref.path.removePrefix("/outputs/"))
        if (!ref.path.startsWith("/outputs/") || ref.path.removePrefix("/outputs/").split('/').any { !WorkspaceScope.SEGMENT.matches(it) }) return false
        return try {
            val there = access.lstat(output) ?: return false
            if (there.kind != FileId.Kind.FILE) return false
            val blob = access.lstat(File(dir(ref.conversationId), ref.id)) ?: return false
            if (there.dev == blob.dev && there.ino == blob.ino && there.ino != 0L) return true
            there.size == ref.sizeBytes && ExecutionWorkspace.sha256(output) == ref.sha256
        } catch (e: java.io.IOException) {
            false
        }
    }

    /**
     * The bytes snapshots take beyond the Conversation's current outputs: those whose hash isn't among
     * [currentShas] (a current output's snapshot shares its inode, or its bytes).
     */
    fun extraBytes(conversationId: String, currentShas: Collection<String>): Long {
        val current = currentShas.toSet()
        return list(conversationId).filter { it.sha256 !in current }.sumOf { it.sizeBytes }
    }

    /** Removes the Conversation's artifacts not in [keep] (a cut or regenerated reply's). Returns how many went. */
    fun pruneUnreferenced(conversationId: String, keep: Collection<String>): Int {
        keep.forEach(::requireArtifact)
        val kept = keep.toSet()
        var removed = 0
        for (ref in list(conversationId)) {
            if (ref.id in kept) continue
            remove(conversationId, ref.id)
            removed++
        }
        return removed
    }

    /** At startup: half-written files, blobs without metadata and metadata without a blob go. */
    fun recover() {
        for (conversation in workspacesRoot.listFiles().orEmpty()) {
            val dir = File(conversation, ARTIFACTS)
            if (!dir.isDirectory) continue
            val names = dir.listFiles().orEmpty().map { it.name }.toSet()
            for (name in names) {
                val whole = when {
                    isId(name) -> "$name$META" in names
                    name.endsWith(META) && isId(name.removeSuffix(META)) -> name.removeSuffix(META) in names
                    else -> false
                }
                if (!whole) ExecutionWorkspace.deleteTree(File(dir, name))
            }
        }
    }

    private fun remove(conversationId: String, artifactId: String) {
        val dir = dir(conversationId)
        // The metadata first: a blob without it is an orphan, never a listed artifact without bytes.
        File(dir, "$artifactId$META").delete()
        ExecutionWorkspace.deleteTree(File(dir, artifactId))
    }

    private fun readMeta(file: File): ArtifactRefData? {
        if (!file.isFile) return null
        return try {
            val json = JSONObject(file.readText())
            ArtifactRefData(
                json.getString("id"), json.getString("conversationId"), json.getString("name"), json.getString("path"), json.getString("mimeType"),
                json.getLong("sizeBytes"), json.getString("sha256"), json.getString("runId"), json.getLong("createdAt"),
            )
        } catch (e: Exception) {
            null
        }
    }

    private fun writeAtomically(file: File, content: String) {
        val tmp = File(file.parentFile, ".${file.name}.${System.nanoTime()}$PART")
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

    /** `art-<base36 ms>-<6 base36>`. */
    private fun newId(): String {
        val alphabet = "0123456789abcdefghijklmnopqrstuvwxyz"
        val suffix = (1..6).map { alphabet[random.nextInt(alphabet.length)] }.joinToString("")
        return "art-${clock().toString(36)}-$suffix"
    }

    companion object {
        /** A file's first bytes (up to [AttachmentTypes.HEAD_BYTES]): what its type is checked against. */
        fun headOf(file: File): ByteArray = FileInputStream(file).use { input ->
            val buffer = ByteArray(AttachmentTypes.HEAD_BYTES)
            var n = 0
            while (n < buffer.size) {
                val read = input.read(buffer, n, buffer.size - n)
                if (read < 0) break
                n += read
            }
            buffer.copyOf(n)
        }

        const val ARTIFACTS = "artifacts"
        const val META = ".json"
        const val PART = ".part"
        val ARTIFACT_ID = Regex("^art-[a-z0-9]+-[a-z0-9]+$")

        fun isId(id: String) = id.length <= AttachmentTypes.MAX_ID_LENGTH && ARTIFACT_ID.matches(id)

        fun requireArtifact(id: String) = require(isId(id)) { "invalid artifact id" }
    }
}

/**
 * The share URIs of [ArtifactProvider]: `content://<authority>/<conversationId>/<artifactId>/<name>`. The name is
 * only for the receiver's display: what is read comes from the two ids, each checked. Pure.
 */
object ArtifactUris {
    fun of(authority: String, ref: ArtifactRefData): String = "content://$authority/${ref.conversationId}/${ref.id}/${ref.name}"

    /** The ids an encoded URI path names, or null when it isn't exactly `/<conv>/<art>/<name>` with valid ids. */
    fun parse(encodedPath: String?): Pair<String, String>? {
        if (encodedPath == null || !encodedPath.startsWith("/") || '%' in encodedPath || '\\' in encodedPath) return null
        val segments = encodedPath.substring(1).split('/')
        if (segments.size != 3 || segments.any { it.isEmpty() || it == "." || it == ".." }) return null
        val (conversation, artifact) = segments
        if (conversation.length > AttachmentTypes.MAX_ID_LENGTH || !AttachmentTypes.CONVERSATION_ID.matches(conversation)) return null
        if (!ArtifactStore.isId(artifact)) return null
        return conversation to artifact
    }
}
