import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type QueryConstraint,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from '../firebase';
import type {
  AuditLog,
  BorrowerPII,
  KycApplication,
  LoanAccount,
  LockState,
  ManagedDevice,
  PaymentGateway,
  RepaymentTransaction,
  SmsLanguage,
  SmsReminder,
  SmsTemplateType,
  StaffRole,
  StaffUser,
} from '../types/paygo';
import { sha256Hex } from '../utils/e2ee';

export const BOOTSTRAPPED_ADMIN_EMAIL = 'zeekerke003@gmail.com';

export function makeSafeId(prefix: string): string {
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 14);
  return `${prefix}_${rand}`;
}

export async function getAuthHeader(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) throw new Error('User must be signed in.');
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

export async function ensureStaffProfile(): Promise<StaffUser> {
  const user = auth.currentUser;
  if (!user || !user.email) {
    throw new Error('Verified Google account required.');
  }

  const userRef = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(userRef);
    if (snap.exists()) {
      return { id: snap.id, ...(snap.data() as Omit<StaffUser, 'id'>) };
    }

    const isBootAdmin = user.email.toLowerCase() === BOOTSTRAPPED_ADMIN_EMAIL;
    const defaultRole: StaffRole = isBootAdmin ? 'super_admin' : 'auditor';
    const profile: Omit<StaffUser, 'id'> = {
      uid: user.uid,
      email: user.email,
      displayName: (user.displayName || user.email.split('@')[0]).slice(0, 120),
      role: defaultRole,
      region: 'East Africa Hub',
      status: 'active',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    await setDoc(userRef, profile);
    return { id: user.uid, ...profile };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}`);
  }
}

export async function listStaffUsers(): Promise<StaffUser[]> {
  try {
    const q = query(collection(db, 'users'), limit(50));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<StaffUser, 'id'>) }));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'users');
  }
}

export async function updateStaffUserRole(
  targetUid: string,
  newRole: StaffRole,
  newStatus: 'active' | 'suspended',
  actor: StaffUser
): Promise<void> {
  try {
    const batch = writeBatch(db);
    const targetRef = doc(db, 'users', targetUid);
    batch.update(targetRef, {
      role: newRole,
      status: newStatus,
      updatedAt: serverTimestamp(),
    });

    const logId = makeSafeId('aud');
    const digest = await sha256Hex(`rbac:${targetUid}:${newRole}:${newStatus}:${Date.now()}`);
    batch.set(doc(db, 'audit_logs', logId), {
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'RBAC_ROLE_UPDATE',
      targetCollection: 'users',
      targetId: targetUid,
      summary: `Updated staff role to ${newRole} (${newStatus})`,
      payloadDigest: digest,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `users/${targetUid}`);
  }
}

export async function provisionStaffMember(
  input: { uid: string; email: string; displayName: string; role: StaffRole; region: string },
  actor: StaffUser
): Promise<void> {
  const cleanId = input.uid.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'users', cleanId), {
      uid: cleanId,
      email: input.email.trim().slice(0, 200),
      displayName: input.displayName.trim().slice(0, 120),
      role: input.role,
      region: input.region.trim().slice(0, 64),
      status: 'active',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const logId = makeSafeId('aud');
    const digest = await sha256Hex(`provision:${cleanId}:${input.role}:${Date.now()}`);
    batch.set(doc(db, 'audit_logs', logId), {
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'RBAC_USER_PROVISIONED',
      targetCollection: 'users',
      targetId: cleanId,
      summary: `Provisioned ${input.email} as ${input.role} in ${input.region}`,
      payloadDigest: digest,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `users/${cleanId}`);
  }
}

function getScopedConstraints(staff: StaffUser, ownerField: string): QueryConstraint[] {
  if (staff.role === 'field_agent') {
    return [where(ownerField, '==', staff.uid), limit(50)];
  }
  return [orderBy('createdAt', 'desc'), limit(50)];
}

export async function fetchPortfolioSnapshot(staff: StaffUser) {
  const uid = staff.uid;
  const isViewer = staff.role !== 'field_agent';

  const loadLoans = async (): Promise<LoanAccount[]> => {
    try {
      const q = query(collection(db, 'loans'), ...getScopedConstraints(staff, 'assignedAgentId'));
      const snap = await getDocs(q);
      return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<LoanAccount, 'id'>) }));
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'loans');
    }
  };

  const loadDevices = async (): Promise<ManagedDevice[]> => {
    try {
      const q = query(collection(db, 'devices'), ...getScopedConstraints(staff, 'assignedAgentId'));
      const snap = await getDocs(q);
      return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ManagedDevice, 'id'>) }));
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'devices');
    }
  };

  const loadPayments = async (): Promise<RepaymentTransaction[]> => {
    try {
      const q = query(collection(db, 'payments'), ...getScopedConstraints(staff, 'recordedByUid'));
      const snap = await getDocs(q);
      return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<RepaymentTransaction, 'id'>) }));
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'payments');
    }
  };

  const loadKyc = async (): Promise<KycApplication[]> => {
    try {
      const q = query(
        collection(db, 'kyc_applications'),
        ...getScopedConstraints(staff, 'submittedByUid')
      );
      const snap = await getDocs(q);
      return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<KycApplication, 'id'>) }));
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'kyc_applications');
    }
  };

  const loadSms = async (): Promise<SmsReminder[]> => {
    try {
      const q = query(
        collection(db, 'sms_reminders'),
        ...getScopedConstraints(staff, 'triggeredByUid')
      );
      const snap = await getDocs(q);
      return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<SmsReminder, 'id'>) }));
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'sms_reminders');
    }
  };

  const loadAuditLogs = async (): Promise<AuditLog[]> => {
    if (!isViewer) return [];
    try {
      const q = query(collection(db, 'audit_logs'), orderBy('createdAt', 'desc'), limit(60));
      const snap = await getDocs(q);
      return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<AuditLog, 'id'>) }));
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'audit_logs');
    }
  };

  const loadPiiMeta = async (): Promise<BorrowerPII[]> => {
    if (staff.role === 'auditor') return [];
    try {
      const q =
        staff.role === 'field_agent'
          ? query(collection(db, 'borrower_pii'), where('ownerAgentId', '==', uid), limit(50))
          : query(collection(db, 'borrower_pii'), limit(50));
      const snap = await getDocs(q);
      return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<BorrowerPII, 'id'>) }));
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'borrower_pii');
    }
  };

  const [loans, devices, payments, kycApps, smsLogs, auditLogs, piiRecords] = await Promise.all([
    loadLoans(),
    loadDevices(),
    loadPayments(),
    loadKyc(),
    loadSms(),
    loadAuditLogs(),
    loadPiiMeta(),
  ]);

  return { loans, devices, payments, kycApps, smsLogs, auditLogs, piiRecords };
}

export async function writeAuditEvent(
  actor: StaffUser,
  action: string,
  targetCollection: string,
  targetId: string,
  summary: string
): Promise<void> {
  const logId = makeSafeId('aud');
  try {
    const digest = await sha256Hex(`${actor.uid}:${action}:${targetId}:${Date.now()}`);
    await setDoc(doc(db, 'audit_logs', logId), {
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: action.slice(0, 80),
      targetCollection: targetCollection.slice(0, 64),
      targetId: targetId.slice(0, 128),
      summary: summary.slice(0, 500),
      payloadDigest: digest,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `audit_logs/${logId}`);
  }
}

export async function updateDeviceLockState(
  device: ManagedDevice,
  loan: LoanAccount | undefined,
  newLockState: LockState,
  reason: string,
  actor: StaffUser
): Promise<void> {
  try {
    const batch = writeBatch(db);
    const deviceRef = doc(db, 'devices', device.id);
    batch.update(deviceRef, {
      lockState: newLockState,
      lastHeartbeat: new Date().toISOString().slice(0, 19).replace('T', ' '),
      updatedAt: serverTimestamp(),
    });

    if (loan) {
      const nextLoanStatus =
        newLockState === 'locked'
          ? 'locked'
          : newLockState === 'grace_warning'
          ? 'grace_warning'
          : loan.remainingBalance <= 0
          ? 'paid_off'
          : 'active';
      batch.update(doc(db, 'loans', loan.id), {
        status: nextLoanStatus,
        updatedAt: serverTimestamp(),
      });
    }

    const logId = makeSafeId('aud');
    const digest = await sha256Hex(`lock:${device.id}:${newLockState}:${Date.now()}`);
    batch.set(doc(db, 'audit_logs', logId), {
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: `DEVICE_${newLockState.toUpperCase()}`,
      targetCollection: 'devices',
      targetId: device.id,
      summary: `${reason} (${device.model} · IMEI ****${device.imei.slice(-4)})`,
      payloadDigest: digest,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `devices/${device.id}`);
  }
}

export async function updateDeviceOfflineLease(
  deviceId: string,
  paidUntil: string,
  leaseSeq: number,
  leaseSignature: string,
  lockState: LockState,
  actor: StaffUser,
  auditSummary: string
): Promise<void> {
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'devices', deviceId), {
      paidUntil,
      leaseSeq,
      leaseSignature,
      lockState,
      updatedAt: serverTimestamp(),
    });

    const logId = makeSafeId('aud');
    const digest = await sha256Hex(`lease:${deviceId}:${leaseSeq}:${paidUntil}`);
    batch.set(doc(db, 'audit_logs', logId), {
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'OFFLINE_LEASE_UPDATED',
      targetCollection: 'devices',
      targetId: deviceId,
      summary: auditSummary,
      payloadDigest: digest,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `devices/${deviceId}`);
  }
}

export async function runAutomatedLockSweep(
  loans: LoanAccount[],
  devices: ManagedDevice[],
  actor: StaffUser
): Promise<number> {
  const targets = loans.filter((l) => {
    const dev = devices.find((d) => d.id === l.deviceId);
    if (!dev || !dev.autoLockEnabled) return false;
    return l.remainingBalance > 0 && l.daysOverdue > l.graceDays && dev.lockState !== 'locked';
  });

  if (targets.length === 0) return 0;

  try {
    const batch = writeBatch(db);
    for (const loan of targets.slice(0, 15)) {
      batch.update(doc(db, 'devices', loan.deviceId), {
        lockState: 'locked',
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'loans', loan.id), {
        status: 'locked',
        updatedAt: serverTimestamp(),
      });
    }

    const logId = makeSafeId('aud');
    const digest = await sha256Hex(`autolock_sweep:${targets.length}:${Date.now()}`);
    batch.set(doc(db, 'audit_logs', logId), {
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'AUTOMATED_LOCK_SWEEP',
      targetCollection: 'devices',
      targetId: 'batch_policy_engine',
      summary: `Automated PAYGO lock policy enforced on ${targets.length} overdue device(s)`,
      payloadDigest: digest,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
    return targets.length;
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, 'devices/batch_policy_engine');
  }
}

export async function settleRepaymentToFirestore(params: {
  loan: LoanAccount;
  device: ManagedDevice | undefined;
  gateway: PaymentGateway;
  amount: number;
  msisdnMasked: string;
  externalRef: string;
  receiptSignature: string;
  syncMode: 'online' | 'offline_synced';
  actor: StaffUser;
}): Promise<void> {
  const { loan, device, gateway, amount, msisdnMasked, externalRef, receiptSignature, syncMode, actor } = params;
  const paymentId = makeSafeId('pay');

  try {
    const batch = writeBatch(db);
    const newPaid = Number((loan.amountPaid + amount).toFixed(2));
    const newRemaining = Math.max(0, Number((loan.totalPayable - newPaid).toFixed(2)));
    const newStatus = newRemaining <= 0 ? 'paid_off' : 'active';

    batch.set(doc(db, 'payments', paymentId), {
      loanId: loan.id,
      deviceId: loan.deviceId,
      borrowerName: loan.borrowerName,
      gateway,
      amount,
      currency: loan.currency,
      msisdnMasked,
      externalRef,
      receiptSignature,
      syncMode,
      status: 'settled',
      recordedByUid: actor.uid,
      createdAt: serverTimestamp(),
    });

    const nextDue = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
    batch.update(doc(db, 'loans', loan.id), {
      amountPaid: newPaid,
      remainingBalance: newRemaining,
      daysOverdue: 0,
      status: newStatus,
      nextDueDate: newStatus === 'paid_off' ? 'Completed' : nextDue,
      updatedAt: serverTimestamp(),
    });

    if (device) {
      const nextPaidUntil = new Date(Date.now() + 7 * 86400_000).toISOString();
      batch.update(doc(db, 'devices', device.id), {
        lockState: 'unlocked',
        paidUntil: nextPaidUntil,
        leaseSeq: (device.leaseSeq ?? 1) + 1,
        leaseSignature: receiptSignature.slice(0, 32),
        lastHeartbeat: new Date().toISOString().slice(0, 19).replace('T', ' '),
        updatedAt: serverTimestamp(),
      });
    }

    const logId = makeSafeId('aud');
    const digest = await sha256Hex(`pay:${paymentId}:${externalRef}:${amount}`);
    batch.set(doc(db, 'audit_logs', logId), {
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: syncMode === 'offline_synced' ? 'OFFLINE_PAYMENT_SYNCED' : 'PAYMENT_SETTLED',
      targetCollection: 'payments',
      targetId: paymentId,
      summary: `Settled ${loan.currency} ${amount.toFixed(2)} via ${gateway} for ${loan.loanCode} (Ref ${externalRef})`,
      payloadDigest: digest,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `payments/${paymentId}`);
  }
}

export async function recordSmsReminder(params: {
  loan: LoanAccount;
  recipientMasked: string;
  language: SmsLanguage;
  templateType: SmsTemplateType;
  messageBody: string;
  deliveryStatus: 'delivered' | 'queued' | 'failed';
  actor: StaffUser;
}): Promise<void> {
  const smsId = makeSafeId('sms');
  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'sms_reminders', smsId), {
      loanId: params.loan.id,
      borrowerName: params.loan.borrowerName,
      recipientMasked: params.recipientMasked,
      language: params.language,
      templateType: params.templateType,
      messageBody: params.messageBody.slice(0, 500),
      deliveryStatus: params.deliveryStatus,
      triggeredByUid: params.actor.uid,
      createdAt: serverTimestamp(),
    });

    const logId = makeSafeId('aud');
    const digest = await sha256Hex(`sms:${smsId}:${params.loan.loanCode}:${params.templateType}`);
    batch.set(doc(db, 'audit_logs', logId), {
      actorUid: params.actor.uid,
      actorEmail: params.actor.email,
      actorRole: params.actor.role,
      action: 'SMS_REMINDER_DISPATCHED',
      targetCollection: 'sms_reminders',
      targetId: smsId,
      summary: `Sent ${params.language.toUpperCase()} (${params.templateType}) SMS to ${params.loan.borrowerName}`,
      payloadDigest: digest,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `sms_reminders/${smsId}`);
  }
}

export async function createKycApplicationDoc(
  data: Omit<KycApplication, 'id' | 'createdAt' | 'updatedAt'>,
  actor: StaffUser
): Promise<string> {
  const appId = makeSafeId('kyc');
  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'kyc_applications', appId), {
      ...data,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const logId = makeSafeId('aud');
    const digest = await sha256Hex(`kyc:${appId}:${data.aiCreditScore}:${data.aiFraudProbability}`);
    batch.set(doc(db, 'audit_logs', logId), {
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'KYC_AI_RISK_ASSESSED',
      targetCollection: 'kyc_applications',
      targetId: appId,
      summary: `AI KYC risk check for ${data.applicantName}: Score ${data.aiCreditScore}, Fraud ${data.aiFraudProbability}% (${data.aiRiskTier})`,
      payloadDigest: digest,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
    return appId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `kyc_applications/${appId}`);
  }
}

export async function approveKycIntoLoan(params: {
  kycApp: KycApplication;
  imei: string;
  osPlatform: 'Android' | 'iOS';
  simCarrier: string;
  encryptedPII: { encryptedPayload: string; iv: string; keyFingerprint: string };
  maskedNationalId: string;
  maskedPhone: string;
  actor: StaffUser;
}): Promise<void> {
  const { kycApp, imei, osPlatform, simCarrier, encryptedPII, maskedNationalId, maskedPhone, actor } = params;
  const loanId = makeSafeId('loan');
  const deviceId = makeSafeId('dev');
  const downAmt = Number(((kycApp.requestedAmount * kycApp.downPaymentPct) / 100).toFixed(2));
  const financedPrincipal = Number((kycApp.requestedAmount - downAmt).toFixed(2));
  const totalPayable = Number((financedPrincipal * 1.18).toFixed(2));
  const installment = Number((totalPayable / 26).toFixed(2));
  const cleanImei = imei.replace(/\D/g, '').padEnd(15, '0').slice(0, 15);
  const loanCode = `KP-${Math.floor(10000 + Math.random() * 89999)}`;

  try {
    const batch = writeBatch(db);
    const offlineHash = await sha256Hex(`unlock:${deviceId}:${cleanImei}`);

    batch.set(doc(db, 'devices', deviceId), {
      imei: cleanImei,
      model: kycApp.deviceModel,
      osPlatform,
      loanId,
      borrowerName: kycApp.applicantName,
      lockState: 'unlocked',
      enrollmentMethod: osPlatform === 'Android' ? 'KnoxGuard' : 'DEP_MDM',
      lastHeartbeat: new Date().toISOString().slice(0, 19).replace('T', ' '),
      batteryPct: 92,
      simCarrier: simCarrier.slice(0, 40),
      offlineUnlockHash: offlineHash,
      autoLockEnabled: true,
      assignedAgentId: kycApp.submittedByUid,
      paidUntil: new Date(Date.now() + 7 * 86400_000).toISOString(),
      leaseSeq: 1,
      leaseSignature: offlineHash,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    batch.set(doc(db, 'loans', loanId), {
      loanCode,
      borrowerName: kycApp.applicantName,
      region: kycApp.region,
      currency: 'USD',
      deviceId,
      deviceModel: kycApp.deviceModel,
      imeiLast4: cleanImei.slice(-4),
      principalAmount: kycApp.requestedAmount,
      downPaymentAmount: downAmt,
      totalPayable,
      amountPaid: 0,
      remainingBalance: totalPayable,
      installmentAmount: installment,
      cadence: 'weekly',
      nextDueDate: new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10),
      daysOverdue: 0,
      graceDays: 3,
      status: 'active',
      creditScore: kycApp.aiCreditScore,
      fraudScore: kycApp.aiFraudProbability,
      riskTier: kycApp.aiRiskTier,
      assignedAgentId: kycApp.submittedByUid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    batch.set(doc(db, 'borrower_pii', loanId), {
      loanId,
      ownerAgentId: kycApp.submittedByUid,
      encryptedPayload: encryptedPII.encryptedPayload,
      iv: encryptedPII.iv,
      keyFingerprint: encryptedPII.keyFingerprint,
      maskedNationalId,
      maskedPhone,
      kycStatus: 'verified',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    batch.update(doc(db, 'kyc_applications', kycApp.id), {
      kycStatus: 'approved',
      updatedAt: serverTimestamp(),
    });

    const logId = makeSafeId('aud');
    const digest = await sha256Hex(`approve_kyc:${kycApp.id}:${loanId}:${deviceId}`);
    batch.set(doc(db, 'audit_logs', logId), {
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'LOAN_ORIGINATED_FROM_KYC',
      targetCollection: 'loans',
      targetId: loanId,
      summary: `Originated ${loanCode} for ${kycApp.applicantName} (${kycApp.deviceModel}) with E2EE PII vault`,
      payloadDigest: digest,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `loans/${loanId}`);
  }
}

export async function updateKycStatus(
  appId: string,
  status: 'flagged_fraud' | 'rejected',
  applicantName: string,
  actor: StaffUser
): Promise<void> {
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'kyc_applications', appId), {
      kycStatus: status,
      updatedAt: serverTimestamp(),
    });

    const logId = makeSafeId('aud');
    const digest = await sha256Hex(`kyc_status:${appId}:${status}`);
    batch.set(doc(db, 'audit_logs', logId), {
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: `KYC_${status.toUpperCase()}`,
      targetCollection: 'kyc_applications',
      targetId: appId,
      summary: `Marked KYC application for ${applicantName} as ${status}`,
      payloadDigest: digest,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `kyc_applications/${appId}`);
  }
}
