import { useEffect, useState } from 'react';
import { Eye, EyeOff, Key, Shield, UserPlus } from 'lucide-react';
import type {
  AuditLog,
  BorrowerPII,
  DecryptedPIIFields,
  LoanAccount,
  StaffRole,
  StaffUser,
} from '../types/paygo';
import {
  listStaffUsers,
  provisionStaffMember,
  updateStaffUserRole,
  writeAuditEvent,
} from '../services/paygoStore';
import { decryptBorrowerPII } from '../utils/e2ee';

interface GovernanceViewProps {
  auditLogs: AuditLog[];
  piiRecords: BorrowerPII[];
  loans: LoanAccount[];
  staff: StaffUser;
  vaultPassphrase: string;
  onUpdateVaultPassphrase: (next: string) => void;
  onRefresh: () => Promise<void>;
}

const ROLE_DESCRIPTIONS: Record<StaffRole, string> = {
  super_admin: 'Full system control: RBAC, device lock override, PII decryption, loan origination, audit.',
  risk_officer: 'AI KYC underwriting, fraud escalation, PII decryption, loan approvals, remote device locks.',
  field_agent: 'Assigned borrower onboarding, offline cash/MoMo capture, SMS reminders, assigned locks.',
  auditor: 'Read-only access to portfolio analytics, payment ledger, and immutable audit logs (no PII).',
};

export function GovernanceView({
  auditLogs,
  piiRecords,
  loans,
  staff,
  vaultPassphrase,
  onUpdateVaultPassphrase,
  onRefresh,
}: GovernanceViewProps) {
  const [teamUsers, setTeamUsers] = useState<StaffUser[]>([]);
  const [newUid, setNewUid] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newName, setNewName] = useState('');
  const [newRole, setNewRole] = useState<StaffRole>('field_agent');
  const [newRegion, setNewRegion] = useState('Nairobi, KE');

  const [selectedPiiId, setSelectedPiiId] = useState(piiRecords[0]?.id || '');
  const [decryptedData, setDecryptedData] = useState<DecryptedPIIFields | null>(null);
  const [passInput, setPassInput] = useState(vaultPassphrase);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const isSuperAdmin = staff.role === 'super_admin';
  const canDecryptPii = staff.role === 'super_admin' || staff.role === 'risk_officer';

  useEffect(() => {
    if (isSuperAdmin) {
      listStaffUsers()
        .then(setTeamUsers)
        .catch((e) => setErr(e instanceof Error ? e.message : 'Unable to load staff list.'));
    }
  }, [isSuperAdmin]);

  async function handleRoleChange(targetUid: string, role: StaffRole, status: 'active' | 'suspended') {
    setErr(null);
    try {
      await updateStaffUserRole(targetUid, role, status, staff);
      const refreshed = await listStaffUsers();
      setTeamUsers(refreshed);
      await onRefresh();
      setMsg(`Updated role permissions for ${targetUid}.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to update staff role.');
    }
  }

  async function handleProvisionUser(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setMsg(null);
    try {
      await provisionStaffMember(
        {
          uid: newUid,
          email: newEmail,
          displayName: newName,
          role: newRole,
          region: newRegion,
        },
        staff
      );
      const refreshed = await listStaffUsers();
      setTeamUsers(refreshed);
      await onRefresh();
      setMsg(`Provisioned ${newEmail} with ${newRole} permissions.`);
      setNewUid('');
      setNewEmail('');
      setNewName('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to provision staff user.');
    }
  }

  async function handleDecryptPii() {
    const rec = piiRecords.find((p) => p.id === selectedPiiId) || piiRecords[0];
    if (!rec) return;
    setErr(null);
    try {
      const plain = await decryptBorrowerPII(rec.encryptedPayload, rec.iv, passInput);
      setDecryptedData(plain);
      onUpdateVaultPassphrase(passInput);
      await writeAuditEvent(
        staff,
        'E2EE_PII_DECRYPTED',
        'borrower_pii',
        rec.id,
        `Authorized decryption of borrower PII vault (${rec.maskedNationalId}) using key ${rec.keyFingerprint}`
      );
      await onRefresh();
    } catch {
      setErr('AES-256-GCM decryption failed. Verify the Organization Vault Passphrase.');
      setDecryptedData(null);
    }
  }

  const activePii = piiRecords.find((p) => p.id === selectedPiiId) || piiRecords[0];

  return (
    <div className="space-y-6">
      {err && (
        <div className="px-4 py-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-lg text-sm text-red-800 dark:text-red-200">
          {err}
        </div>
      )}
      {msg && (
        <div className="px-4 py-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg text-sm text-emerald-900 dark:text-emerald-200">
          {msg}
        </div>
      )}

      {/* E2EE Vault Inspector & RBAC Matrix */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* E2EE PII Vault */}
        <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
          <div className="flex items-start justify-between">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                End-to-End Encrypted PII Vault
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                AES-256-GCM ciphertext stored separately from loan ledgers; every decryption writes an immutable audit log
              </p>
            </div>
            <Key className="w-4 h-4 text-teal-700 dark:text-teal-400 shrink-0" />
          </div>

          {!canDecryptPii ? (
            <div className="p-4 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md text-xs text-slate-600 dark:text-slate-400">
              Your active role ({staff.role}) cannot decrypt isolated borrower PII records.
            </div>
          ) : piiRecords.length === 0 ? (
            <div className="p-4 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md text-xs text-slate-500">
              No encrypted PII records in vault yet.
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Encrypted Borrower Record
                </label>
                <select
                  value={activePii?.id || ''}
                  onChange={(e) => {
                    setSelectedPiiId(e.target.value);
                    setDecryptedData(null);
                  }}
                  className="w-full px-3 py-2 text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                >
                  {piiRecords.map((rec) => {
                    const loan = loans.find((l) => l.id === rec.loanId);
                    return (
                      <option key={rec.id} value={rec.id}>
                        {loan?.borrowerName || rec.loanId} · {rec.maskedNationalId} · Key {rec.keyFingerprint}
                      </option>
                    );
                  })}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Organization E2EE Vault Passphrase
                </label>
                <input
                  type="password"
                  value={passInput}
                  onChange={(e) => setPassInput(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                />
              </div>

              {activePii && (
                <div className="p-3 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md font-mono text-[11px] text-slate-500 dark:text-slate-400 break-all space-y-1">
                  <div>IV: {activePii.iv}</div>
                  <div>Ciphertext: {activePii.encryptedPayload.slice(0, 88)}...</div>
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleDecryptPii}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-teal-700 text-white rounded-md hover:bg-teal-800"
                >
                  <Eye className="w-3.5 h-3.5" />
                  Decrypt PII (Audited)
                </button>
                {decryptedData && (
                  <button
                    type="button"
                    onClick={() => setDecryptedData(null)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-md"
                  >
                    <EyeOff className="w-3.5 h-3.5" />
                    Mask
                  </button>
                )}
              </div>

              {decryptedData && (
                <div className="p-3 bg-emerald-50/50 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-800 rounded-md text-xs space-y-1">
                  <div>
                    <span className="text-slate-500">National ID:</span>{' '}
                    <span className="font-mono font-semibold">{decryptedData.nationalId}</span>
                  </div>
                  <div>
                    <span className="text-slate-500">Full MSISDN:</span>{' '}
                    <span className="font-mono font-semibold">{decryptedData.fullPhone}</span>
                  </div>
                  <div>
                    <span className="text-slate-500">Address:</span> {decryptedData.residentialAddress}
                  </div>
                  <div>
                    <span className="text-slate-500">Next of Kin:</span> {decryptedData.nextOfKinContact}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* RBAC Administration */}
        <div className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
          <div className="flex items-start justify-between">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Role-Based Access Control (RBAC)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Server-enforced Firestore security roles across operational teams
              </p>
            </div>
            <Shield className="w-4 h-4 text-teal-700 dark:text-teal-400 shrink-0" />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {(Object.entries(ROLE_DESCRIPTIONS) as Array<[StaffRole, string]>).map(([role, desc]) => (
              <div
                key={role}
                className={`p-3 border rounded-md text-xs ${
                  staff.role === role
                    ? 'border-teal-700 bg-teal-50/40 dark:bg-teal-950/20 dark:border-teal-600'
                    : 'border-slate-200 dark:border-slate-800'
                }`}
              >
                <div className="font-semibold text-slate-900 dark:text-slate-100 font-mono">
                  {role} {staff.role === role ? '(Your Role)' : ''}
                </div>
                <p className="text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">{desc}</p>
              </div>
            ))}
          </div>

          {isSuperAdmin && (
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-4">
              <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                Active Administrative Staff ({teamUsers.length})
              </div>
              <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-md">
                {teamUsers.map((u) => (
                  <div
                    key={u.id}
                    className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div>
                      <div className="font-medium text-slate-900 dark:text-slate-100">
                        {u.displayName} · <span className="font-mono text-slate-500">{u.email}</span>
                      </div>
                      <div className="text-slate-500 dark:text-slate-400">
                        {u.region} · UID {u.uid.slice(0, 10)}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        value={u.role}
                        onChange={(e) =>
                          handleRoleChange(u.uid, e.target.value as StaffRole, u.status)
                        }
                        className="px-2 py-1 text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded"
                      >
                        <option value="super_admin">super_admin</option>
                        <option value="risk_officer">risk_officer</option>
                        <option value="field_agent">field_agent</option>
                        <option value="auditor">auditor</option>
                      </select>
                      <select
                        value={u.status}
                        onChange={(e) =>
                          handleRoleChange(
                            u.uid,
                            u.role,
                            e.target.value as 'active' | 'suspended'
                          )
                        }
                        className="px-2 py-1 text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded"
                      >
                        <option value="active">active</option>
                        <option value="suspended">suspended</option>
                      </select>
                    </div>
                  </div>
                ))}
              </div>

              <form onSubmit={handleProvisionUser} className="grid grid-cols-1 sm:grid-cols-5 gap-2">
                <input
                  type="text"
                  value={newUid}
                  onChange={(e) => setNewUid(e.target.value)}
                  placeholder="Firebase UID"
                  className="px-2.5 py-2 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded"
                  required
                />
                <input
                  type="email"
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                  placeholder="Staff Email"
                  className="px-2.5 py-2 text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded"
                  required
                />
                <input
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Full Name"
                  className="px-2.5 py-2 text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded"
                  required
                />
                <select
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value as StaffRole)}
                  className="px-2.5 py-2 text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded"
                >
                  <option value="risk_officer">risk_officer</option>
                  <option value="field_agent">field_agent</option>
                  <option value="auditor">auditor</option>
                </select>
                <button
                  type="submit"
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium bg-teal-700 text-white rounded hover:bg-teal-800"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  Assign
                </button>
              </form>
            </div>
          )}
        </div>
      </div>

      {/* Immutable Audit Trail */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Immutable Automated Audit Trail
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Append-only operational and cryptographic transparency log (updates and deletes blocked by Firestore rules)
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {auditLogs.length} events
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-[12px] font-semibold text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-3 px-4">Action</th>
                <th className="py-3 px-4">Actor & Role</th>
                <th className="py-3 px-4">Target</th>
                <th className="py-3 px-4">Event Summary</th>
                <th className="py-3 px-4">Payload Digest</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
              {auditLogs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-500">
                    {staff.role === 'field_agent'
                      ? 'Portfolio audit logs are restricted to Risk Officers, Auditors, and Super Admins.'
                      : 'No audit events recorded yet.'}
                  </td>
                </tr>
              ) : (
                auditLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-4 font-mono font-medium text-slate-900 dark:text-slate-100">
                      {log.action}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300">
                      {log.actorEmail} · <span className="font-mono">{log.actorRole}</span>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-500 dark:text-slate-400">
                      {log.targetCollection}/{log.targetId.slice(0, 12)}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 dark:text-slate-200">{log.summary}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-500 dark:text-slate-400">
                      {log.payloadDigest.slice(0, 14)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
