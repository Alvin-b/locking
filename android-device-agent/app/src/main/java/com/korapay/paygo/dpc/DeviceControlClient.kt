package com.korapay.paygo.dpc

import android.content.Context
import android.os.BatteryManager
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

class DeviceControlClient(private val context: Context) {
    data class Command(
        val id: String,
        val seq: Long,
        val action: String,
        val reason: String,
        val leaseUntilMs: Long,
        val issuedAtMs: Long,
        val expiresAtMs: Long,
        val signatureHex: String
    )

    private val credentialStore = DeviceCredentialStore(context)

    /** Enrolls once if needed, checks in, then returns only authentic fresh commands. */
    fun synchronize(): List<Command> {
        val credentials = credentialStore.loadCredentials() ?: enrollFromBootstrap() ?: return emptyList()
        heartbeat(credentials)
        val root = request(
            credentials,
            "GET",
            "/api/dpc/${credentials.deviceId}/commands",
            null
        )
        val items: JSONArray = root.optJSONArray("commands") ?: JSONArray()
        val result = mutableListOf<Command>()
        for (i in 0 until items.length()) {
            val json = items.optJSONObject(i) ?: continue
            val command = Command(
                id = json.optString("id"),
                seq = json.optLong("seq", -1L),
                action = json.optString("action"),
                reason = json.optString("reason"),
                leaseUntilMs = json.optLong("leaseUntilMs", 0L),
                issuedAtMs = json.optLong("issuedAtMs", 0L),
                expiresAtMs = json.optLong("expiresAtMs", 0L),
                signatureHex = json.optString("signatureHex")
            )
            if (!verifyCommand(credentials, command)) continue
            if (command.seq <= credentialStore.lastCommandSequence()) {
                acknowledge(credentials, command, "applied", "Already applied; replay ignored.")
                continue
            }
            if (command.expiresAtMs <= System.currentTimeMillis()) {
                acknowledge(credentials, command, "expired", "Command expired before delivery.")
                continue
            }
            result.add(command)
        }
        return result
    }

    fun markApplied(command: Command, detail: String) {
        val credentials = credentialStore.loadCredentials() ?: return
        credentialStore.setLastCommandSequence(command.seq)
        acknowledge(credentials, command, "applied", detail)
    }

    fun markRejected(command: Command, detail: String) {
        val credentials = credentialStore.loadCredentials() ?: return
        acknowledge(credentials, command, "rejected", detail)
    }

    private fun enrollFromBootstrap(): DeviceCredentialStore.Credentials? {
        val bootstrap = credentialStore.loadBootstrap() ?: return null
        val apiBaseUrl = bootstrap[0].trimEnd('/')
        val expectedDeviceId = bootstrap[1]
        val token = bootstrap[2]
        require(apiBaseUrl.startsWith("https://")) { "DPC backend must use HTTPS." }
        val body = JSONObject()
            .put("enrollmentToken", token)
            .put("model", listOf(Build.MANUFACTURER, Build.MODEL).joinToString(" ").take(100))
            .put("androidVersion", Build.VERSION.RELEASE.orEmpty())
            .put("appVersion", appVersion())
        val response = rawRequest("POST", "$apiBaseUrl/api/dpc/enroll", body, null, null)
        val deviceId = response.optString("deviceId")
        if (deviceId != expectedDeviceId) throw IllegalStateException("Enrollment token is bound to another device.")
        val credentials = DeviceCredentialStore.Credentials(
            apiBaseUrl = apiBaseUrl,
            deviceId = deviceId,
            apiToken = response.getString("apiToken"),
            commandKeyHex = response.getString("commandKeyHex")
        )
        credentialStore.saveCredentials(credentials)
        val initialLeaseStore = EncryptedLeaseStore(context)
        if (initialLeaseStore.loadLease() == null) {
            initialLeaseStore.saveInitialProvisioning(
                deviceId = deviceId,
                imei = response.optString("imei"),
                provisioningKeyHex = response.getString("offlineKeyHex"),
                paidUntilMs = response.optLong("paidUntilMs", System.currentTimeMillis() + 7L * 86_400_000L),
                graceHours = response.optInt("graceHours", 72),
                leaseSeq = response.optLong("leaseSeq", 1L)
            )
        }
        return credentials
    }

    private fun heartbeat(credentials: DeviceCredentialStore.Credentials) {
        val battery = (context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager)
            ?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
        val lease = EncryptedLeaseStore(context).loadLease()
        request(
            credentials,
            "POST",
            "/api/dpc/${credentials.deviceId}/heartbeat",
            JSONObject()
                .put("batteryPct", battery)
                .put("appVersion", appVersion())
                .put("androidVersion", Build.VERSION.RELEASE.orEmpty())
                .put("leaseSeq", lease?.leaseSeq ?: 0L)
                .put("paidUntilMs", lease?.paidUntilMs ?: 0L)
                .put("lockState", lease?.lockState ?: "")
        )
    }

    private fun acknowledge(
        credentials: DeviceCredentialStore.Credentials,
        command: Command,
        outcome: String,
        detail: String
    ) {
        request(
            credentials,
            "POST",
            "/api/dpc/${credentials.deviceId}/commands/${command.id}/ack",
            JSONObject().put("outcome", outcome).put("detail", detail.take(240))
        )
    }

    private fun request(
        credentials: DeviceCredentialStore.Credentials,
        method: String,
        path: String,
        body: JSONObject?
    ): JSONObject = rawRequest(
        method,
        credentials.apiBaseUrl.trimEnd('/') + path,
        body,
        credentials.deviceId,
        credentials.apiToken
    )

    private fun rawRequest(
        method: String,
        url: String,
        body: JSONObject?,
        deviceId: String?,
        token: String?
    ): JSONObject {
        val connection = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 10_000
            readTimeout = 15_000
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Cache-Control", "no-store")
            if (deviceId != null && token != null) {
                setRequestProperty("X-Device-Id", deviceId)
                setRequestProperty("Authorization", "Bearer $token")
            }
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        try {
            if (body != null) connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            val json = if (text.isBlank()) JSONObject() else JSONObject(text)
            if (status !in 200..299) throw IllegalStateException(json.optString("error", "DPC request failed ($status)."))
            return json
        } finally {
            connection.disconnect()
        }
    }

    private fun verifyCommand(credentials: DeviceCredentialStore.Credentials, command: Command): Boolean {
        if (command.id.isBlank() || command.seq <= 0 || command.action !in setOf("LOCK", "UNLOCK", "GRACE_WARNING")) return false
        if (command.action == "UNLOCK" && command.leaseUntilMs <= System.currentTimeMillis()) return false
        return try {
            val keyBytes = hexToBytes(credentials.commandKeyHex)
            val mac = Mac.getInstance("HmacSHA256")
            mac.init(SecretKeySpec(keyBytes, "HmacSHA256"))
            val canonical = listOf(
                "korapay-dpc-command-v1",
                credentials.deviceId,
                command.id,
                command.seq.toString(),
                command.action,
                command.reason,
                command.leaseUntilMs.toString(),
                command.issuedAtMs.toString(),
                command.expiresAtMs.toString()
            ).joinToString("|")
            val expected = mac.doFinal(canonical.toByteArray(Charsets.UTF_8))
            val supplied = hexToBytes(command.signatureHex)
            java.security.MessageDigest.isEqual(expected, supplied)
        } catch (_: Exception) {
            false
        }
    }

    private fun hexToBytes(value: String): ByteArray {
        require(value.length % 2 == 0 && value.isNotEmpty())
        return ByteArray(value.length / 2) { i ->
            val high = Character.digit(value[i * 2], 16)
            val low = Character.digit(value[i * 2 + 1], 16)
            require(high >= 0 && low >= 0)
            ((high shl 4) or low).toByte()
        }
    }

    private fun appVersion(): String = try {
        @Suppress("DEPRECATION")
        context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "unknown"
    } catch (_: Exception) {
        "unknown"
    }
}
