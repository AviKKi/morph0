package dev.morph0.runtime

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest

/** Where [PythonAssets] put the guest: [cwasm] for [PythonEngine.prepare], [pythonHome] for the `/python` mount. */
data class PythonPaths(val cwasm: File, val pythonHome: File)

/**
 * Extracts the Python guest from the APK's `assets/python/` (built by scripts/build-execution.sh) into
 * `noBackupFilesDir/python/<key>/`: persistent, not evictable, not backed up (Morph0_Harness_Expansion_Spec.md
 * §3.3; plan A1 §2.4). `<key>` is the manifest's content key, so a new APK with new assets extracts into a
 * new directory and the old one is deleted; an unchanged APK extracts once.
 *
 * Every file is hash-checked against `manifest.json` while it streams, so the extracted `python.cwasm`
 * (machine code Wasmtime trusts) is exactly the APK's. Extraction goes to `<key>.part/` and is renamed into
 * place only when complete, so a kill mid-copy leaves nothing half-written that looks finished.
 * Blocking (about 32 MB on first run): call off the UI thread.
 */
object PythonAssets {
    private const val DIR = "python"
    private const val COMPLETE = ".complete"
    private val KEY = Regex("[0-9a-f]{16}")

    fun ensure(context: Context): PythonPaths =
        extract({ name -> context.assets.open("$DIR/$name") }, File(context.noBackupFilesDir, DIR))

    /** [ensure] with the asset source and destination root as parameters, for JVM tests. */
    @Synchronized
    fun extract(open: (String) -> InputStream, root: File): PythonPaths {
        val manifest = JSONObject(open("manifest.json").use { it.readBytes().decodeToString() })
        val key = manifest.getString("key")
        check(KEY.matches(key)) { "python manifest has a bad key: $key" }
        val dir = File(root, key)
        if (!File(dir, COMPLETE).isFile) {
            val part = File(root, "$key.part")
            part.deleteRecursively()
            check(part.mkdirs()) { "cannot create $part" }
            val files = manifest.getJSONObject("files")
            for (name in files.keys()) {
                check(!name.startsWith("/") && name.split('/').none { it == ".." || it.isEmpty() }) { "python manifest has a bad path: $name" }
                val want = files.getJSONObject(name)
                val dest = File(part, name)
                dest.parentFile?.mkdirs()
                val (sha256, size) = open(name).use { input -> FileOutputStream(dest).use { output -> copyHashing(input, output) } }
                check(sha256 == want.getString("sha256") && size == want.getLong("size")) { "python asset $name is corrupt" }
            }
            File(part, COMPLETE).writeText(key)
            dir.deleteRecursively()
            check(part.renameTo(dir)) { "cannot move $part to $dir" }
        }
        root.listFiles()?.forEach { if (it.name != key) it.deleteRecursively() }
        return PythonPaths(cwasm = File(dir, "python.cwasm"), pythonHome = File(dir, "stdlib"))
    }

    /** Copies [input] to [output], synced to disk; returns its sha256 (hex) and size. */
    private fun copyHashing(input: InputStream, output: FileOutputStream): Pair<String, Long> {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        var size = 0L
        while (true) {
            val n = input.read(buffer)
            if (n < 0) break
            digest.update(buffer, 0, n)
            output.write(buffer, 0, n)
            size += n
        }
        output.fd.sync()
        return digest.digest().joinToString("") { "%02x".format(it) } to size
    }
}
