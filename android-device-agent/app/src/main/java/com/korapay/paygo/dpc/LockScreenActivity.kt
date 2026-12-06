package com.korapay.paygo.dpc

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast

/**
 * Kiosk-pinned lock screen with brute-force PIN lockout and tamper lock protection.
 * Allows only Emergency Dialer, Mobile Money USSD payments, and Offline Unlock Token entry.
 */
class LockScreenActivity : Activity() {

    private lateinit var leaseStore: EncryptedLeaseStore
    private val remoteUnlockReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            try {
                stopLockTask()
            } catch (_: Exception) {
            }
            finish()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        leaseStore = EncryptedLeaseStore(applicationContext)

        try {
            startLockTask()
        } catch (_: SecurityException) {
            // Device Owner provisioning required
        }

        val lease = leaseStore.loadLease()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(48, 64, 48, 64)
            setBackgroundColor(0xFF0F172A.toInt())
        }

        val isTamperLocked = lease?.tamperLocked == true || lease?.integrityValid == false

        val title = TextView(this).apply {
            text = if (isTamperLocked) "Security Tamper Lock Active" else "Device Temporarily Restricted"
            textSize = 22f
            setTextColor(0xFFFFFFFF.toInt())
        }

        val subtitle = TextView(this).apply {
            text = if (isTamperLocked) {
                "Unauthorized system modification or root/clock tampering detected. Contact an authorized service hub."
            } else {
                "PAYGO installment is overdue. Pay via Mobile Money USSD or enter your 10-digit offline unlock code."
            }
            textSize = 14f
            setTextColor(0xFFCBD5E1.toInt())
            setPadding(0, 16, 0, 32)
        }

        val tokenInput = EditText(this).apply {
            hint = "Enter 10-digit Unlock Code"
            setTextColor(0xFFFFFFFF.toInt())
            setHintTextColor(0xFF94A3B8.toInt())
            isEnabled = !isTamperLocked
        }

        val unlockBtn = Button(this).apply {
            text = "Unlock Offline"
            isEnabled = !isTamperLocked
            setOnClickListener {
                if (lease == null || isTamperLocked) return@setOnClickListener
                val lockoutSec = leaseStore.getPinLockoutRemainingSec()
                if (lockoutSec > 0) {
                    Toast.makeText(
                        this@LockScreenActivity,
                        "Too many attempts. Retry in ${lockoutSec}s.",
                        Toast.LENGTH_SHORT
                    ).show()
                    return@setOnClickListener
                }

                val res = OfflineTokenVerifier.verifyAndComputeExtension(
                    rawToken = tokenInput.text.toString(),
                    deviceId = lease.deviceId,
                    imei = lease.imei,
                    currentLeaseSeq = lease.leaseSeq,
                    provisioningKeyHex = lease.provisioningKeyHex
                )
                if (res.valid) {
                    leaseStore.extendLeaseOffline(res.extensionDays, res.newLeaseSeq)
                    try {
                        stopLockTask()
                    } catch (_: Exception) {
                    }
                    Toast.makeText(this@LockScreenActivity, res.reason, Toast.LENGTH_LONG).show()
                    finish()
                } else {
                    val lockedFor = leaseStore.recordFailedPinAttempt()
                    val msg = if (lockedFor > 0) {
                        "5 invalid attempts. Offline unlock frozen for 15 minutes."
                    } else {
                        res.reason
                    }
                    Toast.makeText(this@LockScreenActivity, msg, Toast.LENGTH_SHORT).show()
                }
            }
        }

        val ussdBtn = Button(this).apply {
            text = "Pay via Mobile Money USSD (*384#)"
            setOnClickListener {
                val ussd = Uri.parse("tel:*384" + Uri.encode("#"))
                startActivity(Intent(Intent.ACTION_DIAL, ussd))
            }
        }

        val emergencyBtn = Button(this).apply {
            text = "Emergency Call (112)"
            setOnClickListener {
                startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:112")))
            }
        }

        root.addView(title)
        root.addView(subtitle)
        root.addView(tokenInput)
        root.addView(unlockBtn)
        root.addView(ussdBtn)
        root.addView(emergencyBtn)
        setContentView(root)
    }

    override fun onBackPressed() {
        // Prevent exiting lock screen via Back button
    }

    override fun onStart() {
        super.onStart()
        val filter = IntentFilter(OfflineLeaseWatchdogService.ACTION_REMOTE_UNLOCKED)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(remoteUnlockReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("DEPRECATION")
            registerReceiver(remoteUnlockReceiver, filter)
        }
    }

    override fun onStop() {
        try {
            unregisterReceiver(remoteUnlockReceiver)
        } catch (_: IllegalArgumentException) {
        }
        super.onStop()
    }
}
