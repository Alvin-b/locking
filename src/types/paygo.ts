export type StaffRole = 'super_admin' | 'risk_officer' | 'field_agent' | 'auditor';

export type StaffStatus = 'active' | 'suspended';

export interface StaffUser {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  role: StaffRole;
  region: string;
  status: StaffStatus;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type LoanStatus = 'active' | 'grace_warning' | 'overdue' | 'locked' | 'paid_off';
export type RiskTier = 'Low' | 'Moderate' | 'High' | 'Critical';
export type RepaymentCadence = 'daily' | 'weekly' | 'monthly';

export interface LoanAccount {
  id: string;
  loanCode: string;
  borrowerName: string;
  region: string;
  currency: string;
  deviceId: string;
  deviceModel: string;
  imeiLast4: string;
  principalAmount: number;
  downPaymentAmount: number;
  totalPayable: number;
  amountPaid: number;
  remainingBalance: number;
  installmentAmount: number;
  cadence: RepaymentCadence;
  nextDueDate: string;
  daysOverdue: number;
  graceDays: number;
  status: LoanStatus;
  creditScore: number;
  fraudScore: number;
  riskTier: RiskTier;
  assignedAgentId: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface BorrowerPII {
  id: string;
  loanId: string;
  ownerAgentId: string;
  encryptedPayload: string;
  iv: string;
  keyFingerprint: string;
  maskedNationalId: string;
  maskedPhone: string;
  kycStatus: 'pending' | 'verified' | 'flagged' | 'rejected';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface DecryptedPIIFields {
  nationalId: string;
  fullPhone: string;
  residentialAddress: string;
  nextOfKinContact: string;
}

export type LockState = 'unlocked' | 'grace_warning' | 'locked';

export interface ManagedDevice {
  id: string;
  imei: string;
  model: string;
  osPlatform: 'Android' | 'iOS';
  loanId: string;
  borrowerName: string;
  lockState: LockState;
  enrollmentMethod: 'ZeroTouch' | 'KnoxGuard' | 'DEP_MDM';
  lastHeartbeat: string;
  batteryPct: number;
  simCarrier: string;
  offlineUnlockHash: string;
  autoLockEnabled: boolean;
  assignedAgentId: string;
  paidUntil?: string;
  leaseSeq?: number;
  leaseSignature?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type PaymentGateway = 'M-Pesa' | 'MTN MoMo' | 'Airtel Money' | 'Wave' | 'Cash Voucher';

export interface RepaymentTransaction {
  id: string;
  loanId: string;
  deviceId: string;
  borrowerName: string;
  gateway: PaymentGateway;
  amount: number;
  currency: string;
  msisdnMasked: string;
  externalRef: string;
  receiptSignature: string;
  syncMode: 'online' | 'offline_synced';
  status: 'settled' | 'reversed';
  recordedByUid: string;
  createdAt?: unknown;
}

export interface KycApplication {
  id: string;
  applicantName: string;
  region: string;
  deviceModel: string;
  requestedAmount: number;
  downPaymentPct: number;
  monthlyIncome: number;
  simAgeMonths: number;
  momoTxVolume90d: number;
  encryptedKycBundle: string;
  iv: string;
  kycStatus: 'pending' | 'ai_assessed' | 'approved' | 'flagged_fraud' | 'rejected';
  aiCreditScore: number;
  aiFraudProbability: number;
  aiRiskTier: RiskTier;
  aiFraudSignals: string[];
  aiSummary: string;
  submittedByUid: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type SmsLanguage = 'en' | 'sw' | 'fr' | 'ha';
export type SmsTemplateType =
  | 'upcoming_due'
  | 'due_today'
  | 'grace_warning'
  | 'pre_lock_final'
  | 'payment_receipt';

export interface SmsReminder {
  id: string;
  loanId: string;
  borrowerName: string;
  recipientMasked: string;
  language: SmsLanguage;
  templateType: SmsTemplateType;
  messageBody: string;
  deliveryStatus: 'delivered' | 'queued' | 'failed';
  triggeredByUid: string;
  createdAt?: unknown;
}

export interface AuditLog {
  id: string;
  actorUid: string;
  actorEmail: string;
  actorRole: string;
  action: string;
  targetCollection: string;
  targetId: string;
  summary: string;
  payloadDigest: string;
  createdAt?: unknown;
}

export interface OfflinePendingPayment {
  id: string;
  loanId: string;
  deviceId: string;
  loanCode: string;
  borrowerName: string;
  gateway: PaymentGateway;
  amount: number;
  currency: string;
  msisdnMasked: string;
  capturedAt: string;
  clientIntegrityHash: string;
}

export interface AiRiskAssessmentResult {
  creditScore: number;
  fraudProbability: number;
  riskTier: RiskTier;
  fraudSignals: string[];
  recommendedDownPaymentPct: number;
  maxLoanLimitUsd: number;
  underwritingRecommendation: 'Approve' | 'Manual Review' | 'Decline';
  decisionSummary: string;
}

export type NavSection =
  | 'overview'
  | 'loans'
  | 'devices'
  | 'kyc'
  | 'payments'
  | 'sms'
  | 'governance';
