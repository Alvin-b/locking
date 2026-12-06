import { useState } from 'react';
import { Calendar, CreditCard, Lock, Search, WifiOff, X } from 'lucide-react';
import type {
  LoanAccount,
  LoanStatus,
  ManagedDevice,
  PaymentGateway,
  StaffUser,
} from '../types/paygo';
import { getAuthHeader, settleRepaymentToFirestore } from '../services/paygoStore';
import { enqueueOfflinePayment } from '../utils/offlineQueue';
import { sha256Hex } from '../utils/e2ee';

interface LoansViewProps {
  loans: LoanAccount[];
  devices: ManagedDevice[];
  staff: StaffUser;
  offlineMode: boolean;
  onRefresh: () => Promise<void>;
  onOfflineQueued: () => Promise<void>;
}

const STATUS_META: Record<LoanStatus, { label: string; color: string }> = {
  active: { label: 'Active', color: 'text-emerald-700 dark:text-emerald-400' },
  grace_warning: { label: 'Grace Warning', color: 'text-amber-700 dark:text-amber-400' },
  overdue: { label: 'Overdue', color: 'text-red-700 dark:text-red-400' },
  locked: { label: 'Device Locked', color: 'text-red-700 dark:text-red-400 font-semibold' },
  paid_off: { label: 'Paid Off', color: 'text-slate-600 dark:text-slate-400' },
};

export function LoansView({
  loans,
  devices,
  staff,
  offlineMode,
  onRefresh,
  onOfflineQueued,
}: LoansViewProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | LoanStatus>('all');
  const [selectedLoan, setSelectedLoan] = useState<LoanAccount | null>(null);
  const [payModalLoan, setPayModalLoan] = useState<LoanAccount | null>(null);
  const [gateway, setGateway] = useState<PaymentGateway>('M-Pesa');
  const [payAmount, setPayAmount] = useState('');
  const [msisdnMasked, setMsisdnMasked] = useState('+254****8201');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const canRecordPayment = staff.role !== 'auditor';

  const filtered = loans.filter((l) => {
    const matchStatus = statusFilter === 'all' || l.status === statusFilter;
    const q = search.trim().toLowerCase();
    const matchSearch =
      !q ||
      l.borrowerName.toLowerCase().includes(q) ||
      l.loanCode.toLowerCase().includes(q) ||
      l.region.toLowerCase().includes(q) ||
      l.deviceModel.toLowerCase().includes(q);
    return matchStatus && matchSearch;
  });

  function openPaymentModal(loan: LoanAccount) {
    setPayModalLoan(loan);
    setPayAmount(String(loan.installmentAmount));
    setFeedback(null);
  }

  async function handleCollectPayment(e: React.FormEvent) {
    e.preventDefault();
    if (!payModalLoan) return;
    const amt = Number(payAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      setFeedback({ type: 'err', text: 'Enter a valid payment amount greater than zero.' });
      return;
    }

    setSubmitting(true);
    setFeedback(null);
    try {
      if (offlineMode) {
        const capturedAt = new Date().toISOString();
        const integrity = await sha256Hex(
          `${payModalLoan.id}:${amt}:${gateway}:${capturedAt}:${staff.uid}`
        );
        await enqueueOfflinePayment({
          id: `off_${crypto.randomUUID().slice(0, 12)}`,
          loanId: payModalLoan.id,
          deviceId: payModalLoan.deviceId,
          loanCode: payModalLoan.loanCode,
          borrowerName: payModalLoan.borrowerName,
          gateway,
          amount: amt,
          currency: payModalLoan.currency,
          msisdnMasked: msisdnMasked.trim() || '****0000',
          capturedAt,
          clientIntegrityHash: integrity,
        });
        await onOfflineQueued();
        setFeedback({
          type: 'ok',
          text: `Saved ${payModalLoan.currency} ${amt.toFixed(2)} offline to IndexedDB sync queue.`,
        });
        setPayModalLoan(null);
        return;
      }

      const headers = await getAuthHeader();
      const resp = await fetch('/api/payments/process', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          loanId: payModalLoan.id,
          deviceId: payModalLoan.deviceId,
          gateway,
          amount: amt,
          currency: payModalLoan.currency,
          msisdnMasked: msisdnMasked.trim() || '****0000',
          syncMode: 'online',
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || 'Payment gateway processing failed.');
      }

      const device = devices.find((d) => d.id === payModalLoan.deviceId);
      await settleRepaymentToFirestore({
        loan: payModalLoan,
        device,
        gateway,
        amount: amt,
        msisdnMasked: data.msisdnMasked,
        externalRef: data.externalRef,
        receiptSignature: data.receiptSignature,
        syncMode: 'online',
        actor: staff,
      });

      await onRefresh();
      setFeedback({
        type: 'ok',
        text: `Settled ${payModalLoan.currency} ${amt.toFixed(2)} (${data.externalRef}). Device unlocked.`,
      });
      setPayModalLoan(null);
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Unable to process repayment.',
      });
    } finally {
      setSubmitting(false);
    }
  }

  // Generate 4 upcoming/past schedule rows for drawer view
  function buildInstallments(loan: LoanAccount) {
    const totalSteps = Math.max(4, Math.min(8, Math.ceil(loan.totalPayable / loan.installmentAmount)));
    const paidSteps = Math.floor(loan.amountPaid / loan.installmentAmount);
    return Array.from({ length: totalSteps }).map((_, idx) => {
      const stepNum = idx + 1;
      const isPaid = stepNum <= paidSteps || loan.status === 'paid_off';
      const isOverdueStep = !isPaid && stepNum === paidSteps + 1 && loan.daysOverdue > 0;
      return {
        installmentNo: stepNum,
        amount: loan.installmentAmount,
        state: isPaid ? 'Settled' : isOverdueStep ? `Overdue (${loan.daysOverdue}d)` : 'Scheduled',
      };
    });
  }

  return (
    <div className="space-y-5">
      {feedback && (
        <div
          className={`px-4 py-3 rounded-lg border text-sm flex items-center justify-between ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-200'
              : 'bg-red-50 border-red-200 text-red-900 dark:bg-red-950/40 dark:border-red-800 dark:text-red-200'
          }`}
        >
          <span>{feedback.text}</span>
          <button type="button" onClick={() => setFeedback(null)} className="p-1">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Filter & Search Toolbar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search borrower, loan code, region, or handset..."
            className="w-full pl-9 pr-3 py-2.5 text-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md focus:outline-none focus:ring-2 focus:ring-teal-700"
          />
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md overflow-x-auto">
          {(['all', 'active', 'grace_warning', 'overdue', 'locked', 'paid_off'] as const).map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => setStatusFilter(st)}
              className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 transition-colors ${
                statusFilter === st
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              {st === 'all' ? 'All Loans' : STATUS_META[st].label}
            </button>
          ))}
        </div>
      </div>

      {/* Loans Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-[12px] font-semibold text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-3 px-4">Loan / Borrower</th>
                <th className="py-3 px-4">Device & IMEI</th>
                <th className="py-3 px-4 text-right">Paid / Total</th>
                <th className="py-3 px-4 text-right">Installment</th>
                <th className="py-3 px-4">Next Due</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-slate-500 dark:text-slate-400">
                    No matching PAYGO loan accounts found.
                  </td>
                </tr>
              ) : (
                filtered.map((loan) => {
                  const pct = Math.min(
                    100,
                    Math.round((loan.amountPaid / Math.max(1, loan.totalPayable)) * 100)
                  );
                  const meta = STATUS_META[loan.status];
                  return (
                    <tr
                      key={loan.id}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900 dark:text-slate-100">
                          {loan.borrowerName}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          {loan.loanCode} · {loan.region}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="text-slate-800 dark:text-slate-200">{loan.deviceModel}</div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          IMEI ****{loan.imeiLast4} · Score {loan.creditScore}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums">
                        <div className="text-slate-900 dark:text-slate-100 font-medium">
                          ${loan.amountPaid.toFixed(2)} / ${loan.totalPayable.toFixed(2)}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">{pct}% repaid</div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                        ${loan.installmentAmount.toFixed(2)} / {loan.cadence}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-600 dark:text-slate-300">
                        {loan.nextDueDate}
                        {loan.daysOverdue > 0 && (
                          <div className="text-red-600 dark:text-red-400 font-medium">
                            {loan.daysOverdue}d overdue
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${meta.color}`}>
                          {loan.status === 'locked' && <Lock className="w-3.5 h-3.5" />}
                          {meta.label}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setSelectedLoan(loan)}
                            className="px-2.5 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                          >
                            Schedule
                          </button>
                          {canRecordPayment && loan.remainingBalance > 0 && (
                            <button
                              type="button"
                              onClick={() => openPaymentModal(loan)}
                              className="px-2.5 py-1.5 text-xs font-medium bg-teal-700 text-white rounded hover:bg-teal-800 whitespace-nowrap shrink-0"
                            >
                              {offlineMode ? 'Queue Cash' : 'Collect Pay'}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Schedule Drawer / Panel */}
      {selectedLoan && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <Calendar className="w-3.5 h-3.5" />
                <span>Repayment Amortization Schedule · {selectedLoan.loanCode}</span>
              </div>
              <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100 mt-1">
                {selectedLoan.borrowerName} — {selectedLoan.deviceModel}
              </h3>
            </div>
            <button
              type="button"
              onClick={() => setSelectedLoan(null)}
              className="p-2 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
              aria-label="Close schedule"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 py-3 border-y border-slate-200 dark:border-slate-800 text-sm">
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Financed Principal</div>
              <div className="font-mono tabular-nums font-semibold">${selectedLoan.principalAmount.toFixed(2)}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Down Payment</div>
              <div className="font-mono tabular-nums font-semibold">${selectedLoan.downPaymentAmount.toFixed(2)}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Remaining Balance</div>
              <div className="font-mono tabular-nums font-semibold text-teal-700 dark:text-teal-400">
                ${selectedLoan.remainingBalance.toFixed(2)}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Grace Policy</div>
              <div className="font-mono tabular-nums font-semibold">{selectedLoan.graceDays} days auto-lock</div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {buildInstallments(selectedLoan).map((step) => (
              <div
                key={step.installmentNo}
                className="p-3 border border-slate-200 dark:border-slate-800 rounded-md flex items-center justify-between text-xs"
              >
                <div>
                  <div className="font-medium text-slate-900 dark:text-slate-100">
                    Installment #{step.installmentNo}
                  </div>
                  <div
                    className={
                      step.state.startsWith('Overdue')
                        ? 'text-red-600 dark:text-red-400 font-medium'
                        : step.state === 'Settled'
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-slate-500 dark:text-slate-400'
                    }
                  >
                    {step.state}
                  </div>
                </div>
                <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                  ${step.amount.toFixed(2)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Collect Payment Modal */}
      {payModalLoan && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-6 space-y-4">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  {offlineMode ? 'Record Offline Repayment' : 'Mobile Money Payment Gateway'}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {payModalLoan.borrowerName} · {payModalLoan.loanCode}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPayModalLoan(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {offlineMode && (
              <div className="flex items-center gap-2 text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 p-3 rounded-md">
                <WifiOff className="w-4 h-4 shrink-0" />
                <span>
                  Offline Field Mode active. Payment will be signed locally in IndexedDB and synced when connectivity returns.
                </span>
              </div>
            )}

            <form onSubmit={handleCollectPayment} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Mobile Money Gateway
                </label>
                <select
                  value={gateway}
                  onChange={(e) => setGateway(e.target.value as PaymentGateway)}
                  className="w-full px-3 py-2.5 text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                >
                  <option value="M-Pesa">M-Pesa (Safaricom STK Push)</option>
                  <option value="MTN MoMo">MTN MoMo Collection</option>
                  <option value="Airtel Money">Airtel Money Gateway</option>
                  <option value="Wave">Wave Senegal / Côte d&apos;Ivoire</option>
                  <option value="Cash Voucher">Agent Cash Voucher</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Repayment Amount ({payModalLoan.currency})
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="1"
                  max={payModalLoan.remainingBalance}
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                  className="w-full px-3 py-2.5 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Payer MSISDN (Masked Reference)
                </label>
                <input
                  type="text"
                  value={msisdnMasked}
                  onChange={(e) => setMsisdnMasked(e.target.value)}
                  className="w-full px-3 py-2.5 text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setPayModalLoan(null)}
                  className="px-4 py-2 text-sm font-medium border border-slate-200 dark:border-slate-700 rounded-md hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium bg-teal-700 text-white rounded-md hover:bg-teal-800 disabled:opacity-50"
                >
                  <CreditCard className="w-4 h-4" />
                  {submitting
                    ? 'Processing...'
                    : offlineMode
                    ? 'Save Offline Packet'
                    : 'Settle & Auto-Unlock'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
