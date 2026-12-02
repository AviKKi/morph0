package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

/** The android-shell's host.call router, played against a fake NshView (the native seam, #19). */
class HostCallRouterTest {
    private class FakeView : HostCallTarget {
        val handlers = mutableMapOf<String, HostCallHandler>()
        override fun handle(name: String, handler: HostCallHandler) {
            handlers[name] = handler
        }

        /** What the Host's JS would get back from `host.call(name, data)`. */
        fun call(name: String, data: Any? = null): FakeReply =
            FakeReply().also { reply -> handlers.getValue(name).handle(data, reply) }
    }

    private class FakeReply : HostReply {
        var resolved: Any? = null
        var rejected: String? = null
        override fun resolve(value: Any?) { resolved = value }
        override fun reject(message: String) { rejected = message }
    }

    @Test
    fun `host ping answers pong with the shell's version`() {
        val view = FakeView()
        HostCallRouter().apply { registerShellCalls(this, shellVersion = "1.2.3") }.installOn(view)

        val reply = view.call("host.ping")

        assertEquals(mapOf("pong" to true, "shell" to "android-shell 1.2.3"), reply.resolved)
        assertNull(reply.rejected)
        HostCallSchemas.assertValid("host.ping", "reply", reply.resolved)
    }

    @Test
    fun `a handler that throws rejects the call instead of crashing the Host`() {
        val view = FakeView()
        HostCallRouter().apply {
            register("host.boom") { _, _ -> throw IllegalStateException("secret detail") }
        }.installOn(view)

        val reply = view.call("host.boom")

        assertEquals("host.boom failed", reply.rejected)
    }

    @Test
    fun `a name can only be registered once`() {
        val router = HostCallRouter()
        router.register("host.ping") { _, r -> r.resolve(null) }

        assertThrows(IllegalStateException::class.java) {
            router.register("host.ping") { _, r -> r.resolve(null) }
        }
    }
}
