package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

/** The android-shell's host.call router, played against a fake NshView (the native seam, #19). */
class HostCallRouterTest {
    private object NoShellActions : ShellActions {
        override fun openCustomTab(url: String) = error("unexpected")
        override fun openAppInfo() = error("unexpected")
    }

    @Test
    fun `host ping answers pong with the shell's version and whether it is a debug build`() {
        for (debug in listOf(false, true)) {
            val view = FakeHostView()
            HostCallRouter().apply { registerShellCalls(this, shellVersion = "1.2.3", debug = debug, actions = NoShellActions) }.installOn(view)

            val reply = view.call("host.ping")

            assertEquals(mapOf("pong" to true, "shell" to "android-shell 1.2.3", "debug" to debug), reply.resolved)
            assertNull(reply.rejected)
            HostCallSchemas.assertValid("host.ping", "reply", reply.resolved)
        }
    }

    @Test
    fun `a handler that throws rejects the call instead of crashing the Host`() {
        val view = FakeHostView()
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
