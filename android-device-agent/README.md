# KoraPay PAYGO On-Device Android DPC Agent

This folder is a ready-to-open **Android Studio Gradle project** (`com.korapay.paygo.dpc`) for the on-device PAYGO Device Policy Controller.

## Building the Signed APK
1. Open the `android-device-agent/` folder directly in **Android Studio** (AGP 8.5+, JDK 17).
2. Set your production release keystore SHA-256 fingerprint in `TamperDetector.kt` (`EXPECTED_RELEASE_CERT_SHA256`).
3. Build the signed release APK via **Build > Generate Signed Bundle / APK > APK** (R8 obfuscation is enabled in `app/build.gradle.kts`).

## How Offline Locking Works
1. During enrollment (via Android Zero-Touch, QR Provisioning, Samsung Knox Guard, or ADB), the device stores:
   - `paidUntilMs` (signed lease expiry timestamp)
   - `graceHours` (e.g., 72 hours)
   - `provisioningKeyHex` (sealed inside AndroidKeyStore AES-256-GCM)
2. `OfflineLeaseWatchdogService` checks `SystemClock.elapsedRealtime()` every 30 seconds:
   - Even if Airplane Mode is enabled, the SIM is removed, or the user attempts to change the system clock, the monotonic clock advances uninterrupted.
   - `TamperDetector` continuously monitors for root/Magisk, debuggers, Xposed/LSPosed hooks, and APK re-signing.
   - Once `trustedNow > paidUntilMs + graceHours` (or if tampering is detected), `DevicePolicyManager.lockNow()` + `LockScreenActivity.startLockTask()` lock the device **100% offline**.
3. To unlock offline, the borrower pays via cash agent or USSD (`*384#`) and enters the **10-digit counter-bound Unlock Token** (`XX-XXXX-XXXX`). `OfflineTokenVerifier` verifies the HMAC-SHA256 tag locally with 5-attempt brute-force lockout protection.

## Staging Enrollment via ADB
```bash
adb install app-release.apk
adb shell dpm set-device-owner com.korapay.paygo.dpc/.PaygoDeviceAdminReceiver
```
Or tap the Android Welcome screen **6 times** on a factory-reset phone and scan the QR code generated under **Device Fleet > QR Device Enrollment**.
