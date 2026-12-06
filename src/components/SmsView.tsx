import { useState } from 'react';
import { MessageSquare, Send } from 'lucide-react';
import type {
  LoanAccount,
  SmsLanguage,
  SmsReminder,
  SmsTemplateType,
  StaffUser,
} from '../types/paygo';
import { getAuthHeader, recordSmsReminder } from '../services/paygoStore';

interface SmsViewProps {
  loans: LoanAccount[];
  smsLogs: SmsReminder[];
  staff: StaffUser;
  onRefresh: () => Promise<void>;
}

export function SmsView({ loans, smsLogs, staff, onRefresh }: SmsViewProps) {
  const [selectedLoanId, setSelectedLoanId] = useState(loans[0]?.id || '');
  const [language, setLanguage] = useState<SmsLanguage>('en');
  const [templateType, setTemplateType] = useState<SmsTemplateType>('grace_warning');
  const [sending, setSending] = useState(false);
  const [batchSending, setBatchSending] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const canSend = staff.role !== 'auditor';
  const activeLoan = loans.find((l) => l.id === selectedLoanId) || loans[0];

  function inferGateway(region: string): string {
    if (region.includes('KE')) return 'M-Pesa';
    if (region.includes('SN')) return 'Wave';
    if (region.includes('UG')) return 'Airtel Money';
    return 'MTN MoMo';
  }

  async function dispatchSingle(loan: LoanAccount, lang: SmsLanguage, tpl: SmsTemplateType) {
    const headers = await getAuthHeader();
    const resp = await fetch('/api/sms/send', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        loanCode: loan.loanCode,
        borrowerName: loan.borrowerName,
        language: lang,
        templateType: tpl,
        amountDue: loan.installmentAmount,
        currency: loan.currency,
        dueDate: loan.nextDueDate,
        gateway: inferGateway(loan.region),
      }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'SMS dispatch failed.');

    await recordSmsReminder({
      loan,
      recipientMasked: `+***${loan.imeiLast4}`,
      language: lang,
      templateType: tpl,
      messageBody: data.messageBody,
      deliveryStatus: data.deliveryStatus,
      actor: staff,
    });
  }

  async function handleSendSms(e: React.FormEvent) {
    e.preventDefault();
    if (!activeLoan) return;
    setSending(true);
    setErrMsg(null);
    setStatusMsg(null);
    try {
      await dispatchSingle(activeLoan, language, templateType);
      await onRefresh();
      setStatusMsg(`Dispatched ${language.toUpperCase()} SMS reminder to ${activeLoan.borrowerName}.`);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Unable to send SMS reminder.');
    } finally {
      setSending(false);
    }
  }

  async function handleBatchOverdueReminders() {
    const overdueLoans = loans.filter(
      (l) => l.status === 'grace_warning' || l.status === 'overdue' || l.status === 'locked'
    );
    if (overdueLoans.length === 0) {
      setStatusMsg('No overdue or grace-period accounts currently require reminders.');
      return;
    }

    setBatchSending(true);
    setErrMsg(null);
    setStatusMsg(null);
    try {
      for (const loan of overdueLoans.slice(0, 6)) {
        const tpl: SmsTemplateType =
          loan.daysOverdue >= loan.graceDays ? 'pre_lock_final' : 'grace_warning';
        const lang: SmsLanguage = loan.region.includes('SN')
          ? 'fr'
          : loan.region.includes('KE') || loan.region.includes('UG')
          ? 'sw'
          : 'en';
        await dispatchSingle(loan, lang, tpl);
      }
      await onRefresh();
      setStatusMsg(
        `Sent localized overdue & pre-lock SMS alerts to ${Math.min(6, overdueLoans.length)} borrower(s).`
      );
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Batch SMS dispatch encountered an error.');
    } finally {
      setBatchSending(false);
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

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: SMS Composer */}
        <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Localized SMS Payment Reminders
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Automated multi-language notifications in English, Swahili, French, and Hausa
            </p>
          </div>

          <form onSubmit={handleSendSms} className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Target Loan Account
              </label>
              <select
                value={activeLoan?.id || ''}
                onChange={(e) => setSelectedLoanId(e.target.value)}
                className="w-full px-3 py-2.5 text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
              >
                {loans.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.loanCode} · {l.borrowerName} ({l.status.replace('_', ' ')})
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Language
                </label>
                <select
                  value={language}
                  onChange={(e) => setLanguage(e.target.value as SmsLanguage)}
                  className="w-full px-3 py-2.5 text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                >
                  <option value="en">English (EN)</option>
                  <option value="sw">Kiswahili (SW)</option>
                  <option value="fr">Français (FR)</option>
                  <option value="ha">Hausa (HA)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Trigger Template
                </label>
                <select
                  value={templateType}
                  onChange={(e) => setTemplateType(e.target.value as SmsTemplateType)}
                  className="w-full px-3 py-2.5 text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                >
                  <option value="upcoming_due">T-3 Upcoming Due</option>
                  <option value="due_today">Due Today Notice</option>
                  <option value="grace_warning">Grace Warning</option>
                  <option value="pre_lock_final">Pre-Lock Final Alert</option>
                  <option value="payment_receipt">Payment Receipt</option>
                </select>
              </div>
            </div>

            <div className="flex flex-col gap-2 pt-2">
              <button
                type="submit"
                disabled={!canSend || sending || !activeLoan}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium bg-teal-700 text-white rounded-md hover:bg-teal-800 disabled:opacity-40"
              >
                <Send className="w-4 h-4" />
                {sending ? 'Dispatching...' : 'Send SMS Reminder'}
              </button>

              <button
                type="button"
                disabled={!canSend || batchSending || loans.length === 0}
                onClick={handleBatchOverdueReminders}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-md hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40"
              >
                <MessageSquare className="w-3.5 h-3.5" />
                {batchSending ? 'Running Automated Batch...' : 'Run Automated Overdue SMS Sweep'}
              </button>
            </div>
          </form>
        </div>

        {/* Right: Delivery Log */}
        <div className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                SMS Gateway Delivery Log
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Timestamped borrower notifications with carrier delivery confirmation
              </p>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {smsLogs.length} messages
            </span>
          </div>

          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {smsLogs.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
                No SMS reminders dispatched yet.
              </div>
            ) : (
              smsLogs.map((sms) => (
                <div key={sms.id} className="p-4 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {sms.borrowerName}{' '}
                      <span className="font-mono font-normal text-slate-500 dark:text-slate-400">
                        · {sms.recipientMasked} · {sms.language.toUpperCase()}
                      </span>
                    </span>
                    <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                      {sms.templateType.replace('_', ' ')} · {sms.deliveryStatus}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    {sms.messageBody}
                  </p>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
