package dev.morph0.runtime

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest

/** The Python guest extracted from APK assets once per content key, hash-checked (plan A1 §2.4). */
class PythonAssetsTest {
    private val root: File = Files.createTempDirectory("python-assets").toFile()
    private val opened = mutableListOf<String>()

    @After fun cleanUp() { root.deleteRecursively() }

    private fun sha256(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }

    /** An asset source holding [files] and a manifest naming [key]; [corrupt] files are served with other bytes. */
    private fun assets(key: String, files: Map<String, String>, corrupt: Set<String> = emptySet()): (String) -> java.io.InputStream {
        val entries = files.entries.joinToString(",") { (name, body) ->
            """"$name":{"sha256":"${sha256(body.toByteArray())}","size":${body.length}}"""
        }
        val manifest = """{"python":"3.14.9","wasmtime":"48.0.11","target":"aarch64-linux-android","key":"$key","files":{$entries}}"""
        return { name ->
            opened += name
            val body = if (name == "manifest.json") manifest else files.getValue(name) + if (name in corrupt) "!" else ""
            ByteArrayInputStream(body.toByteArray())
        }
    }

    private val files = mapOf("python.cwasm" to "machine code", "stdlib/lib/python314.zip" to "zip", "LICENSE-cpython.txt" to "PSF")

    @Test
    fun `extracts every file under the key and returns the cwasm and python home`() {
        val paths = PythonAssets.extract(assets("0123456789abcdef", files), root)
        assertEquals(File(root, "0123456789abcdef/python.cwasm"), paths.cwasm)
        assertEquals(File(root, "0123456789abcdef/stdlib"), paths.pythonHome)
        assertEquals("machine code", paths.cwasm.readText())
        assertEquals("zip", File(paths.pythonHome, "lib/python314.zip").readText())
        assertEquals(listOf("0123456789abcdef"), root.list()!!.toList())
    }

    @Test
    fun `a second call with the same key copies nothing`() {
        PythonAssets.extract(assets("0123456789abcdef", files), root)
        opened.clear()
        PythonAssets.extract(assets("0123456789abcdef", files), root)
        assertEquals(listOf("manifest.json"), opened)
    }

    @Test
    fun `a new key replaces the old extraction and leftovers`() {
        PythonAssets.extract(assets("0123456789abcdef", files), root)
        File(root, "fedcba9876543210.part").mkdirs()
        val paths = PythonAssets.extract(assets("1111111111111111", files + ("python.cwasm" to "new code")), root)
        assertEquals("new code", paths.cwasm.readText())
        assertEquals(listOf("1111111111111111"), root.list()!!.toList())
    }

    @Test
    fun `a corrupt asset fails and leaves no finished extraction`() {
        val e = assertThrows(IllegalStateException::class.java) {
            PythonAssets.extract(assets("0123456789abcdef", files, corrupt = setOf("python.cwasm")), root)
        }
        assertTrue(e.message!!.contains("python.cwasm"))
        assertFalse(File(root, "0123456789abcdef").exists())
        // The next good start-up recovers.
        PythonAssets.extract(assets("0123456789abcdef", files), root)
        assertTrue(File(root, "0123456789abcdef/.complete").isFile)
    }

    @Test
    fun `manifest paths and keys that escape the directory are refused`() {
        assertThrows(IllegalStateException::class.java) { PythonAssets.extract(assets("../../evil000000", files), root) }
        assertThrows(IllegalStateException::class.java) { PythonAssets.extract(assets("0123456789abcdef", mapOf("../x" to "x")), root) }
        assertThrows(IllegalStateException::class.java) { PythonAssets.extract(assets("0123456789abcdef", mapOf("/abs" to "x")), root) }
    }
}
