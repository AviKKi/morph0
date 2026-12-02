package dev.morph0.shell

/** The "Morph0 is working…" foreground service, as Android runs it ([AndroidTurnService]); a fake in tests. */
interface TurnServiceHost {
    /** Starts the service; throws when Android refuses (a foreground service started from the background). */
    fun start()
    fun stop()
}

/**
 * Runs the turn service exactly while the Host says a turn is in flight (#26), so Android keeps the
 * process, and the Host's JS thread streaming the turn, alive while the Host is in the background.
 * The Host counts its turns across Conversations; this only follows its last word. [release] stops it
 * with the Host's view: a turn can't outlive the view whose JS runs it. So when Android destroys the
 * Activity but keeps the process (or the user swipes Morph0 away), the turn ends there and its
 * Conversation offers "Continue?", as after a process kill.
 */
class TurnForeground(private val service: TurnServiceHost) {
    @Volatile
    var running = false
        private set
    private var released = false

    @Synchronized
    fun set(running: Boolean) {
        if (released || running == this.running) return
        if (running) service.start() else service.stop()
        this.running = running
    }

    @Synchronized
    fun release() {
        set(false)
        released = true
    }
}

/** `shell.turnService`: the Host's JS starts (running) or stops the turn service. */
fun registerTurnServiceCalls(router: HostCallRouter, foreground: TurnForeground) {
    router.register("shell.turnService") { data, reply ->
        val running = (data as? Map<*, *>)?.get("running")
        require(running is Boolean) { "running must be a boolean" }
        foreground.set(running)
        reply.resolve(null)
    }
}
