package dev.morph0.tokenstore

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** The Host's token storage: one opaque string (auth's token JSON), which Kotlin never parses or logs. */
interface TokenStore {
    /** The saved string, or null when nothing is saved (or what's saved can no longer be read). */
    fun load(): String?
    /** Replaces what's saved, all or nothing. */
    fun save(value: String)
    /** Forgets it. Clearing an empty store is fine. */
    fun clear()
}

/** Seals and opens bytes. [AesGcmTokenCipher] with the Keystore's key on a device, a software key in tests. */
interface TokenCipher {
    fun seal(plain: ByteArray): ByteArray
    /**
     * Throws [AEADBadTagException] when [sealed] is malformed, was tampered with or was sealed with
     * another key; anything else it throws (the Keystore failing to give its key) is not about the data.
     */
    fun open(sealed: ByteArray): ByteArray
}

/** AES-256-GCM: `[12-byte IV][ciphertext + 128-bit tag]`, a fresh IV (chosen by the cipher) per seal. */
class AesGcmTokenCipher(private val key: () -> SecretKey) : TokenCipher {
    override fun seal(plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val iv = cipher.iv
        check(iv.size == IV_BYTES) { "unexpected IV size" }
        return iv + cipher.doFinal(plain)
    }

    override fun open(sealed: ByteArray): ByteArray {
        if (sealed.size < IV_BYTES + TAG_BITS / 8) throw AEADBadTagException("sealed tokens too short")
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, sealed, 0, IV_BYTES))
        return cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
    }

    private companion object {
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}

/**
 * The token string sealed by [cipher] in [file] (app-private storage). A save writes a temp file,
 * syncs it, then atomically renames it over [file], so a rotated refresh token is never half-written.
 * Tokens that can't be opened (the Keystore key was lost, the file is corrupt) read as signed out and
 * are deleted, so the user signs in again instead of being stuck.
 */
class EncryptedTokenStore(private val file: File, private val cipher: TokenCipher) : TokenStore {
    private val temp = File(file.parentFile, "${file.name}.tmp")

    @Synchronized
    override fun load(): String? {
        if (!file.exists()) return null
        return try {
            String(cipher.open(file.readBytes()), Charsets.UTF_8)
        } catch (e: AEADBadTagException) {
            file.delete()
            null
        }
    }

    @Synchronized
    override fun save(value: String) {
        try {
            val sealed = cipher.seal(value.toByteArray(Charsets.UTF_8))
            file.parentFile!!.mkdirs()
            FileOutputStream(temp).use { out ->
                out.write(sealed)
                out.fd.sync()
            }
            Files.move(temp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } finally {
            temp.delete()
        }
    }

    @Synchronized
    override fun clear() {
        file.delete()
        temp.delete()
    }
}
