import { useState } from 'react';
import { RefreshCw, ShieldCheck, Wifi, WifiOff } from 'lucide-react';
import type {
  LoanAccount,
  ManagedDevice,
  OfflinePendingPayment,
  RepaymentTransaction,
  StaffUser,
} from '../types/paygo';
import { getAuthHeader, settleRepaymentToFirestore } from '../services/paygoStore';
import { removeOfflinePayment } from '../utils/offlineQueue';

interface PaymentsViewProps {
  payments: RepaymentTransaction[];
  offlineQueue: OfflinePendingPayment[];
  loans: LoanAccount[];
  devices: ManagedDevice[];
  staff: StaffUser;
  offlineMode: boolean;
  onToggleOfflineMode: () => void;
  onRefresh: () => Promise<void>;
  onRefreshOfflineQueue: () => Promise<void>;
}

export function PaymentsView({
  payments,
  offlineQueue,
  loans,
  devices,
  staff,
  offlineMode,
  onToggleOfflineMode,
  onRefresh,
  onRefreshOfflineQueue,
}: PaymentsViewProps) {
  const [syncing, setSyncing] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  async function handleBatchSync() {
    if (offlineQueue.length === 0) return;
    if (offlineMode) {
      setErrMsg('Switch off Offline Field Mode before syncing queued transactions to the cloud.');
      return;
    }

    setSyncing(true);
    setErrMsg(null);
    setStatusMsg(null);
    try {
      const headers = await getAuthHeader();
      const resp = await fetch('/api/payments/sync-batch', {
        method: 'POST',
        headers,
        body: JSON.stringify({ items: offlineQueue }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Batch sync failed.');

      const settledList = (data.settled || []) as Array<{
        id: string;
        accepted: boolean;
        externalRef?: string;
        receiptSignature?: string;
      }>;

      let syncedCount = 0;
      for (const resItem of settledList) {
        if (!resItem.accepted || !resItem.externalRef || !resItem.receiptSignature) continue;
        const queued = offlineQueue.find((q) => q.id === resItem.id);
        const loan = loans.find((l) => l.id === queued?.loanId);
        if (!queued || !loan) continue;
        const device = devices.find((d) => d.id === loan.deviceId);

        await settleRepaymentToFirestore({
          loan,
          device,
          gateway: queued.gateway,
          amount: queued.amount,
          msisdnMasked: queued.msisdnMasked,
          externalRef: resItem.externalRef,
          receiptSignature: resItem.receiptSignature,
          syncMode: 'offline_synced',
          actor: staff,
        });
        await removeOfflinePayment(queued.id);
        syncedCount += 1;
      }

      await Promise.all([onRefresh(), onRefreshOfflineQueue()]);
      setStatusMsg(`Synchronized ${syncedCount} offline transaction(s) with cryptographic gateway receipts.`);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Unable to sync offline queue.');
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div className="space-y-6">
      {errMsg && (
        <div className="px-4 py-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-lg text-sm text-red-800 dark:text-red-200">
          {errMsg}
        </div>
      )}
      {statusMsg && (
        <div className="px-4 py-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg text-sm text-emerald-900 dark:text-emerald-200">
          {statusMsg}
        </div>
      )}

      {/* Offline Sync Control Panel */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            {offlineMode ? (
              <WifiOff className="w-4 h-4 text-amber-600" />
            ) : (
              <Wifi className="w-4 h-4 text-emerald-600" />
            )}
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Offline Field Collection & Sync Engine
            </h3>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Field agents in low-coverage areas can queue signed payments into local IndexedDB and batch-sync when back online.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={onToggleOfflineMode}
            className={`px-3.5 py-2 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 ${
              offlineMode
                ? 'bg-amber-50 border-amber-300 text-amber-900 dark:bg-amber-950/40 dark:border-amber-700 dark:text-amber-200'
                : 'bg-white border-slate-200 text-slate-700 dark:bg-slate-950 dark:border-slate-700 dark:text-slate-200'
            }`}
          >
            {offlineMode ? 'Offline Field Mode: ON' : 'Simulate Offline Mode'}
          </button>

          <button
            type="button"
            disabled={syncing || offlineQueue.length === 0 || offlineMode}
            onClick={handleBatchSync}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-teal-700 text-white rounded-md hover:bg-teal-800 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            Sync Queued ({offlineQueue.length})
          </button>
        </div>
      </div>

      {/* Pending Offline Queue */}
      {offlineQueue.length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-800 rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-amber-200 dark:border-amber-900 bg-amber-50/50 dark:bg-amber-950/20 flex items-center justify-between">
            <span className="text-xs font-semibold text-amber-900 dark:text-amber-200">
              Local IndexedDB Sync Queue ({offlineQueue.length} pending packets)
            </span>
            <span className="text-xs font-mono text-amber-700 dark:text-amber-300">
              SHA-256 signed locally
            </span>
          </div>
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {offlineQueue.map((item) => (
              <div
                key={item.id}
                className="px-5 py-3 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div>
                  <span className="font-medium text-slate-900 dark:text-slate-100">
                    {item.borrowerName}
                  </span>
                  <span className="text-slate-500 dark:text-slate-400 font-mono ml-2">
                    {item.loanCode} · {item.gateway} · {item.msisdnMasked}
                  </span>
                </div>
                <div className="font-mono tabular-nums text-slate-700 dark:text-slate-300">
                  {item.currency} {item.amount.toFixed(2)} · Hash {item.clientIntegrityHash.slice(0, 10)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Settled Mobile Money Ledger */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Verified Mobile Money & Gateway Ledger
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Immutable repayment ledger across M-Pesa, MTN MoMo, Airtel Money, Wave, and synced field vouchers
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {payments.length} transactions
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-[12px] font-semibold text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-3 px-4">Reference</th>
                <th className="py-3 px-4">Borrower</th>
                <th className="py-3 px-4">Gateway / MSISDN</th>
                <th className="py-3 px-4 text-right">Amount</th>
                <th className="py-3 px-4">Sync Mode</th>
                <th className="py-3 px-4">HMAC Receipt Signature</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
              {payments.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-slate-500 dark:text-slate-400">
                    No settled transactions recorded yet.
                  </td>
                </tr>
              ) : (
                payments.map((pay) => (
                  <tr key={pay.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-3 px-4 font-mono text-xs text-slate-900 dark:text-slate-100">
                      {pay.externalRef}
                    </td>
                    <td className="py-3 px-4 text-slate-800 dark:text-slate-200">
                      {pay.borrowerName}
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-600 dark:text-slate-300">
                      {pay.gateway} · <span className="font-mono">{pay.msisdnMasked}</span>
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums font-medium text-emerald-700 dark:text-emerald-400">
                      {pay.currency} {pay.amount.toFixed(2)}
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-600 dark:text-slate-300">
                      {pay.syncMode === 'offline_synced' ? 'Offline Batch Sync' : 'Real-Time Webhook'}
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-500 dark:text-slate-400">
                      <span className="inline-flex items-center gap-1">
                        <ShieldCheck className="w-3.5 h-3.5 text-teal-700 dark:text-teal-400" />
                        {pay.receiptSignature.slice(0, 16)}
                      </span>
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
