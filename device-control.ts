import crypto from 'node:crypto';
import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Timestamp, type Firestore } from 'firebase-admin/firestore';
import QRCode from 'qrcode';

let firestore: Firestore | undefined;

function db(): Firestore {
  if (firestore) return firestore;
  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || 'gen-lang-client-0064139693';
  if (!getApps().length) {
    const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
    if (json) {
      const serviceAccount = JSON.parse(json);
      initializeApp({ credential: cert(serviceAccount), projectId });
    } else {
      initializeApp({ credential: applicationDefault(), projectId });
    }
  }
  const databaseId = process.env.FIRESTORE_DATABASE_ID || 'ai-studio-45ac825a-38dc-4713-a29d-d9a59a99c03c';
  firestore = getFirestore(getApps()[0], databaseId);
  return firestore;
}

function signingSecret(): Buffer {
  const configured = process.env.GATEWAY_SIGNING_SECRET?.trim();
  if (!configured || configured.length < 32) {
    throw new Error('GATEWAY_SIGNING_SECRET must be configured with at least 32 characters.');
  }
  return Buffer.from(configured, 'utf8');
}

function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function deriveOfflineProvisionKey(deviceId: string, imei: string): string {
  return crypto.createHmac('sha256', signingSecret())
    .update(`korapay-device-prov:${deviceId}:${imei}`)
    .digest('hex');
}

export async function generateOfflineUnlockPin(
  deviceId: string,
  imei: string,
  currentLeaseSeq: number,
  extensionDays: number,
  issuedBy: { uid: string; email: string; role: string }
): Promise<{ unlockPin: string; extensionDays: number; nextLeaseSeq: number }> {
  if (!Number.isInteger(extensionDays) || extensionDays < 1 || extensionDays > 90) {
    throw new Error('Extension must be between 1 and 90 days.');
  }
  const database = db();
  const [deviceSnap, enrollmentSnap] = await Promise.all([
    database.collection('devices').doc(deviceId).get(),
    database.collection('dpc_devices').doc(deviceId).get(),
  ]);
  if (!deviceSnap.exists || String(deviceSnap.data()?.imei || '') !== imei) {
    throw new Error('Device ID and IMEI do not match a managed device record.');
  }
  if (!enrollmentSnap.exists || enrollmentSnap.data()?.status !== 'active') {
    throw new Error('Offline unlock tokens require an active Android DPC enrollment.');
  }
  const storedSeq = Math.max(1, Math.round(Number(deviceSnap.data()?.leaseSeq || 1)));
  if (currentLeaseSeq !== storedSeq) throw new Error('The device lease sequence changed. Refresh the device before generating a token.');

  const nextLeaseSeq = storedSeq + 1;
  const provisioningKey = Buffer.from(deriveOfflineProvisionKey(deviceId, imei), 'hex');
  const digest = crypto.createHmac('sha256', provisioningKey)
    .update(`${deviceId}:${imei}:${nextLeaseSeq}:${extensionDays}`)
    .digest();
  const intVal = digest.readInt32BE(0) & 0x7fffffff;
  const tag8 = String(intVal % 100_000_000).padStart(8, '0');
  const days2 = String(extensionDays).padStart(2, '0');
  const unlockPin = `${days2}-${tag8.slice(0, 4)}-${tag8.slice(4, 8)}`;

  await database.collection('audit_logs').add({
    actorUid: issuedBy.uid,
    actorEmail: issuedBy.email,
    actorRole: issuedBy.role,
    action: 'DPC_OFFLINE_UNLOCK_TOKEN_ISSUED',
    targetCollection: 'devices',
    targetId: deviceId,
    summary: `Offline unlock token issued for ${extensionDays} days at lease sequence ${nextLeaseSeq}.`,
    payloadDigest: sha256(`${deviceId}|${imei}|${nextLeaseSeq}|${extensionDays}`),
    createdAt: FieldValue.serverTimestamp(),
  });
  return { unlockPin, extensionDays, nextLeaseSeq };
}

function safeEqualHex(a: string, b: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(a) || !/^[a-f0-9]{64}$/i.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export interface EnrollmentBundle {
  deviceId: string;
  qrPayload: Record<string, unknown>;
  qrCodeDataUrl: string;
  expiresAt: string;
}

export async function createEnrollmentBundle(deviceId: string, createdByUid: string): Promise<EnrollmentBundle> {
  const apkUrl = process.env.DPC_APK_URL?.trim();
  const apkChecksum = process.env.DPC_APK_CHECKSUM?.trim();
  const apiBaseUrl = process.env.APP_URL?.trim();
  if (!apkUrl || !apkChecksum || !apiBaseUrl) {
    throw new Error('Configure DPC_APK_URL, DPC_APK_CHECKSUM, and APP_URL before issuing enrollment QR codes.');
  }
  if (!apkUrl.startsWith('https://') || !apiBaseUrl.startsWith('https://')) {
    throw new Error('DPC_APK_URL and APP_URL must use HTTPS.');
  }
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(apkChecksum)) {
    throw new Error('DPC_APK_CHECKSUM must be the URL-safe Base64 SHA-256 APK checksum.');
  }

  const managedDevice = await db().collection('devices').doc(deviceId).get();
  if (!managedDevice.exists) throw new Error('Create the device record before enrolling its Android handset.');
  const deviceData = managedDevice.data()!;
  const loanId = String(deviceData.loanId || '');
  const loan = loanId ? await db().collection('loans').doc(loanId).get() : null;
  const loanData = loan?.data();
  const parsedPaidUntil = Date.parse(String(deviceData.paidUntil || ''));
  const paidUntilMs = Number.isFinite(parsedPaidUntil) ? parsedPaidUntil : Date.now() + 7 * 86_400_000;
  const leaseSeq = Math.max(1, Math.round(Number(deviceData.leaseSeq || 1)));
  const graceHours = Math.max(0, Math.min(720, Math.round(Number(loanData?.graceDays ?? 3) * 24)));

  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + 30 * 60_000);
  const tokenHash = sha256(token);
  await db().collection('dpc_enrollment_tokens').doc(tokenHash).set({
    deviceId,
    createdByUid,
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromDate(expiresAt),
    consumedAt: null,
    paidUntilMs,
    leaseSeq,
    graceHours,
    imei: String(deviceData.imei || ''),
  });

  const qrPayload = {
    'android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME':
      'com.korapay.paygo.dpc/.PaygoDeviceAdminReceiver',
    'android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION': apkUrl,
    'android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_CHECKSUM': apkChecksum,
    'android.app.extra.PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED': true,
    'android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE': {
      deviceId,
      apiBaseUrl,
      enrollmentToken: token,
      paidUntilMs,
      graceHours,
    },
  };
  const qrCodeDataUrl = await QRCode.toDataURL(JSON.stringify(qrPayload), {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 420,
  });
  return { deviceId, qrPayload, qrCodeDataUrl, expiresAt: expiresAt.toISOString() };
}

export async function claimEnrollment(
  token: string,
  details: { model: string; androidVersion: string; appVersion: string }
): Promise<{
  deviceId: string;
  apiToken: string;
  commandKeyHex: string;
  offlineKeyHex: string;
  imei: string;
  paidUntilMs: number;
  leaseSeq: number;
  graceHours: number;
}> {
  if (!token || token.length > 128) throw new Error('Invalid enrollment token.');
  const dbConn = db();
  const tokenHash = sha256(token);
  const tokenRef = dbConn.collection('dpc_enrollment_tokens').doc(tokenHash);
  const apiToken = crypto.randomBytes(32).toString('base64url');
  let paidUntilMs = 0;
  let leaseSeq = 1;
  let graceHours = 72;
  let imei = '';
  const deviceRefForTransaction = await dbConn.runTransaction(async (tx) => {
    const tokenSnap = await tx.get(tokenRef);
    if (!tokenSnap.exists) throw new Error('Enrollment token is invalid or has already been used.');
    const tokenData = tokenSnap.data()!;
    const expiresAt = tokenData.expiresAt as Timestamp | undefined;
    if (tokenData.consumedAt || !expiresAt || expiresAt.toMillis() <= Date.now()) {
      throw new Error('Enrollment token is expired or already used.');
    }
    const deviceRef = dbConn.collection('dpc_devices').doc(String(tokenData.deviceId));
    paidUntilMs = Number(tokenData.paidUntilMs || 0);
    leaseSeq = Math.max(1, Math.round(Number(tokenData.leaseSeq || 1)));
    graceHours = Number(tokenData.graceHours || 72);
    imei = String(tokenData.imei || '');
    const existing = await tx.get(deviceRef);
    if (existing.exists && existing.data()?.status === 'active') {
      throw new Error('This device already has an active DPC enrollment.');
    }
    tx.update(tokenRef, { consumedAt: FieldValue.serverTimestamp() });
    tx.set(deviceRef, {
      deviceId: String(tokenData.deviceId),
      apiTokenHash: sha256(apiToken),
      status: 'active',
      nextCommandSeq: 0,
      model: String(details.model || 'Android device').slice(0, 100),
      androidVersion: String(details.androidVersion || '').slice(0, 40),
      appVersion: String(details.appVersion || '').slice(0, 40),
      enrolledAt: FieldValue.serverTimestamp(),
      lastSeenAt: FieldValue.serverTimestamp(),
      enrolledByUid: String(tokenData.createdByUid || ''),
    });
    return deviceRef;
  });
  const deviceId = deviceRefForTransaction.id;
  const commandKeyHex = crypto
    .createHmac('sha256', signingSecret())
    .update(`korapay-dpc-command-key:v1:${deviceId}`)
    .digest('hex');
  const offlineKeyHex = deriveOfflineProvisionKey(deviceId, imei);
  return { deviceId, apiToken, commandKeyHex, offlineKeyHex, imei, paidUntilMs, leaseSeq, graceHours };
}

export async function authenticateDpc(deviceId: string, bearerToken: string): Promise<boolean> {
  if (!deviceId || !bearerToken || bearerToken.length > 256) return false;
  const snap = await db().collection('dpc_devices').doc(deviceId).get();
  if (!snap.exists || snap.data()?.status !== 'active') return false;
  const expectedHash = String(snap.data()?.apiTokenHash || '');
  return safeEqualHex(expectedHash, sha256(bearerToken));
}

export interface SignedDeviceCommand {
  id: string;
  seq: number;
  action: 'LOCK' | 'UNLOCK' | 'GRACE_WARNING';
  reason: string;
  leaseUntilMs: number;
  issuedAtMs: number;
  expiresAtMs: number;
  signatureHex: string;
}

function commandKey(deviceId: string): Buffer {
  return crypto
    .createHmac('sha256', signingSecret())
    .update(`korapay-dpc-command-key:v1:${deviceId}`)
    .digest();
}

function canonicalCommand(deviceId: string, command: Omit<SignedDeviceCommand, 'signatureHex'>): string {
  return [
    'korapay-dpc-command-v1',
    deviceId,
    command.id,
    command.seq,
    command.action,
    command.reason,
    command.leaseUntilMs,
    command.issuedAtMs,
    command.expiresAtMs,
  ].join('|');
}

export async function enqueueDeviceCommand(
  deviceId: string,
  action: 'LOCK' | 'UNLOCK' | 'GRACE_WARNING',
  reason: string,
  issuedBy: { uid: string; email: string; role: string },
  leaseUntilMs = 0
): Promise<SignedDeviceCommand> {
  const dbConn = db();
  const deviceRef = dbConn.collection('dpc_devices').doc(deviceId);
  const commandsRef = deviceRef.collection('commands');
  if (action === 'LOCK') {
    const appDevice = await dbConn.collection('devices').doc(deviceId).get();
    const loanId = String(appDevice.data()?.loanId || '');
    const loan = loanId ? await dbConn.collection('loans').doc(loanId).get() : null;
    const loanData = loan?.data();
    if (!appDevice.exists || !loanData || Number(loanData.remainingBalance) <= 0 || Number(loanData.daysOverdue) <= Number(loanData.graceDays)) {
      throw new Error('Lock blocked: the linked loan is not beyond its recorded grace period.');
    }
  }
  const id = crypto.randomUUID();
  const issuedAtMs = Date.now();
  const expiresAtMs = issuedAtMs + 24 * 60 * 60_000;
  let seq = 0;
  await dbConn.runTransaction(async (tx) => {
    const deviceSnap = await tx.get(deviceRef);
    if (!deviceSnap.exists || deviceSnap.data()?.status !== 'active') {
      throw new Error('Device is not actively enrolled in the DPC service.');
    }
    seq = Number(deviceSnap.data()?.nextCommandSeq || 0) + 1;
    tx.update(deviceRef, { nextCommandSeq: seq });
    tx.create(commandsRef.doc(id), {
      id,
      seq,
      action,
      reason: reason.slice(0, 240),
      leaseUntilMs,
      issuedAtMs,
      expiresAtMs,
      state: 'pending',
      issuedByUid: issuedBy.uid,
      issuedByEmail: issuedBy.email,
      issuedByRole: issuedBy.role,
      createdAt: FieldValue.serverTimestamp(),
      acknowledgedAt: null,
    });
  });
  const unsigned = { id, seq, action, reason: reason.slice(0, 240), leaseUntilMs, issuedAtMs, expiresAtMs };
  const signatureHex = crypto.createHmac('sha256', commandKey(deviceId))
    .update(canonicalCommand(deviceId, unsigned))
    .digest('hex');
  await dbConn.collection('audit_logs').add({
    actorUid: issuedBy.uid,
    actorEmail: issuedBy.email,
    actorRole: issuedBy.role,
    action: `DPC_COMMAND_${action}`,
    targetCollection: 'devices',
    targetId: deviceId,
    summary: `${action} command ${id} queued: ${reason.slice(0, 200)}`,
    payloadDigest: sha256(`${deviceId}|${id}|${seq}|${action}|${reason}`),
    createdAt: FieldValue.serverTimestamp(),
  });
  return { ...unsigned, signatureHex };
}

export async function fetchPendingCommands(deviceId: string): Promise<SignedDeviceCommand[]> {
  const deviceRef = db().collection('dpc_devices').doc(deviceId);
  const snap = await deviceRef.collection('commands').orderBy('seq', 'asc').limit(30).get();
  const result: SignedDeviceCommand[] = [];
  for (const doc of snap.docs) {
    const data = doc.data();
    if (data.state !== 'pending' && data.state !== 'delivered') continue;
    const unsigned = {
      id: String(data.id),
      seq: Number(data.seq),
      action: data.action as 'LOCK' | 'UNLOCK',
      reason: String(data.reason || ''),
      leaseUntilMs: Number(data.leaseUntilMs || 0),
      issuedAtMs: Number(data.issuedAtMs),
      expiresAtMs: Number(data.expiresAtMs),
    };
    const signatureHex = crypto.createHmac('sha256', commandKey(deviceId))
      .update(canonicalCommand(deviceId, unsigned))
      .digest('hex');
    result.push({ ...unsigned, signatureHex });
    if (data.state === 'pending') {
      await doc.ref.update({ state: 'delivered', deliveredAt: FieldValue.serverTimestamp() });
    }
  }
  return result;
}

export async function acknowledgeDeviceCommand(
  deviceId: string,
  commandId: string,
  outcome: 'applied' | 'rejected' | 'expired',
  detail: string
): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(commandId)) throw new Error('Invalid command ID.');
  const dbConn = db();
  const deviceRef = dbConn.collection('dpc_devices').doc(deviceId);
  const commandRef = deviceRef.collection('commands').doc(commandId);
  const appDeviceRef = dbConn.collection('devices').doc(deviceId);
  await dbConn.runTransaction(async (tx) => {
    const snap = await tx.get(commandRef);
    if (!snap.exists) throw new Error('Command was not found.');
    if (snap.data()?.state === 'acknowledged') return;
    const appDeviceSnap = await tx.get(appDeviceRef);
    tx.update(commandRef, {
      state: 'acknowledged',
      outcome,
      detail: detail.slice(0, 240),
      acknowledgedAt: FieldValue.serverTimestamp(),
    });
    if (outcome === 'applied' && appDeviceSnap.exists) {
      const action = String(snap.data()?.action || '');
      if (action === 'LOCK' || action === 'UNLOCK' || action === 'GRACE_WARNING') {
        tx.update(appDeviceRef, {
          lockState: action === 'LOCK' ? 'locked' : action === 'GRACE_WARNING' ? 'grace_warning' : 'unlocked',
          ...(action === 'UNLOCK' ? { paidUntil: new Date(Number(snap.data()?.leaseUntilMs || 0)).toISOString() } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }
    tx.update(deviceRef, { lastSeenAt: FieldValue.serverTimestamp(), lastCommandId: commandId });
  });
}

export async function recordDpcHeartbeat(
  deviceId: string,
  details: {
    batteryPct?: number;
    appVersion?: string;
    androidVersion?: string;
    leaseSeq?: number;
    paidUntilMs?: number;
    lockState?: 'locked' | 'unlocked' | 'grace_warning';
  }
): Promise<void> {
  const patch: Record<string, unknown> = { lastSeenAt: FieldValue.serverTimestamp() };
  if (Number.isInteger(details.batteryPct)) patch.batteryPct = Math.max(0, Math.min(100, Number(details.batteryPct)));
  if (details.appVersion) patch.appVersion = String(details.appVersion).slice(0, 40);
  if (details.androidVersion) patch.androidVersion = String(details.androidVersion).slice(0, 40);
  if (Number.isSafeInteger(details.leaseSeq) && Number(details.leaseSeq) >= 1 &&
      Number.isFinite(details.paidUntilMs) && Number(details.paidUntilMs) > 0 &&
      ['locked', 'unlocked', 'grace_warning'].includes(String(details.lockState))) {
    const database = db();
    const dpcRef = database.collection('dpc_devices').doc(deviceId);
    const managedDeviceRef = database.collection('devices').doc(deviceId);
    await database.runTransaction(async (tx) => {
      const dpcSnap = await tx.get(dpcRef);
      const managedSnap = await tx.get(managedDeviceRef);
      if (!dpcSnap.exists || !managedSnap.exists) throw new Error('Enrolled device record was not found.');
      const incomingSeq = Number(details.leaseSeq);
      const storedSeq = Math.max(1, Number(managedSnap.data()?.leaseSeq || 1));
      if (incomingSeq >= storedSeq) {
        tx.update(managedDeviceRef, {
          leaseSeq: incomingSeq,
          paidUntil: new Date(Number(details.paidUntilMs)).toISOString(),
          lockState: details.lockState,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      tx.update(dpcRef, patch);
    });
    return;
  }
  await db().collection('dpc_devices').doc(deviceId).update(patch);
}
