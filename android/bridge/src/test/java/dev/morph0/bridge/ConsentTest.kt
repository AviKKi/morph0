package dev.morph0.bridge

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
 * Capability consent (#33), for every prompting Capability: each consent state against each
 * `CapabilityError` code, the prompt's answers, settings toggles while calls are in flight, Android's
 * permission after Allow, and a Draft sharing its app's grants. Events to the Host and the Host's
 * consent calls are checked against packages/contracts schemas/host-calls.json.
 */
class ConsentTest {
    @get:Rule val tmp = TemporaryFolder()

    private val file by lazy { File(tmp.root, "bridge/grants.tsv") }

    /** Android's permissions, faked: which Capabilities need one, which are granted, what the dialog answers. */
    private class FakeOs(val needing: Set<String> = emptySet()) : OsPermissions {
        val granted = mutableSetOf<String>()
        var dialogAnswer = true
        val requests = mutableListOf<String>()
        override fun needs(capability: String) = capability in needing
        override fun granted(capability: String) = capability in granted
        override fun request(capability: String, done: (Boolean) -> Unit) {
            requests += capability
            if (dialogAnswer) granted += capability
            done(dialogAnswer)
        }
    }

    private inner class World(val os: FakeOs = FakeOs()) {
        val events = mutableListOf<Pair<String, Map<String, Any?>>>()
        val gate = CapabilityGate(ConsentStore(file), os) { name, data ->
            HostCallSchemas.assertValid(name, "data", data)
            events += name to data
        }
        val calls = ConsentCalls(gate)

        fun prompts() = events.filter { it.first == "bridge.consent.request" }.map { it.second }
        fun lastPromptId() = prompts().last()["requestId"] as String

        /** The Host's call, schema-checked both ways. */
        fun host(name: String, data: Any?): Any? {
            HostCallSchemas.assertValid(name, "request", data)
            val reply = when (name) {
                "bridge.consent.answer" -> calls.answer(data)
                "bridge.grants.get" -> calls.get(data)
                "bridge.grants.set" -> calls.set(data)
                "bridge.forget" -> calls.forget(data)
                else -> error(name)
            }
            HostCallSchemas.assertValid(name, "reply", reply)
            return reply
        }

        fun answer(answer: String) = host("bridge.consent.answer", mapOf("requestId" to lastPromptId(), "answer" to answer))
        fun set(app: String, capability: String, state: String) = host("bridge.grants.set", mapOf("app" to app, "capability" to capability, "state" to state))
        @Suppress("UNCHECKED_CAST")
        fun grants(app: String) = (host("bridge.grants.get", mapOf("app" to app)) as Map<String, Any?>)["grants"]
    }

    /** A check's outcome: unset until it's answered, then null (allowed) or the failure. */
    private class Outcome {
        var answered = false
        var failure: CapabilityFailure? = null
    }

    private fun MiniAppSession.checked(capability: String): Outcome {
        val outcome = Outcome()
        check(capability) {
            assertFalse("answered twice", outcome.answered)
            outcome.answered = true
            outcome.failure = it
        }
        return outcome
    }

    private fun assertAllowed(outcome: Outcome) {
        assertTrue("not answered", outcome.answered)
        assertNull(outcome.failure)
    }

    private fun assertRefused(code: String, capability: String, outcome: Outcome) {
        assertTrue("not answered", outcome.answered)
        val failure = outcome.failure ?: throw AssertionError("allowed, expected $code")
        assertEquals(code, failure.code)
        assertEquals(capability, failure.capability)
        // Exactly the error a Bridge reply carries.
        HostCallSchemas.assertValid("morph0.network.fetch", "reply", failure.reply())
    }

    @Test
    fun `an undeclared Capability is refused at once, with no prompt, telling the Agent to declare it`() {
        for (capability in PROMPTING) {
            val w = World()
            val outcome = w.gate.session("budget", listOf("storage")).checked(capability)
            assertRefused("undeclared", capability, outcome)
            assertTrue(outcome.failure!!.message.contains("add \"$capability\" to this Mini App's capabilities in app.json"))
            assertEquals(emptyList<Any>(), w.events)
        }
    }

    @Test
    fun `storage is always allowed, declared or not, and never prompts`() {
        val w = World()
        assertAllowed(w.gate.session("budget", emptyList()).checked("storage"))
        assertEquals(emptyList<Any>(), w.events)
    }

    @Test
    fun `the first call asks the Host and waits, Allow lets it through and is remembered across restarts`() {
        for (capability in PROMPTING) {
            file.delete()
            val w = World()
            val session = w.gate.session("budget", listOf(capability))
            val outcome = session.checked(capability)
            assertFalse("the call waits for the answer", outcome.answered)
            assertEquals(listOf(mapOf("requestId" to w.lastPromptId(), "app" to "budget", "capability" to capability)), w.prompts())
            assertTrue(w.gate.prompting())

            w.answer("allow")
            assertAllowed(outcome)
            assertFalse(w.gate.prompting())
            assertAllowed(session.checked(capability))
            assertEquals(1, w.prompts().size)

            // A new Host process (a new gate over the same file) remembers it.
            val again = World()
            assertAllowed(again.gate.session("budget", listOf(capability)).checked(capability))
            assertEquals(emptyList<Any>(), again.events)
            assertEquals("granted", (again.grants("budget") as Map<*, *>)[capability])
        }
    }

    @Test
    fun `Not now refuses with denied for this run only, the next run asks again`() {
        for (capability in PROMPTING) {
            file.delete()
            val w = World()
            val run = w.gate.session("budget", listOf(capability))
            val outcome = run.checked(capability)
            w.answer("not_now")
            assertRefused("denied", capability, outcome)
            assertTrue(outcome.failure!!.message.contains("Not now"))

            assertRefused("denied", capability, run.checked(capability))
            assertEquals("no second prompt in the same run", 1, w.prompts().size)
            assertEquals("ask", (w.grants("budget") as Map<*, *>)[capability])

            val next = w.gate.session("budget", listOf(capability)).checked(capability)
            assertFalse(next.answered)
            assertEquals(2, w.prompts().size)
        }
    }

    @Test
    fun `Deny is remembered, later calls and later runs are denied without asking`() {
        for (capability in PROMPTING) {
            file.delete()
            val w = World()
            val outcome = w.gate.session("budget", listOf(capability)).checked(capability)
            w.answer("deny")
            assertRefused("denied", capability, outcome)

            val restarted = World()
            assertRefused("denied", capability, restarted.gate.session("budget", listOf(capability)).checked(capability))
            assertEquals(emptyList<Any>(), restarted.events)
            assertEquals("denied", (restarted.grants("budget") as Map<*, *>)[capability])
        }
    }

    @Test
    fun `calls made while the prompt is up share it and all hear the answer`() {
        val w = World()
        val shown = w.gate.session("budget", listOf("network"))
        val hidden = w.gate.session("budget", listOf("network"))
        val outcomes = listOf(shown.checked("network"), shown.checked("network"), hidden.checked("network"))
        assertEquals(1, w.prompts().size)
        w.answer("allow")
        outcomes.forEach(::assertAllowed)
    }

    @Test
    fun `apps are apart, one app's grant is not another's`() {
        val w = World()
        w.gate.session("budget", listOf("network")).checked("network")
        w.answer("allow")
        val other = w.gate.session("steps", listOf("network")).checked("network")
        assertFalse(other.answered)
        assertEquals("steps", w.prompts().last()["app"])
    }

    @Test
    fun `an answer to an unknown or already answered prompt is ignored`() {
        val w = World()
        val outcome = w.gate.session("budget", listOf("network")).checked("network")
        val id = w.lastPromptId()
        w.host("bridge.consent.answer", mapOf("requestId" to "nope", "answer" to "deny"))
        assertFalse(outcome.answered)
        w.answer("allow")
        w.host("bridge.consent.answer", mapOf("requestId" to id, "answer" to "deny"))
        assertAllowed(outcome)
        assertEquals("granted", (w.grants("budget") as Map<*, *>)["network"])
    }

    @Test
    fun `a settings toggle revokes live, in-flight calls end with revoked, later calls are denied, Android's permission is untouched`() {
        for (capability in PROMPTING) {
            file.delete()
            val os = FakeOs(needing = setOf(capability)).apply { granted += capability }
            val w = World(os)
            w.set("budget", capability, "granted")
            val session = w.gate.session("budget", listOf(capability))
            assertAllowed(session.checked(capability))

            val revoked = mutableListOf<CapabilityFailure>()
            session.track(capability) { revoked += it }
            val otherApp = mutableListOf<CapabilityFailure>()
            w.gate.session("steps", listOf(capability)).track(capability) { otherApp += it }

            w.set("budget", capability, "denied")
            assertEquals(listOf("revoked"), revoked.map { it.code })
            HostCallSchemas.assertValid("morph0.network.fetch", "reply", revoked.single().reply())
            assertEquals("another app's calls go on", emptyList<Any>(), otherApp)
            assertRefused("denied", capability, session.checked(capability))
            // Revoking never reaches Android: the permission stays, and nothing asked for it again.
            assertTrue(capability in os.granted)
            assertEquals(emptyList<String>(), os.requests)

            // On again: the same run may use it again, at once.
            w.set("budget", capability, "granted")
            assertAllowed(session.checked(capability))
            assertEquals(listOf("revoked"), revoked.map { it.code })
        }
    }

    @Test
    fun `a call that ended by itself is not revoked later`() {
        val w = World()
        w.set("budget", "network", "granted")
        val session = w.gate.session("budget", listOf("network"))
        val revoked = mutableListOf<CapabilityFailure>()
        val untrack = session.track("network") { revoked += it }
        untrack()
        w.set("budget", "network", "denied")
        assertEquals(emptyList<Any>(), revoked)
    }

    @Test
    fun `a settings toggle answers a prompt that is waiting`() {
        val w = World()
        val allowed = w.gate.session("budget", listOf("network")).checked("network")
        w.set("budget", "network", "granted")
        assertAllowed(allowed)
        val denied = w.gate.session("budget", listOf("location")).checked("location")
        w.set("budget", "location", "denied")
        assertRefused("denied", "location", denied)
        assertFalse(w.gate.prompting())
    }

    @Test
    fun `after Allow, Android's own dialog follows only for Capabilities that need one`() {
        val os = FakeOs(needing = setOf("sms.read", "location"))
        val w = World(os)
        for (capability in PROMPTING) {
            val outcome = w.gate.session("budget", listOf(capability)).checked(capability)
            w.answer("allow")
            assertAllowed(outcome)
        }
        assertEquals(listOf("sms.read", "location"), os.requests)
    }

    @Test
    fun `a call can need its own Android permission, steps asks Physical activity, a sensor watch asks nothing`() {
        val os = FakeOs(needing = setOf(STEPS_PERMISSION))
        val w = World(os)
        val session = w.gate.session("pedometer", listOf("sensors"))
        val watch = session.checked("sensors")
        w.answer("allow")
        assertAllowed(watch)
        assertEquals(emptyList<String>(), os.requests)

        os.dialogAnswer = false
        val steps = Outcome().also { o -> session.check("sensors", STEPS_PERMISSION) { o.answered = true; o.failure = it } }
        assertRefused("os_denied", "sensors", steps)
        assertEquals(listOf(STEPS_PERMISSION), os.requests)
        assertEquals(listOf(mapOf("app" to "pedometer", "capability" to "sensors")), w.events.filter { it.first == "bridge.osDenied" }.map { it.second })
        // Re-checked on every call: granted now, no dialog after that.
        os.dialogAnswer = true
        val again = Outcome().also { o -> session.check("sensors", STEPS_PERMISSION) { o.answered = true; o.failure = it } }
        assertAllowed(again)
        val third = Outcome().also { o -> session.check("sensors", STEPS_PERMISSION) { o.answered = true; o.failure = it } }
        assertAllowed(third)
        assertEquals(listOf(STEPS_PERMISSION, STEPS_PERMISSION), os.requests)
    }

    @Test
    fun `Android refusing after Allow is os_denied, tells the Host, and is asked again on the next call`() {
        for (capability in PROMPTING) {
            file.delete()
            val os = FakeOs(needing = setOf(capability)).apply { dialogAnswer = false }
            val w = World(os)
            val session = w.gate.session("budget", listOf(capability))
            val outcome = session.checked(capability)
            w.answer("allow")
            assertRefused("os_denied", capability, outcome)
            assertEquals(listOf(mapOf("app" to "budget", "capability" to capability)), w.events.filter { it.first == "bridge.osDenied" }.map { it.second })
            // The user's Allow stands: no Morph0 prompt again, but Android's permission is checked each call.
            assertEquals("granted", (w.grants("budget") as Map<*, *>)[capability])
            os.dialogAnswer = true
            assertAllowed(session.checked(capability))
            assertEquals(listOf(capability, capability), os.requests)
            assertEquals(1, w.prompts().size)
            // Once Android has it, no dialog at all.
            assertAllowed(session.checked(capability))
            assertEquals(2, os.requests.size)
        }
    }

    @Test
    fun `a Draft reuses its app's grants and asks only for newly declared Capabilities`() {
        val w = World()
        val stable = w.gate.session("budget", listOf("storage", "network"))
        stable.checked("network")
        w.answer("allow")

        // The Draft declares location too: network goes through at once; only location asks.
        val draft = w.gate.session("budget", listOf("storage", "network", "location"))
        assertAllowed(draft.checked("network"))
        val location = draft.checked("location")
        assertFalse(location.answered)
        assertEquals(listOf("network", "location"), w.prompts().map { it["capability"] })
        w.answer("allow")
        assertAllowed(location)
    }

    @Test
    fun `grants get reports every prompting Capability, forget drops a deleted app's`() {
        val w = World()
        assertEquals(mapOf("network" to "ask", "sms.read" to "ask", "sensors" to "ask", "location" to "ask"), w.grants("budget"))
        w.set("budget", "network", "granted")
        w.set("budget", "sensors", "denied")
        assertEquals(mapOf("network" to "granted", "sms.read" to "ask", "sensors" to "denied", "location" to "ask"), w.grants("budget"))
        w.host("bridge.forget", mapOf("app" to "budget"))
        assertEquals(mapOf("network" to "ask", "sms.read" to "ask", "sensors" to "ask", "location" to "ask"), World().grants("budget"))
    }

    @Test
    fun `a closed view's waiting calls are dropped, and its later calls end revoked`() {
        val w = World()
        val session = w.gate.session("budget", listOf("network"))
        val waiting = session.checked("network")
        session.close()
        w.answer("allow")
        assertFalse(waiting.answered)
        assertRefused("revoked", "network", session.checked("network"))
    }

    @Test
    fun `a garbled consent file is read as never asked, not as granted`() {
        file.parentFile.mkdirs()
        file.writeText("budget\tnetwork\tyes\nbudget\tcamera\tgranted\nnot a line\nbudget\tlocation\tdenied\n")
        val w = World()
        assertEquals(mapOf("network" to "ask", "sms.read" to "ask", "sensors" to "ask", "location" to "denied"), w.grants("budget"))
    }

    @Test
    fun `a consent change that can't be saved changes nothing`() {
        val dir = File(tmp.root, "readonly").apply { mkdirs() }
        val store = ConsentStore(File(dir, "grants.tsv"))
        store.set("budget", "network", GrantState.GRANTED)
        dir.setWritable(false)
        try {
            org.junit.Assert.assertThrows(Exception::class.java) { store.set("budget", "network", GrantState.DENIED) }
            assertEquals(GrantState.GRANTED, store.get("budget", "network"))
            assertEquals(GrantState.GRANTED, ConsentStore(File(dir, "grants.tsv")).get("budget", "network"))
        } finally {
            dir.setWritable(true)
        }
    }
}
