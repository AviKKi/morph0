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
 */
fun miniAppRouter(
    storageDir: File,
    io: Executor,
    network: NetworkCalls?,
    sensors: SensorCalls? = null,
    location: LocationCalls? = null,
    sms: SmsCalls? = null,
): HostCallRouter {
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
    return router
}

/** A view with storage only. */
fun miniAppRouter(storageDir: File, io: Executor): HostCallRouter = miniAppRouter(storageDir, io, null)
