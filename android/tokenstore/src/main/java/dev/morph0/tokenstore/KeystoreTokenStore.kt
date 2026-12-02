package dev.morph0.tokenstore

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

private const val KEY_ALIAS = "morph0.auth.tokens"

/**
 * The Host's token store on a device: files/auth/tokens.bin, sealed with a non-exportable AES-256-GCM
 * key in the Android Keystore. Only the Host's view registers `auth.tokens.*`; no Mini App view can
 * reach it.
 */
fun keystoreTokenStore(context: Context): TokenStore =
    EncryptedTokenStore(File(context.filesDir, "auth/tokens.bin"), AesGcmTokenCipher(::keystoreKey))

@Synchronized
private fun keystoreKey(): SecretKey {
    val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (keyStore.getKey(KEY_ALIAS, null) as SecretKey?)?.let { return it }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
        KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build(),
    )
    return generator.generateKey()
}
