package dev.morph0.shell

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean

/** The system document picker: the Activity's in the app, a fake in tests. `done(null)`: cancelled. */
fun interface DocumentPicker {
    fun pick(mimeTypes: Array<String>, done: (List<PickedDocument>?) -> Unit)
}

/**
 * The imports behind `attachments.*`: each picked file's copy runs on [executor] (one thread, so copies,
 * commits and deletes stay in order) and reports through `attachments.state`, at most every 256 KiB or
 * 100 ms per file, and always at its end. The picked documents are kept in memory for Retry while their
 * picker grant lasts (this process); a cancel flag per file lets a chip's × stop its copy at once.
 */
class AttachmentImports(
    val store: AttachmentStore,
    private val executor: Executor,
    private val clock: () -> Long = System::currentTimeMillis,
    private val send: (String, Map<String, Any?>) -> Unit,
) {
    private val docs = ConcurrentHashMap<String, PickedDocument>()
    private val cancels = ConcurrentHashMap<String, AtomicBoolean>()

    /** Picked files into the composer, after [pendingCount] files of [pendingBytes] already there. */
    fun begin(picked: List<PickedDocument>, conversationId: String?, pendingBytes: Long, pendingCount: Int): List<PendingFile> {
        var bytes = pendingBytes
        var count = pendingCount
        return picked.map { doc ->
            val file = store.begin(doc, conversationId, bytes, count)
            docs[file.id] = doc
            if (file.state == AttachmentStore.IMPORTING) {
                bytes += file.sizeBytes
                count++
            }
            file
        }
    }

    fun retry(id: String): PendingFile {
        val doc = docs[id] ?: throw IllegalArgumentException("unknown attachment")
        return store.restart(id, doc)
    }

    /** Queues the copy of an `importing` file. */
    fun queue(file: PendingFile) {
        if (file.state != AttachmentStore.IMPORTING) return
        val doc = docs[file.id] ?: return
        val cancelled = AtomicBoolean(false).also { cancels[file.id] = it }
        executor.execute {
            var lastBytes = 0L
            var lastAt = clock()
            val result = try {
                store.import(file.id, doc, cancelled::get) { copied ->
                    val now = clock()
                    if (copied - lastBytes >= PROGRESS_BYTES || now - lastAt >= PROGRESS_MS) {
                        lastBytes = copied
                        lastAt = now
                        send(STATE, mapOf("file" to file.copy(copiedBytes = copied).toMap()))
                    }
                }
            } catch (e: Exception) {
                file.copy(state = AttachmentStore.FAILED, error = AttachmentError.io())
            }
            cancels.remove(file.id, cancelled)
            if (result.state == AttachmentStore.READY) docs.remove(file.id)
            send(STATE, mapOf("file" to result.toMap()))
        }
    }

    /** Stops the copies of [ids] now (from the calling thread); their files go once the copy notices. */
    fun cancel(ids: List<String>) {
        for (id in ids) {
            cancels[id]?.set(true)
            docs.remove(id)
        }
    }

    companion object {
        const val STATE = "attachments.state"
        const val PROGRESS_BYTES = 256L * 1024
        const val PROGRESS_MS = 100L
    }
}

/**
 * The `attachments.*` host.calls. `attachments.pick` answers once the picker closes, then queues the copies;
 * a second pick while one is open is rejected. The rest run on [executor], after any copy before them.
 */
fun registerAttachmentCalls(router: HostCallRouter, picker: DocumentPicker, imports: AttachmentImports, executor: Executor) {
    val picking = AtomicBoolean(false)
    val store = imports.store

    router.register("attachments.pick") { data, reply ->
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("attachments.pick takes an object")
        val conversationId = request["conversationId"]?.let { it as? String ?: throw IllegalArgumentException("conversationId") }
        conversationId?.let(AttachmentStore::requireConversation)
        val pendingBytes = request.count("pendingBytes")
        val pendingCount = request.count("pendingCount")
        check(picking.compareAndSet(false, true)) { "a pick is open" }
        try {
            picker.pick(AttachmentTypes.PICKER_MIME_TYPES) { picked ->
                picking.set(false)
                // The picker answers on the UI thread; the providers' queries and the quota's disk reads don't.
                executor.execute {
                    val files = try {
                        imports.begin(picked.orEmpty().take(MAX_PICKED), conversationId, pendingBytes, pendingCount.coerceAtMost(Int.MAX_VALUE.toLong()).toInt())
                    } catch (e: Exception) {
                        reply.reject("attachments.pick failed")
                        return@execute
                    }
                    reply.resolve(mapOf("files" to files.map { it.toMap() }))
                    files.forEach(imports::queue)
                }
            }
        } catch (e: Exception) {
            picking.set(false)
            throw e
        }
    }

    router.register("attachments.retry") { data, reply ->
        val id = (data as? Map<*, *>)?.get("id") as? String ?: throw IllegalArgumentException("id")
        AttachmentStore.requireAttachment(id)
        val file = imports.retry(id)
        reply.resolve(file.toMap())
        imports.queue(file)
    }

    router.register("attachments.discard") { data, reply ->
        val ids = (data as? Map<*, *>)?.ids() ?: throw IllegalArgumentException("ids")
        imports.cancel(ids)
        executor.execute {
            try {
                store.discard(ids)
                reply.resolve(null)
            } catch (e: Exception) {
                reply.reject("attachments.discard failed")
            }
        }
    }

    fun on(name: String, work: (Map<*, *>) -> Any?) =
        router.registerOffThread(name, executor) { data -> work(data as? Map<*, *> ?: throw IllegalArgumentException("$name takes an object")) }

    on("attachments.commit") { store.commit(it["conversationId"] as? String ?: throw IllegalArgumentException("conversationId"), it.ids()).toMap() }
    on("attachments.deleteConversation") { store.deleteConversation(it["conversationId"] as? String ?: throw IllegalArgumentException("conversationId")); null }
    on("attachments.prune") {
        val keep = (it["keep"] as? List<*> ?: throw IllegalArgumentException("keep")).map { k -> k as? String ?: throw IllegalArgumentException("keep") }
        mapOf("removed" to store.prune(keep).toLong())
    }
}

/** At most this many files from one pick (the schema's `maxItems`). */
private const val MAX_PICKED = 20

private fun Map<*, *>.ids(): List<String> {
    val ids = (this["ids"] as? List<*> ?: throw IllegalArgumentException("ids")).map { it as? String ?: throw IllegalArgumentException("ids") }
    require(ids.size in 1..MAX_PICKED) { "ids" }
    ids.forEach(AttachmentStore::requireAttachment)
    return ids
}

/** A non-negative whole number, as NSH hands JS numbers over (Long, Int or Double). */
private fun Map<*, *>.count(key: String): Long {
    val n = this[key] as? Number ?: throw IllegalArgumentException(key)
    val value = n.toDouble()
    require(value >= 0 && value == Math.floor(value) && value <= Long.MAX_VALUE) { key }
    return n.toLong()
}
