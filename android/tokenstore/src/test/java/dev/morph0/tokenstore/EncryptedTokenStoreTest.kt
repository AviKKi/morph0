package dev.morph0.tokenstore

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.KeyStoreException
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * The Host-only token store on the JVM: the same AES-256-GCM sealing and atomic file replace as on a
 * device, with a software key standing in for the Android Keystore's (which needs a device).
 */
class EncryptedTokenStoreTest {
    @get:Rule val tmp = TemporaryFolder()

    private val key: SecretKey = newKey()
    private fun newKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    private fun file() = File(tmp.root, "auth/tokens.bin")
    private fun open(cipher: TokenCipher = AesGcmTokenCipher { key }) = EncryptedTokenStore(file(), cipher)

    private val tokens = """{"access":"a.b.c","refresh":"r-1","expires":1764633600000,"accountId":"acct","note":"ünïcødé ✓"}"""

    @Test
    fun `starts empty`() {
        assertNull(open().load())
    }

    @Test
    fun `loads exactly what was saved, after a restart too, and a save replaces it`() {
        open().save(tokens)
        assertEquals(tokens, open().load())
        open().save("second")
        assertEquals("second", open().load())
    }

    @Test
    fun `clear forgets it, and clearing an empty store is fine`() {
        val store = open()
        store.save(tokens)
        store.clear()
        assertNull(store.load())
        assertFalse(file().exists())
        store.clear()
    }

    @Test
    fun `the file holds no plaintext, and each save seals with a fresh IV`() {
        open().save(tokens)
        val first = file().readBytes()
        open().save(tokens)
        val second = file().readBytes()
        val text = String(first, Charsets.ISO_8859_1)
        assertFalse(text.contains("r-1"))
        assertFalse(text.contains("a.b.c"))
        assertFalse(first.contentEquals(second))
    }

    @Test
    fun `a save that fails midway leaves the previous tokens and no temp file`() {
        open().save(tokens)
        val failing = object : TokenCipher {
            override fun seal(plain: ByteArray): ByteArray = throw IllegalStateException("keystore busy")
            override fun open(sealed: ByteArray): ByteArray = AesGcmTokenCipher { key }.open(sealed)
        }
        assertThrows(IllegalStateException::class.java) { open(failing).save("next") }
        assertEquals(tokens, open().load())
        assertEquals(listOf("tokens.bin"), file().parentFile!!.list()!!.toList())
    }

    @Test
    fun `a leftover temp file from a crash is ignored and replaced`() {
        open().save(tokens)
        File(file().parentFile, "tokens.bin.tmp").writeBytes(byteArrayOf(1, 2, 3))
        assertEquals(tokens, open().load())
        open().save("next")
        assertEquals("next", open().load())
        assertEquals(listOf("tokens.bin"), file().parentFile!!.list()!!.toList())
    }

    @Test
    fun `tokens sealed with another key (Keystore key lost) read as signed out and are deleted`() {
        open().save(tokens)
        val other = newKey()
        assertNull(open(AesGcmTokenCipher { other }).load())
        assertFalse(file().exists())
    }

    @Test
    fun `a Keystore that fails to give its key fails the load and keeps the tokens`() {
        open().save(tokens)
        val broken = AesGcmTokenCipher { throw KeyStoreException("keystore unavailable") }
        assertThrows(KeyStoreException::class.java) { open(broken).load() }
        assertEquals(tokens, open().load())
    }

    @Test
    fun `a corrupted file reads as signed out and is deleted`() {
        open().save(tokens)
        val bytes = file().readBytes()
        bytes[bytes.size - 1] = (bytes[bytes.size - 1].toInt() xor 1).toByte()
        file().writeBytes(bytes)
        assertNull(open().load())
        assertFalse(file().exists())
        file().parentFile!!.mkdirs()
        file().writeBytes(byteArrayOf(9))
        assertNull(open().load())
    }

    @Test
    fun `AES-GCM sealing round-trips and rejects tampering`() {
        val cipher = AesGcmTokenCipher { key }
        val sealed = cipher.seal("hello".toByteArray())
        assertArrayEquals("hello".toByteArray(), cipher.open(sealed))
        sealed[sealed.size / 2] = (sealed[sealed.size / 2].toInt() xor 1).toByte()
        assertTrue(runCatching { cipher.open(sealed) }.isFailure)
    }
}
