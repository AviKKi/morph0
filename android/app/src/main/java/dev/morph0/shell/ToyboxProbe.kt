package dev.morph0.shell

import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException

/**
 * Which Toybox adapters work on this device (spec §5; plan B §1.8). Each adapter has golden cases: its real argv
 * (built by [ArgvBuilder], so the probe checks the very argv shape a request gets), an input fed on stdin and the
 * exact output and exit code Toybox 0.8.12 gives (plan §0.1). An adapter is on iff all its cases match. Run from
 * the app process (never `adb shell`, a different identity), once per OS build ([CapabilityCache]).
 */
object ToyboxProbe {
    /** Part of the cache key: a new table here re-probes. */
    const val PROBE_VERSION = 1

    class Golden(val request: CommandRequest, val stdin: String, val stdout: String, val exit: Int)

    private const val ANY = "x"

    val GOLDENS: Map<String, List<Golden>> = mapOf(
        "grep" to listOf(
            Golden(GrepRequest(ANY, listOf("alp")), "alpha\nbeta\n", "1:alpha\n", 0),
            // No match is exit 1, nothing printed (and -c prints 0, exit 1).
            Golden(GrepRequest(ANY, listOf("zzz")), "alpha\nbeta\n", "", 1),
            Golden(GrepRequest(ANY, listOf("zzz"), count = true), "alpha\n", "0\n", 1),
            Golden(GrepRequest(ANY, listOf("^b.t", "-r"), regex = true), "alpha\nbeta\n-r\n", "2:beta\n3:-r\n", 0),
        ),
        "head" to listOf(Golden(HeadRequest(ANY, 2, null), "a\nb\nc\n", "a\nb\n", 0)),
        "tail" to listOf(
            Golden(TailRequest(ANY, 2, null, null), "a\nb\nc\n", "b\nc\n", 0),
            Golden(TailRequest(ANY, null, null, 2), "a\nb\nc\n", "b\nc\n", 0),
        ),
        "wc" to listOf(Golden(WcRequest(ANY, "lines"), "a\nb\n", "2\n", 0)),
        "sort" to listOf(Golden(SortRequest(ANY, numeric = true), "10\n9\n", "9\n10\n", 0)),
        "uniq" to listOf(Golden(UniqRequest(ANY, count = true), "a\na\nb\n", "2 a\n1 b\n", 0)),
        "cut" to listOf(Golden(CutRequest(ANY, ',', listOf(FieldRange(2, 2)), null, false), "a,b,c\n", "b\n", 0)),
        "tr" to listOf(Golden(TrRequest(ANY, "a", null, delete = true, squeeze = false, complement = false), "banana\n", "bnn\n", 0)),
        "sha256sum" to listOf(Golden(Sha256Request(ANY), "abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  -\n", 0)),
        "base64" to listOf(Golden(Base64Request(ANY), "hello\n", "aGVsbG8K\n", 0)),
    )

    /**
     * Runs every golden case. A missing binary or an exec the OS refuses ([IOException]) turns every adapter
     * off, as a wrong answer turns off its own.
     */
    fun probe(runner: ProcessRunner, clock: Clock = Clock.SYSTEM, perCaseMs: Long = 2_000): ToyboxCapabilities {
        val adapters = sortedMapOf<String, Boolean>()
        for ((adapter, cases) in GOLDENS) {
            adapters[adapter] = cases.all { golden ->
                val outcome = try {
                    runner.run(ArgvBuilder.build(golden.request), ByteArrayInputStream(golden.stdin.toByteArray()), clock.nanoTime() + perCaseMs * 1_000_000, { false })
                } catch (e: IOException) {
                    return ToyboxCapabilities.NONE
                }
                outcome.killedBy == null && outcome.exitCode == golden.exit && normalize(String(outcome.stdout, Charsets.UTF_8)) == normalize(golden.stdout)
            }
        }
        return ToyboxCapabilities(VERSION, adapters.filterValues { it }.keys, adapters)
    }

    /** Toybox pads some counts (`uniq -c`, `wc`) with spaces: compared with each line's spacing collapsed. */
    fun normalize(text: String): String = text.lines().joinToString("\n") { it.trim().replace(Regex(" +"), " ") }

    /** The release the goldens were taken from (plan §0.1); the cache keeps it for logs. */
    const val VERSION = "toybox 0.8.12-android"
}

/**
 * The probe's answer, kept in [file] while [key] stays the same (`Build.FINGERPRINT`, Toybox's size and mtime,
 * from MainActivity; plus [ToyboxProbe.PROBE_VERSION]). A missing, corrupt or stale file re-probes. A probe
 * that found no Toybox at all isn't kept: the next process tries again.
 */
class CapabilityCache(private val file: File, private val key: () -> String) {
    private val fullKey by lazy { "${key()}|probe${ToyboxProbe.PROBE_VERSION}" }

    fun load(probe: () -> ToyboxCapabilities): ToyboxCapabilities {
        read()?.let { return it }
        val caps = probe()
        if (caps.adapters().isNotEmpty()) write(caps)
        return caps
    }

    private fun read(): ToyboxCapabilities? = try {
        if (!file.isFile) null else {
            val json = JSONObject(file.readText())
            if (json.getString("key") != fullKey) null else {
                val adapters = json.getJSONObject("adapters")
                val map = adapters.keys().asSequence().associateWith { adapters.getJSONObject(it).getBoolean("ok") }
                val applets = json.getJSONArray("applets").let { a -> (0 until a.length()).map { a.getString(it) }.toSet() }
                ToyboxCapabilities(json.optString("version").ifEmpty { null }, applets, map)
            }
        }
    } catch (e: Exception) {
        null
    }

    private fun write(caps: ToyboxCapabilities) {
        try {
            val json = JSONObject()
                .put("key", fullKey)
                .put("version", caps.version ?: "")
                .put("applets", org.json.JSONArray(caps.applets.sorted()))
                .put("adapters", JSONObject().apply { for ((name, ok) in caps.adapters()) put(name, JSONObject().put("ok", ok)) })
            file.parentFile?.mkdirs()
            val part = File(file.parentFile, "${file.name}.part")
            part.writeText(json.toString())
            if (!part.renameTo(file)) part.delete()
        } catch (e: Exception) {
        }
    }
}
