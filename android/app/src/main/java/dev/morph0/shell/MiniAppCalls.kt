package dev.morph0.shell

import dev.morph0.bridge.LocalStorageFiles
import dev.morph0.bridge.NetworkCalls
import dev.morph0.bridge.StorageCalls
import java.io.File
import java.util.concurrent.Executor

/**
 * The host.calls one Mini App view answers: only the Bridge's `morph0.*`, never the Host's (`files.*`,
 * `auth.*`, `runtime.*`…), which live on the Host view's router alone. A router per view, made with the
 * view's data folder ([storageDir], chosen by the Host from the app id: Draft data for a Draft), so a
 * Mini App can only ever reach its own `localStorage`. Storage is always granted: no consent.
 *
 * Storage calls run on [io], the thread `files.*` uses too: writes land in the order the Mini App made
 * them, and before any later Host file operation on the same folder (Keep, Discard, delete).
 *
 * [network] is the view's `fetch` (#33), behind its consent: answered when the user and the network
 * have, on whatever thread that is (NSH takes a reply from any thread).
 */
fun miniAppRouter(storageDir: File, io: Executor, network: NetworkCalls?): HostCallRouter {
    val router = HostCallRouter()
    val storage = StorageCalls(LocalStorageFiles(storageDir))
    router.registerOffThread("morph0.storage.load", io, storage::load)
    router.registerOffThread("morph0.storage.set", io, storage::set)
    router.registerOffThread("morph0.storage.remove", io, storage::remove)
    router.registerOffThread("morph0.storage.clear", io, storage::clear)
    if (network != null) {
        router.register("morph0.network.fetch") { data, reply -> network.fetch(data) { reply.resolve(it) } }
        router.register("morph0.network.abort") { data, reply -> reply.resolve(network.abort(data)) }
    }
    return router
}

/** A view with storage only. */
fun miniAppRouter(storageDir: File, io: Executor): HostCallRouter = miniAppRouter(storageDir, io, null)
