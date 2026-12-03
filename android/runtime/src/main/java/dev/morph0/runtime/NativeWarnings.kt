package dev.morph0.runtime

import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * NSH's own warnings (#32): what NSH's Rust side logs with `log::warn!` (unknown Tailwind classes, a
 * native component that isn't registered, …) goes to logcat under the tag `nsh`, never to a view's JS
 * console. run_draft forwards the ones logged while a Draft ran ([HiddenRuns]), so the Agent sees them.
 *
 * [during] gets the warnings logged between two times (ms since epoch), already cut to one line of text
 * each (`[nsh] unknown classes: shadow-glow`), and hands them to `done`, on whatever thread it likes.
 * All views share the process and logcat can't tell them apart, so a warning another view logged in that
 * window (the Host's own, a Mini App on screen, another hidden run) comes along too. The Host's UI is
 * fixed and logs none in practice; a Mini App on screen while a Draft runs is rare.
 */
fun interface NativeWarnings {
    fun during(sinceMs: Long, untilMs: Long, done: (List<String>) -> Unit)

    companion object {
        /** No warnings: tests, and wherever logcat isn't readable. */
        val NONE = NativeWarnings { _, _, done -> done(emptyList()) }

        /** The most warnings one run forwards. */
        const val MAX = 50

        private val LINE = Regex("""^\s*(\d+)\.(\d{3})\d*\s+\d+\s+\d+\s+([VDIWEF])\s+nsh\s*:\s?(.*)$""")
        /** The Rust target NSH's Android logger always puts first (`nsh_core::core::classes: `, `js: `). */
        private val TARGET = Regex("""^[A-Za-z_][\w:]*:\s""")

        /**
         * The warnings in `logcat -v epoch` [lines] logged from [sinceMs] to [untilMs]: level W of tag
         * `nsh`, without their Rust target, each text once, at most [MAX].
         */
        fun parse(lines: List<String>, sinceMs: Long, untilMs: Long): List<String> {
            val seen = LinkedHashSet<String>()
            for (line in lines) {
                val m = LINE.matchEntire(line) ?: continue
                val (seconds, millis, level, text) = m.destructured
                if (level != "W") continue
                val at = seconds.toLong() * 1000 + millis.toLong()
                if (at < sinceMs || at > untilMs) continue
                seen += "[nsh] ${text.replaceFirst(TARGET, "").trim()}"
                if (seen.size >= MAX) break
            }
            return seen.toList()
        }
    }
}

/**
 * [NativeWarnings] from the app's own logcat (an app reads its own process's logs without a permission):
 * `logcat -d -v epoch --pid=<this process> -s nsh:W`, run on [background] (a thread of its own by
 * default, so it never holds up file calls), the result posted with [post] (back to the views' thread). A
 * logcat that can't be run, or takes over [TIMEOUT_S] s, gives no warnings.
 */
class LogcatWarnings(
    private val post: (Runnable) -> Unit,
    private val pid: Int,
    private val background: Executor = Executors.newSingleThreadExecutor { Thread(it, "morph0-logcat").apply { isDaemon = true } },
    private val read: (List<String>) -> List<String> = ::exec,
) : NativeWarnings {
    override fun during(sinceMs: Long, untilMs: Long, done: (List<String>) -> Unit) {
        background.execute {
            val since = "%d.%03d".format(sinceMs / 1000, sinceMs % 1000)
            val lines = runCatching { read(listOf("logcat", "-d", "-v", "epoch", "--pid=$pid", "-T", since, "-s", "nsh:W")) }.getOrDefault(emptyList())
            val warnings = NativeWarnings.parse(lines, sinceMs, untilMs)
            post(Runnable { done(warnings) })
        }
    }

    companion object {
        const val TIMEOUT_S = 3L

        private fun exec(command: List<String>): List<String> {
            val process = ProcessBuilder(command).redirectErrorStream(true).start()
            // `-d` dumps and exits; one that hangs is ended, and its reader with it.
            val watchdog = Executors.newSingleThreadScheduledExecutor { Thread(it, "morph0-logcat-watchdog").apply { isDaemon = true } }
            watchdog.schedule({ process.destroyForcibly() }, TIMEOUT_S, TimeUnit.SECONDS)
            try {
                val lines = process.inputStream.bufferedReader().use { it.readLines() }
                return if (process.waitFor(TIMEOUT_S, TimeUnit.SECONDS) && process.exitValue() == 0) lines else emptyList()
            } finally {
                watchdog.shutdownNow()
            }
        }
    }
}
