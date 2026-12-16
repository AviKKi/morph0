package dev.morph0.runtime

import dev.morph0.contracts.HostCallSchemas
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A Mini App view's NSH grants: only morph0.* Bridge calls, named exactly (spec "Runtime"). */
class MiniAppGrantsTest {
    private val everything = listOf("storage", "network", "sms.read", "sensors", "location")

    @Test
    fun `every granted call is a Mini App's morph0 call in the host-call schemas, named exactly`() {
        val granted = MiniAppGrants.hostCalls(everything)
        for (name in granted) {
            assertTrue(name, name.startsWith("morph0."))
            assertFalse(name, name.contains("*"))
            assertEquals(name, "call", HostCallSchemas.kind(name))
        }
    }

    @Test
    fun `every call a Mini App can make belongs to some Capability or is always granted`() {
        val miniAppCalls = HostCallSchemas.names.filter { HostCallSchemas.kind(it) == "call" && it.startsWith("morph0.") }.toSet()
        assertEquals(miniAppCalls, MiniAppGrants.hostCalls(everything).toSet())
    }

    @Test
    fun `console and storage are always granted, other Capabilities only when declared`() {
        assertEquals(
            listOf(
                "morph0.console",
                "morph0.files.delete", "morph0.files.list", "morph0.files.mkdir", "morph0.files.move", "morph0.files.read", "morph0.files.stat", "morph0.files.write",
                "morph0.sqlite.batch", "morph0.sqlite.close", "morph0.sqlite.exec", "morph0.sqlite.open", "morph0.sqlite.query",
                "morph0.storage.clear", "morph0.storage.load", "morph0.storage.remove", "morph0.storage.set",
            ),
            MiniAppGrants.hostCalls(emptyList()),
        )
        assertEquals((MiniAppGrants.hostCalls(emptyList()) + "morph0.sms.query").sorted(), MiniAppGrants.hostCalls(listOf("sms.read")))
        assertEquals(MiniAppGrants.hostCalls(emptyList()), MiniAppGrants.hostCalls(listOf("bogus", "fs", "host.*")))
    }

    @Test
    fun `the grant JSON turns off fs, process, network and the rest, and names no Host call`() {
        val json = JSONObject(MiniAppGrants.json(everything))
        assertEquals(0, json.getJSONObject("fs").getJSONArray("read").length())
        assertEquals(0, json.getJSONObject("fs").getJSONArray("write").length())
        assertEquals(0, json.getJSONObject("process").getJSONArray("execute").length())
        assertEquals(0, json.getJSONObject("network").getJSONArray("hosts").length())
        for (key in listOf("statusBar", "clipboard", "picker", "openUrl")) assertEquals(key, false, json.get(key))
        val host = json.getJSONArray("host")
        val names = (0 until host.length()).map { host.getString(it) }
        assertEquals(MiniAppGrants.hostCalls(everything), names)
        for (name in names) {
            for (forbidden in listOf("host.", "auth.", "files.", "compiler.", "runtime.", "shell.", "bridge.")) assertFalse(name, name.startsWith(forbidden))
        }
    }
}
