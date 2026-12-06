package com.korapay.paygo.dpc

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Stores backend credentials encrypted with a non-exportable Android Keystore key. */
class DeviceCredentialStore(context: Context) {
    data class Credentials(
        val apiBaseUrl: String,
        val deviceId: String,
        val apiToken: String,
        val commandKeyHex: String
    )

    private val prefs = context.getSharedPreferences("korapay_dpc_credentials", Context.MODE_PRIVATE)

    fun saveBootstrap(apiBaseUrl: String, deviceId: String, enrollmentToken: String) {
        prefs.edit()
            .putString("bootstrap", encrypt(listOf(apiBaseUrl.trimEnd('/'), deviceId, enrollmentToken).joinToString("\n")))
            .apply()
    }

    fun loadBootstrap(): List<String>? {
        val packed = prefs.getString("bootstrap", null) ?: return null
        val value = decrypt(packed) ?: return null
        val parts = value.split("\n")
        return if (parts.size == 3) parts else null
    }

    fun saveCredentials(credentials: Credentials) {
        val payload = listOf(
            credentials.apiBaseUrl.trimEnd('/'),
            credentials.deviceId,
            credentials.apiToken,
            credentials.commandKeyHex
        ).joinToString("\n")
        prefs.edit().putString("credentials", encrypt(payload)).remove("bootstrap").apply()
    }

    fun loadCredentials(): Credentials? {
        val packed = prefs.getString("credentials", null) ?: return null
        val parts = decrypt(packed)?.split("\n") ?: return null
        if (parts.size != 4) return null
        return Credentials(parts[0], parts[1], parts[2], parts[3])
    }

    fun lastCommandSequence(): Long = prefs.getLong("last_command_sequence", 0L)

    fun setLastCommandSequence(sequence: Long) {
        prefs.edit().putLong("last_command_sequence", sequence).apply()
    }

    private fun encrypt(value: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, keystoreKey())
        val ciphertext = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(cipher.iv, Base64.NO_WRAP) + ":" +
            Base64.encodeToString(ciphertext, Base64.NO_WRAP)
    }

    private fun decrypt(value: String): String? {
        return try {
            val parts = value.split(":")
            if (parts.size != 2) return null
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.DECRYPT_MODE,
                keystoreKey(),
                GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP))
            )
            String(cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    private fun keystoreKey(): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply { init(spec) }
            .generateKey()
    }

    companion object {
        private const val KEY_ALIAS = "korapay_dpc_api_credentials_v1"
    }
}
