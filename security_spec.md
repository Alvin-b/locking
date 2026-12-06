# PAYGO Firestore Security Specification

## 1. Data Invariants
1. Every document ID across all collections must match `^[a-zA-Z0-9_\-]+$` and be at most 128 characters.
2. Only verified authenticated staff users (`request.auth.token.email_verified == true`) with an active `users/{uid}` document or the bootstrapped super admin (`zeekerke003@gmail.com`) may access operational collections.
3. Self-registered users cannot assign themselves `super_admin` or `risk_officer` privileges; non-bootstrapped self-creation is strictly constrained to `role == 'auditor'` and `status == 'active'`.
4. `borrower_pii/{loanId}` contains AES-256-GCM encrypted sensitive data and is strictly isolated from `auditor` accounts; only `super_admin`, `risk_officer`, or the `ownerAgentId` field agent may read it.
5. `payments` and `audit_logs` are immutable ledgers (`allow delete: if false`, and `allow update: if false` on `audit_logs`).
6. All `createdAt` and `updatedAt` timestamps must equal `request.time`, and `createdAt` is immutable on update.

## 2. Dirty Dozen Attack Payloads (Expected: PERMISSION_DENIED)
1. **Unauthenticated read on `/loans/loan_1`** -> Denied by `isSignedIn()`.
2. **Unverified email token (`email_verified: false`) pretending to be `zeekerke003@gmail.com`** -> Denied by `email_verified == true`.
3. **Self-privilege escalation on `/users/{uid}` create with `role: "super_admin"`** -> Denied for non-bootstrapped accounts.
4. **Shadow field injection on `/loans/loan_1` create (`extraAdminOverride: true`)** -> Denied by `data.keys().hasOnly(...)`.
5. **Auditor attempting to read `/borrower_pii/loan_1`** -> Denied by `isRiskOrAdmin() || isAssignedAgent()`.
6. **Field agent attempting to list `/loans` assigned to another agent without manager role** -> Denied by `resource.data.assignedAgentId == request.auth.uid`.
7. **Client attempting to forge `createdAt` in the past on `/payments/pay_1`** -> Denied by `incoming().createdAt == request.time`.
8. **Any user attempting to update or delete `/audit_logs/log_1`** -> Denied by `allow update, delete: if false`.
9. **Field agent attempting to overwrite `creditScore` or `fraudScore` during payment update on `/loans/loan_1`** -> Denied by `affectedKeys().hasOnly(...)` action partitioning.
10. **Oversized 10KB string injected into `borrowerName` on `/loans/loan_1`** -> Denied by `data.borrowerName.size() <= 120`.
11. **Path poisoning ID `loan_$$$_invalid` on `/devices/loan_$$$_invalid`** -> Denied by `isValidId()`.
12. **Client attempting to spoof `actorUid` in `/audit_logs/log_1`** -> Denied by `incoming().actorUid == request.auth.uid`.
