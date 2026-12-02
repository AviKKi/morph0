package dev.morph0.runtime

import dev.morph0.contracts.HostCallSchemas
import org.junit.Assert.assertEquals
import org.junit.Test

/** compiler.* requests unpacked for the Compiler, and its JSON replies handed back as plain values. */
class CompilerCallsTest {
    private class FakeCompiler : Compiler {
        val linked = mutableListOf<List<String>>()
        override fun compile(path: String, source: String) =
            if (source.contains("(;")) """{"ok":false,"errors":[{"path":"$path","line":2,"col":7,"message":"Unexpected token","severity":"error"}]}"""
            else """{"ok":true,"code":"export const x = 1;\n","map":"{\"version\":3}"}"""
        override fun link(paths: Array<String>, codes: Array<String>, maps: Array<String>): String {
            linked += paths.toList()
            return """{"ok":true,"bundle":"b","map":"{}","warnings":[]}"""
        }
    }

    private val compiler = FakeCompiler()
    private val timings = mutableListOf<String>()
    private val calls = CompilerCalls(compiler) { what, _ -> timings += what }

    @Test
    fun `compile answers with the compiler's reply, which fits the schema`() {
        val request = mapOf("path" to "lib/a.ts", "source" to "export const x: number = 1;")
        HostCallSchemas.assertValid("compiler.compile", "request", request)
        val reply = calls.compile(request)
        HostCallSchemas.assertValid("compiler.compile", "reply", reply)
        assertEquals(mapOf("ok" to true, "code" to "export const x = 1;\n", "map" to "{\"version\":3}"), reply)

        val broken = calls.compile(mapOf("path" to "lib/a.ts", "source" to "f(;"))
        HostCallSchemas.assertValid("compiler.compile", "reply", broken)
        assertEquals(2, ((broken as Map<*, *>)["errors"] as List<*>).let { (it[0] as Map<*, *>)["line"] })
    }

    @Test
    fun `link passes the modules in order and answers with the bundle`() {
        val request = mapOf("modules" to listOf(
            mapOf("path" to "App.tsx", "code" to "a", "map" to "{}"),
            mapOf("path" to "lib/a.ts", "code" to "b", "map" to "{}"),
        ))
        HostCallSchemas.assertValid("compiler.link", "request", request)
        val reply = calls.link(request)
        HostCallSchemas.assertValid("compiler.link", "reply", reply)
        assertEquals(listOf(listOf("App.tsx", "lib/a.ts")), compiler.linked)
        assertEquals(listOf("compiler.link 2 modules"), timings)
    }
}
