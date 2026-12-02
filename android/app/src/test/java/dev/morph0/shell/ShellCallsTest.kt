package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The shell's own host.calls: shell.openCustomTab opens the device-code page (#22). */
class ShellCallsTest {
    private val opened = mutableListOf<String>()
    private val view = FakeHostView().also { view ->
        HostCallRouter().apply {
            registerShellCalls(this, "1.0", object : ShellActions {
                override fun openCustomTab(url: String) { opened += url }
            })
        }.installOn(view)
    }

    @Test
    fun `openCustomTab opens an https URL and answers null`() {
        val request = mapOf("url" to "https://auth.openai.com/codex/device")
        HostCallSchemas.assertValid("shell.openCustomTab", "request", request)

        val reply = view.call("shell.openCustomTab", request)

        assertNull(reply.rejected)
        assertNull(reply.resolved)
        HostCallSchemas.assertValid("shell.openCustomTab", "reply", reply.resolved)
        assertEquals(listOf("https://auth.openai.com/codex/device"), opened)
    }

    @Test
    fun `openCustomTab refuses anything but an https URL`() {
        for (data in listOf(mapOf("url" to "http://auth.openai.com"), mapOf("url" to "intent://x"), null, "https://x")) {
            assertEquals("shell.openCustomTab failed", view.call("shell.openCustomTab", data).rejected)
        }
        assertEquals(emptyList<String>(), opened)
    }
}
