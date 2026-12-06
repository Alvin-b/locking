import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BatteryCharging,
  Check,
  Clock,
  Code2,
  Copy,
  Download,
  KeyRound,
  Lock,
  Plane,
  QrCode,
  ShieldAlert,
  Smartphone,
  Unlock,
} from 'lucide-react';
import type { LoanAccount, LockState, ManagedDevice, StaffUser } from '../types/paygo';
import {
  getAuthHeader,
  updateDeviceLockState,
  updateDeviceOfflineLease,
} from '../services/paygoStore';

interface DevicesViewProps {
  devices: ManagedDevice[];
  loans: LoanAccount[];
  staff: StaffUser;
  onRefresh: () => Promise<void>;
}

interface AgentSourceFile {
  path: string;
  content: string;
}

const DEVICE_CATALOG_IMG = '/src/assets/images/device_android_paygo_1796555966988.jpg';

// Browser-side Web Crypto HMAC-SHA256 matching OfflineTokenVerifier.kt for offline lock simulation
async function verifyOfflineTokenLocally(params: {
  rawToken: string;
  deviceId: string;
  imei: string;
  currentLeaseSeq: number;
  provisioningKeyHex: string;
}): Promise<{ valid: boolean; extensionDays: number; nextSeq: number; reason: string }> {
  const clean = params.rawToken.replace(/[-\s]/g, '').trim();
  if (!/^\d{10}$/.test(clean)) {
    return {
      valid: false,
      extensionDays: 0,
      nextSeq: params.currentLeaseSeq,
      reason: 'Token must be 10 digits (XX-XXXX-XXXX).',
    };
  }
  const extensionDays = Number(clean.slice(0, 2));
  if (extensionDays <= 0 || extensionDays > 90) {
    return {
      valid: false,
      extensionDays: 0,
      nextSeq: params.currentLeaseSeq,
      reason: 'Invalid extension period.',
    };
  }

  const keyBytes = new Uint8Array(params.provisioningKeyHex.length / 2);
  for (let i = 0; i < keyBytes.length; i++) {
    keyBytes[i] = parseInt(params.provisioningKeyHex.slice(i * 2, i * 2 + 2), 16);
  }
  const cryptoKey = await window.crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const nextSeq = params.currentLeaseSeq + 1;
  const payload = new TextEncoder().encode(
    `${params.deviceId}:${params.imei}:${nextSeq}:${extensionDays}`
  );
  const sig = new Uint8Array(await window.crypto.subtle.sign('HMAC', cryptoKey, payload));
  const intVal =
    ((sig[0] & 0x7f) << 24) | ((sig[1] & 0xff) << 16) | ((sig[2] & 0xff) << 8) | (sig[3] & 0xff);
  const expectedTag = String(intVal % 100_000_000).padStart(8, '0');
  const suppliedTag = clean.slice(2, 10);

  if (expectedTag !== suppliedTag) {
    return {
      valid: false,
      extensionDays: 0,
      nextSeq: params.currentLeaseSeq,
      reason: 'Invalid or already consumed unlock token.',
    };
  }
  return {
    valid: true,
    extensionDays,
    nextSeq,
    reason: `Verified offline via HMAC-SHA256. Extended lease by +${extensionDays} days (Seq #${nextSeq}).`,
  };
}

// Deterministic visual matrix from payload digest for QR enrollment card
function buildQrPreviewMatrix(seedText: string): boolean[][] {
  const size = 21;
  const grid: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const drawFinder = (r0: number, c0: number) => {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const border = r === 0 || r === 6 || c === 0 || c === 6;
        const inner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        grid[r0 + r][c0 + c] = border || inner;
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  let hash = 2166136261;
  for (let i = 0; i < seedText.length; i++) {
    hash ^= seedText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const inFinder =
        (r < 8 && c < 8) || (r < 8 && c >= size - 8) || (r >= size - 8 && c < 8);
      if (inFinder) continue;
      hash ^= (r * 31 + c * 17) & 0xff;
      hash = Math.imul(hash, 16777619);
      grid[r][c] = (hash & 1) === 1;
    }
  }
  return grid;
}

export function DevicesView({ devices, loans, staff, onRefresh }: DevicesViewProps) {
  const [selectedId, setSelectedId] = useState<string>(devices[0]?.id || '');
  const [activePanel, setActivePanel] = useState<'control' | 'provisioning' | 'agent_code'>('control');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [extensionDays, setExtensionDays] = useState<number>(7);
  const [offlinePinInfo, setOfflinePinInfo] = useState<{
    deviceId: string;
    pin: string;
    extensionDays: number;
    nextLeaseSeq: number;
  } | null>(null);

  // Offline Lock Watchdog Simulation State (runs 100% locally in browser when Airplane Mode is toggled)
  const [deviceOfflineSim, setDeviceOfflineSim] = useState(false);
  const [simClockOffsetDays, setSimClockOffsetDays] = useState(0);
  const [simLocalPaidUntilMs, setSimLocalPaidUntilMs] = useState<number | null>(null);
  const [simLocalSeq, setSimLocalSeq] = useState<number | null>(null);
  const [simProvKeyHex, setSimProvKeyHex] = useState<string | null>(null);
  const [simTokenInput, setSimTokenInput] = useState('');
  const [simStatusNote, setSimStatusNote] = useState<string | null>(null);

  // QR Provisioning & DPC Agent Source State
  const [enrollData, setEnrollData] = useState<{
    deviceId: string;
    qrJson: string;
    adbCommand: string;
    provisioningKeyHex: string;
  } | null>(null);
  const [agentFiles, setAgentFiles] = useState<AgentSourceFile[]>([]);
  const [selectedAgentPath, setSelectedAgentPath] = useState('OfflineLeaseWatchdogService.kt');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [imgError, setImgError] = useState(false);

  const selectedDevice = devices.find((d) => d.id === selectedId) || devices[0];
  const linkedLoan = selectedDevice ? loans.find((l) => l.id === selectedDevice.loanId) : undefined;
  const canMutateLock = staff.role !== 'auditor';

  // Reset local simulator overrides when switching devices
  useEffect(() => {
    setSimClockOffsetDays(0);
    setSimLocalPaidUntilMs(null);
    setSimLocalSeq(null);
    setSimProvKeyHex(null);
    setSimTokenInput('');
    setSimStatusNote(null);
  }, [selectedDevice?.id]);

  // Load agent Kotlin source files when operator opens DPC Agent Code tab
  useEffect(() => {
    if (activePanel !== 'agent_code' || agentFiles.length > 0) return;
    (async () => {
      try {
        const headers = await getAuthHeader();
        const resp = await fetch('/api/devices/agent-files', { headers });
        const data = await resp.json();
        if (resp.ok && Array.isArray(data.files)) {
          setAgentFiles(data.files);
          if (data.files[0]) setSelectedAgentPath(data.files[0].path);
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load Android DPC files.');
      }
    })();
  }, [activePanel, agentFiles.length]);

  const graceHours = (linkedLoan?.graceDays ?? 3) * 24;
  const basePaidUntilMs =
    simLocalPaidUntilMs ??
    (selectedDevice?.paidUntil ? Date.parse(selectedDevice.paidUntil) : Date.now() + 7 * 86_400_000);
  const effectiveLeaseSeq = simLocalSeq ?? (selectedDevice?.leaseSeq ?? 1);
  const simulatedNowMs = Date.now() + simClockOffsetDays * 86_400_000;
  const graceDeadlineMs = basePaidUntilMs + graceHours * 3_600_000;

  // Offline watchdog evaluation matching OfflineLeaseWatchdogService.kt
  const computedLocalLockState: LockState =
    selectedDevice?.lockState === 'locked' && simLocalPaidUntilMs === null
      ? 'locked'
      : simulatedNowMs > graceDeadlineMs
      ? 'locked'
      : simulatedNowMs > basePaidUntilMs
      ? 'grace_warning'
      : selectedDevice?.lockState ?? 'unlocked';

  async function ensureProvisioningKey(device: ManagedDevice): Promise<string> {
    if (simProvKeyHex && enrollData?.deviceId === device.id) return simProvKeyHex;
    const headers = await getAuthHeader();
    const resp = await fetch('/api/devices/enroll-package', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        deviceId: device.id,
        imei: device.imei,
        paidUntil: new Date(basePaidUntilMs).toISOString(),
        graceHours,
        leaseSeq: effectiveLeaseSeq,
      }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Could not load device provisioning key.');
    setSimProvKeyHex(data.provisioningKeyHex);
    setEnrollData({
      deviceId: device.id,
      qrJson: JSON.stringify(data.qrPayload, null, 2),
      adbCommand: data.adbCommand,
      provisioningKeyHex: data.provisioningKeyHex,
    });
    return data.provisioningKeyHex as string;
  }

  async function handleLockChange(device: ManagedDevice, nextState: LockState, reason: string) {
    setBusyId(device.id);
    setErrorMsg(null);
    try {
      const loan = loans.find((l) => l.id === device.loanId);
      await updateDeviceLockState(device, loan, nextState, reason, staff);
      setSimLocalPaidUntilMs(null);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update remote device lock.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleSyncSignedLease(device: ManagedDevice, days: number) {
    setBusyId(device.id);
    setErrorMsg(null);
    try {
      const headers = await getAuthHeader();
      const nextSeq = (device.leaseSeq ?? 1) + 1;
      const resp = await fetch('/api/devices/issue-lease', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          deviceId: device.id,
          imei: device.imei,
          daysRemaining: days,
          graceHours,
          leaseSeq: nextSeq,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Could not issue signed offline lease.');

      await updateDeviceOfflineLease(
        device.id,
        data.paidUntil,
        data.leaseSeq,
        data.leaseSignature,
        'unlocked',
        staff,
        `Synced ${days}-day signed offline lock lease (Seq #${data.leaseSeq}) to ${device.model}`
      );
      setSimLocalPaidUntilMs(data.paidUntilMs);
      setSimLocalSeq(data.leaseSeq);
      setSimClockOffsetDays(0);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to sync signed lease.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleGenerateOfflinePin(device: ManagedDevice) {
    setBusyId(device.id);
    setErrorMsg(null);
    try {
      // Ensure local simulator also holds the device provisioning key before going offline
      await ensureProvisioningKey(device);
      const headers = await getAuthHeader();
      const resp = await fetch('/api/devices/unlock-pin', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          deviceId: device.id,
          imei: device.imei,
          leaseSeq: effectiveLeaseSeq,
          extensionDays,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Could not generate offline unlock PIN.');
      setOfflinePinInfo({
        deviceId: device.id,
        pin: data.unlockPin,
        extensionDays: data.extensionDays,
        nextLeaseSeq: data.nextLeaseSeq,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to generate unlock token.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleSimulateOfflineUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedDevice) return;
    setSimStatusNote(null);
    try {
      const provKey = simProvKeyHex || (await ensureProvisioningKey(selectedDevice));
      const res = await verifyOfflineTokenLocally({
        rawToken: simTokenInput,
        deviceId: selectedDevice.id,
        imei: selectedDevice.imei,
        currentLeaseSeq: effectiveLeaseSeq,
        provisioningKeyHex: provKey,
      });
      if (!res.valid) {
        setSimStatusNote(res.reason);
        return;
      }
      const newPaidUntil = Math.max(simulatedNowMs, basePaidUntilMs) + res.extensionDays * 86_400_000;
      setSimLocalPaidUntilMs(newPaidUntil);
      setSimLocalSeq(res.nextSeq);
      setSimTokenInput('');
      setSimStatusNote(res.reason);
    } catch (err) {
      setSimStatusNote(err instanceof Error ? err.message : 'Offline token verification failed.');
    }
  }

  async function handleLoadProvisioning(device: ManagedDevice) {
    setBusyId(device.id);
    setErrorMsg(null);
    try {
      await ensureProvisioningKey(device);
      setActivePanel('provisioning');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to generate QR enrollment package.');
    } finally {
      setBusyId(null);
    }
  }

  function handleCopyText(key: string, text: string) {
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  }

  function handleDownloadFile(filename: string, content: string) {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename.split('/').pop() || 'korapay_file.txt';
    a.click();
    URL.revokeObjectURL(url);
  }

  const activeAgentFile = agentFiles.find((f) => f.path === selectedAgentPath) || agentFiles[0];

  return (
    <div className="space-y-6">
      {errorMsg && (
        <div className="px-4 py-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-lg text-sm text-red-800 dark:text-red-200">
          {errorMsg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Enrolled Fleet Table */}
        <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Enrolled PAYGO Device Fleet
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Signed offline lease watchdogs & remote DPC state
              </p>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {devices.length} devices
            </span>
          </div>

          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {devices.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
                No enrolled smartphones in the fleet yet.
              </div>
            ) : (
              devices.map((dev) => {
                const isSelected = selectedDevice?.id === dev.id;
                return (
                  <div
                    key={dev.id}
                    onClick={() => setSelectedId(dev.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => e.key === 'Enter' && setSelectedId(dev.id)}
                    className={`p-4 cursor-pointer transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                      isSelected
                        ? 'bg-slate-50 dark:bg-slate-800/60'
                        : 'hover:bg-slate-50/60 dark:hover:bg-slate-800/30'
                    }`}
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <Smartphone className="w-4 h-4 text-slate-500 shrink-0" />
                        <span className="font-medium text-sm text-slate-900 dark:text-slate-100 truncate">
                          {dev.model}
                        </span>
                        <span className="text-xs text-slate-500 dark:text-slate-400 shrink-0">
                          · {dev.osPlatform}
                        </span>
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate">
                        {dev.borrowerName} · IMEI {dev.imei}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                        Lease until:{' '}
                        {dev.paidUntil ? dev.paidUntil.slice(0, 10) : '7d active'} · Seq #
                        {dev.leaseSeq ?? 1}
                      </div>
                    </div>

                    <span
                      className={`inline-flex items-center gap-1.5 text-xs font-medium shrink-0 ${
                        dev.lockState === 'locked'
                          ? 'text-red-700 dark:text-red-400'
                          : dev.lockState === 'grace_warning'
                          ? 'text-amber-700 dark:text-amber-400'
                          : 'text-emerald-700 dark:text-emerald-400'
                      }`}
                    >
                      {dev.lockState === 'locked' ? (
                        <Lock className="w-3.5 h-3.5" />
                      ) : dev.lockState === 'grace_warning' ? (
                        <AlertTriangle className="w-3.5 h-3.5" />
                      ) : (
                        <Unlock className="w-3.5 h-3.5" />
                      )}
                      {dev.lockState === 'locked'
                        ? 'Locked'
                        : dev.lockState === 'grace_warning'
                        ? 'Grace'
                        : 'Unlocked'}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Right: Multi-Mode Device Console (Lock Simulator / QR Enrollment / Android DPC Code) */}
        <div className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-5">
          {/* Segmented Mode Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
            <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md overflow-x-auto">
              <button
                type="button"
                onClick={() => setActivePanel('control')}
                className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 ${
                  activePanel === 'control'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Offline Lock & Control
              </button>
              <button
                type="button"
                onClick={() => selectedDevice && handleLoadProvisioning(selectedDevice)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 ${
                  activePanel === 'provisioning'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                <QrCode className="w-3.5 h-3.5" />
                QR Device Enrollment
              </button>
              <button
                type="button"
                onClick={() => setActivePanel('agent_code')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 ${
                  activePanel === 'agent_code'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                <Code2 className="w-3.5 h-3.5" />
                On-Device Android DPC
              </button>
            </div>

            {selectedDevice && (
              <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 inline-flex items-center gap-2">
                <BatteryCharging className="w-3.5 h-3.5" />
                {selectedDevice.batteryPct}% · {selectedDevice.enrollmentMethod}
              </div>
            )}
          </div>

          {!selectedDevice ? (
            <div className="py-12 text-center text-sm text-slate-500">
              Select a device from the fleet to manage offline leases and enrollment.
            </div>
          ) : activePanel === 'control' ? (
            <div className="space-y-5">
              {/* Device & Offline Watchdog Clock Bar */}
              <div className="p-3.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      On-Device Offline Lease Watchdog
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      Paid Until: {new Date(basePaidUntilMs).toISOString().slice(0, 10)} · Grace:{' '}
                      {graceHours}h · Seq #{effectiveLeaseSeq}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setDeviceOfflineSim((v) => !v)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border whitespace-nowrap shrink-0 ${
                      deviceOfflineSim
                        ? 'bg-amber-50 border-amber-300 text-amber-900 dark:bg-amber-950/40 dark:border-amber-700 dark:text-amber-200'
                        : 'bg-white border-slate-200 text-slate-700 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <Plane className="w-3.5 h-3.5" />
                    {deviceOfflineSim ? 'Device Offline (No SIM / Data)' : 'Device Online'}
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <div className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300 inline-flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5" />
                    Device Clock: {new Date(simulatedNowMs).toISOString().slice(0, 10)} (
                    {simClockOffsetDays >= 0 ? `+${simClockOffsetDays}d` : `${simClockOffsetDays}d`})
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setSimClockOffsetDays((d) => d + 1)}
                      className="px-2 py-1 text-[11px] font-mono border border-slate-200 dark:border-slate-700 rounded hover:bg-white dark:hover:bg-slate-800"
                    >
                      +1d
                    </button>
                    <button
                      type="button"
                      onClick={() => setSimClockOffsetDays((d) => d + 4)}
                      className="px-2 py-1 text-[11px] font-mono border border-slate-200 dark:border-slate-700 rounded hover:bg-white dark:hover:bg-slate-800"
                    >
                      +4d
                    </button>
                    <button
                      type="button"
                      onClick={() => setSimClockOffsetDays((d) => d + 8)}
                      className="px-2 py-1 text-[11px] font-mono border border-slate-200 dark:border-slate-700 rounded hover:bg-white dark:hover:bg-slate-800"
                    >
                      +8d
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSimClockOffsetDays(0);
                        setSimLocalPaidUntilMs(null);
                      }}
                      className="px-2 py-1 text-[11px] border border-slate-200 dark:border-slate-700 rounded hover:bg-white dark:hover:bg-slate-800"
                    >
                      Reset
                    </button>
                  </div>
                </div>
              </div>

              {/* Hardware & Interactive On-Device Kiosk Lock Screen */}
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-stretch">
                <div className="sm:col-span-5 rounded-md overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 min-h-[240px]">
                  {!imgError ? (
                    <img
                      src={DEVICE_CATALOG_IMG}
                      alt={selectedDevice.model}
                      referrerPolicy="no-referrer"
                      onError={() => setImgError(true)}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center p-4 text-slate-500">
                      <Smartphone className="w-8 h-8 mb-2" />
                      <span className="text-xs">{selectedDevice.model}</span>
                    </div>
                  )}
                </div>

                {/* Live Device Lock Screen (Supports Offline Unlock Entry!) */}
                <div
                  className={`sm:col-span-7 rounded-md p-4 border flex flex-col justify-between min-h-[240px] ${
                    computedLocalLockState === 'locked'
                      ? 'bg-slate-950 border-red-700 text-white'
                      : computedLocalLockState === 'grace_warning'
                      ? 'bg-slate-900 border-amber-600 text-white'
                      : 'bg-slate-900 border-emerald-700 text-white'
                  }`}
                >
                  <div className="flex items-center justify-between text-[11px] font-mono text-slate-400">
                    <span>{deviceOfflineSim ? 'AIRPLANE MODE · NO DATA' : selectedDevice.simCarrier}</span>
                    <span>DPC Watchdog</span>
                  </div>

                  {computedLocalLockState === 'locked' ? (
                    <div className="space-y-2.5 my-2">
                      <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-400">
                        <ShieldAlert className="w-4 h-4" />
                        Locked {deviceOfflineSim ? '(Enforced Offline)' : '(Kiosk Mode)'}
                      </div>
                      <p className="text-xs text-slate-300 leading-relaxed">
                        Lease expired ({new Date(basePaidUntilMs).toISOString().slice(0, 10)}). Enter 10-digit PAYGO Unlock Token below to unlock without internet:
                      </p>
                      <form onSubmit={handleSimulateOfflineUnlock} className="flex gap-2">
                        <input
                          type="text"
                          value={simTokenInput}
                          onChange={(e) => setSimTokenInput(e.target.value)}
                          placeholder="07-1234-5678"
                          className="flex-1 px-2.5 py-1.5 text-xs font-mono bg-slate-900 border border-slate-700 rounded text-white"
                        />
                        <button
                          type="submit"
                          className="px-3 py-1.5 text-xs font-medium bg-teal-600 hover:bg-teal-700 rounded text-white whitespace-nowrap shrink-0"
                        >
                          Unlock Offline
                        </button>
                      </form>
                      {simStatusNote && (
                        <div className="text-[11px] text-amber-300">{simStatusNote}</div>
                      )}
                    </div>
                  ) : computedLocalLockState === 'grace_warning' ? (
                    <div className="space-y-2 my-3">
                      <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-400">
                        <AlertTriangle className="w-4 h-4" />
                        Offline Grace Period Active
                      </div>
                      <p className="text-xs text-slate-300 leading-relaxed">
                        Paid lease expired on {new Date(basePaidUntilMs).toISOString().slice(0, 10)}. Local watchdog will lock device offline once {graceHours}h grace elapses.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2 my-3">
                      <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-400">
                        <Unlock className="w-4 h-4" />
                        Device Active & Unlocked
                      </div>
                      <p className="text-xs text-slate-300 leading-relaxed">
                        Local lease valid through {new Date(basePaidUntilMs).toISOString().slice(0, 10)}. Monotonic watchdog armed for offline enforcement.
                      </p>
                      {simStatusNote && (
                        <div className="text-[11px] text-emerald-300">{simStatusNote}</div>
                      )}
                    </div>
                  )}

                  <div className="text-[11px] font-mono text-slate-400 border-t border-slate-800 pt-2 flex justify-between">
                    <span>Lease Seq #{effectiveLeaseSeq}</span>
                    <span>Due: ${linkedLoan?.installmentAmount.toFixed(2) || '10.00'}</span>
                  </div>
                </div>
              </div>

              {/* Remote & Token Controls */}
              {canMutateLock && (
                <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <button
                      type="button"
                      disabled={busyId === selectedDevice.id || deviceOfflineSim}
                      onClick={() =>
                        handleLockChange(selectedDevice, 'locked', 'Manual remote lock issued by operator')
                      }
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium bg-red-600 text-white rounded-md hover:bg-red-700 disabled:opacity-40"
                    >
                      <Lock className="w-3.5 h-3.5" />
                      Remote Lock
                    </button>
                    <button
                      type="button"
                      disabled={busyId === selectedDevice.id || deviceOfflineSim}
                      onClick={() =>
                        handleLockChange(
                          selectedDevice,
                          'grace_warning',
                          'Grace period warning banner pushed'
                        )
                      }
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium bg-amber-600 text-white rounded-md hover:bg-amber-700 disabled:opacity-40"
                    >
                      <AlertTriangle className="w-3.5 h-3.5" />
                      Grace Warn
                    </button>
                    <button
                      type="button"
                      disabled={busyId === selectedDevice.id || deviceOfflineSim}
                      onClick={() =>
                        handleLockChange(selectedDevice, 'unlocked', 'Remote unlock issued by operator')
                      }
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium bg-teal-700 text-white rounded-md hover:bg-teal-800 disabled:opacity-40"
                    >
                      <Unlock className="w-3.5 h-3.5" />
                      Remote Unlock
                    </button>
                    <button
                      type="button"
                      disabled={busyId === selectedDevice.id || deviceOfflineSim}
                      onClick={() => handleSyncSignedLease(selectedDevice, 7)}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-md hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40"
                    >
                      <Clock className="w-3.5 h-3.5" />
                      Sync 7d Lease
                    </button>
                  </div>

                  <div className="flex flex-col sm:flex-row gap-2">
                    <select
                      value={extensionDays}
                      onChange={(e) => setExtensionDays(Number(e.target.value))}
                      className="px-3 py-2 text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-md"
                    >
                      <option value={1}>+1 Day Token</option>
                      <option value={7}>+7 Days Token</option>
                      <option value={14}>+14 Days Token</option>
                      <option value={30}>+30 Days Token</option>
                    </select>
                    <button
                      type="button"
                      disabled={busyId === selectedDevice.id}
                      onClick={() => handleGenerateOfflinePin(selectedDevice)}
                      className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-md hover:bg-slate-50 dark:hover:bg-slate-800"
                    >
                      <KeyRound className="w-4 h-4" />
                      Generate Counter-Bound Offline Unlock Token
                    </button>
                  </div>

                  {offlinePinInfo && offlinePinInfo.deviceId === selectedDevice.id && (
                    <div className="p-3 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          Offline Unlock Token (+{offlinePinInfo.extensionDays}d · Anti-Replay Seq #
                          {offlinePinInfo.nextLeaseSeq})
                        </div>
                        <div className="text-lg font-mono font-bold tracking-wider text-teal-700 dark:text-teal-400 tabular-nums">
                          {offlinePinInfo.pin}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCopyText('pin', offlinePinInfo.pin)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border border-slate-200 dark:border-slate-700 rounded hover:bg-white dark:hover:bg-slate-800"
                      >
                        {copiedKey === 'pin' ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        Copy PIN
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : activePanel === 'provisioning' ? (
            <div className="space-y-4">
              <div>
                <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Android Zero-Touch & QR Device Owner Provisioning
                </h4>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Scan on a factory-reset Android handset (tap Welcome screen 6 times) or run ADB to bind KoraPay Device Guard as Device Owner with the offline lock key.
                </p>
              </div>

              {enrollData && (
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-start">
                  <div className="sm:col-span-4 p-4 bg-white border border-slate-200 rounded-md flex flex-col items-center gap-2">
                    <svg
                      viewBox="0 0 21 21"
                      className="w-36 h-36 text-slate-900"
                      shapeRendering="crispEdges"
                    >
                      {buildQrPreviewMatrix(enrollData.qrJson).map((row, r) =>
                        row.map(
                          (filled, c) =>
                            filled && (
                              <rect key={`${r}-${c}`} x={c} y={r} width={1} height={1} fill="currentColor" />
                            )
                        )
                      )}
                    </svg>
                    <span className="text-[11px] font-mono text-slate-500 text-center">
                      IMEI {selectedDevice.imei}
                    </span>
                  </div>

                  <div className="sm:col-span-8 space-y-3">
                    <div>
                      <div className="flex items-center justify-between text-xs font-medium mb-1">
                        <span>ADB Staging Command</span>
                        <button
                          type="button"
                          onClick={() => handleCopyText('adb', enrollData.adbCommand)}
                          className="text-teal-700 dark:text-teal-400 hover:underline inline-flex items-center gap-1"
                        >
                          {copiedKey === 'adb' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                          Copy
                        </button>
                      </div>
                      <pre className="p-2.5 bg-slate-950 text-slate-100 rounded text-[11px] font-mono overflow-x-auto">
                        {enrollData.adbCommand}
                      </pre>
                    </div>

                    <div>
                      <div className="flex items-center justify-between text-xs font-medium mb-1">
                        <span>QR Provisioning JSON Bundle</span>
                        <button
                          type="button"
                          onClick={() =>
                            handleDownloadFile(`enroll_${selectedDevice.imei}.json`, enrollData.qrJson)
                          }
                          className="text-teal-700 dark:text-teal-400 hover:underline inline-flex items-center gap-1"
                        >
                          <Download className="w-3 h-3" />
                          Download JSON
                        </button>
                      </div>
                      <pre className="p-2.5 bg-slate-950 text-slate-200 rounded text-[11px] font-mono max-h-44 overflow-auto">
                        {enrollData.qrJson}
                      </pre>
                    </div>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    On-Device Android DPC Agent Source (`android-device-agent/`)
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Kotlin Device Owner receiver, monotonic offline watchdog service, and offline HMAC unlock verifier
                  </p>
                </div>
                {activeAgentFile && (
                  <button
                    type="button"
                    onClick={() =>
                      handleDownloadFile(activeAgentFile.path, activeAgentFile.content)
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download File
                  </button>
                )}
              </div>

              <div className="flex flex-wrap gap-1.5">
                {agentFiles.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedAgentPath(file.path)}
                    className={`px-2.5 py-1 text-[11px] font-mono rounded border ${
                      selectedAgentPath === file.path
                        ? 'bg-teal-700 text-white border-teal-700'
                        : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {file.path.split('/').pop()}
                  </button>
                ))}
              </div>

              {activeAgentFile ? (
                <pre className="p-3 bg-slate-950 text-slate-100 rounded-md text-[11px] font-mono max-h-80 overflow-auto leading-relaxed">
                  {activeAgentFile.content}
                </pre>
              ) : (
                <div className="p-6 text-xs text-slate-500 text-center">
                  Loading Android DPC source bundle...
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
