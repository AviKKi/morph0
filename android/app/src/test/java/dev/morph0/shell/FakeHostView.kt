package dev.morph0.shell

/** A fake NshView for the native seam: the handlers the router installed, called as the Host's JS would. */
class FakeHostView : HostCallTarget {
    val handlers = mutableMapOf<String, HostCallHandler>()
    override fun handle(name: String, handler: HostCallHandler) {
        handlers[name] = handler
    }

    /** What the Host's JS would get back from `host.call(name, data)`. */
    fun call(name: String, data: Any? = null): FakeReply =
        FakeReply().also { reply -> handlers.getValue(name).handle(data, reply) }
}

class FakeReply : HostReply {
    var resolved: Any? = null
    var rejected: String? = null
    override fun resolve(value: Any?) { resolved = value }
    override fun reject(message: String) { rejected = message }
}
