package dev.morph0.runtime

import org.junit.Assert.assertEquals
import org.junit.Test

/** NSH's own warnings out of `logcat -v epoch -s nsh:W` (#32): the parse, without a device. */
class NativeWarningsTest {
    private val log = listOf(
        "--------- beginning of main",
        "1733212340.100  4242  4242 W nsh     : nsh_core::core::classes: unknown classes: shadow-glow",
        "1733212345.120  4242  4242 W nsh     : nsh_core::core::classes: unknown classes: shadow-glow text-huge",
        "1733212345.130  4242  4251 E nsh     : js: uncaught exception: Error: boom",
        "1733212345.140  4242  4242 W nsh     : nsh_platform_android::component: native component `Chart` is not registered: names under `nsh/` are NSH's",
        "1733212345.150  4242  4242 W nsh     : nsh_core::core::classes: unknown classes: shadow-glow text-huge",
        "1733212349.000  4242  4242 W nsh     : nsh_core::core::classes: unknown classes: after-the-run",
        "not a log line",
    )

    @Test
    fun `keeps the warnings logged during the run, without their Rust target, each once`() {
        assertEquals(
            listOf(
                "[nsh] unknown classes: shadow-glow text-huge",
                "[nsh] native component `Chart` is not registered: names under `nsh/` are NSH's",
            ),
            NativeWarnings.parse(log, sinceMs = 1733212345_000, untilMs = 1733212348_000),
        )
    }

    @Test
    fun `errors are not warnings (a thrown error is the run's runtime error), and nothing logged means none`() {
        assertEquals(emptyList<String>(), NativeWarnings.parse(log.filter { " E " in it }, 0, Long.MAX_VALUE))
        assertEquals(emptyList<String>(), NativeWarnings.parse(emptyList(), 0, Long.MAX_VALUE))
    }

    @Test
    fun `a flood of warnings is capped`() {
        val many = (1..200).map { "1733212345.${(it % 900 + 100)}  1  1 W nsh     : t: warning $it" }
        assertEquals(NativeWarnings.MAX, NativeWarnings.parse(many, 0, Long.MAX_VALUE).size)
    }

    @Test
    fun `LogcatWarnings reads this process's nsh warnings since the run began, off the views' thread, and posts them back`() {
        val commands = mutableListOf<List<String>>()
        val background = mutableListOf<Runnable>()
        val posted = mutableListOf<Runnable>()
        val logcat = LogcatWarnings({ posted += it }, pid = 4242, background = { background += it }) { command -> commands += command; log }
        var got: List<String>? = null
        logcat.during(1733212345_000, 1733212348_000) { got = it }
        assertEquals(null, got)
        background.single().run()
        assertEquals(listOf("logcat", "-d", "-v", "epoch", "--pid=4242", "-T", "1733212345.000", "-s", "nsh:W"), commands.single())
        assertEquals(null, got)
        posted.single().run()
        assertEquals(2, got!!.size)
    }

    @Test
    fun `a logcat that can't run gives no warnings`() {
        var got: List<String>? = null
        LogcatWarnings({ it.run() }, pid = 1, background = { it.run() }) { throw java.io.IOException("no logcat") }.during(0, 1) { got = it }
        assertEquals(emptyList<String>(), got)
    }

    @Test
    fun `reads the format logcat prints on the emulator (leading spaces, -v epoch)`() {
        val captured = listOf(
            "--------- beginning of main",
            "         1796256937.541 16641 16763 E nsh     : js: uncaught exception: Error: Demo crash after 2 taps",
            "         1796256937.600 16641 16707 W nsh     : nsh_core::core::classes: unknown classes: shadow-glow",
        )
        assertEquals(listOf("[nsh] unknown classes: shadow-glow"), NativeWarnings.parse(captured, 1796256937_000, 1796256938_000))
    }
}
