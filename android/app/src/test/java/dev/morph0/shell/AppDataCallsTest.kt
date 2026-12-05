package dev.morph0.shell

import dev.morph0.bridge.LocalStorageFiles
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class AppDataCallsTest {
    @get:Rule val temp = TemporaryFolder()

    @Test
    fun `Host seeds persistent data before Keep and compares subsequent edits against the Bridge's data`() {
        val store = HostFileStore(temp.root)
        store.write("apps/budget/app.json", "{}")
        store.write("apps/budget/draft/App.tsx", "")
        val bridge = LocalStorageFiles(store.resolve("apps/budget/data"))
        val call = connect(store)

        assertEquals(true, call.update(null, "[1]")["ok"])
        assertEquals(true, call.update(null, "[1]")["ok"])
        bridge.set("entries", "[1,2]")
        assertEquals(false, call.update("[1]", "[3]")["ok"])
        assertEquals(true, call.update("[1,2]", "[1,2,3]")["ok"])
        assertEquals(true, call.update("[1,2,3]", null)["ok"])
        assertTrue(bridge.load().isEmpty())
    }

    @Test
    fun `Host refuses to write while the target storage is in use and keeps Draft data separate`() {
        val store = HostFileStore(temp.root)
        store.write("apps/budget/app.json", "{}")
        val stable = store.resolve("apps/budget/data")
        val draft = store.resolve("apps/budget/draft-data")
        val call = connect(store) { it == stable }

        assertEquals(false, call.update(null, "[1]")["ok"])
        assertEquals(false, call.update(null, "[2]", version = "draft")["ok"])
        assertFalse(draft.exists())
        store.write("apps/budget/draft/App.tsx", "")
        assertEquals(true, call.update(null, "[2]", version = "draft")["ok"])
        assertEquals(mapOf("entries" to "[2]"), LocalStorageFiles(draft).load())
        assertFalse(stable.exists())
    }

    private fun connect(store: HostFileStore, busy: (File) -> Boolean = { false }): HostCallHandler {
        val router = HostCallRouter()
        registerAppDataCalls(router, store, { it.run() }, busy)
        lateinit var route: HostCallHandler
        router.installOn { name, handler ->
            assertEquals("runtime.writeData", name)
            route = handler
        }
        return route
    }

    private fun HostCallHandler.update(expected: String?, value: String?, version: String = "stable"): Map<*, *> {
        lateinit var response: Map<*, *>
        handle(mapOf("app" to "budget", "version" to version, "key" to "entries", "expected" to expected, "value" to value), object : HostReply {
            override fun resolve(value: Any?) { response = value as Map<*, *> }
            override fun reject(message: String) = error(message)
        })
        return response
    }
}
