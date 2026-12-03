package dev.morph0.bridge

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * The Capabilities that ask the user before their first use (packages/contracts `CAPABILITIES` less
 * `storage`, which is always granted).
 */
val PROMPTING: List<String> = listOf("network", "sms.read", "sensors", "location")

/** A Capability's consent state for one Mini App (host-calls.json `grantState`). */
enum class GrantState(val wire: String) {
    /** Never asked, or the user chose Not now: the next call asks. */
    ASK("ask"),
    GRANTED("granted"),
    DENIED("denied");

    companion object {
        fun of(wire: String): GrantState = entries.firstOrNull { it.wire == wire } ?: throw IllegalArgumentException("bad grant state")
    }
}

/**
 * Why a Bridge call was refused: a `CapabilityError` as the Mini App gets it. [message] is written for
 * the Agent, which reads it in the console and in errors.
 */
data class CapabilityFailure(val code: String, val capability: String, val message: String) {
    /** The Bridge's shaped failure reply (host-calls.json `bridgeFailure`). */
    fun reply(): Map<String, Any?> = mapOf("ok" to false, "error" to mapOf("code" to code, "capability" to capability, "message" to message))

    companion object {
        fun undeclared(capability: String) = CapabilityFailure(
            "undeclared", capability,
            "\"$capability\" is not declared: add \"$capability\" to this Mini App's capabilities in app.json, then call it again.",
        )
        fun denied(capability: String) = CapabilityFailure(
            "denied", capability,
            "The user denied \"$capability\" to this Mini App (or turned it off in settings). Work without it; the user can allow it in Morph0's settings.",
        )
        fun notNow(capability: String) = CapabilityFailure(
            "denied", capability,
            "The user chose Not now for \"$capability\". It is asked again the next time this Mini App runs.",
        )
        fun revoked(capability: String) = CapabilityFailure(
            "revoked", capability,
            "\"$capability\" was turned off in Morph0's settings while this call was running. The Mini App keeps running without it.",
        )
        fun osDenied(capability: String) = CapabilityFailure(
            "os_denied", capability,
            "Android refused the permission \"$capability\" needs. The user can allow it in Android's App info for Morph0.",
        )
    }
}

/**
 * Every Mini App's consent, by app id: a Draft and its Stable share it, so a Draft never asks again for
 * what its app already has. Only answers are kept (`granted`, `denied`); `ask` is the absence of one.
 * One line per answer in [file] (`<app>\t<capability>\t<state>`), replaced atomically on each change.
 */
class ConsentStore(private val file: File) {
    private val grants: MutableMap<String, MutableMap<String, GrantState>> = load()

    @Synchronized
    fun get(app: String, capability: String): GrantState = grants[app]?.get(capability) ?: GrantState.ASK

    @Synchronized
    fun all(app: String): Map<String, GrantState> = PROMPTING.associateWith { get(app, it) }

    /** Saved first: a failed save changes nothing, in memory or on disk. */
    @Synchronized
    fun set(app: String, capability: String, state: GrantState) {
        require(capability in PROMPTING) { "not a prompting Capability" }
        val next = grants.mapValuesTo(linkedMapOf()) { LinkedHashMap(it.value) }
        val answers = next.getOrPut(app) { linkedMapOf() }
        if (state == GrantState.ASK) answers.remove(capability) else answers[capability] = state
        if (answers.isEmpty()) next.remove(app)
        save(next)
        grants.clear()
        grants.putAll(next)
    }

    @Synchronized
    fun forget(app: String) {
        if (app !in grants) return
        save(grants.filterKeys { it != app })
        grants.remove(app)
    }

    private fun load(): MutableMap<String, MutableMap<String, GrantState>> {
        val out = linkedMapOf<String, MutableMap<String, GrantState>>()
        if (!file.isFile) return out
        for (line in file.readLines()) {
            val parts = line.split('\t')
            if (parts.size != 3 || parts[1] !in PROMPTING) continue
            val state = GrantState.entries.firstOrNull { it.wire == parts[2] } ?: continue
            if (state != GrantState.ASK) out.getOrPut(parts[0]) { linkedMapOf() }[parts[1]] = state
        }
        return out
    }

    private fun save(grants: Map<String, Map<String, GrantState>>) {
        file.parentFile?.mkdirs()
        val text = buildString {
            for ((app, answers) in grants) for ((capability, state) in answers) append("$app\t$capability\t${state.wire}\n")
        }
        val tmp = File(file.parentFile, ".${file.name}.${System.nanoTime()}.tmp")
        try {
            tmp.writeText(text)
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        } catch (e: IOException) {
            throw IOException("could not save consent", e)
        } finally {
            tmp.delete()
        }
    }
}

/**
 * Android's own permissions behind a Capability: the Activity in the app, a fake in tests. Morph0 never
 * revokes one (that kills the whole Host process); it only checks and asks.
 *
 * Each method takes a Capability's name, or the key of one call's own permission when the call needs
 * more than its Capability does ([STEPS_PERMISSION]: `sensors.steps` needs Physical activity, a sensor
 * watch needs nothing).
 */
interface OsPermissions {
    /** Whether [capability] needs an Android runtime permission at all (`network` doesn't). */
    fun needs(capability: String): Boolean
    fun granted(capability: String): Boolean
    /** Shows Android's dialog (or not, when Android refuses without one); [done] hears the outcome, on any thread. */
    fun request(capability: String, done: (Boolean) -> Unit)
}

/** For a Host with no Capability needing an Android permission (and for tests of the ones that don't). */
object NoOsPermissions : OsPermissions {
    override fun needs(capability: String) = false
    override fun granted(capability: String) = true
    override fun request(capability: String, done: (Boolean) -> Unit) = done(true)
}

/**
 * Capability consent, for every Mini App and every Capability (#33). A Bridge call asks its view's
 * [MiniAppSession] to [MiniAppSession.check] its Capability first:
 *
 * - not declared in app.json: `undeclared` at once, no prompt;
 * - `storage`: always allowed;
 * - denied (Deny, or off in settings): `denied`;
 * - never asked: the Host is sent `bridge.consent.request` and the call waits for the user's answer
 *   ([answer]). Calls for the same app and Capability meanwhile wait on the same prompt.
 *   Allow is remembered, then Android's own dialog follows only when the Capability [OsPermissions.needs]
 *   one; Not now refuses `denied` for this run of the view only (the next run asks again); Deny is
 *   remembered;
 * - granted: Android's permission is checked again on every call (and asked for when missing);
 *   refused, it's `os_denied` and the Host is sent `bridge.osDenied` (its onboarding).
 *
 * The settings toggles ([set]) take effect at once: turning a Capability off ends its in-flight calls
 * with `revoked` ([MiniAppSession.track]); the Mini App keeps running and Android's permission is
 * never touched.
 *
 * Thread-safe: views call from the UI thread, transports finish on theirs. Callbacks run outside the lock.
 */
class CapabilityGate(
    private val store: ConsentStore,
    private val os: OsPermissions,
    /** An event to the Host's view (`bridge.consent.request`, `bridge.osDenied`). */
    private val send: (String, Map<String, Any?>) -> Unit,
) {
    private class Waiter(val session: MiniAppSession, val permission: String, val done: (CapabilityFailure?) -> Unit)
    private class Prompt(val id: String, val app: String, val capability: String) {
        val waiters = mutableListOf<Waiter>()
    }
    private class Tracked(val session: MiniAppSession, val capability: String, val onRevoked: (CapabilityFailure) -> Unit)

    private val lock = Any()
    private val prompts = linkedMapOf<String, Prompt>()
    private val tracked = mutableSetOf<Tracked>()
    private var nextId = 0

    /** A view's run of a Mini App: [declared] is what its app.json declares, as the view was opened with. */
    fun session(app: String, declared: Collection<String>): MiniAppSession = MiniAppSession(this, app, declared.toSet())

    /** Whether a consent prompt is waiting for the user (the Host's dialog is up). */
    fun prompting(): Boolean = synchronized(lock) { prompts.isNotEmpty() }

    /** `bridge.consent.answer`: `allow`, `not_now` or `deny`. An unknown or answered id is ignored. */
    fun answer(requestId: String, answer: String) {
        require(answer == "allow" || answer == "not_now" || answer == "deny") { "bad answer" }
        // Remembered before the prompt goes, so a call in between never asks twice.
        val (prompt, waiters) = synchronized(lock) {
            val prompt = prompts.remove(requestId) ?: return
            when (answer) {
                "allow" -> store.set(prompt.app, prompt.capability, GrantState.GRANTED)
                "deny" -> store.set(prompt.app, prompt.capability, GrantState.DENIED)
                else -> prompt.waiters.forEach { it.session.notNow(prompt.capability) }
            }
            prompt to prompt.waiters.toList()
        }
        when (answer) {
            "allow" -> allowed(prompt.app, prompt.capability, waiters)
            "not_now" -> waiters.forEach { it.done(CapabilityFailure.notNow(prompt.capability)) }
            else -> waiters.forEach { it.done(CapabilityFailure.denied(prompt.capability)) }
        }
    }

    /** `bridge.grants.get`: every prompting Capability's state. */
    fun grants(app: String): Map<String, GrantState> = store.all(app)

    /**
     * `bridge.grants.set`: the settings toggle. Anything but granted ends the app's in-flight calls of
     * [capability] with `revoked`, and answers a prompt waiting for it.
     */
    fun set(app: String, capability: String, state: GrantState) {
        val (ended, prompt) = synchronized(lock) {
            store.set(app, capability, state)
            val ended = if (state == GrantState.GRANTED) emptyList() else tracked.filter { it.session.app == app && it.capability == capability }.also { tracked.removeAll(it.toSet()) }
            val prompt = if (state == GrantState.ASK) null else prompts.values.firstOrNull { it.app == app && it.capability == capability }?.also { prompts.remove(it.id) }
            ended to prompt?.let { it to it.waiters.toList() }
        }
        ended.forEach { it.onRevoked(CapabilityFailure.revoked(capability)) }
        prompt?.let { (_, waiters) ->
            if (state == GrantState.GRANTED) allowed(app, capability, waiters)
            else waiters.forEach { it.done(CapabilityFailure.denied(capability)) }
        }
    }

    /** `bridge.forget`: a deleted Mini App's consent goes with it. */
    fun forget(app: String) = store.forget(app)

    internal fun check(session: MiniAppSession, capability: String, permission: String, done: (CapabilityFailure?) -> Unit) {
        if (capability == "storage") return done(null)
        if (capability !in session.declared || capability !in PROMPTING) return done(CapabilityFailure.undeclared(capability))
        // Decided under the lock, so a call racing an answer never opens a second prompt.
        val (state, prompt) = synchronized(lock) {
            val state = store.get(session.app, capability)
            if (state != GrantState.ASK || session.saidNotNow(capability)) return@synchronized state to null
            val open = prompts.values.firstOrNull { it.app == session.app && it.capability == capability }
            val prompt = open ?: Prompt("c${++nextId}", session.app, capability).also { prompts[it.id] = it }
            prompt.waiters += Waiter(session, permission, done)
            state to prompt.takeIf { open == null }
        }
        when (state) {
            GrantState.DENIED -> done(CapabilityFailure.denied(capability))
            GrantState.GRANTED -> withOs(session.app, capability, permission, done)
            GrantState.ASK -> {
                if (prompt != null) send("bridge.consent.request", mapOf("requestId" to prompt.id, "app" to prompt.app, "capability" to capability))
                else if (session.saidNotNow(capability)) done(CapabilityFailure.notNow(capability))
            }
        }
    }

    internal fun track(session: MiniAppSession, capability: String, onRevoked: (CapabilityFailure) -> Unit): () -> Unit {
        val entry = Tracked(session, capability, onRevoked)
        synchronized(lock) { tracked += entry }
        return { synchronized(lock) { tracked -= entry } }
    }

    internal fun osDenied(app: String, capability: String): CapabilityFailure {
        send("bridge.osDenied", mapOf("app" to app, "capability" to capability))
        return CapabilityFailure.osDenied(capability)
    }

    internal fun close(session: MiniAppSession) {
        synchronized(lock) {
            tracked.removeAll { it.session === session }
            for (prompt in prompts.values) prompt.waiters.removeAll { it.session === session }
        }
    }

    /** A prompt's waiters after Allow: each call's Android permission, one dialog per permission. */
    private fun allowed(app: String, capability: String, waiters: List<Waiter>) {
        for ((permission, group) in waiters.groupBy { it.permission }) {
            withOs(app, capability, permission) { failure -> group.forEach { it.done(failure) } }
        }
    }

    /** Android's [permission] for a call of a granted Capability: checked, asked for when missing. */
    private fun withOs(app: String, capability: String, permission: String, done: (CapabilityFailure?) -> Unit) {
        if (!os.needs(permission) || os.granted(permission)) return done(null)
        os.request(permission) { granted ->
            if (granted) done(null)
            else {
                send("bridge.osDenied", mapOf("app" to app, "capability" to capability))
                done(CapabilityFailure.osDenied(capability))
            }
        }
    }
}

/**
 * One view's run of a Mini App, as the Bridge's calls see it: its app id, what it declares, and the
 * Capabilities the user said Not now to during this run.
 */
class MiniAppSession internal constructor(private val gate: CapabilityGate, val app: String, val declared: Set<String>) {
    private val notNow = mutableSetOf<String>()
    @Volatile private var closed = false

    /**
     * Answers [done] with null when [capability] may be used now, else why not. Possibly later (a prompt).
     * [permission] is the Android permission this call needs, when it isn't its Capability's own
     * ([OsPermissions]); it's re-checked on every call.
     */
    fun check(capability: String, permission: String = capability, done: (CapabilityFailure?) -> Unit) {
        if (closed) return done(CapabilityFailure.revoked(capability))
        gate.check(this, capability, permission, done)
    }

    /**
     * Registers an in-flight call or watch of [capability]: [onRevoked] hears it turned off in settings
     * (at most once). Returns the unregister, for when it ends by itself.
     */
    fun track(capability: String, onRevoked: (CapabilityFailure) -> Unit): () -> Unit = gate.track(this, capability, onRevoked)

    /**
     * Android refused [capability]'s permission after [check] allowed it (pulled meanwhile): the Host is
     * sent `bridge.osDenied`, as when the check itself finds it refused. Returns the `os_denied` failure.
     */
    fun osDenied(capability: String): CapabilityFailure = gate.osDenied(app, capability)

    /** The view is gone: its waits and in-flight calls are forgotten. */
    fun close() {
        closed = true
        gate.close(this)
    }

    @Synchronized internal fun notNow(capability: String) { notNow += capability }
    @Synchronized internal fun saidNotNow(capability: String) = capability in notNow
}
