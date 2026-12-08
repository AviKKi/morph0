package dev.morph0.shell

import java.io.FileInputStream
import java.io.OutputStream
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean

/** Where Save… writes: the document the user created. [delete] removes it again after a failed copy (best effort). */
interface OutputSink {
    fun open(): OutputStream
    fun delete()
}

/** The system's document creation (ACTION_CREATE_DOCUMENT): the Activity's in the app, a fake in tests. `done(null)`: cancelled. */
fun interface DocumentCreator {
    fun create(name: String, mimeType: String, done: (OutputSink?) -> Unit)
}

/** What Share hands the system: a read-only content URI, the type it is shared as, and a display name. */
data class ShareRequest(val uri: String, val mimeType: String, val name: String)

/** The system's share chooser: the Activity's in the app, a fake in tests. `done(false)`: nothing could take it. */
fun interface ArtifactSharer {
    fun share(request: ShareRequest, done: (Boolean) -> Unit)
}

/**
 * The `artifacts.*` host.calls (plan C3 §3.5). `list`, `preview` and `inspect` run on [render] (one thread: PdfRenderer
 * isn't thread-safe), never on the UI thread. `export` checks the artifact on [copy], opens the creator, and copies
 * there once the user chose where; one export at a time. `share` checks it on [copy] and hands the chooser a URI of
 * [authority] (ArtifactProvider). `pruneUnreferenced` and `prune` run on [io], in order with the runs' publishes.
 * Nothing here opens or launches a file. Logs carry ids, kinds, sizes and times only, never names or URIs.
 */
fun registerArtifactCalls(
    router: HostCallRouter,
    store: ArtifactStore,
    workspace: ExecutionWorkspace,
    inspector: FileInspector,
    creator: DocumentCreator,
    sharer: ArtifactSharer,
    authority: String,
    render: Executor,
    copy: Executor,
    io: Executor,
    log: (String) -> Unit = {},
) {
    val exporting = AtomicBoolean(false)

    fun parse(name: String, data: Any?, keys: Set<String> = setOf("conversationId", "id")): Triple<String, String, Map<*, *>> {
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("$name takes an object")
        require(request.keys.all { it in keys }) { "unexpected property" }
        val conversationId = request["conversationId"] as? String ?: throw IllegalArgumentException("conversationId")
        val id = request["id"] as? String ?: throw IllegalArgumentException("id")
        AttachmentStore.requireConversation(conversationId)
        ArtifactStore.requireArtifact(id)
        return Triple(conversationId, id, request)
    }

    router.registerOffThread("artifacts.list", render) { data ->
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("artifacts.list takes an object")
        val conversationId = request["conversationId"] as? String ?: throw IllegalArgumentException("conversationId")
        mapOf("artifacts" to store.list(conversationId).map { it.toMap() + ("current" to store.isCurrent(it)) })
    }

    router.registerOffThread("artifacts.preview", render) { data ->
        val (conversationId, id) = parse("artifacts.preview", data)
        val started = System.nanoTime()
        val ref = store.refOf(conversationId, id)
        val file = store.fileOf(conversationId, id)
        val preview = if (ref == null || file == null) GONE else inspector.preview(file, ref.mimeType)
        log("perf artifact preview $id ${preview["kind"]} ${(System.nanoTime() - started) / 1_000_000} ms")
        preview
    }

    router.registerOffThread("artifacts.inspect", render) { data ->
        val (conversationId, id, request) = parse("artifacts.inspect", data, setOf("conversationId", "id", "representation"))
        val representation = request["representation"] as? Map<*, *> ?: throw IllegalArgumentException("representation")
        val started = System.nanoTime()
        val ref = store.refOf(conversationId, id)
        val file = store.fileOf(conversationId, id)
        val result = if (ref == null || file == null) InspectFailure("not_found", "No such generated file in this Conversation.").toMap()
        else inspector.inspect(file, ref.mimeType, representation, ArtifactTypes.KINDS)
        log("inspect $id ${representation["kind"]} ok=${result["ok"]} ${(System.nanoTime() - started) / 1_000_000} ms")
        result
    }

    router.register("artifacts.export") { data, reply ->
        val (conversationId, id) = parse("artifacts.export", data)
        if (!exporting.compareAndSet(false, true)) {
            reply.resolve(failed("Another save is open. Finish it first."))
            return@register
        }
        val ended = AtomicBoolean(false)
        fun end(result: Map<String, Any?>) {
            if (!ended.compareAndSet(false, true)) return
            exporting.set(false)
            reply.resolve(result)
        }
        fun onCopy(work: () -> Unit) = try {
            copy.execute {
                try {
                    work()
                } catch (e: Exception) {
                    end(failed("Couldn't save the file."))
                }
            }
        } catch (e: Exception) {
            end(failed("Couldn't save the file."))
        }
        onCopy {
            val ref = store.refOf(conversationId, id)
            if (ref == null || store.fileOf(conversationId, id) == null) {
                end(failed("The file is no longer available."))
                return@onCopy
            }
            creator.create(ref.name, ref.mimeType) { sink ->
                if (sink == null) {
                    end(mapOf("status" to "cancelled"))
                    return@create
                }
                onCopy {
                    val started = System.nanoTime()
                    try {
                        // Read again: the Conversation may have been deleted while the user chose where.
                        val file = store.fileOf(conversationId, id) ?: throw java.io.FileNotFoundException()
                        FileInputStream(file).use { input -> sink.open().use { input.copyTo(it, 64 * 1024) } }
                    } catch (e: Exception) {
                        try {
                            sink.delete()
                        } catch (_: Exception) {
                        }
                        log("artifact export $id failed (${e.javaClass.simpleName})")
                        end(failed("Couldn't write the file."))
                        return@onCopy
                    }
                    log("perf artifact export $id ${ref.sizeBytes} bytes ${(System.nanoTime() - started) / 1_000_000} ms")
                    end(mapOf("status" to "saved"))
                }
            }
        }
    }

    router.register("artifacts.share") { data, reply ->
        val (conversationId, id) = parse("artifacts.share", data)
        try {
            copy.execute {
                try {
                    val ref = store.refOf(conversationId, id)
                    val file = store.fileOf(conversationId, id)
                    if (ref == null || file == null) {
                        reply.resolve(mapOf("status" to "failed", "message" to "The file is no longer available."))
                        return@execute
                    }
                    val mime = ArtifactTypes.shareMime(ref.mimeType, ArtifactStore.headOf(file), ref.name)
                    if (mime == null) {
                        log("artifact share $id refused (executable)")
                        reply.resolve(mapOf("status" to "refused", "message" to "Apps and executables can't be shared. Use Save… instead."))
                        return@execute
                    }
                    sharer.share(ShareRequest(ArtifactUris.of(authority, ref), mime, ref.name)) { shown ->
                        reply.resolve(if (shown) mapOf("status" to "shared") else mapOf("status" to "failed", "message" to "No app can take this file."))
                    }
                } catch (e: Exception) {
                    reply.reject("artifacts.share failed")
                }
            }
        } catch (e: Exception) {
            reply.reject("artifacts.share failed")
        }
    }

    router.registerOffThread("artifacts.pruneUnreferenced", io) { data ->
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("artifacts.pruneUnreferenced takes an object")
        val conversationId = request["conversationId"] as? String ?: throw IllegalArgumentException("conversationId")
        val keep = (request["keep"] as? List<*> ?: throw IllegalArgumentException("keep")).map { it as? String ?: throw IllegalArgumentException("keep") }
        mapOf("removed" to store.pruneUnreferenced(conversationId, keep).toLong())
    }

    router.registerOffThread("artifacts.prune", io) { data ->
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("artifacts.prune takes an object")
        val keep = (request["keep"] as? List<*> ?: throw IllegalArgumentException("keep")).map { it as? String ?: throw IllegalArgumentException("keep") }
        mapOf("removed" to workspace.prune(keep).toLong())
    }
}

private val GONE: Map<String, Any?> = mapOf("kind" to "gone")

private fun failed(message: String): Map<String, Any?> = mapOf("status" to "failed", "message" to message)
