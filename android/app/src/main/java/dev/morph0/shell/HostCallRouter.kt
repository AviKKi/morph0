package dev.morph0.shell

/** How a `host.call` answers. The shape of NSH's `NshHostReply`, so JVM tests needn't load NSH. */
interface HostReply {
    fun resolve(value: Any?)
    fun reject(message: String)
}

/** Answers one `host.call(name, data)` from the Host's JS. */
fun interface HostCallHandler {
    fun handle(data: Any?, reply: HostReply)
}

/** Where handlers get installed: the Host's NshView in the app ([NshViewTarget]), a fake in tests. */
fun interface HostCallTarget {
    fun handle(name: String, handler: HostCallHandler)
}

/**
 * The android-shell's `host.call` router: every Kotlin function the Host's JS can call, by name.
 * Other modules (auth's token store, runtime, bridge) register their calls here; the shell installs
 * them all on the Host's view. A handler that throws rejects its call with only the call's name,
 * so no Kotlin exception detail (paths, tokens) reaches JS, and the Host keeps running.
 */
class HostCallRouter {
    private val handlers = linkedMapOf<String, HostCallHandler>()

    val names: Set<String> get() = handlers.keys

    fun register(name: String, handler: HostCallHandler) {
        check(name !in handlers) { "host.call $name is already registered" }
        handlers[name] = handler
    }

    fun installOn(target: HostCallTarget) {
        for ((name, handler) in handlers) {
            target.handle(name) { data, reply ->
                try {
                    handler.handle(data, reply)
                } catch (e: Exception) {
                    reply.reject("$name failed")
                }
            }
        }
    }
}

/** The shell's own calls. `host.ping` proves the Host's JS reaches Kotlin. */
fun registerShellCalls(router: HostCallRouter, shellVersion: String) {
    router.register("host.ping") { _, reply ->
        reply.resolve(mapOf("pong" to true, "shell" to "android-shell $shellVersion"))
    }
}
