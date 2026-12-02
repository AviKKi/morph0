package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import dev.morph0.tokenstore.TokenStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** auth.tokens.* over the router, played as the Host's JS calls them, checked against the schemas. */
class TokenStoreCallsTest {
    private class MemoryStore : TokenStore {
        var value: String? = null
        var failing = false
        override fun load(): String? = if (failing) throw IllegalStateException("secret detail") else value
        override fun save(value: String) { if (failing) throw IllegalStateException("secret detail"); this.value = value }
        override fun clear() { value = null }
    }

    private val store = MemoryStore()
    private val view = FakeHostView().also { HostCallRouter().apply { registerTokenStoreCalls(this, store) }.installOn(it) }

    private fun call(name: String, data: Any? = null): FakeReply {
        HostCallSchemas.assertValid(name, "request", data)
        return view.call(name, data).also { reply ->
            if (reply.rejected == null) HostCallSchemas.assertValid(name, "reply", reply.resolved)
        }
    }

    @Test
    fun `registers exactly the auth tokens calls`() {
        assertEquals(setOf("auth.tokens.load", "auth.tokens.save", "auth.tokens.clear"), view.handlers.keys)
        for (name in view.handlers.keys) assertEquals("tokenstore", HostCallSchemas.owner(name))
    }

    @Test
    fun `load answers null when empty, then what save stored, then null after clear`() {
        assertNull(call("auth.tokens.load").resolved)
        assertNull(call("auth.tokens.save", """{"access":"a"}""").rejected)
        assertEquals("""{"access":"a"}""", call("auth.tokens.load").resolved)
        assertNull(call("auth.tokens.clear").rejected)
        assertNull(call("auth.tokens.load").resolved)
    }

    @Test
    fun `save refuses anything but a non-empty string`() {
        for (data in listOf(null, "", mapOf("access" to "a"), 3)) {
            assertEquals("auth.tokens.save failed", view.call("auth.tokens.save", data).rejected)
        }
        assertNull(store.value)
    }

    @Test
    fun `a store failure rejects with only the call's name`() {
        store.failing = true
        assertEquals("auth.tokens.load failed", view.call("auth.tokens.load").rejected)
        assertEquals("auth.tokens.save failed", view.call("auth.tokens.save", "x").rejected)
    }
}
