import { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut } from 'firebase/auth';
import {
  Activity,
  CreditCard,
  LayoutDashboard,
  Lock,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Sun,
  UserCheck,
  WifiOff,
  X,
} from 'lucide-react';
import { auth, googleProvider } from './firebase';
import {
  ensureStaffProfile,
  fetchPortfolioSnapshot,
  runAutomatedLockSweep,
} from './services/paygoStore';
import { seedEmergingMarketPortfolio } from './services/seedPortfolio';
import { listOfflinePayments } from './utils/offlineQueue';
import type {
  AuditLog,
  BorrowerPII,
  KycApplication,
  LoanAccount,
  ManagedDevice,
  NavSection,
  OfflinePendingPayment,
  RepaymentTransaction,
  SmsReminder,
  StaffUser,
} from './types/paygo';
import { PortfolioCharts } from './components/PortfolioCharts';
import { LoansView } from './components/LoansView';
import { DevicesView } from './components/DevicesView';
import { KycRiskView } from './components/KycRiskView';
import { PaymentsView } from './components/PaymentsView';
import { SmsView } from './components/SmsView';
import { GovernanceView } from './components/GovernanceView';

const LEAD_AVATAR = '/src/assets/images/avatar_operations_lead_1796555966423.jpg';
const HERO_DEVICE_IMG = '/src/assets/images/device_android_paygo_1796555966988.jpg';

const NAV_ITEMS: Array<{ id: NavSection; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Portfolio Overview', icon: LayoutDashboard },
  { id: 'loans', label: 'Loans & Schedules', icon: Activity },
  { id: 'devices', label: 'Device Fleet', icon: Smartphone },
  { id: 'kyc', label: 'KYC & AI Risk', icon: UserCheck },
  { id: 'payments', label: 'Payments & Sync', icon: CreditCard },
  { id: 'sms', label: 'SMS Reminders', icon: MessageSquare },
  { id: 'governance', label: 'Audit & RBAC', icon: ShieldCheck },
];

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [staff, setStaff] = useState<StaffUser | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);

  const [section, setSection] = useState<NavSection>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [darkMode, setDarkMode] = useState(false);
  const [offlineMode, setOfflineMode] = useState(false);
  const [vaultPassphrase, setVaultPassphrase] = useState('korapay-field-vault-2026');

  const [loadingData, setLoadingData] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [sweeping, setSweeping] = useState(false);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);
  const [heroImgFailed, setHeroImgFailed] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);

  const [loans, setLoans] = useState<LoanAccount[]>([]);
  const [devices, setDevices] = useState<ManagedDevice[]>([]);
  const [payments, setPayments] = useState<RepaymentTransaction[]>([]);
  const [kycApps, setKycApps] = useState<KycApplication[]>([]);
  const [smsLogs, setSmsLogs] = useState<SmsReminder[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [piiRecords, setPiiRecords] = useState<BorrowerPII[]>([]);
  const [offlineQueue, setOfflineQueue] = useState<OfflinePendingPayment[]>([]);

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) root.classList.add('dark');
    else root.classList.remove('dark');
  }, [darkMode]);

  const refreshOfflineQueue = useCallback(async () => {
    try {
      const items = await listOfflinePayments();
      setOfflineQueue(items);
    } catch {
      setOfflineQueue([]);
    }
  }, []);

  const refreshPortfolio = useCallback(async (activeStaff?: StaffUser | null) => {
    const target = activeStaff ?? staff;
    if (!target) return;
    setLoadingData(true);
    setDataError(null);
    try {
      const snap = await fetchPortfolioSnapshot(target);
      setLoans(snap.loans);
      setDevices(snap.devices);
      setPayments(snap.payments);
      setKycApps(snap.kycApps);
      setSmsLogs(snap.smsLogs);
      setAuditLogs(snap.auditLogs);
      setPiiRecords(snap.piiRecords);
    } catch (err) {
      setDataError(err instanceof Error ? err.message : 'Unable to load portfolio data.');
    } finally {
      setLoadingData(false);
    }
  }, [staff]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (fbUser) => {
      if (!fbUser) {
        setStaff(null);
        setAuthReady(true);
        return;
      }
      try {
        const profile = await ensureStaffProfile();
        setStaff(profile);
        setAuthError(null);
        await Promise.all([refreshPortfolio(profile), refreshOfflineQueue()]);
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : 'Unable to initialize staff profile.');
      } finally {
        setAuthReady(true);
      }
    });
    return unsub;
  }, [refreshOfflineQueue]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleGoogleSignIn() {
    setSigningIn(true);
    setAuthError(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google sign-in was cancelled or blocked.');
    } finally {
      setSigningIn(false);
    }
  }

  async function handleSignOut() {
    await signOut(auth);
    setStaff(null);
    setLoans([]);
    setDevices([]);
    setPayments([]);
  }

  async function handleLoadSamplePortfolio() {
    if (!staff) return;
    setSeeding(true);
    setDataError(null);
    try {
      await seedEmergingMarketPortfolio(staff, vaultPassphrase);
      await refreshPortfolio(staff);
      setBannerMsg('Initialized 6 emerging-market PAYGO accounts with E2EE PII vaults and enrolled handsets.');
    } catch (err) {
      setDataError(err instanceof Error ? err.message : 'Failed to initialize sample portfolio.');
    } finally {
      setSeeding(false);
    }
  }

  async function handleAutoLockSweep() {
    if (!staff) return;
    setSweeping(true);
    setDataError(null);
    try {
      const lockedCount = await runAutomatedLockSweep(loans, devices, staff);
      await refreshPortfolio(staff);
      setBannerMsg(
        lockedCount > 0
          ? `Automated PAYGO lock policy enforced on ${lockedCount} overdue device(s).`
          : 'Auto-lock sweep complete: no additional accounts exceeded grace period thresholds.'
      );
    } catch (err) {
      setDataError(err instanceof Error ? err.message : 'Auto-lock sweep failed.');
    } finally {
      setSweeping(false);
    }
  }

  if (!authReady) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-6">
        <div className="text-sm text-slate-600 dark:text-slate-400 font-mono">
          Initializing KoraPay PAYGO session...
        </div>
      </div>
    );
  }

  if (!staff) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex flex-col justify-between">
        <header className="w-full max-w-6xl mx-auto px-6 py-5 flex items-center justify-between gap-8 border-b border-slate-200 dark:border-slate-800">
          <span className="text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap shrink-0 font-display">
            KoraPay PAYGO
          </span>
          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600 dark:text-slate-300">
            <span className="whitespace-nowrap shrink-0">Device Locking</span>
            <span className="whitespace-nowrap shrink-0">Mobile Money</span>
            <span className="whitespace-nowrap shrink-0">AI Underwriting</span>
            <span className="whitespace-nowrap shrink-0">E2EE Vault</span>
          </nav>
          <button
            type="button"
            onClick={handleGoogleSignIn}
            disabled={signingIn}
            className="px-4 py-2 text-xs font-medium bg-teal-700 text-white rounded-md hover:bg-teal-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            {signingIn ? 'Signing In...' : 'Operator Sign In'}
          </button>
        </header>

        <main className="w-full max-w-6xl mx-auto px-6 py-12 grid grid-cols-1 lg:grid-cols-12 gap-10 items-stretch">
          <div className="lg:col-span-7 flex flex-col justify-center space-y-6">
            <p className="text-xs font-medium text-teal-700 dark:text-teal-400">
              Emerging-Market Smartphone Financing Operations
            </p>
            <h1 className="text-3xl sm:text-5xl font-bold tracking-tight text-slate-900 dark:text-slate-100 leading-tight [text-wrap:balance]">
              Automated PAYGO device locking and credit risk control
            </h1>
            <p className="text-base text-slate-600 dark:text-slate-300 leading-relaxed max-w-xl">
              Manage Android Zero-Touch, Knox Guard, and iOS MDM handset fleets across Africa and emerging hubs. Process M-Pesa, MTN MoMo, Airtel Money, and Wave repayments with offline field syncing, AES-256-GCM encrypted KYC, and real-time Gemini AI fraud scoring.
            </p>

            {authError && (
              <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-md text-xs text-red-700 dark:text-red-300">
                {authError}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-4 pt-2">
              <button
                type="button"
                onClick={handleGoogleSignIn}
                disabled={signingIn}
                className="px-5 py-3 text-sm font-medium bg-teal-700 text-white rounded-md hover:bg-teal-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                {signingIn ? 'Connecting Google Account...' : 'Sign in with Google'}
              </button>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Verified staff authentication · Role-based access control
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pt-6 border-t border-slate-200 dark:border-slate-800 text-xs">
              <div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">Remote Locking</div>
                <div className="text-slate-500 dark:text-slate-400 mt-0.5">Android & iOS DPC</div>
              </div>
              <div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">Offline Sync</div>
                <div className="text-slate-500 dark:text-slate-400 mt-0.5">IndexedDB field queue</div>
              </div>
              <div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">E2EE KYC Vault</div>
                <div className="text-slate-500 dark:text-slate-400 mt-0.5">Web Crypto AES-GCM</div>
              </div>
              <div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">AI Fraud Engine</div>
                <div className="text-slate-500 dark:text-slate-400 mt-0.5">Real-time scoring</div>
              </div>
            </div>
          </div>

          <div className="lg:col-span-5 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 min-h-[340px]">
            {!heroImgFailed ? (
              <img
                src={HERO_DEVICE_IMG}
                alt="PAYGO financed Android smartphone"
                referrerPolicy="no-referrer"
                onError={() => setHeroImgFailed(true)}
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center p-8 text-slate-500">
                <Smartphone className="w-12 h-12 mb-3" />
                <span className="text-sm font-medium">Enrolled PAYGO Smartphone Fleet</span>
              </div>
            )}
          </div>
        </main>

        <footer className="w-full max-w-6xl mx-auto px-6 py-4 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 flex items-center justify-between">
          <span>KoraPay PAYGO Operations Platform</span>
          <span>Cross-Platform Android & iOS Console</span>
        </footer>
      </div>
    );
  }

  // Portfolio Metrics
  const totalPayable = loans.reduce((s, l) => s + l.totalPayable, 0);
  const totalPaid = loans.reduce((s, l) => s + l.amountPaid, 0);
  const totalRemaining = loans.reduce((s, l) => s + l.remainingBalance, 0);
  const collectionRate = totalPayable > 0 ? (totalPaid / totalPayable) * 100 : 0;
  const lockedDevicesCount = devices.filter((d) => d.lockState === 'locked').length;
  const overdueExposure = loans
    .filter((l) => l.daysOverdue > 0 && l.status !== 'paid_off')
    .reduce((s, l) => s + l.remainingBalance, 0);
  const flaggedKycCount = kycApps.filter(
    (k) => k.kycStatus === 'flagged_fraud' || k.aiFraudProbability >= 60
  ).length;

  const activeNavItem = NAV_ITEMS.find((n) => n.id === section) || NAV_ITEMS[0];

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex">
      {/* Mobile Sidebar Backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-950/50 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Left Sidebar Navigation */}
      <aside
        className={`fixed lg:static inset-y-0 left-0 z-50 w-64 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 flex flex-col justify-between transition-transform duration-200 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        }`}
      >
        <div>
          <div className="h-16 px-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <span className="text-base font-bold tracking-tight font-display whitespace-nowrap shrink-0">
              KoraPay PAYGO
            </span>
            <button
              type="button"
              onClick={() => setMobileMenuOpen(false)}
              className="lg:hidden p-2 text-slate-500"
              aria-label="Close navigation"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <nav className="p-3 space-y-1">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setSection(item.id);
                    setMobileMenuOpen(false);
                  }}
                  className={`w-full flex items-center justify-between px-3 py-2.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'bg-teal-50 text-teal-900 dark:bg-teal-950/50 dark:text-teal-300'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <span className="inline-flex items-center gap-2.5">
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </span>
                  {item.id === 'payments' && offlineQueue.length > 0 && (
                    <span className="text-xs font-mono tabular-nums text-amber-700 dark:text-amber-400">
                      {offlineQueue.length}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Workspace Controls & Staff Identity */}
        <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setOfflineMode((v) => !v)}
              className={`flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium rounded-md border transition-colors ${
                offlineMode
                  ? 'bg-amber-50 border-amber-300 text-amber-900 dark:bg-amber-950/40 dark:border-amber-700 dark:text-amber-200'
                  : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              <WifiOff className="w-3.5 h-3.5" />
              {offlineMode ? 'Offline On' : 'Online'}
            </button>

            <button
              type="button"
              onClick={() => setDarkMode((v) => !v)}
              aria-label="Toggle color theme"
              className="p-2 border border-slate-200 dark:border-slate-800 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>

          <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
            <div className="flex items-center gap-2.5 min-w-0">
              {!avatarFailed ? (
                <img
                  src={auth.currentUser?.photoURL || LEAD_AVATAR}
                  alt={staff.displayName}
                  referrerPolicy="no-referrer"
                  onError={() => setAvatarFailed(true)}
                  className="w-8 h-8 rounded-md object-cover shrink-0 border border-slate-200 dark:border-slate-700"
                />
              ) : (
                <div className="w-8 h-8 rounded-md bg-teal-700 text-white flex items-center justify-center text-xs font-semibold shrink-0">
                  {staff.displayName.slice(0, 2).toUpperCase()}
                </div>
              )}
              <div className="min-w-0">
                <div className="text-xs font-semibold truncate">{staff.displayName}</div>
                <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
                  {staff.role}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={handleSignOut}
              title="Sign out"
              className="p-2 text-slate-500 hover:text-red-600 transition-colors shrink-0"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract: Breadcrumb on left, 1-2 actions on right */}
        <header className="h-16 px-4 sm:px-6 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-800 rounded-md"
              aria-label="Open navigation"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="text-sm text-slate-500 dark:text-slate-400 truncate">
              <span>Operations</span>
              <span className="mx-2">/</span>
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                {activeNavItem.label}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => refreshPortfolio()}
              disabled={loadingData}
              className="p-2 border border-slate-200 dark:border-slate-800 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
              title="Refresh portfolio"
            >
              <RefreshCw className={`w-4 h-4 ${loadingData ? 'animate-spin' : ''}`} />
            </button>

            {staff.role !== 'auditor' && loans.length > 0 && (
              <button
                type="button"
                onClick={handleAutoLockSweep}
                disabled={sweeping}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-teal-700 text-white rounded-md hover:bg-teal-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <Lock className="w-3.5 h-3.5" />
                {sweeping ? 'Sweeping...' : 'Run Auto-Lock Sweep'}
              </button>
            )}
          </div>
        </header>

        {/* Main Viewport */}
        <main className="flex-1 p-4 sm:p-6 max-w-7xl w-full mx-auto space-y-6">
          {bannerMsg && (
            <div className="px-4 py-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg text-sm text-emerald-900 dark:text-emerald-200 flex items-center justify-between gap-2">
              <span>{bannerMsg}</span>
              <button type="button" onClick={() => setBannerMsg(null)} className="p-1">
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {dataError && (
            <div className="px-4 py-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-lg text-sm text-red-800 dark:text-red-200 flex items-center justify-between gap-2">
              <span className="break-words">{dataError}</span>
              <button type="button" onClick={() => setDataError(null)} className="p-1">
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {section === 'overview' && (
            <div className="space-y-6">
              {/* 4-Column KPI Strip */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5">
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Active Loan Receivable
                  </div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1">
                    ${totalRemaining.toFixed(2)}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono tabular-nums">
                    {loans.length} accounts · ${totalPaid.toFixed(2)} collected
                  </div>
                </div>

                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5">
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Portfolio Collection Rate
                  </div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-teal-700 dark:text-teal-400 mt-1">
                    {collectionRate.toFixed(1)}%
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono tabular-nums">
                    ${totalPayable.toFixed(2)} total contracted
                  </div>
                </div>

                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5">
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Enrolled Handset Fleet
                  </div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1">
                    {devices.length} Devices
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono tabular-nums">
                    {lockedDevicesCount} locked · {devices.length - lockedDevicesCount} active
                  </div>
                </div>

                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5">
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Arrears & AI Fraud Alerts
                  </div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-red-700 dark:text-red-400 mt-1">
                    ${overdueExposure.toFixed(2)}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono tabular-nums">
                    {flaggedKycCount} KYC flagged · {offlineQueue.length} offline queued
                  </div>
                </div>
              </div>

              {loans.length === 0 && !loadingData ? (
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-8 text-center space-y-4">
                  <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                    Initialize Emerging-Market PAYGO Portfolio
                  </h2>
                  <p className="text-sm text-slate-600 dark:text-slate-300 max-w-xl mx-auto">
                    Your Firestore workspace is provisioned and secured. Load 6 realistic borrower accounts across Kenya, Nigeria, Uganda, Ghana, and Senegal—complete with AES-256-GCM encrypted PII vaults, Android/iOS enrolled devices, and AI fraud underwriting records—or create a new KYC application directly.
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                    {staff.role !== 'auditor' && (
                      <button
                        type="button"
                        onClick={handleLoadSamplePortfolio}
                        disabled={seeding}
                        className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium bg-teal-700 text-white rounded-md hover:bg-teal-800 disabled:opacity-50"
                      >
                        <Sparkles className="w-4 h-4" />
                        {seeding ? 'Encrypting & Seeding...' : 'Load Sample Emerging-Market Portfolio'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setSection('kyc')}
                      className="px-4 py-2.5 text-sm font-medium border border-slate-200 dark:border-slate-700 rounded-md hover:bg-slate-50 dark:hover:bg-slate-800"
                    >
                      New Borrower KYC Intake
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <PortfolioCharts loans={loans} payments={payments} />

                  {/* Priority Action Queue */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-3">
                      <div className="flex items-center justify-between">
                        <h3 className="text-base font-semibold">Overdue & Grace Action Queue</h3>
                        <button
                          type="button"
                          onClick={() => setSection('loans')}
                          className="text-xs font-medium text-teal-700 dark:text-teal-400 hover:underline"
                        >
                          Manage All Loans
                        </button>
                      </div>
                      <div className="divide-y divide-slate-200 dark:divide-slate-800">
                        {loans
                          .filter((l) => l.daysOverdue > 0 || l.status === 'locked')
                          .slice(0, 4)
                          .map((l) => (
                            <div
                              key={l.id}
                              className="py-3 flex items-center justify-between gap-3 text-xs"
                            >
                              <div>
                                <div className="font-medium text-slate-900 dark:text-slate-100">
                                  {l.borrowerName} · {l.loanCode}
                                </div>
                                <div className="text-slate-500 dark:text-slate-400 font-mono">
                                  {l.deviceModel} · {l.daysOverdue}d overdue (grace {l.graceDays}d)
                                </div>
                              </div>
                              <div className="text-right font-mono tabular-nums">
                                <div className="font-semibold text-red-700 dark:text-red-400">
                                  ${l.installmentAmount.toFixed(2)} due
                                </div>
                                <div className="text-slate-500">{l.status.replace('_', ' ')}</div>
                              </div>
                            </div>
                          ))}
                        {loans.filter((l) => l.daysOverdue > 0 || l.status === 'locked').length === 0 && (
                          <div className="py-6 text-xs text-slate-500 text-center">
                            All active loans are currently in good standing.
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-3">
                      <div className="flex items-center justify-between">
                        <h3 className="text-base font-semibold">Recent AI Fraud & KYC Decisions</h3>
                        <button
                          type="button"
                          onClick={() => setSection('kyc')}
                          className="text-xs font-medium text-teal-700 dark:text-teal-400 hover:underline"
                        >
                          Open AI Risk Console
                        </button>
                      </div>
                      <div className="divide-y divide-slate-200 dark:divide-slate-800">
                        {kycApps.slice(0, 4).map((app) => (
                          <div
                            key={app.id}
                            className="py-3 flex items-center justify-between gap-3 text-xs"
                          >
                            <div>
                              <div className="font-medium text-slate-900 dark:text-slate-100">
                                {app.applicantName} · {app.deviceModel}
                              </div>
                              <div className="text-slate-500 dark:text-slate-400 truncate max-w-xs">
                                {app.aiSummary}
                              </div>
                            </div>
                            <div className="text-right font-mono tabular-nums shrink-0">
                              <div
                                className={`font-semibold ${
                                  app.aiFraudProbability >= 60
                                    ? 'text-red-700 dark:text-red-400'
                                    : 'text-emerald-700 dark:text-emerald-400'
                                }`}
                              >
                                Fraud {app.aiFraudProbability}%
                              </div>
                              <div className="text-slate-500">Score {app.aiCreditScore}</div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {section === 'loans' && (
            <LoansView
              loans={loans}
              devices={devices}
              staff={staff}
              offlineMode={offlineMode}
              onRefresh={() => refreshPortfolio()}
              onOfflineQueued={refreshOfflineQueue}
            />
          )}

          {section === 'devices' && (
            <DevicesView
              devices={devices}
              loans={loans}
              staff={staff}
              onRefresh={() => refreshPortfolio()}
            />
          )}

          {section === 'kyc' && (
            <KycRiskView
              kycApps={kycApps}
              staff={staff}
              vaultPassphrase={vaultPassphrase}
              onRefresh={() => refreshPortfolio()}
            />
          )}

          {section === 'payments' && (
            <PaymentsView
              payments={payments}
              offlineQueue={offlineQueue}
              loans={loans}
              devices={devices}
              staff={staff}
              offlineMode={offlineMode}
              onToggleOfflineMode={() => setOfflineMode((v) => !v)}
              onRefresh={() => refreshPortfolio()}
              onRefreshOfflineQueue={refreshOfflineQueue}
            />
          )}

          {section === 'sms' && (
            <SmsView
              loans={loans}
              smsLogs={smsLogs}
              staff={staff}
              onRefresh={() => refreshPortfolio()}
            />
          )}

          {section === 'governance' && (
            <GovernanceView
              auditLogs={auditLogs}
              piiRecords={piiRecords}
              loans={loans}
              staff={staff}
              vaultPassphrase={vaultPassphrase}
              onUpdateVaultPassphrase={setVaultPassphrase}
              onRefresh={() => refreshPortfolio()}
            />
          )}
        </main>
      </div>
    </div>
  );
}
