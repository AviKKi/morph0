package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * shell.turnService (#26): the "Morph0 is working…" foreground service runs exactly while the Host
 * says a turn is in flight, and never outlives the Host's view.
 */
class TurnServiceCallsTest {
    /** Android's side, recorded: what the shell asked of the service. */
    private class FakeService : TurnServiceHost {
        val log = mutableListOf<String>()
        var refuseStart = false
        override fun start() {
            // Android refuses a foreground service started from the background (Android 12+).
            if (refuseStart) throw IllegalStateException("ForegroundServiceStartNotAllowedException: secret detail")
            log += "start"
        }
        override fun stop() { log += "stop" }
    }

    private val service = FakeService()
    private val foreground = TurnForeground(service)
    private val view = FakeHostView().also { HostCallRouter().apply { registerTurnServiceCalls(this, foreground) }.installOn(it) }

    private fun call(running: Any?): FakeReply {
        val data = mapOf("running" to running)
        return view.call("shell.turnService", data).also { reply ->
            if (reply.rejected == null) {
                HostCallSchemas.assertValid("shell.turnService", "request", data)
                HostCallSchemas.assertValid("shell.turnService", "reply", reply.resolved)
            }
        }
    }

    @Test
    fun `registers shell turnService, owned by the shell`() {
        assertEquals(setOf("shell.turnService"), view.handlers.keys)
        assertEquals("android-shell", HostCallSchemas.owner("shell.turnService"))
    }

    @Test
    fun `starts the service when a turn begins and stops it when it ends`() {
        assertFalse(foreground.running)
        assertNull(call(true).rejected)
        assertTrue(foreground.running)
        assertEquals(listOf("start"), service.log)
        assertNull(call(false).rejected)
        assertFalse(foreground.running)
        assertEquals(listOf("start", "stop"), service.log)
    }

    @Test
    fun `asking for the state it is already in does nothing`() {
        call(false)
        assertEquals(emptyList<String>(), service.log)
        call(true)
        call(true)
        call(false)
        call(false)
        assertEquals(listOf("start", "stop"), service.log)
    }

    @Test
    fun `the Host's view going stops a running service`() {
        call(true)
        foreground.release()
        assertEquals(listOf("start", "stop"), service.log)
        assertFalse(foreground.running)
        // Late calls from the dying view change nothing: no service without a view to end it.
        call(false)
        call(true)
        assertEquals(listOf("start", "stop"), service.log)
    }

    @Test
    fun `the Host's view going with no turn in flight leaves the service alone`() {
        foreground.release()
        assertEquals(emptyList<String>(), service.log)
    }

    @Test
    fun `a refused start rejects with only the call's name, and the next turn tries again`() {
        service.refuseStart = true
        assertEquals("shell.turnService failed", call(true).rejected)
        assertFalse(foreground.running)
        service.refuseStart = false
        assertNull(call(true).rejected)
        assertEquals(listOf("start"), service.log)
    }

    @Test
    fun `refuses anything but a running flag`() {
        for (data in listOf(null, "yes", mapOf("running" to "yes"), mapOf<String, Any>())) {
            assertEquals("shell.turnService failed", view.call("shell.turnService", data).rejected)
        }
        assertEquals(emptyList<String>(), service.log)
    }
}
