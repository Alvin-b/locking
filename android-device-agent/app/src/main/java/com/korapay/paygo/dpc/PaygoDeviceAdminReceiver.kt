package com.korapay.paygo.dpc

import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PersistableBundle
import android.os.UserManager

/**
 * Device Owner Receiver installed via Android Zero-Touch, QR Provisioning, or ADB DPM.
 * Hardens the financed handset against factory reset, safe-mode bypass, Developer Options,
 * sideloading, clock tampering, and app removal.
 */
class PaygoDeviceAdminReceiver : DeviceAdminReceiver() {

    override fun onProfileProvisioningComplete(context: Context, intent: Intent) {
        val extras = intent.getParcelableExtra<PersistableBundle>(
            DevicePolicyManager.EXTRA_PROVISIONING_ADMIN_EXTRAS_BUNDLE
        )
        val leaseStore = EncryptedLeaseStore(context)
        extras?.let {
            val deviceId = it.getString("deviceId", "")
            val imei = it.getString("imei", "")
            val provisioningKeyHex = it.getString("provisioningKeyHex", "")
            val initialPaidUntilMs = it.getLong("paidUntilMs", System.currentTimeMillis() + 7L * 86_400_000L)
            val graceHours = it.getInt("graceHours", 72)
            leaseStore.saveInitialProvisioning(
                deviceId = deviceId,
                imei = imei,
                provisioningKeyHex = provisioningKeyHex,
                paidUntilMs = initialPaidUntilMs,
                graceHours = graceHours
            )
        }

        applyHardeningPolicies(context)
        OfflineLeaseWatchdogService.start(context)
    }

    override fun onEnabled(context: Context, intent: Intent) {
        super.onEnabled(context, intent)
        applyHardeningPolicies(context)
        OfflineLeaseWatchdogService.start(context)
    }

    companion object {
        fun getComponentName(context: Context): ComponentName =
            ComponentName(context, PaygoDeviceAdminReceiver::class.java)

        fun applyHardeningPolicies(context: Context) {
            val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
            val admin = getComponentName(context)
            if (!dpm.isDeviceOwnerApp(context.packageName)) return

            // Anti-tamper OS restrictions
            dpm.addUserRestriction(admin, UserManager.DISALLOW_FACTORY_RESET)
            dpm.addUserRestriction(admin, UserManager.DISALLOW_SAFE_BOOT)
            dpm.addUserRestriction(admin, UserManager.DISALLOW_DEBUGGING_FEATURES)
            dpm.addUserRestriction(admin, UserManager.DISALLOW_CONFIG_DATE_TIME)
            dpm.addUserRestriction(admin, UserManager.DISALLOW_INSTALL_UNKNOWN_SOURCES)
            dpm.addUserRestriction(admin, UserManager.DISALLOW_USB_FILE_TRANSFER)
            dpm.addUserRestriction(admin, UserManager.DISALLOW_ADD_USER)
            dpm.addUserRestriction(admin, UserManager.DISALLOW_MOUNT_PHYSICAL_MEDIA)
            dpm.setUninstallBlocked(admin, context.packageName, true)

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                // Prevent Force Stop & Clear App Data
                dpm.setUserControlDisabledPackages(admin, listOf(context.packageName))
            }

            // Whitelist LockScreenActivity + dialer packages for Kiosk LockTask mode
            dpm.setLockTaskPackages(
                admin,
                arrayOf(
                    context.packageName,
                    "com.android.dialer",
                    "com.google.android.dialer",
                    "com.android.phone"
                )
            )
        }
    }
}
