package dev.morph0.shell

import dev.morph0.bridge.LocalStorageFiles
import dev.morph0.bridge.LocationCalls
import dev.morph0.bridge.NetworkCalls
import dev.morph0.bridge.SensorCalls
import dev.morph0.bridge.SmsCalls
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
 * have, on whatever thread that is (NSH takes a reply from any thread). [sensors] and [location] (#34)
 * likewise, their readings and fixes coming as events; and [sms], its `sms.query` (#35).
 *
 * [storage] is the view's own files and SQLite databases (#60): `morph0.files.*` and `morph0.sqlite.*` on the
 * storage thread ([AppStorage]).
 */
fun miniAppRouter(
    storageDir: File,
    io: Executor,
    network: NetworkCalls?,
    sensors: SensorCalls? = null,
    location: LocationCalls? = null,
    sms: SmsCalls? = null,
    storage: ViewStorage? = null,
): HostCallRouter {
    val router = HostCallRouter()
    val localStorage = StorageCalls(LocalStorageFiles(storageDir))
    router.registerOffThread("morph0.storage.load", io, localStorage::load)
    router.registerOffThread("morph0.storage.set", io, localStorage::set)
    router.registerOffThread("morph0.storage.remove", io, localStorage::remove)
    router.registerOffThread("morph0.storage.clear", io, localStorage::clear)
    if (network != null) {
        router.register("morph0.network.fetch") { data, reply -> network.fetch(data) { reply.resolve(it) } }
        router.register("morph0.network.abort") { data, reply -> reply.resolve(network.abort(data)) }
    }
    if (sensors != null) {
        router.register("morph0.sensors.watch") { data, reply -> sensors.watch(data) { reply.resolve(it) } }
        router.register("morph0.sensors.unwatch") { data, reply -> reply.resolve(sensors.unwatch(data)) }
        router.register("morph0.sensors.steps") { data, reply -> sensors.steps(data) { reply.resolve(it) } }
    }
    if (location != null) {
        router.register("morph0.location.current") { data, reply -> location.current(data) { reply.resolve(it) } }
        router.register("morph0.location.watch") { data, reply -> location.watch(data) { reply.resolve(it) } }
        router.register("morph0.location.unwatch") { data, reply -> reply.resolve(location.unwatch(data)) }
    }
    if (sms != null) router.register("morph0.sms.query") { data, reply -> sms.query(data, { reply.resolve(it) }, { reply.reject(it) }) }
    if (storage != null) for (name in STORAGE_CALLS) router.register(name) { data, reply -> storage.handle(name, data, reply) }
    return router
}

/** A Mini App's `files` and `sqlite` calls (morph0.d.ts), always granted with "storage". */
val STORAGE_CALLS = listOf(
    "morph0.files.read", "morph0.files.write", "morph0.files.list", "morph0.files.stat", "morph0.files.mkdir", "morph0.files.move", "morph0.files.delete",
    "morph0.sqlite.open", "morph0.sqlite.exec", "morph0.sqlite.query", "morph0.sqlite.batch", "morph0.sqlite.close",
)

/** A view with localStorage only. */
fun miniAppRouter(storageDir: File, io: Executor): HostCallRouter = miniAppRouter(storageDir, io, null)
