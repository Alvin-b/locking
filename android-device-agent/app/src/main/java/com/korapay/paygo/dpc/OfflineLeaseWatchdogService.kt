package com.korapay.paygo.dpc

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.app.admin.DevicePolicyManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import java.util.concurrent.Executors

/**
 * Runs continuously in the background with ZERO network dependency.
 * Uses SystemClock.elapsedRealtime() monotonic deltas + runtime TamperDetector +
 * HMAC-sealed EncryptedLeaseStore to enforce PAYGO locks offline.
 */
class OfflineLeaseWatchdogService : Service() {

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var leaseStore: EncryptedLeaseStore
    private val networkExecutor = Executors.newSingleThreadExecutor()

    private val checkRunnable = object : Runnable {
        override fun run() {
            evaluateOfflineLease()
            networkExecutor.execute { synchronizeRemoteCommands() }
            handler.postDelayed(this, CHECK_INTERVAL_MS)
        }
    }

    override fun onCreate() {
        super.onCreate()
        leaseStore = EncryptedLeaseStore(applicationContext)
        startForeground(NOTIFICATION_ID, buildNotification("PAYGO Protection Active"))
        handler.post(checkRunnable)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        evaluateOfflineLease()
        return START_STICKY
    }

    private fun evaluateOfflineLease() {
        // 1. Check runtime integrity (root, debugger, APK re-signing, hooking)
        val tamper = TamperDetector.inspect(applicationContext)
        if (tamper.compromised) {
            leaseStore.markTamperLocked()
            triggerKioskLockScreen()
            return
        }

        // 2. Verify HMAC-sealed lease integrity & deadline
        val lease = leaseStore.loadLease() ?: return
        if (!lease.integrityValid || lease.tamperLocked) {
            leaseStore.markTamperLocked()
            triggerKioskLockScreen()
            return
        }

        val effectiveNowMs = leaseStore.advanceAndGetTrustedNowMs(
            wallClockMs = System.currentTimeMillis(),
            monotonicElapsedMs = SystemClock.elapsedRealtime()
        )

        val graceDeadlineMs = lease.paidUntilMs + (lease.graceHours * 3_600_000L)

        when {
            lease.forceRemoteLock || effectiveNowMs > graceDeadlineMs -> {
                leaseStore.setLockState("locked")
                triggerKioskLockScreen()
            }
            effectiveNowMs > lease.paidUntilMs -> {
                leaseStore.setLockState("grace_warning")
                updateNotification("PAYGO Grace Period: Installment overdue. Pay via Mobile Money to prevent lock.")
            }
            else -> {
                leaseStore.setLockState("unlocked")
                updateNotification("Device Active · Paid through ${lease.paidUntilIso}")
            }
        }
    }

    private fun triggerKioskLockScreen() {
        val dpm = getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
        if (dpm.isDeviceOwnerApp(packageName)) {
            dpm.lockNow()
        }
        val lockIntent = Intent(this, LockScreenActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        startActivity(lockIntent)
    }

    private fun synchronizeRemoteCommands() {
        val client = DeviceControlClient(applicationContext)
        try {
            val commands = client.synchronize()
            for (command in commands) {
                val lease = leaseStore.loadLease()
                if (lease == null || !lease.integrityValid || lease.tamperLocked) {
                    leaseStore.markTamperLocked()
                    triggerKioskLockScreen()
                    client.markRejected(command, "Device lease integrity check failed.")
                    continue
                }
                when (command.action) {
                    "LOCK" -> {
                        leaseStore.applyRemoteLock(true)
                        val dpm = getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
                        if (dpm.isDeviceOwnerApp(packageName)) dpm.lockNow()
                        triggerKioskLockScreen()
                        client.markApplied(command, "Device Owner lock applied.")
                    }
                    "UNLOCK" -> {
                        leaseStore.applyRemoteLock(false, command.leaseUntilMs, command.seq)
                        sendBroadcast(Intent(ACTION_REMOTE_UNLOCKED).setPackage(packageName))
                        updateNotification("Device unlocked · lease extended")
                        client.markApplied(command, "Remote unlock and lease applied.")
                    }
                    "GRACE_WARNING" -> {
                        leaseStore.setGraceWarning()
                        updateNotification("PAYGO reminder: ${command.reason.take(120)}")
                        client.markApplied(command, "Grace warning recorded.")
                    }
                    else -> client.markRejected(command, "Unsupported command action.")
                }
            }
        } catch (err: Exception) {
            // Offline or transient server failures do not change the current lease state.
            android.util.Log.w("KoraPayDPC", "Remote sync unavailable", err)
        }
    }

    private fun buildNotification(text: String): Notification {
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                CHANNEL_ID,
                "PAYGO Device Guard",
                NotificationManager.IMPORTANCE_LOW
            )
            mgr.createNotificationChannel(ch)
        }
        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("KoraPay PAYGO")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_lock_lock)
            .setOngoing(true)
            .build()
    }

    private fun updateNotification(text: String) {
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        mgr.notify(NOTIFICATION_ID, buildNotification(text))
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        handler.removeCallbacks(checkRunnable)
        networkExecutor.shutdownNow()
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL_ID = "korapay_paygo_guard"
        private const val NOTIFICATION_ID = 4091
        private const val CHECK_INTERVAL_MS = 30_000L
        const val ACTION_REMOTE_UNLOCKED = "com.korapay.paygo.dpc.REMOTE_UNLOCKED"

        fun start(context: Context) {
            val intent = Intent(context, OfflineLeaseWatchdogService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }
    }
}

class BootAndClockReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        OfflineLeaseWatchdogService.start(context)
    }
}
