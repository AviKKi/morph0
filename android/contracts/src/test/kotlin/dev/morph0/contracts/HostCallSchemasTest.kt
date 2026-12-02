package dev.morph0.contracts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Kotlin's validator agrees with TS's on the shared examples (packages/contracts/schemas): every valid
 * example passes, every invalid one fails. TS runs the same file in test/host-calls.test.ts.
 */
class HostCallSchemasTest {
    @Suppress("UNCHECKED_CAST")
    private val examples = (Json.parse(resource("host-calls.examples.json")) as Map<String, Any?>)["examples"] as Map<String, Map<String, Map<String, List<Any?>>>>

    @Test
    fun `every message has examples and every example names a message`() {
        assertEquals(HostCallSchemas.names.sorted(), examples.keys.sorted())
    }

    @Test
    fun `valid examples pass and invalid ones fail, for every message part`() {
        for ((name, parts) in examples) {
            val expected = if (HostCallSchemas.kind(name) == "call") listOf("request", "reply") else listOf("data")
            assertEquals(name, expected.sorted(), parts.keys.sorted())
            for ((part, sets) in parts) {
                for (value in sets.getValue("valid")) {
                    assertEquals("$name $part ${Json.stringify(value)}", emptyList<String>(), HostCallSchemas.validate(name, part, value))
                }
                for (value in sets.getValue("invalid")) {
                    assertTrue("$name $part should reject ${Json.stringify(value)}", HostCallSchemas.validate(name, part, value).isNotEmpty())
                }
            }
        }
    }

    @Test
    fun `values as Kotlin handlers build them validate too`() {
        assertEquals(emptyList<String>(), HostCallSchemas.validate("host.ping", "reply", mapOf("pong" to true, "shell" to "android-shell 1")))
        assertEquals(emptyList<String>(), HostCallSchemas.validate("morph0.sensors.steps", "reply", mapOf("ok" to true, "value" to 42)))
        assertEquals(emptyList<String>(), HostCallSchemas.validate("morph0.sensors.steps", "reply", mapOf("ok" to true, "value" to 42.0)))
        assertTrue(HostCallSchemas.validate("morph0.sensors.steps", "reply", mapOf("ok" to true, "value" to 4.5)).isNotEmpty())
        assertEquals(emptyList<String>(), HostCallSchemas.validate("morph0.sms.query", "reply", mapOf("ok" to true, "value" to listOf(mapOf("id" to "1", "from" to "A", "date" to 1L, "body" to "")))))
    }

    @Test
    fun `error texts match the TS validator's`() {
        val schema = Json.parse("""{"type":"object","required":["name","size"],"additionalProperties":false,"properties":{"name":{"type":"string","minLength":1},"size":{"type":"integer","minimum":0}}}""")
        assertEquals(emptyList<String>(), SchemaValidator.validate(schema, mapOf("name" to "a", "size" to 3)))
        assertEquals(listOf("$.size: expected integer"), SchemaValidator.validate(schema, mapOf("name" to "a", "size" to 1.5)))
        assertEquals(listOf("$.name: shorter than 1"), SchemaValidator.validate(schema, mapOf("name" to "", "size" to 1)))
        assertEquals(listOf("$: missing size"), SchemaValidator.validate(schema, mapOf("name" to "a")))
        assertEquals(listOf("$: unexpected property extra"), SchemaValidator.validate(schema, mapOf("name" to "a", "size" to 1, "extra" to true)))
        assertEquals(listOf("$: expected object"), SchemaValidator.validate(schema, listOf<Any?>()))
        assertEquals(listOf("$[1]: expected number"), SchemaValidator.validate(Json.parse("""{"type":"array","items":{"type":"number"}}"""), listOf(1, "x")))
        assertEquals(listOf("""$: expected one of "a", "b""""), SchemaValidator.validate(Json.parse("""{"enum":["a","b"]}"""), "c"))
    }

    @Test
    fun `assertValid throws with every problem, and unknown names are errors`() {
        val e = assertThrows(IllegalArgumentException::class.java) { HostCallSchemas.assertValid("files.read", "request", mapOf("path" to "../x")) }
        assertTrue(e.message!!, e.message!!.startsWith("files.read request: $.path: does not match"))
        assertThrows(IllegalArgumentException::class.java) { HostCallSchemas.validate("host.nope", "request", null) }
        assertThrows(IllegalArgumentException::class.java) { SchemaValidator.validate(Json.parse("""{"format":"email"}"""), "a") }
        assertThrows(IllegalArgumentException::class.java) { Json.parse("""{"a": [1, 2""") }
    }

    private fun resource(name: String) = javaClass.classLoader!!.getResource(name)!!.readText()
}
