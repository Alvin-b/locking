package com.korapay.paygo.dpc

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Debug
import java.io.File
import java.security.MessageDigest

/**
 * Runtime integrity & anti-tamper detector for the on-device PAYGO DPC agent.
 * Detects root binaries, debuggers, test-keys builds, hooking frameworks,
 * and APK re-signing tampering.
 */
object TamperDetector {

    // Replace with your production release keystore SHA-256 fingerprint before building APK
    private const val EXPECTED_RELEASE_CERT_SHA256 = "REPLACE_WITH_PRODUCTION_SIGNING_CERT_SHA256"

    data class TamperReport(
        val compromised: Boolean,
        val reasons: List<String>
    )

    fun inspect(context: Context): TamperReport {
        val reasons = mutableListOf<String>()

        if (Debug.isDebuggerConnected() || Debug.waitingForDebugger()) {
            reasons.add("Debugger attached")
        }

        if (Build.TAGS != null && Build.TAGS.contains("test-keys")) {
            reasons.add("Unofficial test-keys ROM detected")
        }

        val suPaths = arrayOf(
            "/system/app/Superuser.apk",
            "/sbin/su",
            "/system/bin/su",
            "/system/xbin/su",
            "/data/local/xbin/su",
            "/data/local/bin/su",
            "/system/sd/xbin/su",
            "/system/bin/failsafe/su",
            "/data/local/su",
            "/su/bin/su",
            "/system/bin/.ext/.su",
            "/data/adb/magisk"
        )
        if (suPaths.any { File(it).exists() }) {
            reasons.add("Root / Magisk binary detected")
        }

        if (hasHookingPackage(context)) {
            reasons.add("Hooking or tampering framework installed")
        }

        if (!verifyApkSignature(context)) {
            reasons.add("APK signature mismatch")
        }

        return TamperReport(compromised = reasons.isNotEmpty(), reasons = reasons)
    }

    private fun hasHookingPackage(context: Context): Boolean {
        val suspicious = arrayOf(
            "de.robv.android.xposed.installer",
            "org.meowcat.edxposed.manager",
            "io.github.lsposed.manager",
            "com.topjohnwu.magisk",
            "com.chelpus.lackypatch"
        )
        val pm = context.packageManager
        return suspicious.any { pkg ->
            try {
                pm.getPackageInfo(pkg, 0)
                true
            } catch (_: PackageManager.NameNotFoundException) {
                false
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun verifyApkSignature(context: Context): Boolean {
        if (EXPECTED_RELEASE_CERT_SHA256.startsWith("REPLACE_")) {
            return true // Skip until production signing cert hash is configured at build time
        }
        return try {
            val pm = context.packageManager
            val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val info = pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
                info.signingInfo?.apkContentsSigners
            } else {
                val info = pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNATURES)
                info.signatures
            }
            val certBytes = signatures?.firstOrNull()?.toByteArray() ?: return false
            val sha = MessageDigest.getInstance("SHA-256").digest(certBytes)
            val hex = sha.joinToString("") { "%02X".format(it) }
            hex.equals(EXPECTED_RELEASE_CERT_SHA256.replace(":", ""), ignoreCase = true)
        } catch (_: Exception) {
            false
        }
    }
}
