# KoraPay Android Device Policy Controller

This Android app is a **fully managed-device DPC prototype**. It enrolls through Android Setup Wizard provisioning, obtains device credentials from the backend, checks in over HTTPS, and polls for authenticated lock commands. It is not a general app for locking already-configured or personally owned phones. Setup Wizard QR enrollment normally requires a compatible device to be factory-reset first.

## What is implemented

- A short-lived, single-use enrollment token carried in Android provisioning admin extras.
- Backend enrollment that returns a random device API bearer token and device-specific command-verification keys over HTTPS.
- Encrypted credential storage using an Android Keystore AES-GCM key.
- Foreground service check-ins and polling for backend commands.
- HMAC-SHA256 command authentication, expiry checks, monotonically increasing sequence checks, and command acknowledgements.
- Device Owner lock-screen enforcement for a `LOCK`, a bounded lease extension for a super-admin `UNLOCK`, and a non-locking grace warning.
- Local offline lease checks and offline unlock-token verification.

The backend must be configured with a durable `GATEWAY_SIGNING_SECRET` and Firebase Admin credentials. The dashboard only marks a command as applied after the DPC acknowledges it. Commands are delivered only while the phone can reach the backend; offline enforcement is based on the last local lease.

## Backend configuration

Set these server-side values in a secret manager or protected environment configuration:

- `GATEWAY_SIGNING_SECRET`: stable random value of at least 32 characters. Do not rotate it without a planned key migration for enrolled devices.
- Firebase Admin credentials: use the runtime service account / Application Default Credentials, or set `FIREBASE_SERVICE_ACCOUNT_JSON` to a service-account JSON value. Grant access only to the required Firebase project and Firestore database.
- `FIREBASE_PROJECT_ID`: Firebase project ID (optional when supplied by the runtime environment).
- `FIRESTORE_DATABASE_ID`: the Firestore database ID used by the app (defaults to the repository's configured database).
- `APP_URL`: the public HTTPS origin of the backend.
- `DPC_APK_URL`: public HTTPS URL serving the signed release APK.
- `DPC_APK_CHECKSUM`: URL-safe Base64 SHA-256 checksum of that exact APK.

Before making an enrollment QR, create the corresponding `devices/{deviceId}` and `loans/{loanId}` Firestore records. In the dashboard, choose **QR Device Enrollment** and create a fresh code immediately before enrolling the handset. The token expires after 30 minutes and can be used once. Treat the QR as a temporary credential and do not share or photograph it unnecessarily.

## Build and sign

1. Open `android-device-agent/` in Android Studio with JDK 17 and Android Gradle Plugin 8.5.2 or newer compatible tooling.
2. Build a signed release APK. Keep the signing keystore private and use the same controlled release signing process for updates.
3. Upload the exact APK to `DPC_APK_URL` over HTTPS.
4. Compute the SHA-256 digest and encode it as URL-safe Base64 without padding for `DPC_APK_CHECKSUM`.
5. Start the backend with Firebase Admin access, `APP_URL`, the APK values, and `GATEWAY_SIGNING_SECRET` configured.
6. Use an eligible Android test phone, factory-reset it, and scan the enrollment QR from the Setup Wizard. Verify enrollment in Firestore and that the DPC has checked in.

The repository currently has no Gradle wrapper or committed signing keystore, and a signed release APK is not included. The APK URL and checksum are deployment inputs, not generated automatically by this repository.

## API flow

- Staff create an enrollment QR at `POST /api/devices/:deviceId/enrollment-qr`.
- The DPC consumes its token at `POST /api/dpc/enroll`.
- The DPC reports status at `POST /api/dpc/:deviceId/heartbeat` and polls `GET /api/dpc/:deviceId/commands`.
- Staff queue a signed command at `POST /api/devices/:deviceId/command`.
- The DPC acknowledges it at `POST /api/dpc/:deviceId/commands/:commandId/ack`.

Remote lock requests are rejected unless the linked Firestore loan is recorded beyond its grace period. Remote unlock currently requires a super-admin override and an explicit lease duration. **Do not use that override as a payment-confirmation mechanism:** the repository still needs a real payment-provider integration and a trusted settlement workflow before payment-triggered unlocks are enabled.

## Limits and validation

Android OEM firmware and setup behavior differ. Test every phone model, Android release, provisioning route, OS update, reboot, and recovery/reset behavior you intend to support. Do not promise universal compatibility or factory-reset-proof locking. Stronger reset resistance can require OEM/reseller enrollment programs. Preserve access to emergency calling and a practical payment route, and have local legal and consumer-protection requirements reviewed before field deployment.
