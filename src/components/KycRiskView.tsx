import { useState } from 'react';
import { CheckCircle2, Lock, ShieldAlert, ShieldCheck, Sparkles, XCircle } from 'lucide-react';
import type { AiRiskAssessmentResult, KycApplication, StaffUser } from '../types/paygo';
import {
  approveKycIntoLoan,
  createKycApplicationDoc,
  getAuthHeader,
  updateKycStatus,
} from '../services/paygoStore';
import { encryptBorrowerPII, maskNationalId, maskPhoneNumber } from '../utils/e2ee';

interface KycRiskViewProps {
  kycApps: KycApplication[];
  staff: StaffUser;
  vaultPassphrase: string;
  onRefresh: () => Promise<void>;
}

export function KycRiskView({ kycApps, staff, vaultPassphrase, onRefresh }: KycRiskViewProps) {
  const [applicantName, setApplicantName] = useState('');
  const [region, setRegion] = useState('Nairobi, KE');
  const [deviceModel, setDeviceModel] = useState('Samsung Galaxy A05');
  const [requestedAmount, setRequestedAmount] = useState('185');
  const [downPaymentPct, setDownPaymentPct] = useState('20');
  const [monthlyIncome, setMonthlyIncome] = useState('260');
  const [simAgeMonths, setSimAgeMonths] = useState('18');
  const [momoTxVolume90d, setMomoTxVolume90d] = useState('420');
  const [nationalId, setNationalId] = useState('');
  const [fullPhone, setFullPhone] = useState('');
  const [address, setAddress] = useState('');
  const [nextOfKin, setNextOfKin] = useState('');
  const [contextNotes, setContextNotes] = useState('');

  const [assessing, setAssessing] = useState(false);
  const [latestResult, setLatestResult] = useState<AiRiskAssessmentResult | null>(null);
  const [busyAppId, setBusyAppId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const canUnderwrite = staff.role === 'super_admin' || staff.role === 'risk_officer';
  const canSubmit = staff.role !== 'auditor';

  async function handleRunAiAssessment(e: React.FormEvent) {
    e.preventDefault();
    setAssessing(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    setLatestResult(null);

    try {
      const headers = await getAuthHeader();
      const resp = await fetch('/api/ai/assess-risk', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          applicantName: applicantName.trim(),
          region,
          deviceModel,
          requestedAmount: Number(requestedAmount),
          downPaymentPct: Number(downPaymentPct),
          monthlyIncome: Number(monthlyIncome),
          simAgeMonths: Number(simAgeMonths),
          momoTxVolume90d: Number(momoTxVolume90d),
          idFormatValid: nationalId.trim().length >= 6,
          deviceHistoryNotes: contextNotes.trim(),
        }),
      });

      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || 'AI underwriting service returned an error.');
      }

      const aiRes = data as AiRiskAssessmentResult;
      setLatestResult(aiRes);

      // Encrypt sensitive PII bundle client-side before storing in Firestore
      const encrypted = await encryptBorrowerPII(
        {
          nationalId: nationalId.trim(),
          fullPhone: fullPhone.trim(),
          residentialAddress: address.trim(),
          nextOfKinContact: nextOfKin.trim(),
        },
        vaultPassphrase
      );

      await createKycApplicationDoc(
        {
          applicantName: applicantName.trim(),
          region,
          deviceModel,
          requestedAmount: Number(requestedAmount),
          downPaymentPct: Number(downPaymentPct),
          monthlyIncome: Number(monthlyIncome),
          simAgeMonths: Math.round(Number(simAgeMonths)),
          momoTxVolume90d: Number(momoTxVolume90d),
          encryptedKycBundle: encrypted.encryptedPayload,
          iv: encrypted.iv,
          kycStatus: aiRes.fraudProbability >= 60 ? 'flagged_fraud' : 'ai_assessed',
          aiCreditScore: aiRes.creditScore,
          aiFraudProbability: aiRes.fraudProbability,
          aiRiskTier: aiRes.riskTier,
          aiFraudSignals: aiRes.fraudSignals,
          aiSummary: aiRes.decisionSummary,
          submittedByUid: staff.uid,
        },
        staff
      );

      await onRefresh();
      setSuccessMsg(
        `Encrypted KYC & saved AI assessment for ${applicantName.trim()} (Score ${aiRes.creditScore}, Fraud ${aiRes.fraudProbability}%).`
      );
      setApplicantName('');
      setNationalId('');
      setFullPhone('');
      setAddress('');
      setNextOfKin('');
      setContextNotes('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to complete AI KYC check.');
    } finally {
      setAssessing(false);
    }
  }

  async function handleApproveAndOriginate(app: KycApplication) {
    setBusyAppId(app.id);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const randomImei = `35${Math.floor(1000000000000 + Math.random() * 8999999999999)}`;
      const osPlatform = app.deviceModel.toLowerCase().includes('iphone') ? 'iOS' : 'Android';
      const simCarrier = app.region.includes('KE')
        ? 'Safaricom KE'
        : app.region.includes('NG')
        ? 'MTN Nigeria'
        : app.region.includes('SN')
        ? 'Orange SN'
        : 'MTN Africa';

      const encryptedFallback = await encryptBorrowerPII(
        {
          nationalId: `KYC-${app.id.slice(-6).toUpperCase()}`,
          fullPhone: '+254700000000',
          residentialAddress: app.region,
          nextOfKinContact: 'Verified at KYC intake',
        },
        vaultPassphrase
      );

      await approveKycIntoLoan({
        kycApp: app,
        imei: randomImei,
        osPlatform,
        simCarrier,
        encryptedPII: {
          encryptedPayload: app.encryptedKycBundle || encryptedFallback.encryptedPayload,
          iv: app.iv || encryptedFallback.iv,
          keyFingerprint: encryptedFallback.keyFingerprint,
        },
        maskedNationalId: maskNationalId(app.applicantName + app.id.slice(-4)),
        maskedPhone: maskPhoneNumber('+25471200' + app.id.slice(-4)),
        actor: staff,
      });

      await onRefresh();
      setSuccessMsg(`Approved ${app.applicantName} and enrolled ${app.deviceModel} into active fleet.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not originate loan.');
    } finally {
      setBusyAppId(null);
    }
  }

  async function handleRejectOrFlag(app: KycApplication, status: 'flagged_fraud' | 'rejected') {
    setBusyAppId(app.id);
    setErrorMsg(null);
    try {
      await updateKycStatus(app.id, status, app.applicantName, staff);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update application status.');
    } finally {
      setBusyAppId(null);
    }
  }

  return (
    <div className="space-y-6">
      {errorMsg && (
        <div className="px-4 py-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-lg text-sm text-red-800 dark:text-red-200">
          {errorMsg}
        </div>
      )}
      {successMsg && (
        <div className="px-4 py-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg text-sm text-emerald-900 dark:text-emerald-200">
          {successMsg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Encrypted KYC Intake + Real-Time Gemini AI Assessment */}
        <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                KYC Intake & AI Fraud Screening
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                PII is encrypted with AES-256-GCM prior to storage; behavioral metrics are scored in real time
              </p>
            </div>
            <Lock className="w-4 h-4 text-teal-700 dark:text-teal-400 shrink-0" />
          </div>

          <form onSubmit={handleRunAiAssessment} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Applicant Full Name
                </label>
                <input
                  type="text"
                  value={applicantName}
                  onChange={(e) => setApplicantName(e.target.value)}
                  placeholder="Amina Mohammed"
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Market / Hub
                </label>
                <select
                  value={region}
                  onChange={(e) => setRegion(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                >
                  <option value="Nairobi, KE">Nairobi, KE</option>
                  <option value="Lagos, NG">Lagos, NG</option>
                  <option value="Kampala, UG">Kampala, UG</option>
                  <option value="Accra, GH">Accra, GH</option>
                  <option value="Dakar, SN">Dakar, SN</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  National ID / NIN (E2EE)
                </label>
                <input
                  type="text"
                  value={nationalId}
                  onChange={(e) => setNationalId(e.target.value)}
                  placeholder="KE-34918204"
                  className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Mobile Number (E2EE)
                </label>
                <input
                  type="text"
                  value={fullPhone}
                  onChange={(e) => setFullPhone(e.target.value)}
                  placeholder="+254712345678"
                  className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Residential Address (E2EE)
                </label>
                <input
                  type="text"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="Market St, Plot 12"
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Next of Kin (E2EE)
                </label>
                <input
                  type="text"
                  value={nextOfKin}
                  onChange={(e) => setNextOfKin(e.target.value)}
                  placeholder="Sibling +2547..."
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 pt-1 border-t border-slate-200 dark:border-slate-800">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Device Model
                </label>
                <select
                  value={deviceModel}
                  onChange={(e) => setDeviceModel(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                >
                  <option value="Samsung Galaxy A05">Samsung Galaxy A05</option>
                  <option value="Tecno Spark 20">Tecno Spark 20</option>
                  <option value="Infinix Hot 40i">Infinix Hot 40i</option>
                  <option value="Xiaomi Redmi A3">Xiaomi Redmi A3</option>
                  <option value="iPhone SE (Refurb)">iPhone SE (Refurb)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Price (USD)
                </label>
                <input
                  type="number"
                  min="50"
                  max="2000"
                  value={requestedAmount}
                  onChange={(e) => setRequestedAmount(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Down Payment %
                </label>
                <input
                  type="number"
                  min="0"
                  max="80"
                  value={downPaymentPct}
                  onChange={(e) => setDownPaymentPct(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Income / mo ($)
                </label>
                <input
                  type="number"
                  min="0"
                  value={monthlyIncome}
                  onChange={(e) => setMonthlyIncome(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  SIM Age (mo)
                </label>
                <input
                  type="number"
                  min="0"
                  value={simAgeMonths}
                  onChange={(e) => setSimAgeMonths(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  90d MoMo ($)
                </label>
                <input
                  type="number"
                  min="0"
                  value={momoTxVolume90d}
                  onChange={(e) => setMomoTxVolume90d(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
                  required
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Field Agent Risk Observations (Optional)
              </label>
              <input
                type="text"
                value={contextNotes}
                onChange={(e) => setContextNotes(e.target.value)}
                placeholder="e.g. Verified shop stall license; IMEI clean"
                className="w-full px-3 py-2 text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md"
              />
            </div>

            <button
              type="submit"
              disabled={!canSubmit || assessing}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium bg-teal-700 text-white rounded-md hover:bg-teal-800 disabled:opacity-50"
            >
              <Sparkles className="w-4 h-4" />
              {assessing ? 'Running Real-Time AI Risk & Fraud Check...' : 'Encrypt KYC & Run AI Underwriting'}
            </button>
          </form>

          {latestResult && (
            <div className="p-4 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md space-y-2">
              <div className="flex items-center justify-between text-xs font-semibold">
                <span className="text-slate-900 dark:text-slate-100">
                  Recommendation: {latestResult.underwritingRecommendation}
                </span>
                <span className="font-mono tabular-nums text-teal-700 dark:text-teal-400">
                  Score {latestResult.creditScore} · Fraud {latestResult.fraudProbability}%
                </span>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                {latestResult.decisionSummary}
              </p>
              {latestResult.fraudSignals.length > 0 && (
                <ul className="text-xs text-slate-600 dark:text-slate-400 list-disc pl-4 space-y-0.5">
                  {latestResult.fraudSignals.map((sig, i) => (
                    <li key={i}>{sig}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        {/* Right: KYC & Fraud Review Queue */}
        <div className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                KYC & AI Fraud Underwriting Queue
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Real-time fraud probabilities, credit scores, and one-click loan origination
              </p>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {kycApps.length} applications
            </span>
          </div>

          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {kycApps.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
                Submit a borrower KYC profile to run real-time AI underwriting.
              </div>
            ) : (
              kycApps.map((app) => {
                const isFraud = app.kycStatus === 'flagged_fraud' || app.aiFraudProbability >= 60;
                return (
                  <div key={app.id} className="p-5 space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
                            {app.applicantName}
                          </span>
                          <span className="text-xs text-slate-500 dark:text-slate-400">
                            · {app.region} · {app.deviceModel}
                          </span>
                        </div>
                        <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5">
                          Req ${app.requestedAmount} ({app.downPaymentPct}% down) · Income ${app.monthlyIncome}/mo · SIM {app.simAgeMonths}m · 90d MoMo ${app.momoTxVolume90d}
                        </div>
                      </div>

                      <div className="text-right font-mono tabular-nums">
                        <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                          Credit {app.aiCreditScore} · Fraud {app.aiFraudProbability}%
                        </div>
                        <div
                          className={`text-xs font-medium inline-flex items-center gap-1 ${
                            app.kycStatus === 'approved'
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : isFraud || app.kycStatus === 'rejected'
                              ? 'text-red-700 dark:text-red-400'
                              : 'text-amber-700 dark:text-amber-400'
                          }`}
                        >
                          {isFraud ? (
                            <ShieldAlert className="w-3.5 h-3.5" />
                          ) : (
                            <ShieldCheck className="w-3.5 h-3.5" />
                          )}
                          {app.aiRiskTier} Risk · {app.kycStatus.replace('_', ' ')}
                        </div>
                      </div>
                    </div>

                    <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                      {app.aiSummary}
                    </p>

                    {app.aiFraudSignals.length > 0 && (
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        Signals: {app.aiFraudSignals.join(' · ')}
                      </div>
                    )}

                    {canUnderwrite && app.kycStatus !== 'approved' && app.kycStatus !== 'rejected' && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          disabled={busyAppId === app.id}
                          onClick={() => handleApproveAndOriginate(app)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-teal-700 text-white rounded hover:bg-teal-800 disabled:opacity-50"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Approve & Originate Device
                        </button>
                        <button
                          type="button"
                          disabled={busyAppId === app.id}
                          onClick={() => handleRejectOrFlag(app, 'flagged_fraud')}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 rounded hover:bg-amber-50 dark:hover:bg-amber-950/30"
                        >
                          <ShieldAlert className="w-3.5 h-3.5" />
                          Flag Fraud
                        </button>
                        <button
                          type="button"
                          disabled={busyAppId === app.id}
                          onClick={() => handleRejectOrFlag(app, 'rejected')}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 rounded hover:bg-red-50 dark:hover:bg-red-950/30"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          Decline
                        </button>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
