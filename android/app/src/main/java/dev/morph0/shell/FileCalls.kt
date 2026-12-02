package dev.morph0.shell

import java.util.concurrent.Executor

/** The `files.*` host.calls over a [HostFileStore], each run on [io] (one thread keeps them in order). */
fun registerFileCalls(router: HostCallRouter, store: HostFileStore, io: Executor) {
    fun on(name: String, work: (Map<*, *>) -> Any?) =
        router.registerOffThread(name, io) { data -> work(data as? Map<*, *> ?: throw IllegalArgumentException("$name takes an object")) }
    fun Map<*, *>.str(key: String): String = this[key] as? String ?: throw IllegalArgumentException("missing $key")

    on("files.read") { store.read(it.str("path")) }
    on("files.write") { store.write(it.str("path"), it.str("content")); null }
    on("files.append") { store.append(it.str("path"), it.str("content")); null }
    on("files.list") { store.list(it.str("path")) }
    on("files.exists") { store.exists(it.str("path")) }
    on("files.remove") { store.remove(it.str("path")); null }
    on("files.copy") { store.copy(it.str("from"), it.str("to")); null }
    on("files.move") { store.move(it.str("from"), it.str("to")); null }
}

/**
 * Registers a call whose work runs on [executor], answered from there (NSH takes an answer from any
 * thread). A failure rejects with only the call's name, as [HostCallRouter] does for the UI thread.
 */
fun HostCallRouter.registerOffThread(name: String, executor: Executor, work: (Any?) -> Any?) {
    register(name) { data, reply ->
        executor.execute {
            val result = try {
                Result.success(work(data))
            } catch (e: Exception) {
                Result.failure(e)
            }
            result.fold({ reply.resolve(it) }, { reply.reject("$name failed") })
        }
    }
}
