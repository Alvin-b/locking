package com.korapay.paygo.dpc

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Hardware-backed AndroidKeyStore AES-256-GCM lease store with HMAC integrity sealing.
 * - Provisioning secret is encrypted inside StrongBox/TEE AndroidKeyStore (never plaintext).
 * - Lease state carries an HMAC-SHA256 integrity tag; manual file tampering immediately
 *   triggers a permanent Tamper Lock until re-authorized.
 * - Includes anti-rollback monotonic clock guard and brute-force PIN lockout tracking.
 */
class EncryptedLeaseStore(context: Context) {

    data class LocalLease(
        val deviceId: String,
        val imei: String,
        val provisioningKeyHex: String,
        val paidUntilMs: Long,
        val paidUntilIso: String,
        val graceHours: Int,
        val leaseSeq: Long,
        val lockState: String,
        val forceRemoteLock: Boolean,
        val tamperLocked: Boolean,
        val integrityValid: Boolean
    )

    private val prefs: SharedPreferences =
        context.getSharedPreferences("korapay_sealed_lease", Context.MODE_PRIVATE)

    private fun getOrCreateKeystoreAesKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val existing = ks.getKey(KEYSTORE_ALIAS, null) as? SecretKey
        if (existing != null) return existing

        val spec = KeyGenParameterSpec.Builder(
            KEYSTORE_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .apply {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    setIsStrongBoxBacked(false) // Uses TEE hardware Keystore universally
                }
            }
            .build()

        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply { init(spec) }
            .generateKey()
    }

    private fun sealSecret(plainText: String): String {
        val key = getOrCreateKeystoreAesKey()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.ENCRYPT_MODE, key)
        }
        val iv = cipher.iv
        val ct = cipher.doFinal(plainText.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(iv, Base64.NO_WRAP) + ":" +
            Base64.encodeToString(ct, Base64.NO_WRAP)
    }

    private fun unsealSecret(packed: String): String? {
        val parts = packed.split(":")
        if (parts.size != 2) return null
        return try {
            val iv = Base64.decode(parts[0], Base64.NO_WRAP)
            val ct = Base64.decode(parts[1], Base64.NO_WRAP)
            val key = getOrCreateKeystoreAesKey()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            }
            String(cipher.doFinal(ct), Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    fun saveInitialProvisioning(
        deviceId: String,
        imei: String,
        provisioningKeyHex: String,
        paidUntilMs: Long,
        graceHours: Int,
        leaseSeq: Long = 1L
    ) {
        val sealedKey = sealSecret(provisioningKeyHex)
        val safeLeaseSeq = leaseSeq.coerceAtLeast(1L)
        val mac = computeStateMac(
            provisioningKeyHex,
            deviceId,
            imei,
            paidUntilMs,
            graceHours,
            safeLeaseSeq,
            false,
            false
        )
        prefs.edit()
            .putString("deviceId", deviceId)
            .putString("imei", imei)
            .putString("sealedKey", sealedKey)
            .putLong("paidUntilMs", paidUntilMs)
            .putInt("graceHours", graceHours)
            .putLong("leaseSeq", safeLeaseSeq)
            .putLong("lastTrustedNowMs", System.currentTimeMillis())
            .putLong("lastElapsedMs", SystemClock.elapsedRealtime())
            .putString("lockState", "unlocked")
            .putBoolean("forceRemoteLock", false)
            .putBoolean("tamperLocked", false)
            .putInt("failedPinAttempts", 0)
            .putLong("pinLockoutUntilElapsedMs", 0L)
            .putString("stateMac", mac)
            .apply()
    }

    fun loadLease(): LocalLease? {
        val deviceId = prefs.getString("deviceId", null) ?: return null
        val imei = prefs.getString("imei", "") ?: ""
        val sealedKey = prefs.getString("sealedKey", null) ?: return null
        val keyHex = unsealSecret(sealedKey) ?: return LocalLease(
            deviceId = deviceId,
            imei = imei,
            provisioningKeyHex = "",
            paidUntilMs = 0L,
            paidUntilIso = "TAMPERED",
            graceHours = 0,
            leaseSeq = 0L,
            lockState = "locked",
            forceRemoteLock = true,
            tamperLocked = true,
            integrityValid = false
        )

        val paidUntilMs = prefs.getLong("paidUntilMs", 0L)
        val graceHours = prefs.getInt("graceHours", 72)
        val leaseSeq = prefs.getLong("leaseSeq", 1L)
        val forceRemote = prefs.getBoolean("forceRemoteLock", false)
        val tamperLocked = prefs.getBoolean("tamperLocked", false)
        val storedMac = prefs.getString("stateMac", "") ?: ""
        val expectedMac = computeStateMac(
            keyHex, deviceId, imei, paidUntilMs, graceHours, leaseSeq, forceRemote, tamperLocked
        )
        val integrityValid = storedMac.isNotEmpty() && storedMac == expectedMac

        return LocalLease(
            deviceId = deviceId,
            imei = imei,
            provisioningKeyHex = keyHex,
            paidUntilMs = paidUntilMs,
            paidUntilIso = formatIso(paidUntilMs),
            graceHours = graceHours,
            leaseSeq = leaseSeq,
            lockState = if (!integrityValid || tamperLocked) "locked" else (prefs.getString("lockState", "unlocked") ?: "unlocked"),
            forceRemoteLock = forceRemote,
            tamperLocked = tamperLocked || !integrityValid,
            integrityValid = integrityValid
        )
    }

    fun advanceAndGetTrustedNowMs(wallClockMs: Long, monotonicElapsedMs: Long): Long {
        val lastTrusted = prefs.getLong("lastTrustedNowMs", wallClockMs)
        val lastElapsed = prefs.getLong("lastElapsedMs", monotonicElapsedMs)
        val elapsedDelta = (monotonicElapsedMs - lastElapsed).coerceAtLeast(0L)
        val monotonicEstimate = lastTrusted + elapsedDelta
        val trustedNow = maxOf(wallClockMs, monotonicEstimate)

        prefs.edit()
            .putLong("lastTrustedNowMs", trustedNow)
            .putLong("lastElapsedMs", monotonicElapsedMs)
            .apply()
        return trustedNow
    }

    fun extendLeaseOffline(extensionDays: Int, newLeaseSeq: Long) {
        val lease = loadLease() ?: return
        if (!lease.integrityValid || lease.tamperLocked) return

        val base = maxOf(System.currentTimeMillis(), lease.paidUntilMs)
        val updatedPaidUntil = base + (extensionDays * 86_400_000L)
        val mac = computeStateMac(
            lease.provisioningKeyHex,
            lease.deviceId,
            lease.imei,
            updatedPaidUntil,
            lease.graceHours,
            newLeaseSeq,
            false,
            false
        )
        prefs.edit()
            .putLong("paidUntilMs", updatedPaidUntil)
            .putLong("leaseSeq", newLeaseSeq)
            .putBoolean("forceRemoteLock", false)
            .putString("lockState", "unlocked")
            .putInt("failedPinAttempts", 0)
            .putLong("pinLockoutUntilElapsedMs", 0L)
            .putString("stateMac", mac)
            .apply()
    }

    fun markTamperLocked() {
        val lease = loadLease()
        val mac = if (lease != null && lease.provisioningKeyHex.isNotEmpty()) {
            computeStateMac(
                lease.provisioningKeyHex,
                lease.deviceId,
                lease.imei,
                lease.paidUntilMs,
                lease.graceHours,
                lease.leaseSeq,
                true,
                true
            )
        } else ""
        prefs.edit()
            .putBoolean("tamperLocked", true)
            .putBoolean("forceRemoteLock", true)
            .putString("lockState", "locked")
            .apply { if (mac.isNotEmpty()) putString("stateMac", mac) }
            .apply()
    }

    fun setLockState(state: String) {
        prefs.edit().putString("lockState", state).apply()
    }

    fun getPinLockoutRemainingSec(): Long {
        val until = prefs.getLong("pinLockoutUntilElapsedMs", 0L)
        val nowElapsed = SystemClock.elapsedRealtime()
        return if (until > nowElapsed) (until - nowElapsed) / 1000L else 0L
    }

    fun recordFailedPinAttempt(): Long {
        val attempts = prefs.getInt("failedPinAttempts", 0) + 1
        val editor = prefs.edit().putInt("failedPinAttempts", attempts)
        var lockoutSec = 0L
        if (attempts >= 5) {
            val lockoutMs = 15L * 60_000L // 15-minute brute-force freeze
            editor.putLong("pinLockoutUntilElapsedMs", SystemClock.elapsedRealtime() + lockoutMs)
            editor.putInt("failedPinAttempts", 0)
            lockoutSec = lockoutMs / 1000L
        }
        editor.apply()
        return lockoutSec
    }

    fun applyRemoteLock(locked: Boolean, paidUntilMs: Long? = null, commandSeq: Long = 0L) {
        val lease = loadLease() ?: return
        if (!lease.integrityValid || lease.tamperLocked) return
        val updatedPaidUntil = paidUntilMs ?: lease.paidUntilMs
        val updatedSeq = if (locked) lease.leaseSeq else maxOf(lease.leaseSeq + 1L, commandSeq)
        val mac = computeStateMac(
            lease.provisioningKeyHex,
            lease.deviceId,
            lease.imei,
            updatedPaidUntil,
            lease.graceHours,
            updatedSeq,
            locked,
            false
        )
        prefs.edit()
            .putLong("paidUntilMs", updatedPaidUntil)
            .putLong("leaseSeq", updatedSeq)
            .putBoolean("forceRemoteLock", locked)
            .putBoolean("tamperLocked", false)
            .putString("lockState", if (locked) "locked" else "unlocked")
            .putString("stateMac", mac)
            .apply()
    }

    fun setGraceWarning() {
        val lease = loadLease() ?: return
        if (!lease.integrityValid || lease.tamperLocked) return
        prefs.edit().putString("lockState", "grace_warning").apply()
    }

    private fun computeStateMac(
        keyHex: String,
        deviceId: String,
        imei: String,
        paidUntilMs: Long,
        graceHours: Int,
        leaseSeq: Long,
        forceRemote: Boolean,
        tamperLocked: Boolean
    ): String {
        val payload = "$deviceId|$imei|$paidUntilMs|$graceHours|$leaseSeq|$forceRemote|$tamperLocked"
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(keyHex.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        return Base64.encodeToString(mac.doFinal(payload.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
    }

    private fun formatIso(ms: Long): String {
        val sdf = SimpleDateFormat("yyyy-MM-dd", Locale.US)
        sdf.timeZone = TimeZone.getTimeZone("UTC")
        return sdf.format(Date(ms))
    }

    companion object {
        private const val KEYSTORE_ALIAS = "korapay_dpc_master_aes256"
    }
}
