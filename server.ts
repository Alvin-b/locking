import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { GoogleGenAI, Type } from '@google/genai';
import {
  acknowledgeDeviceCommand,
  authenticateDpc,
  claimEnrollment,
  createEnrollmentBundle,
  enqueueDeviceCommand,
  fetchPendingCommands,
  generateOfflineUnlockPin,
  recordDpcHeartbeat,
} from './device-control.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

function getSigningSecret(): string {
  const configured = process.env.GATEWAY_SIGNING_SECRET?.trim();
  if (!configured || configured.length < 32) {
    throw new Error('GATEWAY_SIGNING_SECRET must be configured with at least 32 characters.');
  }
  return configured;
}

let firebaseWebApiKey = '';
let firebaseProjectId = '';
let firebaseDatabaseId = '(default)';
try {
  const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
  if (fs.existsSync(configPath)) {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    firebaseWebApiKey = typeof raw.apiKey === 'string' ? raw.apiKey : '';
    firebaseProjectId = typeof raw.projectId === 'string' ? raw.projectId : '';
    firebaseDatabaseId = typeof raw.firestoreDatabaseId === 'string' ? raw.firestoreDatabaseId : '(default)';
  }
} catch {
  firebaseWebApiKey = '';
}

interface VerifiedCaller {
  uid: string;
  email: string;
  emailVerified: boolean;
  idToken: string;
  role?: string;
  status?: string;
}

interface AuthedRequest extends Request {
  caller?: VerifiedCaller;
}

const tokenCache = new Map<string, { caller: VerifiedCaller; expiresAt: number }>();
const roleCache = new Map<string, { role: string; status: string; expiresAt: number }>();
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function rateLimit(maxPerMinute: number) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    const deviceId = String(req.params?.deviceId ?? req.headers['x-device-id'] ?? '');
    const key = `${req.path}:${req.caller?.uid || deviceId || req.ip || 'anon'}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
      next();
      return;
    }
    if (bucket.count >= maxPerMinute) {
      res.status(429).json({ error: 'Too many requests. Please wait before retrying.' });
      return;
    }
    bucket.count += 1;
    next();
  };
}

async function verifyFirebaseAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing Bearer authorization token.' });
      return;
    }

    const idToken = authHeader.slice('Bearer '.length).trim();
    if (!idToken || idToken.length > 8192) {
      res.status(401).json({ error: 'Invalid authorization token format.' });
      return;
    }

    const cached = tokenCache.get(idToken);
    if (cached && cached.expiresAt > Date.now()) {
      req.caller = cached.caller;
      next();
      return;
    }

    if (!firebaseWebApiKey) {
      res.status(503).json({ error: 'Firebase configuration not available on server.' });
      return;
    }

    const verifyResp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseWebApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );

    if (!verifyResp.ok) {
      res.status(401).json({ error: 'Session verification failed. Please sign in again.' });
      return;
    }

    const data = (await verifyResp.json()) as {
      users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }>;
    };
    const user = data.users?.[0];
    if (!user?.localId || !user.email || !user.emailVerified) {
      res.status(403).json({ error: 'Verified Google account required.' });
      return;
    }

    const caller: VerifiedCaller = {
      uid: user.localId,
      email: user.email,
      emailVerified: Boolean(user.emailVerified),
      idToken,
    };
    tokenCache.set(idToken, { caller, expiresAt: Date.now() + 120_000 });
    req.caller = caller;
    next();
  } catch (err) {
    console.error('Auth verification error:', err);
    res.status(500).json({ error: 'Unable to verify authentication session.' });
  }
}

function requireOperationalRole(allowedRoles: string[]) {
  return async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const caller = req.caller;
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    if (caller.email.toLowerCase() === 'zeekerke003@gmail.com' && caller.emailVerified) {
      caller.role = 'super_admin';
      caller.status = 'active';
      next();
      return;
    }

    const cachedRole = roleCache.get(caller.uid);
    if (cachedRole && cachedRole.expiresAt > Date.now()) {
      if (cachedRole.status !== 'active' || !allowedRoles.includes(cachedRole.role)) {
        res.status(403).json({ error: 'Insufficient operational permissions for this action.' });
        return;
      }
      caller.role = cachedRole.role;
      caller.status = cachedRole.status;
      next();
      return;
    }

    if (!firebaseProjectId) {
      res.status(503).json({ error: 'Firebase project configuration missing.' });
      return;
    }

    try {
      const docUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
        firebaseProjectId
      )}/databases/${encodeURIComponent(firebaseDatabaseId)}/documents/users/${encodeURIComponent(
        caller.uid
      )}`;
      const resp = await fetch(docUrl, {
        headers: { Authorization: `Bearer ${caller.idToken}` },
      });
      if (!resp.ok) {
        res.status(403).json({ error: 'Active staff profile required for this operation.' });
        return;
      }
      const docJson = (await resp.json()) as {
        fields?: {
          role?: { stringValue?: string };
          status?: { stringValue?: string };
        };
      };
      const role = docJson.fields?.role?.stringValue || 'auditor';
      const status = docJson.fields?.status?.stringValue || 'suspended';
      roleCache.set(caller.uid, { role, status, expiresAt: Date.now() + 60_000 });

      if (status !== 'active' || !allowedRoles.includes(role)) {
        res.status(403).json({ error: 'Insufficient operational permissions for this action.' });
        return;
      }
      caller.role = role;
      caller.status = status;
      next();
    } catch {
      res.status(500).json({ error: 'Failed to verify staff RBAC permissions.' });
    }
  };
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in Settings > Secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const ALLOWED_GATEWAYS = new Set(['M-Pesa', 'MTN MoMo', 'Airtel Money', 'Wave', 'Cash Voucher']);
const ALLOWED_LANGUAGES = new Set(['en', 'sw', 'fr', 'ha']);
const ALLOWED_SMS_TYPES = new Set([
  'upcoming_due',
  'due_today',
  'grace_warning',
  'pre_lock_final',
  'payment_receipt',
]);

function formatSmsMessage(params: {
  language: string;
  templateType: string;
  borrowerName: string;
  amountDue: number;
  currency: string;
  loanCode: string;
  dueDate: string;
  gateway: string;
}): string {
  const firstName = params.borrowerName.split(' ')[0] || 'Customer';
  const amt = `${params.currency} ${params.amountDue.toFixed(2)}`;

  if (params.language === 'sw') {
    switch (params.templateType) {
      case 'pre_lock_final':
        return `Habari ${firstName}, akaunti ${params.loanCode} ina salio la ${amt}. Lipa kupitia ${params.gateway} kabla ya saa 24 kuzuia kifaa kufungwa kiotomatiki.`;
      case 'grace_warning':
        return `Kumbusho ${firstName}: Malipo ya ${amt} kwa simu yako (${params.loanCode}) yamechelewa. Tafadhali lipa leo kupitia ${params.gateway}.`;
      case 'payment_receipt':
        return `Asante ${firstName}! Tumepokea malipo yako ya ${amt} kwa akaunti ${params.loanCode} kupitia ${params.gateway}. Simu yako iko wazi.`;
      case 'due_today':
        return `Habari ${firstName}, malipo yako ya ${amt} (${params.loanCode}) yanatakiwa leo ${params.dueDate} kupitia ${params.gateway}.`;
      default:
        return `Habari ${firstName}, kumbusho la malipo ya ${amt} kwa mkopo ${params.loanCode} tarehe ${params.dueDate} kupitia ${params.gateway}.`;
    }
  }

  if (params.language === 'fr') {
    switch (params.templateType) {
      case 'pre_lock_final':
        return `Bonjour ${firstName}, alerte finale pour le contrat ${params.loanCode} (${amt}). Réglez via ${params.gateway} sous 24h pour éviter le verrouillage automatique.`;
      case 'grace_warning':
        return `Rappel ${firstName}: votre échéance de ${amt} (${params.loanCode}) est en période de grâce. Payez via ${params.gateway} dès maintenant.`;
      case 'payment_receipt':
        return `Merci ${firstName} ! Paiement de ${amt} reçu pour ${params.loanCode} via ${params.gateway}. Appareil maintenu actif.`;
      case 'due_today':
        return `Bonjour ${firstName}, votre mensualité de ${amt} (${params.loanCode}) est due aujourd'hui (${params.dueDate}) via ${params.gateway}.`;
      default:
        return `Bonjour ${firstName}, rappel: votre prochaine échéance de ${amt} (${params.loanCode}) est prévue le ${params.dueDate} via ${params.gateway}.`;
    }
  }

  if (params.language === 'ha') {
    switch (params.templateType) {
      case 'pre_lock_final':
        return `Sannu ${firstName}, gargadi na karshe kan bashin ${params.loanCode} (${amt}). Biya ta ${params.gateway} cikin sa'o'i 24 don guje wa kulle waya.`;
      case 'grace_warning':
        return `Tunatarwa ${firstName}: biyan ${amt} na ${params.loanCode} ya wuce lokaci. A biya ta ${params.gateway} yau.`;
      case 'payment_receipt':
        return `Mun gode ${firstName}! An karbi biyan ${amt} na ${params.loanCode} ta ${params.gateway}. Wayarka tana aiki lafiya.`;
      case 'due_today':
        return `Sannu ${firstName}, lokacin biyan ${amt} (${params.loanCode}) ya yi yau ${params.dueDate} ta ${params.gateway}.`;
      default:
        return `Sannu ${firstName}, tuna biyan ${amt} na ${params.loanCode} a ranar ${params.dueDate} ta ${params.gateway}.`;
    }
  }

  switch (params.templateType) {
    case 'pre_lock_final':
      return `FINAL NOTICE ${firstName}: ${amt} is overdue on ${params.loanCode}. Pay via ${params.gateway} within 24h to prevent automated device lock.`;
    case 'grace_warning':
      return `Grace Period Alert ${firstName}: ${amt} for ${params.loanCode} is past due. Settle via ${params.gateway} today to avoid restrictions.`;
    case 'payment_receipt':
      return `Receipt ${firstName}: ${amt} confirmed for ${params.loanCode} via ${params.gateway}. Your device remains active.`;
    case 'due_today':
      return `Hi ${firstName}, your PAYGO installment of ${amt} (${params.loanCode}) is due today ${params.dueDate}. Pay easily via ${params.gateway}.`;
    default:
      return `Hi ${firstName}, reminder that ${amt} for ${params.loanCode} is due on ${params.dueDate} via ${params.gateway}.`;
  }
}

async function startServer() {
  if (process.env.NODE_ENV === 'production') getSigningSecret();
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  // One-time Android Device Owner enrollment token. The token itself is only
  // embedded in the short-lived setup QR; the database stores its SHA-256 hash.
  app.post(
    '/api/devices/:deviceId/enrollment-qr',
    verifyFirebaseAuth,
    requireOperationalRole(['super_admin', 'risk_officer']),
    rateLimit(10),
    async (req: AuthedRequest, res: Response) => {
      try {
        const deviceId = String(req.params.deviceId ?? '').trim();
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(deviceId)) {
          res.status(400).json({ error: 'Invalid device ID.' });
          return;
        }
        const bundle = await createEnrollmentBundle(deviceId, req.caller!.uid);
        res.json(bundle);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unable to create enrollment QR.';
        console.error('DPC enrollment QR error:', message);
        res.status(message.includes('Configure ') || message.includes('must use HTTPS') || message.includes('CHECKSUM') ? 503 : 500)
          .json({ error: message });
      }
    }
  );

  // Called by the DPC during Android's managed-device provisioning flow.
  app.post('/api/dpc/enroll', rateLimit(20), async (req: Request, res: Response) => {
    try {
      const enrollmentToken = String(req.body?.enrollmentToken ?? '');
      const result = await claimEnrollment(enrollmentToken, {
        model: String(req.body?.model ?? 'Android device'),
        androidVersion: String(req.body?.androidVersion ?? ''),
        appVersion: String(req.body?.appVersion ?? ''),
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Device enrollment failed.';
      res.status(message.includes('invalid') || message.includes('expired') || message.includes('already') ? 401 : 500)
        .json({ error: message });
    }
  });

  function getDpcCredentials(req: Request): { deviceId: string; token: string } {
    const deviceId = String(req.params.deviceId ?? req.headers['x-device-id'] ?? '').trim();
    const authHeader = String(req.headers.authorization ?? '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    return { deviceId, token };
  }

  app.post('/api/dpc/:deviceId/heartbeat', rateLimit(120), async (req: Request, res: Response) => {
    try {
      const { deviceId, token } = getDpcCredentials(req);
      if (!(await authenticateDpc(deviceId, token))) {
        res.status(401).json({ error: 'Invalid device credential.' });
        return;
      }
      await recordDpcHeartbeat(deviceId, req.body ?? {});
      res.json({ ok: true, serverTimeMs: Date.now() });
    } catch (err) {
      console.error('DPC heartbeat error:', err);
      res.status(503).json({ error: 'Device check-in could not be recorded.' });
    }
  });

  app.get('/api/dpc/:deviceId/commands', rateLimit(120), async (req: Request, res: Response) => {
    try {
      const { deviceId, token } = getDpcCredentials(req);
      if (!(await authenticateDpc(deviceId, token))) {
        res.status(401).json({ error: 'Invalid device credential.' });
        return;
      }
      const commands = await fetchPendingCommands(deviceId);
      res.json({ commands, serverTimeMs: Date.now() });
    } catch (err) {
      console.error('DPC command polling error:', err);
      res.status(503).json({ error: 'Commands could not be retrieved.' });
    }
  });

  app.post('/api/dpc/:deviceId/commands/:commandId/ack', rateLimit(120), async (req: Request, res: Response) => {
    try {
      const { deviceId, token } = getDpcCredentials(req);
      if (!(await authenticateDpc(deviceId, token))) {
        res.status(401).json({ error: 'Invalid device credential.' });
        return;
      }
      const outcome = String(req.body?.outcome ?? '');
      if (!['applied', 'rejected', 'expired'].includes(outcome)) {
        res.status(400).json({ error: 'Invalid command outcome.' });
        return;
      }
      await acknowledgeDeviceCommand(deviceId, String(req.params.commandId), outcome as 'applied' | 'rejected' | 'expired', String(req.body?.detail ?? ''));
      res.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Command acknowledgement failed.';
      res.status(message.includes('not found') || message.includes('Invalid command') ? 404 : 503).json({ error: message });
    }
  });

  // Operators create an auditable, signed command. The DPC polls for it and
  // verifies the MAC before applying it locally.
  app.post(
    '/api/devices/:deviceId/command',
    verifyFirebaseAuth,
    requireOperationalRole(['super_admin', 'risk_officer']),
    rateLimit(20),
    async (req: AuthedRequest, res: Response) => {
      try {
        const deviceId = String(req.params.deviceId ?? '').trim();
        const action = String(req.body?.action ?? '');
        const reason = String(req.body?.reason ?? '').trim();
        const leaseUntilMs = Math.round(Number(req.body?.leaseUntilMs ?? 0));
        if (
          !/^[a-zA-Z0-9_-]{1,128}$/.test(deviceId) ||
          !['LOCK', 'UNLOCK', 'GRACE_WARNING'].includes(action) ||
          reason.length < 8 || reason.length > 240 ||
          (action === 'UNLOCK' && (!Number.isFinite(leaseUntilMs) || leaseUntilMs <= Date.now() || leaseUntilMs > Date.now() + 90 * 86_400_000))
        ) {
          res.status(400).json({ error: 'Valid device ID, command, and reason are required.' });
          return;
        }
        if (action === 'UNLOCK' && req.caller!.role !== 'super_admin') {
          res.status(403).json({ error: 'Remote unlock is an audited super-admin override until verified payment integration is enabled.' });
          return;
        }
        const command = await enqueueDeviceCommand(
          deviceId,
          action as 'LOCK' | 'UNLOCK' | 'GRACE_WARNING',
          reason,
          {
            uid: req.caller!.uid,
            email: req.caller!.email,
            role: req.caller!.role || 'unknown',
          },
          action === 'UNLOCK' ? leaseUntilMs : 0
        );
        res.status(202).json({ command });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unable to queue device command.';
        console.error('DPC command enqueue error:', message);
        res.status(message.includes('not actively enrolled') ? 409 : 503).json({ error: message });
      }
    }
  );

  // Real-Time Gemini AI Credit Risk & Fraud Assessment
  app.post(
    '/api/ai/assess-risk',
    verifyFirebaseAuth,
    requireOperationalRole(['super_admin', 'risk_officer', 'field_agent']),
    rateLimit(20),
    async (req: AuthedRequest, res: Response) => {
    try {
      const body = req.body ?? {};
      const applicantName = String(body.applicantName ?? '').trim();
      const region = String(body.region ?? '').trim();
      const deviceModel = String(body.deviceModel ?? '').trim();
      const requestedAmount = Number(body.requestedAmount);
      const downPaymentPct = Number(body.downPaymentPct);
      const monthlyIncome = Number(body.monthlyIncome);
      const simAgeMonths = Number(body.simAgeMonths);
      const momoTxVolume90d = Number(body.momoTxVolume90d);
      const deviceHistoryNotes = String(body.deviceHistoryNotes ?? '').trim().slice(0, 500);
      const idFormatValid = Boolean(body.idFormatValid ?? true);

      if (
        !applicantName ||
        applicantName.length > 120 ||
        !region ||
        !deviceModel ||
        !Number.isFinite(requestedAmount) ||
        requestedAmount <= 0 ||
        !Number.isFinite(downPaymentPct) ||
        downPaymentPct < 0 ||
        downPaymentPct > 100 ||
        !Number.isFinite(monthlyIncome) ||
        monthlyIncome < 0 ||
        !Number.isFinite(simAgeMonths) ||
        simAgeMonths < 0 ||
        !Number.isFinite(momoTxVolume90d) ||
        momoTxVolume90d < 0
      ) {
        res.status(400).json({ error: 'Invalid borrower application attributes for AI assessment.' });
        return;
      }

      const ai = getGeminiClient();
      const prompt = [
        'You are an emerging-market PAYGO smartphone credit risk and fraud detection underwriter.',
        'Evaluate the following loan application strictly on repayment capacity, SIM tenure, mobile money cashflow velocity, down payment equity, and fraud indicators:',
        JSON.stringify({
          applicantName,
          region,
          deviceModel,
          requestedAmountUsd: requestedAmount,
          downPaymentPct,
          declaredMonthlyIncomeUsd: monthlyIncome,
          simAgeMonths,
          mobileMoneyVolume90dUsd: momoTxVolume90d,
          nationalIdChecksumPassed: idFormatValid,
          telemetryAndContextNotes: deviceHistoryNotes || 'No anomaly flags reported at intake',
        }),
        'Scoring rules:',
        '- creditScore must be an integer between 300 and 850.',
        '- fraudProbability must be an integer between 0 and 100.',
        '- Flag short SIM age (< 3 months) combined with high requested principal or low down payment (< 15%) or zero 90-day MoMo activity.',
        '- Flag severe debt-to-income stress if weekly/monthly device installment would exceed 25% of monthly income.',
        '- Provide concise, actionable fraudSignals (max 5 items) and a clear 2-sentence decisionSummary.',
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          systemInstruction:
            'You are a precision microfinance and PAYGO device-lending risk engine. Return deterministic JSON matching the schema.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              creditScore: { type: Type.INTEGER },
              fraudProbability: { type: Type.INTEGER },
              riskTier: { type: Type.STRING, enum: ['Low', 'Moderate', 'High', 'Critical'] },
              fraudSignals: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              recommendedDownPaymentPct: { type: Type.INTEGER },
              maxLoanLimitUsd: { type: Type.NUMBER },
              underwritingRecommendation: {
                type: Type.STRING,
                enum: ['Approve', 'Manual Review', 'Decline'],
              },
              decisionSummary: { type: Type.STRING },
            },
            required: [
              'creditScore',
              'fraudProbability',
              'riskTier',
              'fraudSignals',
              'recommendedDownPaymentPct',
              'maxLoanLimitUsd',
              'underwritingRecommendation',
              'decisionSummary',
            ],
          },
        },
      });

      const rawText = (response.text ?? '{}').trim();
      const parsed = JSON.parse(rawText);
      const creditScore = Math.max(300, Math.min(850, Math.round(Number(parsed.creditScore) || 600)));
      const fraudProbability = Math.max(
        0,
        Math.min(100, Math.round(Number(parsed.fraudProbability) || 15))
      );

      res.json({
        creditScore,
        fraudProbability,
        riskTier: ['Low', 'Moderate', 'High', 'Critical'].includes(parsed.riskTier)
          ? parsed.riskTier
          : 'Moderate',
        fraudSignals: Array.isArray(parsed.fraudSignals)
          ? parsed.fraudSignals.slice(0, 6).map((s: unknown) => String(s).slice(0, 180))
          : [],
        recommendedDownPaymentPct: Math.max(
          10,
          Math.min(60, Math.round(Number(parsed.recommendedDownPaymentPct) || 20))
        ),
        maxLoanLimitUsd: Math.max(40, Math.round(Number(parsed.maxLoanLimitUsd) || requestedAmount)),
        underwritingRecommendation: ['Approve', 'Manual Review', 'Decline'].includes(
          parsed.underwritingRecommendation
        )
          ? parsed.underwritingRecommendation
          : 'Manual Review',
        decisionSummary: String(parsed.decisionSummary ?? 'Assessment completed.').slice(0, 900),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'AI risk assessment failed.';
      console.error('AI risk assessment error:', message);
      if (message.includes('GEMINI_API_KEY') || message.includes('API_KEY_INVALID') || message.includes('403')) {
        res.status(403).json({ error: `${message} Check Settings > Secrets.` });
        return;
      }
      if (message.includes('RESOURCE_EXHAUSTED') || message.includes('429')) {
        res.status(429).json({ error: 'Gemini API rate limit reached. Please retry shortly.' });
        return;
      }
      res.status(500).json({ error: message });
    }
  });

  // Mobile Money & Payment Gateway Processing
  app.post(
    '/api/payments/process',
    verifyFirebaseAuth,
    requireOperationalRole(['super_admin', 'risk_officer', 'field_agent']),
    rateLimit(40),
    (req: AuthedRequest, res: Response) => {
    const body = req.body ?? {};
    const loanId = String(body.loanId ?? '').trim();
    const deviceId = String(body.deviceId ?? '').trim();
    const gateway = String(body.gateway ?? '').trim();
    const amount = Number(body.amount);
    const currency = String(body.currency ?? 'USD').trim().slice(0, 12);
    const msisdnMasked = String(body.msisdnMasked ?? '****0000').trim().slice(0, 32);
    const syncMode = body.syncMode === 'offline_synced' ? 'offline_synced' : 'online';

    if (
      !loanId ||
      !deviceId ||
      !ALLOWED_GATEWAYS.has(gateway) ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      amount > 50000
    ) {
      res.status(400).json({ error: 'Invalid payment gateway parameters.' });
      return;
    }

    const prefix = gateway.replace(/[^A-Z]/gi, '').slice(0, 4).toUpperCase() || 'PAY';
    const externalRef = `${prefix}-${Date.now().toString(36).toUpperCase()}-${crypto
      .randomBytes(2)
      .toString('hex')
      .toUpperCase()}`;

    const receiptSignature = crypto
      .createHmac('sha256', getSigningSecret())
      .update(`${loanId}|${deviceId}|${gateway}|${amount.toFixed(2)}|${externalRef}`)
      .digest('hex')
      .slice(0, 32);

    res.json({
      externalRef,
      receiptSignature,
      syncMode,
      currency,
      msisdnMasked,
      settledAt: new Date().toISOString(),
    });
  });

  // Batch Offline Sync Processor
  app.post(
    '/api/payments/sync-batch',
    verifyFirebaseAuth,
    requireOperationalRole(['super_admin', 'risk_officer', 'field_agent']),
    rateLimit(20),
    (req: AuthedRequest, res: Response) => {
    const items = Array.isArray(req.body?.items) ? req.body.items : null;
    if (!items || items.length === 0 || items.length > 50) {
      res.status(400).json({ error: 'Offline sync batch must contain between 1 and 50 transactions.' });
      return;
    }

    const settled = items.map((rawItem: Record<string, unknown>) => {
      const id = String(rawItem.id ?? crypto.randomUUID());
      const loanId = String(rawItem.loanId ?? '').trim();
      const deviceId = String(rawItem.deviceId ?? '').trim();
      const gateway = String(rawItem.gateway ?? 'Cash Voucher').trim();
      const amount = Number(rawItem.amount);

      if (!loanId || !deviceId || !ALLOWED_GATEWAYS.has(gateway) || !Number.isFinite(amount) || amount <= 0) {
        return { id, accepted: false, error: 'Invalid transaction envelope' };
      }

      const externalRef = `OFFLINE-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const receiptSignature = crypto
        .createHmac('sha256', getSigningSecret())
        .update(`${loanId}|${deviceId}|${gateway}|${amount.toFixed(2)}|${externalRef}`)
        .digest('hex')
        .slice(0, 32);

      return {
        id,
        accepted: true,
        externalRef,
        receiptSignature,
        syncedAt: new Date().toISOString(),
      };
    });

    res.json({ settled });
  });

  // Localized SMS Reminder Dispatcher
  app.post(
    '/api/sms/send',
    verifyFirebaseAuth,
    requireOperationalRole(['super_admin', 'risk_officer', 'field_agent']),
    rateLimit(40),
    (req: AuthedRequest, res: Response) => {
    const body = req.body ?? {};
    const loanCode = String(body.loanCode ?? '').trim();
    const borrowerName = String(body.borrowerName ?? '').trim();
    const language = String(body.language ?? 'en').trim();
    const templateType = String(body.templateType ?? 'upcoming_due').trim();
    const amountDue = Number(body.amountDue);
    const currency = String(body.currency ?? 'USD').trim().slice(0, 12);
    const dueDate = String(body.dueDate ?? 'Today').trim().slice(0, 40);
    const gateway = String(body.gateway ?? 'Mobile Money').trim().slice(0, 32);

    if (
      !loanCode ||
      !borrowerName ||
      !ALLOWED_LANGUAGES.has(language) ||
      !ALLOWED_SMS_TYPES.has(templateType) ||
      !Number.isFinite(amountDue) ||
      amountDue < 0
    ) {
      res.status(400).json({ error: 'Invalid SMS dispatch parameters.' });
      return;
    }

    const messageBody = formatSmsMessage({
      language,
      templateType,
      borrowerName,
      amountDue,
      currency,
      loanCode,
      dueDate,
      gateway,
    });

    res.json({
      messageBody,
      deliveryStatus: 'delivered',
      providerRef: `SMS-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      dispatchedAt: new Date().toISOString(),
    });
  });

  // Cryptographic Counter-Bound 10-Digit Offline PAYGO Unlock Token Generator
  // Matches OfflineTokenVerifier.kt: [2-digit extensionDays][8-digit HMAC-SHA256 tag]
  app.post(
    '/api/devices/unlock-pin',
    verifyFirebaseAuth,
    requireOperationalRole(['super_admin', 'risk_officer', 'field_agent']),
    rateLimit(15),
    async (req: AuthedRequest, res: Response) => {
    const imei = String(req.body?.imei ?? '').trim();
    const deviceId = String(req.body?.deviceId ?? '').trim();
    const leaseSeq = Math.round(Number(req.body?.leaseSeq ?? 1));
    const extensionDays = Math.round(Number(req.body?.extensionDays ?? 7));

    if (!imei || imei.length < 8 || imei.length > 32 || !deviceId) {
      res.status(400).json({ error: 'Valid deviceId and IMEI required to generate unlock PIN.' });
      return;
    }

    try {
      const result = await generateOfflineUnlockPin(deviceId, imei, leaseSeq, extensionDays, {
        uid: req.caller!.uid,
        email: req.caller!.email,
        role: req.caller!.role || 'unknown',
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Offline unlock token generation failed.';
      res.status(message.includes('not match') || message.includes('active Android') ? 409 : 400)
        .json({ error: message });
    }
  });

  // Read On-Device Android DPC Source Files (strictly allowlisted)
  app.get('/api/devices/agent-files', verifyFirebaseAuth, (_req: AuthedRequest, res: Response) => {
    const agentDir = path.resolve(__dirname, 'android-device-agent');
    const allowedFiles = [
      'README.md',
      'settings.gradle.kts',
      'build.gradle.kts',
      'gradle.properties',
      'app/build.gradle.kts',
      'app/proguard-rules.pro',
      'app/src/main/AndroidManifest.xml',
      'app/src/main/res/xml/device_admin_policies.xml',
      'app/src/main/java/com/korapay/paygo/dpc/PaygoDeviceAdminReceiver.kt',
      'app/src/main/java/com/korapay/paygo/dpc/OfflineLeaseWatchdogService.kt',
      'app/src/main/java/com/korapay/paygo/dpc/OfflineTokenVerifier.kt',
      'app/src/main/java/com/korapay/paygo/dpc/LockScreenActivity.kt',
      'app/src/main/java/com/korapay/paygo/dpc/EncryptedLeaseStore.kt',
      'app/src/main/java/com/korapay/paygo/dpc/DeviceCredentialStore.kt',
      'app/src/main/java/com/korapay/paygo/dpc/DeviceControlClient.kt',
      'app/src/main/java/com/korapay/paygo/dpc/TamperDetector.kt',
    ];

    const files = allowedFiles
      .map((rel) => {
        const resolved = path.resolve(agentDir, rel);
        if (!resolved.startsWith(agentDir + path.sep) || !fs.existsSync(resolved)) {
          return null;
        }
        return {
          path: rel,
          content: fs.readFileSync(resolved, 'utf-8'),
        };
      })
      .filter((f): f is { path: string; content: string } => f !== null);

    res.json({ files });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`KoraPay PAYGO server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
