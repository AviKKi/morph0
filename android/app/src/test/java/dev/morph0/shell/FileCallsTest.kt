package dev.morph0.shell

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * The `files.*` host.calls over real files, played as the Host's JS calls them. The cases follow the
 * HostFiles contract (packages/contracts/src/contract/host-files.ts) the TS side is tested against.
 */
class FileCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    private class FakeView : HostCallTarget {
        val handlers = mutableMapOf<String, HostCallHandler>()
        override fun handle(name: String, handler: HostCallHandler) { handlers[name] = handler }
    }

    private class Reply : HostReply {
        var resolved: Any? = null
        var rejected: String? = null
        var answered = false
        override fun resolve(value: Any?) { resolved = value; answered = true }
        override fun reject(message: String) { rejected = message; answered = true }
    }

    private val store by lazy { HostFileStore(tmp.newFolder("store")) }
    private val view by lazy {
        FakeView().also { v -> HostCallRouter().apply { registerFileCalls(this, store) { it.run() } }.installOn(v) }
    }

    /** `host.call(name, data)`: the request and the reply must both fit the schema. */
    private fun call(name: String, data: Map<String, Any?>): Reply {
        HostCallSchemas.assertValid(name, "request", data)
        val reply = Reply()
        view.handlers.getValue(name).handle(data, reply)
        assertTrue("$name answered", reply.answered)
        if (reply.rejected == null) HostCallSchemas.assertValid(name, "reply", reply.resolved)
        return reply
    }

    private fun read(path: String) = call("files.read", mapOf("path" to path)).resolved
    private fun write(path: String, content: String) = call("files.write", mapOf("path" to path, "content" to content))
    private fun list(path: String) = call("files.list", mapOf("path" to path)).resolved

    @Test
    fun `reads what was written, and null for a missing file`() {
        assertNull(read("apps/a/app.json"))
        write("apps/a/app.json", "ünïcødé ✓\n")
        assertEquals("ünïcødé ✓\n", read("apps/a/app.json"))
        write("apps/a/app.json", "{}")
        assertEquals("{}", read("apps/a/app.json"))
        assertEquals(listOf("app.json"), list("apps/a"))
    }

    @Test
    fun `append creates, then adds`() {
        call("files.append", mapOf("path" to "logs/a.log", "content" to "one\n"))
        call("files.append", mapOf("path" to "logs/a.log", "content" to "two\n"))
        assertEquals("one\ntwo\n", read("logs/a.log"))
    }

    @Test
    fun `list is sorted with directories marked, and empty when missing`() {
        write("apps/b/app.json", "{}")
        write("apps/a/app.json", "{}")
        write("apps/index.json", "[]")
        assertEquals(listOf("a/", "b/", "index.json"), list("apps"))
        assertEquals(emptyList<String>(), list("nothing/here"))
    }

    @Test
    fun `exists, remove a tree, and removing nothing`() {
        write("apps/a/stable/lib/util.ts", "x")
        assertEquals(true, call("files.exists", mapOf("path" to "apps/a")).resolved)
        call("files.remove", mapOf("path" to "apps/a"))
        assertEquals(false, call("files.exists", mapOf("path" to "apps/a")).resolved)
        assertNull(call("files.remove", mapOf("path" to "apps/a")).rejected)
    }

    @Test
    fun `copy and move replace the target, a missing source is rejected`() {
        write("apps/a/stable/App.tsx", "app")
        write("apps/a/stable/lib/util.ts", "util")
        write("apps/a/draft/old.ts", "stale")
        call("files.copy", mapOf("from" to "apps/a/stable", "to" to "apps/a/draft"))
        assertEquals(listOf("App.tsx", "lib/"), list("apps/a/draft"))
        assertEquals("util", read("apps/a/draft/lib/util.ts"))
        write("apps/a/draft/App.tsx", "new")
        call("files.move", mapOf("from" to "apps/a/draft", "to" to "apps/a/stable"))
        assertFalse(store.exists("apps/a/draft"))
        assertEquals("new", read("apps/a/stable/App.tsx"))
        assertEquals("files.copy failed", call("files.copy", mapOf("from" to "apps/none", "to" to "apps/x")).rejected)
        assertEquals("files.move failed", call("files.move", mapOf("from" to "apps/none", "to" to "apps/x")).rejected)
    }

    @Test
    fun `a path that could leave the store is rejected before any I-O`() {
        val outside = tmp.newFile("secret.txt").apply { writeText("secret") }
        for (path in listOf("../secret.txt", "a/../../secret.txt", "/etc/hosts", "./a", "a//b", "")) {
            val reply = Reply()
            view.handlers.getValue("files.read").handle(mapOf("path" to path), reply)
            assertEquals(path, "files.read failed", reply.rejected)
            val write = Reply()
            view.handlers.getValue("files.write").handle(mapOf("path" to path, "content" to "pwned"), write)
            assertEquals(path, "files.write failed", write.rejected)
        }
        assertEquals("secret", outside.readText())
    }

    @Test
    fun `without allowTest (a release build) test files can't be read, written or moved into place`() {
        val root = tmp.newFolder("release-store")
        File(root, "test").mkdirs()
        File(root, "test/codex-script.json").writeText("""{"steps":[],"vision":true}""")
        val release = HostFileStore(root, allowTest = false)
        assertNull(release.read("test/codex-script.json"))
        assertFalse(runCatching { release.exists("test/codex-script.json") }.getOrDefault(false))
        assertTrue(runCatching { release.write("test/codex-script.json", "{}") }.isFailure)
        assertTrue(runCatching { release.write("test/codex-requests/1.json", "{}") }.isFailure)
        release.write("apps/a/app.json", "{}")
        assertTrue(runCatching { release.copy("apps/a/app.json", "test/codex-script.json") }.isFailure)
        assertEquals("""{"steps":[],"vision":true}""", File(root, "test/codex-script.json").readText())
        // Other paths, including ones that merely start with "test", are untouched.
        release.write("tests/x", "1")
        assertEquals("1", release.read("tests/x"))
        // A debug build reads it as the device checks need.
        assertEquals("""{"steps":[],"vision":true}""", HostFileStore(root, allowTest = true).read("test/codex-script.json"))
    }

    @Test
    fun `a tree copied or moved onto itself is untouched, and into itself is refused`() {
        write("apps/a/stable/App.tsx", "app")
        assertNull(call("files.copy", mapOf("from" to "apps/a/stable", "to" to "apps/a/stable")).rejected)
        assertNull(call("files.move", mapOf("from" to "apps/a/stable", "to" to "apps/a/stable")).rejected)
        assertEquals("files.copy failed", call("files.copy", mapOf("from" to "apps/a", "to" to "apps/a/stable/nested")).rejected)
        assertEquals("files.move failed", call("files.move", mapOf("from" to "apps/a", "to" to "apps/a/stable/nested")).rejected)
        assertEquals("app", read("apps/a/stable/App.tsx"))
        assertEquals(listOf("App.tsx"), list("apps/a/stable"))
    }

    @Test
    fun `an atomic write leaves no temp file behind`() {
        write("apps/a/app.json", "1")
        write("apps/a/app.json", "2")
        assertEquals(listOf("app.json"), store.root.resolve("apps/a").list()!!.toList())
    }
}
