package dev.morph0.shell

import dev.morph0.bridge.LocalStorageFiles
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
 */
fun miniAppRouter(storageDir: File, io: Executor): HostCallRouter {
    val router = HostCallRouter()
    val storage = StorageCalls(LocalStorageFiles(storageDir))
    router.registerOffThread("morph0.storage.load", io, storage::load)
    router.registerOffThread("morph0.storage.set", io, storage::set)
    router.registerOffThread("morph0.storage.remove", io, storage::remove)
    router.registerOffThread("morph0.storage.clear", io, storage::clear)
    return router
}
