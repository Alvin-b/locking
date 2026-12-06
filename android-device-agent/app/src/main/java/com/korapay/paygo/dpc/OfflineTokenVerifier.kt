package com.korapay.paygo.dpc

import java.nio.ByteBuffer
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Verifies counter-bound PAYGO offline unlock tokens 100% offline (no SIM or data needed).
 * Token format: 10 digits -> [2-digit extensionDays][8-digit HMAC-SHA256 truncated tag]
 * Bound to: deviceId + imei + nextLeaseSeq + extensionDays.
 */
object OfflineTokenVerifier {

    data class VerificationResult(
        val valid: Boolean,
        val extensionDays: Int = 0,
        val newLeaseSeq: Long = 0,
        val reason: String = ""
    )

    fun verifyAndComputeExtension(
        rawToken: String,
        deviceId: String,
        imei: String,
        currentLeaseSeq: Long,
        provisioningKeyHex: String
    ): VerificationResult {
        val clean = rawToken.replace("-", "").replace(" ", "").trim()
        if (clean.length != 10 || !clean.all { it.isDigit() }) {
            return VerificationResult(valid = false, reason = "Token must be 10 digits (XX-XXXX-XXXX).")
        }

        val extensionDays = clean.substring(0, 2).toIntOrNull() ?: 0
        if (extensionDays <= 0 || extensionDays > 90) {
            return VerificationResult(valid = false, reason = "Invalid lease extension period.")
        }

        val nextSeq = currentLeaseSeq + 1L
        val expectedTag = compute8DigitTag(
            keyHex = provisioningKeyHex,
            payload = "$deviceId:$imei:$nextSeq:$extensionDays"
        )

        val suppliedTag = clean.substring(2, 10)
        if (!constantTimeEquals(expectedTag, suppliedTag)) {
            return VerificationResult(valid = false, reason = "Invalid or already used unlock token.")
        }

        return VerificationResult(
            valid = true,
            extensionDays = extensionDays,
            newLeaseSeq = nextSeq,
            reason = "Unlocked offline for +$extensionDays days (Seq #$nextSeq)."
        )
    }

    private fun compute8DigitTag(keyHex: String, payload: String): String {
        val keyBytes = hexToBytes(keyHex)
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(keyBytes, "HmacSHA256"))
        val digest = mac.doFinal(payload.toByteArray(Charsets.UTF_8))
        val intVal = ByteBuffer.wrap(digest, 0, 4).int and 0x7fffffff
        val mod = intVal % 100_000_000
        return mod.toString().padStart(8, '0')
    }

    private fun hexToBytes(hex: String): ByteArray {
        val len = hex.length
        val out = ByteArray(len / 2)
        for (i in 0 until len step 2) {
            out[i / 2] = ((Character.digit(hex[i], 16) shl 4) + Character.digit(hex[i + 1], 16)).toByte()
        }
        return out
    }

    private fun constantTimeEquals(a: String, b: String): Boolean {
        if (a.length != b.length) return false
        var diff = 0
        for (i in a.indices) {
            diff = diff or (a[i].code xor b[i].code)
        }
        return diff == 0
    }
}
