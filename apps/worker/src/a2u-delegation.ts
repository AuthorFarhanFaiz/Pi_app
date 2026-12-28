import type { PaymentDTO } from 'pi-backend/dist/types.js';
import { stroopsToPi } from '../../../packages/payment-core/src/decimal-money.ts';
import { CloudflarePiA2u } from './pi-a2u-cloudflare.ts';
import {
  resolveEffectivePiMode,
  type PiNetworkMode,
  type WorkerRuntimeConfig,
} from './config.ts';
import {
  generateId,
  hmacSha256HexAsync,
  redactSensitiveText,
} from './crypto.ts';

export type WorkerTestnetA2uPurpose =
  | 'ELIGIBILITY_FIVE_WALLETS'
  | 'TESTNET_SELLER_PAYOUT'
  | 'TESTNET_TEST_PAYOUT';

export type WorkerTestnetA2uStatus =
  | 'PENDING_CREATE'
  | 'PAYMENT_CREATED'
  | 'TX_SUBMITTED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export const WORKER_TESTNET_A2U_TARGET_WALLETS = 5;
export const WORKER_TESTNET_A2U_MAX_ELIGIBILITY_STROOPS = 100_000_000;

export interface WorkerTestnetA2uPayoutRow {
  id: string;
  network_environment: 'TESTNET';
  purpose: WorkerTestnetA2uPurpose;
  recipient_user_id: string;
  recipient_pi_uid: string;
  recipient_pi_username: string | null;
  recipient_wallet_address: string | null;
  amount_stroops: number;
  memo: string;
  metadata_json: string;
  idempotency_key: string;
  pi_a2u_payment_id: string | null;
  txid: string | null;
  from_address: string | null;
  to_address: string | null;
  status: WorkerTestnetA2uStatus;
  seller_payout_id: string | null;
  initiated_by_user_id: string;
  error_code: string | null;
  error_message: string | null;
  retry_count: number;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkerTestnetA2uStatusSummary {
  piNetworkMode: PiNetworkMode;
  mainnetBlocked: boolean;
  testnetA2uEligibilityEnabled: boolean;
  custodialA2uPayoutsEnabled: boolean;
  piApiKeyConfigured: boolean;
  testnetWalletSeedConfigured: boolean;
  testnetA2uExecutorConfigured: boolean;
  nodeSdkRuntimeAvailable: boolean;
  readyForExecution: boolean;
  eligibilityProgress: {
    completedUniquePiUids: number;
    completedUniqueWallets: number;
    targetUniqueWallets: number;
    eligibleForMainnetWalletApplication: boolean;
    totalCompletedPayouts: number;
    totalCompletedStroops: number;
    totalCompletedPi: string;
  };
  payouts: Array<WorkerTestnetA2uPayoutRow & { amountPi: string }>;
  verifiedTestnetUsers: Array<{
    id: string;
    fullName: string;
    piUid: string;
    piUsername: string | null;
    piWalletAddress: string | null;
    piLinkedAt: string | null;
    role: string;
    alreadyPaidForEligibility: boolean;
    inFlightPayoutId: string | null;
    eligibleInCurrentMode: boolean;
  }>;
}

export class WorkerA2uError extends Error {
  public readonly code: string;
  public readonly httpStatus: number;
  public readonly payoutId?: string;
  public readonly piPaymentId?: string | null;
  public readonly txid?: string | null;

  constructor(
    code: string,
    httpStatus: number,
    message: string,
    extra?: {
      payoutId?: string;
      piPaymentId?: string | null;
      txid?: string | null;
    }
  ) {
    super(redactSensitiveText(message));
    this.name = 'WorkerA2uError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.payoutId = extra?.payoutId;
    this.piPaymentId = extra?.piPaymentId;
    this.txid = extra?.txid;
  }
}

export function sanitizeWorkerA2uError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown Worker A2U error');
  return redactSensitiveText(raw).slice(0, 400);
}

async function readSettingFlag(
  db: D1Database,
  key: string,
  envFallback: boolean
): Promise<boolean> {
  try {
    const row = await db
      .prepare('SELECT value FROM system_settings WHERE key = ?')
      .bind(key)
      .first<{ value: string }>();
    if (row && typeof row.value === 'string') {
      return row.value === 'true';
    }
  } catch {
    // ignore before migrations
  }
  return envFallback;
}

function assertWorkerTestnetA2uIdentity(
  dto: PaymentDTO,
  opts: {
    expectedPaymentId: string;
    expectedRecipientPiUid: string;
    expectedAmountStroops: number;
  }
): void {
  if (!dto || dto.identifier !== opts.expectedPaymentId) {
    throw new WorkerA2uError('PI_A2U_PAYMENT_MISMATCH', 502, 'Pi Platform returned a mismatched A2U payment identifier.');
  }
  if (dto.network !== 'Pi Testnet') {
    throw new WorkerA2uError('MAINNET_A2U_FORBIDDEN', 403, 'Refusing non-Testnet A2U payment.');
  }
  if (dto.direction !== 'app_to_user') {
    throw new WorkerA2uError('INVALID_A2U_DIRECTION', 502, 'Expected an App-to-User payment.');
  }
  if (dto.user_uid !== opts.expectedRecipientPiUid) {
    throw new WorkerA2uError('RECIPIENT_UID_MISMATCH', 409, 'Pi Platform A2U payment user_uid does not match the verified recipient account.');
  }
  if (typeof dto.amount !== 'number' || Math.round(dto.amount * 10_000_000) !== opts.expectedAmountStroops) {
    throw new WorkerA2uError('PI_A2U_AMOUNT_MISMATCH', 502, 'Pi Platform A2U payment amount does not match the server ledger amount.');
  }
}

function assertWorkerTestnetA2uDto(
  dto: PaymentDTO,
  opts: {
    expectedPaymentId: string;
    expectedRecipientPiUid: string;
    expectedAmountStroops: number;
    requireCompleted?: boolean;
    expectedTxid?: string;
  }
): void {
  assertWorkerTestnetA2uIdentity(dto, opts);
  if (dto.status?.cancelled || dto.status?.user_cancelled) {
    throw new WorkerA2uError(
      'PI_A2U_PAYMENT_CANCELLED',
      409,
      'Pi Platform A2U payment was cancelled.',
      { piPaymentId: dto.identifier }
    );
  }
  if (opts.requireCompleted) {
    if (!dto.status?.developer_completed || !dto.status?.transaction_verified) {
      throw new WorkerA2uError(
        'PI_A2U_INCOMPLETE_STATUS',
        502,
        'Pi Platform did not confirm developer_completed and transaction_verified for this A2U payout.',
        { piPaymentId: dto.identifier, txid: opts.expectedTxid ?? dto.transaction?.txid ?? null }
      );
    }
    if (opts.expectedTxid && dto.transaction?.txid !== opts.expectedTxid) {
      throw new WorkerA2uError(
        'PI_A2U_TXID_MISMATCH',
        502,
        'Pi Platform completion receipt txid does not match submitted blockchain txid.',
        { piPaymentId: dto.identifier, txid: opts.expectedTxid }
      );
    }
  }
}

function assertWorkerExecutorConfigured(
  cfg: WorkerRuntimeConfig,
  effectiveMode: PiNetworkMode
): { serviceUrl: string; serviceSecret: string } {
  if (effectiveMode === 'mainnet') {
    throw new WorkerA2uError(
      'MAINNET_A2U_FORBIDDEN',
      403,
      'Automated App-to-User payouts and Testnet eligibility tools are strictly forbidden on Mainnet.'
    );
  }
  if (effectiveMode === 'testnet_live' && cfg.piApiKey && cfg.piA2uWalletPrivateSeed) {
    return { serviceUrl: '', serviceSecret: '' };
  }
  if (!cfg.piA2uNodeServiceUrl || !cfg.piA2uNodeServiceSecret) {
    throw new WorkerA2uError(
      'NODE_A2U_EXECUTOR_REQUIRED',
      501,
      'Cloudflare Workers isolates delegate Pi Testnet A2U Stellar signing to an isolated Node.js backend running pi-backend. Configure PI_A2U_NODE_SERVICE_URL and PI_A2U_NODE_SERVICE_SECRET to execute A2U payouts from this Worker.'
    );
  }
  return {
    serviceUrl: cfg.piA2uNodeServiceUrl.replace(/\/+$/, ''),
    serviceSecret: cfg.piA2uNodeServiceSecret,
  };
}

const NATIVE_A2U_LOCK_KEY = 'pi_testnet_a2u_submission_lock';

async function acquireNativeA2uLease(db: D1Database, payoutId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const token = crypto.randomUUID();
  const leaseValue = String(now + 600) + ':' + payoutId + ':' + token;
  await db.prepare("INSERT OR IGNORE INTO system_settings (key, value) VALUES (?, '0')").bind(NATIVE_A2U_LOCK_KEY).run();
  const result = await db.prepare(
    "UPDATE system_settings SET value = ? WHERE key = ? AND (value = '0' OR CAST(substr(value, 1, instr(value, ':') - 1) AS INTEGER) < ?)"
  ).bind(leaseValue, NATIVE_A2U_LOCK_KEY, now).run();
  if (Number(result.meta?.changes || 0) !== 1) {
    throw new WorkerA2uError('A2U_SEQUENCE_BUSY', 409, 'Another Testnet A2U payment is still in progress; recover or cancel it before starting another.');
  }
  return token;
}

async function assertNativeA2uLease(db: D1Database, payoutId: string, token: string): Promise<void> {
  const row = await db.prepare('SELECT value FROM system_settings WHERE key = ?').bind(NATIVE_A2U_LOCK_KEY).first<{ value: string }>();
  const [expiry, owner, activeToken] = String(row?.value || '').split(':');
  if (owner !== payoutId || activeToken !== token || Number(expiry) <= Math.floor(Date.now() / 1000)) {
    throw new WorkerA2uError('A2U_SEQUENCE_LEASE_LOST', 409, 'Testnet A2U operation lease expired or was replaced; recover the payout before continuing.');
  }
}

async function releaseNativeA2uLease(db: D1Database, payoutId: string, token: string): Promise<void> {
  await db.prepare("UPDATE system_settings SET value = '0' WHERE key = ? AND substr(value, instr(value, ':') + 1) = ?")
    .bind(NATIVE_A2U_LOCK_KEY, payoutId + ':' + token).run();
}

async function findNativeA2uPayoutId(db: D1Database, paymentId: string): Promise<string> {
  const row = await db.prepare(
    'SELECT id FROM testnet_a2u_payouts WHERE pi_a2u_payment_id = ?'
  ).bind(paymentId).first<{ id: string }>();
  if (!row?.id) {
    throw new WorkerA2uError('A2U_LOCAL_PAYOUT_NOT_FOUND', 404, 'No local Testnet payout is linked to this Pi payment.');
  }
  return row.id;
}

async function callNodeA2uExecutor<T>(
  cfg: WorkerRuntimeConfig,
  effectiveMode: PiNetworkMode,
  endpointPath: '/create' | '/submit' | '/complete' | '/cancel' | '/payment' | '/incomplete',
  payload: Record<string, unknown>,
  a2uFetch: typeof fetch = globalThis.fetch,
  db?: D1Database
): Promise<T> {
  if (effectiveMode === 'testnet_live' && cfg.piA2uWalletPrivateSeed && cfg.piApiKey) {
    const executor = new CloudflarePiA2u({
      apiKey: cfg.piApiKey,
      walletPrivateSeed: cfg.piA2uWalletPrivateSeed,
      piApiBaseUrl: cfg.piApiBaseUrl,
    }, a2uFetch);
    const paymentId = typeof payload.piPaymentId === 'string' ? payload.piPaymentId : '';
    switch (endpointPath) {
      case '/create': {
        if (!db) throw new WorkerA2uError('A2U_SEQUENCE_LOCK_UNAVAILABLE', 503, 'D1 is required to serialize Testnet A2U payments.');
        const metadata = payload.metadata as Record<string, unknown> | undefined;
        const payoutId = typeof metadata?.localPayoutId === 'string' ? metadata.localPayoutId : '';
        if (!payoutId) throw new WorkerA2uError('A2U_LOCAL_PAYOUT_ID_REQUIRED', 400, 'A local payout identifier is required.');
        const leaseToken = await acquireNativeA2uLease(db, payoutId);
        try {
          const incomplete = await executor.getIncompleteServerPayments();
          if (incomplete.some((payment) => payment.network === 'Pi Testnet' && payment.direction === 'app_to_user')) {
            throw new WorkerA2uError('PI_A2U_INCOMPLETE_PAYMENT_EXISTS', 409, 'Pi Platform already has an incomplete A2U payment; recover or cancel it before creating another.');
          }
          const payment = await executor.createPayment(payload as {
            amount: number; memo: string; metadata: Record<string, unknown>; uid: string;
          });
          return { piPaymentId: payment.identifier, dto: payment, leaseToken } as T;
        } catch (error) {
          await releaseNativeA2uLease(db, payoutId, leaseToken).catch(() => undefined);
          throw error;
        }
      }
      case '/submit': {
        if (!db) throw new WorkerA2uError('A2U_SEQUENCE_LOCK_UNAVAILABLE', 503, 'D1 is required to serialize Testnet A2U submissions.');
        const payout = await db.prepare(
          'SELECT id, recipient_pi_uid, amount_stroops, recipient_wallet_address FROM testnet_a2u_payouts WHERE pi_a2u_payment_id = ?'
        ).bind(paymentId).first<{
          id: string; recipient_pi_uid: string; amount_stroops: number; recipient_wallet_address: string | null;
        }>();
        if (!payout?.id) {
          throw new WorkerA2uError('A2U_LOCAL_PAYOUT_NOT_FOUND', 404, 'No local Testnet payout is linked to this Pi payment.');
        }
        const leaseToken = typeof payload.leaseToken === 'string' ? payload.leaseToken : '';
        if (!leaseToken) throw new WorkerA2uError('A2U_SEQUENCE_LEASE_REQUIRED', 409, 'A2U submit requires the active operation lease.');
        await assertNativeA2uLease(db, payout.id, leaseToken);
        return {
          txid: await executor.submitPayment(paymentId, {
            uid: payout.recipient_pi_uid,
            amount: Number(stroopsToPi(payout.amount_stroops)),
            walletAddress: payout.recipient_wallet_address,
          }),
        } as T;
      }
      case '/complete': {
        if (!db) throw new WorkerA2uError('A2U_SEQUENCE_LOCK_UNAVAILABLE', 503, 'D1 is required to serialize Testnet A2U completion.');
        const payoutId = await findNativeA2uPayoutId(db, paymentId);
        const leaseToken = typeof payload.leaseToken === 'string' ? payload.leaseToken : '';
        if (!leaseToken) throw new WorkerA2uError('A2U_SEQUENCE_LEASE_REQUIRED', 409, 'A2U completion requires the active operation lease.');
        await assertNativeA2uLease(db, payoutId, leaseToken);
        const dto = await executor.completePayment(paymentId, String(payload.txid || ''));
        await releaseNativeA2uLease(db, payoutId, leaseToken);
        return { dto } as T;
      }
      case '/payment':
        return { dto: await executor.getPayment(paymentId) } as T;
      case '/cancel': {
        if (!db) throw new WorkerA2uError('A2U_SEQUENCE_LOCK_UNAVAILABLE', 503, 'D1 is required to serialize Testnet A2U cancellation.');
        const payoutId = await findNativeA2uPayoutId(db, paymentId);
        const leaseToken = typeof payload.leaseToken === 'string' ? payload.leaseToken : '';
        if (!leaseToken) throw new WorkerA2uError('A2U_SEQUENCE_LEASE_REQUIRED', 409, 'A2U cancellation requires the active operation lease.');
        await assertNativeA2uLease(db, payoutId, leaseToken);
        const dto = await executor.cancelPayment(paymentId);
        await releaseNativeA2uLease(db, payoutId, leaseToken);
        return { dto } as T;
      }
      case '/incomplete':
        return { incompletePayments: await executor.getIncompleteServerPayments() } as T;
    }
  }

  const { serviceUrl, serviceSecret } = assertWorkerExecutorConfigured(cfg, effectiveMode);
  const rawBody = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const signature = await hmacSha256HexAsync(serviceSecret, `${ts}.${rawBody}`);

  const res = await a2uFetch(`${serviceUrl}/api/v1/internal/a2u${endpointPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-A2U-Timestamp': String(ts),
      'X-A2U-Signature': signature,
    },
    body: rawBody,
    signal: AbortSignal.timeout(20_000),
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new WorkerA2uError(
      typeof data.error === 'string' ? data.error : 'NODE_A2U_EXECUTOR_ERROR',
      res.status >= 400 && res.status < 600 ? res.status : 502,
      typeof data.message === 'string'
        ? data.message
        : `Node A2U executor failed with HTTP ${res.status}.`,
      {
        piPaymentId: typeof data.piPaymentId === 'string' ? data.piPaymentId : null,
        txid: typeof data.txid === 'string' ? data.txid : null,
      }
    );
  }

  return data as T;
}

export async function getWorkerTestnetA2uStatus(
  db: D1Database,
  cfg: WorkerRuntimeConfig
): Promise<WorkerTestnetA2uStatusSummary> {
  const { effectiveMode } = await resolveEffectivePiMode(cfg, db);
  const mainnetBlocked = effectiveMode === 'mainnet';

  const [testnetA2uEligibilityEnabled, custodialA2uPayoutsEnabled, payoutsRes, usersRes] =
    await Promise.all([
      mainnetBlocked
        ? Promise.resolve(false)
        : readSettingFlag(db, 'testnet_a2u_eligibility_enabled', cfg.enableTestnetA2uEligibility),
      mainnetBlocked
        ? Promise.resolve(false)
        : readSettingFlag(db, 'custodial_a2u_payouts_enabled', cfg.enableCustodialA2uPayouts),
      db
        .prepare('SELECT * FROM testnet_a2u_payouts ORDER BY created_at DESC LIMIT 100')
        .all<WorkerTestnetA2uPayoutRow>(),
      db
        .prepare(
          `SELECT id, full_name, role, pi_uid, pi_username, pi_wallet_address, pi_linked_at
           FROM users
           WHERE status = 'ACTIVE' AND pi_uid IS NOT NULL AND TRIM(pi_uid) != ''
           ORDER BY pi_linked_at DESC, created_at DESC
           LIMIT 100`
        )
        .all<{
          id: string;
          full_name: string;
          role: string;
          pi_uid: string;
          pi_username: string | null;
          pi_wallet_address: string | null;
          pi_linked_at: string | null;
        }>(),
    ]);

  const payouts = payoutsRes.results || [];
  const completedRows = payouts.filter((p) => p.status === 'COMPLETED' && Boolean(p.txid));
  const eligibilityCompletedUids = new Set<string>();
  const eligibilityCompletedWallets = new Set<string>();
  const activeByUid = new Map<string, string>();
  const paidEligibilityUidSet = new Set<string>();
  const paidEligibilityUserSet = new Set<string>();

  let totalCompletedStroops = 0;
  for (const row of payouts) {
    if (
      row.status === 'PENDING_CREATE' ||
      row.status === 'PAYMENT_CREATED' ||
      row.status === 'TX_SUBMITTED'
    ) {
      activeByUid.set(row.recipient_pi_uid, row.id);
    }
    if (row.status === 'COMPLETED' && row.txid) {
      totalCompletedStroops += Number(row.amount_stroops || 0);
      eligibilityCompletedUids.add(row.recipient_pi_uid);
      const wallet = (row.to_address || row.recipient_wallet_address || '').trim();
      if (wallet) eligibilityCompletedWallets.add(wallet);
    }
    if (
      row.purpose === 'ELIGIBILITY_FIVE_WALLETS' &&
      (row.status === 'COMPLETED' ||
        row.status === 'PENDING_CREATE' ||
        row.status === 'PAYMENT_CREATED' ||
        row.status === 'TX_SUBMITTED')
    ) {
      paidEligibilityUidSet.add(row.recipient_pi_uid);
      paidEligibilityUserSet.add(row.recipient_user_id);
    }
  }

  const piApiKeyConfigured = Boolean(cfg.piApiKey);
  const testnetWalletSeedConfigured =
    !mainnetBlocked && effectiveMode === 'testnet_live' && Boolean(cfg.piA2uWalletPrivateSeed);
  const testnetA2uExecutorConfigured =
    !mainnetBlocked &&
    Boolean(
      (effectiveMode === 'testnet_live' && cfg.piApiKey && cfg.piA2uWalletPrivateSeed) ||
        (cfg.piA2uNodeServiceUrl && cfg.piA2uNodeServiceSecret)
    );
  const uniqueWalletCount = Math.max(
    eligibilityCompletedUids.size,
    eligibilityCompletedWallets.size
  );

  return {
    piNetworkMode: effectiveMode,
    mainnetBlocked,
    testnetA2uEligibilityEnabled,
    custodialA2uPayoutsEnabled,
    piApiKeyConfigured,
    testnetWalletSeedConfigured,
    testnetA2uExecutorConfigured,
    nodeSdkRuntimeAvailable: false,
    readyForExecution:
      !mainnetBlocked &&
      testnetA2uEligibilityEnabled &&
      piApiKeyConfigured &&
      testnetA2uExecutorConfigured,
    eligibilityProgress: {
      completedUniquePiUids: eligibilityCompletedUids.size,
      completedUniqueWallets: eligibilityCompletedWallets.size,
      targetUniqueWallets: WORKER_TESTNET_A2U_TARGET_WALLETS,
      eligibleForMainnetWalletApplication:
        eligibilityCompletedUids.size >= WORKER_TESTNET_A2U_TARGET_WALLETS &&
        uniqueWalletCount >= WORKER_TESTNET_A2U_TARGET_WALLETS,
      totalCompletedPayouts: completedRows.length,
      totalCompletedStroops,
      totalCompletedPi: stroopsToPi(totalCompletedStroops),
    },
    payouts: payouts.map((p) => ({
      ...p,
      amountPi: stroopsToPi(p.amount_stroops),
    })),
    verifiedTestnetUsers: (usersRes.results || []).map((u) => ({
      id: u.id,
      fullName: u.full_name,
      piUid: u.pi_uid,
      piUsername: u.pi_username,
      piWalletAddress: u.pi_wallet_address,
      piLinkedAt: u.pi_linked_at,
      role: u.role,
      alreadyPaidForEligibility:
        paidEligibilityUidSet.has(u.pi_uid) || paidEligibilityUserSet.has(u.id),
      inFlightPayoutId: activeByUid.get(u.pi_uid) || null,
      eligibleInCurrentMode:
        !mainnetBlocked &&
        Boolean(u.pi_uid.trim()) &&
        Boolean((u.pi_username || '').trim()) &&
        (effectiveMode === 'testnet_sandbox' || !u.pi_uid.startsWith('sandbox_uid_')),
    })),
  };
}

async function assertWorkerFeatureEnabled(
  db: D1Database,
  cfg: WorkerRuntimeConfig,
  purpose: WorkerTestnetA2uPurpose
): Promise<PiNetworkMode> {
  const { effectiveMode } = await resolveEffectivePiMode(cfg, db);
  if (effectiveMode === 'mainnet') {
    throw new WorkerA2uError(
      'MAINNET_A2U_FORBIDDEN',
      403,
      'Automated App-to-User payouts and Testnet eligibility tools are strictly disabled on Mainnet.'
    );
  }

  if (purpose === 'TESTNET_SELLER_PAYOUT') {
    const custodialEnabled = await readSettingFlag(
      db,
      'custodial_a2u_payouts_enabled',
      cfg.enableCustodialA2uPayouts
    );
    if (!custodialEnabled) {
      throw new WorkerA2uError(
        'CUSTODIAL_A2U_PAYOUTS_DISABLED',
        403,
        'Automated custodial A2U seller payouts are currently disabled.'
      );
    }
    return effectiveMode;
  }

  const eligibilityEnabled = await readSettingFlag(
    db,
    'testnet_a2u_eligibility_enabled',
    cfg.enableTestnetA2uEligibility
  );
  if (!eligibilityEnabled) {
    throw new WorkerA2uError(
      'TESTNET_A2U_DISABLED',
      403,
      'Testnet A2U eligibility payouts are locked off. Enable testnet_a2u_eligibility_enabled via Super Admin governance first.'
    );
  }
  return effectiveMode;
}

async function submitAndCompleteWorkerPayout(
  db: D1Database,
  cfg: WorkerRuntimeConfig,
  effectiveMode: PiNetworkMode,
  payoutId: string,
  opts: {
    piPaymentId: string;
    existingTxid: string | null;
    recipientPiUid: string;
    amountStroops: number;
    leaseToken: string;
  },
  a2uFetch: typeof fetch
): Promise<WorkerTestnetA2uPayoutRow & { amountPi: string }> {
  let txid = opts.existingTxid;
  if (!txid) {
    try {
      const submitRes = await callNodeA2uExecutor<{ txid: string }>(
        cfg,
        effectiveMode,
        '/submit',
        { piPaymentId: opts.piPaymentId, leaseToken: opts.leaseToken },
        a2uFetch,
        db
      );
      txid = submitRes.txid;
      if (!txid || typeof txid !== 'string' || txid.length < 16) {
        throw new Error('Blockchain submitPayment returned an invalid txid.');
      }
    } catch (err) {
      if (opts.leaseToken) await releaseNativeA2uLease(db, payoutId, opts.leaseToken).catch(() => undefined);
      const sanitized = sanitizeWorkerA2uError(err);
      const code = err instanceof WorkerA2uError ? err.code : 'PI_A2U_SUBMIT_FAILED';
      const status = err instanceof WorkerA2uError ? err.httpStatus : 502;
      await db
        .prepare(
          `UPDATE testnet_a2u_payouts
           SET status = 'FAILED', error_code = ?, error_message = ?, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(code, sanitized, payoutId)
        .run();
      throw new WorkerA2uError(code, status, `Pi A2U blockchain submit failed: ${sanitized}`, {
        payoutId,
        piPaymentId: opts.piPaymentId,
      });
    }
  }

  await db
    .prepare(
      `UPDATE testnet_a2u_payouts
       SET txid = ?, status = 'TX_SUBMITTED', updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(txid, payoutId)
    .run();

  let completedDto: PaymentDTO;
  try {
    const compRes = await callNodeA2uExecutor<{ dto: PaymentDTO }>(
      cfg,
      effectiveMode,
      '/complete',
      { piPaymentId: opts.piPaymentId, txid, leaseToken: opts.leaseToken },
      a2uFetch,
      db
    );
    completedDto = compRes.dto;
    assertWorkerTestnetA2uDto(completedDto, {
      expectedPaymentId: opts.piPaymentId,
      expectedRecipientPiUid: opts.recipientPiUid,
      expectedAmountStroops: opts.amountStroops,
      requireCompleted: true,
      expectedTxid: txid,
    });
  } catch (err) {
    if (opts.leaseToken) await releaseNativeA2uLease(db, payoutId, opts.leaseToken).catch(() => undefined);
    const sanitized = sanitizeWorkerA2uError(err);
    const code = err instanceof WorkerA2uError ? err.code : 'PI_A2U_COMPLETE_FAILED';
    const status = err instanceof WorkerA2uError ? err.httpStatus : 502;
    await db
      .prepare(
        `UPDATE testnet_a2u_payouts
         SET status = 'TX_SUBMITTED', error_code = ?, error_message = ?, updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(code, sanitized, payoutId)
      .run();
    throw new WorkerA2uError(
      code,
      status,
      `Pi A2U completion failed (TX preserved for recovery): ${sanitized}`,
      { payoutId, piPaymentId: opts.piPaymentId, txid }
    );
  }

  await db
    .prepare(
      `UPDATE testnet_a2u_payouts
       SET status = 'COMPLETED',
           from_address = COALESCE(?, from_address),
           to_address = COALESCE(?, to_address),
           recipient_wallet_address = COALESCE(recipient_wallet_address, ?),
           error_code = NULL,
           error_message = NULL,
           completed_at = COALESCE(completed_at, datetime('now')),
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(
      completedDto.from_address || null,
      completedDto.to_address || null,
      completedDto.to_address || null,
      payoutId
    )
    .run();

  const updated = await db
    .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
    .bind(payoutId)
    .first<WorkerTestnetA2uPayoutRow>();

  return {
    ...updated!,
    amountPi: stroopsToPi(updated!.amount_stroops),
  };
}

export async function executeWorkerTestnetA2uPayout(
  db: D1Database,
  cfg: WorkerRuntimeConfig,
  input: {
    recipientUserId: string;
    expectedPiUid?: string;
    amountStroops: number;
    memo: string;
    purpose?: WorkerTestnetA2uPurpose;
    metadata?: Record<string, unknown>;
    idempotencyKey?: string;
    sellerPayoutId?: string;
    initiatedByUserId: string;
  },
  a2uFetch: typeof fetch = globalThis.fetch
): Promise<{
  idempotent: boolean;
  payout: WorkerTestnetA2uPayoutRow & { amountPi: string };
}> {
  const purpose: WorkerTestnetA2uPurpose = input.purpose ?? 'ELIGIBILITY_FIVE_WALLETS';
  const effectiveMode = await assertWorkerFeatureEnabled(db, cfg, purpose);

  if (!Number.isSafeInteger(input.amountStroops) || input.amountStroops <= 0) {
    throw new WorkerA2uError('VALIDATION_ERROR', 400, 'amountStroops must be a positive integer.');
  }

  const singleTxCap =
    purpose === 'TESTNET_SELLER_PAYOUT'
      ? Math.max(10_000_000, cfg.singleTxMaxStroops || 50_000_000_000)
      : WORKER_TESTNET_A2U_MAX_ELIGIBILITY_STROOPS;
  if (input.amountStroops > singleTxCap) {
    throw new WorkerA2uError(
      'A2U_AMOUNT_EXCEEDS_CAP',
      400,
      `Single Testnet A2U payout exceeds the safety limit of ${stroopsToPi(singleTxCap)} Pi.`
    );
  }

  const memo = input.memo.trim();
  if (memo.length < 3 || memo.length > 120) {
    throw new WorkerA2uError('VALIDATION_ERROR', 400, 'memo must be between 3 and 120 characters.');
  }

  const idempotencyKey =
    input.idempotencyKey?.trim() || generateId(`a2u_${purpose}_${input.recipientUserId}`);

  const existingByIdem = await db
    .prepare('SELECT * FROM testnet_a2u_payouts WHERE idempotency_key = ?')
    .bind(idempotencyKey)
    .first<WorkerTestnetA2uPayoutRow>();

  if (existingByIdem) {
    if (existingByIdem.status === 'COMPLETED' && existingByIdem.txid) {
      return {
        idempotent: true,
        payout: { ...existingByIdem, amountPi: stroopsToPi(existingByIdem.amount_stroops) },
      };
    }
    if (
      existingByIdem.status === 'PENDING_CREATE' ||
      existingByIdem.status === 'PAYMENT_CREATED' ||
      existingByIdem.status === 'TX_SUBMITTED'
    ) {
      throw new WorkerA2uError(
        'DUPLICATE_PAYOUT_IN_FLIGHT',
        409,
        'An A2U payout with this idempotency key is already in progress. Recover or cancel it instead of resubmitting.',
        {
          payoutId: existingByIdem.id,
          piPaymentId: existingByIdem.pi_a2u_payment_id,
          txid: existingByIdem.txid,
        }
      );
    }
    throw new WorkerA2uError(
      'IDEMPOTENCY_KEY_ALREADY_USED',
      409,
      `Idempotency key was already consumed by a ${existingByIdem.status} payout (${existingByIdem.id}).`,
      {
        payoutId: existingByIdem.id,
        piPaymentId: existingByIdem.pi_a2u_payment_id,
        txid: existingByIdem.txid,
      }
    );
  }

  const recipient = await db
    .prepare(
      'SELECT id, status, full_name, pi_uid, pi_username, pi_wallet_address FROM users WHERE id = ?'
    )
    .bind(input.recipientUserId)
    .first<{
      id: string;
      status: string;
      full_name: string;
      pi_uid: string | null;
      pi_username: string | null;
      pi_wallet_address: string | null;
    }>();

  if (!recipient) {
    throw new WorkerA2uError('RECIPIENT_USER_NOT_FOUND', 404, 'Recipient user account does not exist.');
  }
  if (recipient.status !== 'ACTIVE') {
    throw new WorkerA2uError(
      'RECIPIENT_ACCOUNT_INACTIVE',
      400,
      `Recipient account status is "${recipient.status}" and cannot receive payouts.`
    );
  }

  const recipientPiUid = String(recipient.pi_uid || '').trim();
  const recipientPiUsername = String(recipient.pi_username || '').trim();
  if (!recipientPiUid || recipientPiUid.length < 4 || !recipientPiUsername) {
    throw new WorkerA2uError(
      'RECIPIENT_PI_AUTH_REQUIRED',
      400,
      'Recipient user must authenticate with Pi Network (/v2/me) so their verified Pi UID and username are bound before A2U payout.'
    );
  }
  if (input.expectedPiUid && input.expectedPiUid.trim() !== recipientPiUid) {
    throw new WorkerA2uError(
      'RECIPIENT_UID_MISMATCH',
      409,
      'Provided expectedPiUid does not match the recipient user’s verified Pi UID.'
    );
  }
  if (
    effectiveMode !== 'testnet_sandbox' &&
    (recipientPiUid.startsWith('sandbox_uid_') || /^(dummy|fake|test_uid_)/i.test(recipientPiUid))
  ) {
    throw new WorkerA2uError(
      'INVALID_TESTNET_RECIPIENT',
      400,
      'Sandbox or synthetic Pi UIDs cannot receive real Testnet A2U payouts in testnet_live mode.'
    );
  }

  assertWorkerExecutorConfigured(cfg, effectiveMode);

  const inFlightForUid = await db
    .prepare(
      `SELECT id, pi_a2u_payment_id, txid
       FROM testnet_a2u_payouts
       WHERE recipient_pi_uid = ? AND status IN ('PENDING_CREATE', 'PAYMENT_CREATED', 'TX_SUBMITTED')`
    )
    .bind(recipientPiUid)
    .first<{ id: string; pi_a2u_payment_id: string | null; txid: string | null }>();

  if (inFlightForUid) {
    throw new WorkerA2uError(
      'ACTIVE_PAYOUT_EXISTS_FOR_RECIPIENT',
      409,
      'An in-flight A2U payout already exists for this Pi UID. Recover or cancel it before starting another.',
      {
        payoutId: inFlightForUid.id,
        piPaymentId: inFlightForUid.pi_a2u_payment_id,
        txid: inFlightForUid.txid,
      }
    );
  }

  if (purpose === 'ELIGIBILITY_FIVE_WALLETS') {
    const priorEligibility = await db
      .prepare(
        `SELECT id, status, pi_a2u_payment_id, txid
         FROM testnet_a2u_payouts
         WHERE purpose = 'ELIGIBILITY_FIVE_WALLETS'
           AND (recipient_pi_uid = ? OR recipient_user_id = ?)
           AND status IN ('PENDING_CREATE', 'PAYMENT_CREATED', 'TX_SUBMITTED', 'COMPLETED')`
      )
      .bind(recipientPiUid, recipient.id)
      .first<{ id: string; status: string; pi_a2u_payment_id: string | null; txid: string | null }>();

    if (priorEligibility) {
      throw new WorkerA2uError(
        'DUPLICATE_ELIGIBILITY_RECIPIENT',
        409,
        'This Testnet Pi user already has an eligibility payout. Choose a different verified Testnet user.',
        {
          payoutId: priorEligibility.id,
          piPaymentId: priorEligibility.pi_a2u_payment_id,
          txid: priorEligibility.txid,
        }
      );
    }
  }

  const payoutId = generateId('a2u');
  const metadataObj = {
    ...(input.metadata ?? {}),
    platform: 'TRADE_CONNECT_PI',
    network: 'TESTNET',
    purpose,
    localPayoutId: payoutId,
    recipientUserId: recipient.id,
  };

  try {
    await db
      .prepare(
        `INSERT INTO testnet_a2u_payouts (
           id, network_environment, purpose, recipient_user_id, recipient_pi_uid, recipient_pi_username,
           recipient_wallet_address, amount_stroops, memo, metadata_json, idempotency_key,
           status, seller_payout_id, initiated_by_user_id
         ) VALUES (?, 'TESTNET', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_CREATE', ?, ?)`
      )
      .bind(
        payoutId,
        purpose,
        recipient.id,
        recipientPiUid,
        recipientPiUsername,
        recipient.pi_wallet_address ?? null,
        input.amountStroops,
        memo,
        JSON.stringify(metadataObj),
        idempotencyKey,
        input.sellerPayoutId ?? null,
        input.initiatedByUserId
      )
      .run();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint/i.test(msg)) {
      throw new WorkerA2uError(
        'DUPLICATE_PAYOUT_CONFLICT',
        409,
        'Duplicate A2U payout blocked by database uniqueness constraint.'
      );
    }
    throw err;
  }

  let createRes: { piPaymentId: string; dto: PaymentDTO; leaseToken?: string };
  try {
    createRes = await callNodeA2uExecutor<{ piPaymentId: string; dto: PaymentDTO; leaseToken?: string }>(
      cfg,
      effectiveMode,
      '/create',
      {
        amount: Number(stroopsToPi(input.amountStroops)),
        memo,
        metadata: metadataObj,
        uid: recipientPiUid,
      },
      a2uFetch,
      db
    );
    if (!createRes.piPaymentId) {
      throw new Error('Node executor createPayment did not return piPaymentId.');
    }
  } catch (err) {
    const sanitized = sanitizeWorkerA2uError(err);
    const code = err instanceof WorkerA2uError ? err.code : 'PI_A2U_CREATE_FAILED';
    const status = err instanceof WorkerA2uError ? err.httpStatus : 502;
    await db
      .prepare(
        `UPDATE testnet_a2u_payouts
         SET status = 'FAILED', error_code = ?, error_message = ?, updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(code, sanitized, payoutId)
      .run();
    throw new WorkerA2uError(code, status, `Pi A2U createPayment failed: ${sanitized}`, {
      payoutId,
    });
  }

  try {
    assertWorkerTestnetA2uDto(createRes.dto, {
      expectedPaymentId: createRes.piPaymentId,
      expectedRecipientPiUid: recipientPiUid,
      expectedAmountStroops: input.amountStroops,
      requireCompleted: false,
    });
  } catch (err) {
    if (createRes.leaseToken) await releaseNativeA2uLease(db, payoutId, createRes.leaseToken).catch(() => undefined);
    const sanitized = sanitizeWorkerA2uError(err);
    const code = err instanceof WorkerA2uError ? err.code : 'PI_A2U_PREFLIGHT_FAILED';
    const status = err instanceof WorkerA2uError ? err.httpStatus : 502;
    await db
      .prepare(
        `UPDATE testnet_a2u_payouts
         SET pi_a2u_payment_id = ?, status = 'FAILED', error_code = ?, error_message = ?, updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(createRes.piPaymentId, code, sanitized, payoutId)
      .run();
    throw new WorkerA2uError(code, status, sanitized, {
      payoutId,
      piPaymentId: createRes.piPaymentId,
    });
  }

  await db
    .prepare(
      `UPDATE testnet_a2u_payouts
       SET pi_a2u_payment_id = ?,
           status = 'PAYMENT_CREATED',
           from_address = COALESCE(?, from_address),
           to_address = COALESCE(?, to_address),
           recipient_wallet_address = COALESCE(recipient_wallet_address, ?),
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(
      createRes.piPaymentId,
      createRes.dto.from_address || null,
      createRes.dto.to_address || null,
      createRes.dto.to_address || null,
      payoutId
    )
    .run();

  return {
    idempotent: false,
    payout: await submitAndCompleteWorkerPayout(
      db,
      cfg,
      effectiveMode,
      payoutId,
      {
        piPaymentId: createRes.piPaymentId,
        existingTxid: createRes.dto.transaction?.txid || null,
        recipientPiUid,
        amountStroops: input.amountStroops,
        leaseToken: createRes.leaseToken || '',
      },
      a2uFetch
    ),
  };
}

export async function recoverWorkerTestnetA2uPayout(
  db: D1Database,
  cfg: WorkerRuntimeConfig,
  payoutId: string,
  a2uFetch: typeof fetch = globalThis.fetch
): Promise<{
  recovered: boolean;
  idempotent: boolean;
  payout: WorkerTestnetA2uPayoutRow & { amountPi: string };
}> {
  const row = await db
    .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
    .bind(payoutId)
    .first<WorkerTestnetA2uPayoutRow>();
  if (!row) {
    throw new WorkerA2uError('PAYOUT_NOT_FOUND', 404, 'Testnet A2U payout record not found.');
  }
  const effectiveMode = await assertWorkerFeatureEnabled(db, cfg, row.purpose);

  if (row.status === 'COMPLETED' && row.txid) {
    return {
      recovered: false,
      idempotent: true,
      payout: { ...row, amountPi: stroopsToPi(row.amount_stroops) },
    };
  }
  if (row.status === 'CANCELLED') {
    throw new WorkerA2uError('PAYOUT_ALREADY_CANCELLED', 409, 'Cancelled A2U payouts cannot be recovered.');
  }
  if (!row.pi_a2u_payment_id) {
    await db
      .prepare(
        `UPDATE testnet_a2u_payouts
         SET status = 'FAILED', error_code = 'NO_PI_PAYMENT_CREATED',
             error_message = 'Failed before Pi payment identifier was issued; create a fresh payout instead.',
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(row.id)
      .run();
    const updated = await db
      .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
      .bind(row.id)
      .first<WorkerTestnetA2uPayoutRow>();
    return {
      recovered: false,
      idempotent: false,
      payout: { ...updated!, amountPi: stroopsToPi(updated!.amount_stroops) },
    };
  }

  // Read and validate the remote payment before taking the lifecycle lease.
  // A failed read must not strand the global sequence lock for its full TTL.
  const { dto: remoteDto } = await callNodeA2uExecutor<{ dto: PaymentDTO }>(
    cfg,
    effectiveMode,
    '/payment',
    { piPaymentId: row.pi_a2u_payment_id },
    a2uFetch,
    db
  );

  assertWorkerTestnetA2uIdentity(remoteDto, {
    expectedPaymentId: row.pi_a2u_payment_id,
    expectedRecipientPiUid: row.recipient_pi_uid,
    expectedAmountStroops: row.amount_stroops,
  });

  const leaseToken = effectiveMode === 'testnet_live' && cfg.piA2uWalletPrivateSeed && cfg.piApiKey
    ? await acquireNativeA2uLease(db, row.id)
    : '';

  if (remoteDto.status?.cancelled || remoteDto.status?.user_cancelled) {
    await db
      .prepare(
        `UPDATE testnet_a2u_payouts
         SET status = 'CANCELLED', error_code = 'PI_A2U_PAYMENT_CANCELLED',
             error_message = 'Cancelled on Pi Platform.',
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(row.id)
      .run();
    const updated = await db
      .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
      .bind(row.id)
      .first<WorkerTestnetA2uPayoutRow>();
    if (leaseToken) await releaseNativeA2uLease(db, row.id, leaseToken);
    return {
      recovered: true,
      idempotent: false,
      payout: { ...updated!, amountPi: stroopsToPi(updated!.amount_stroops) },
    };
  }

  const knownTxid = row.txid || remoteDto.transaction?.txid || null;
  if (
    knownTxid &&
    remoteDto.status?.developer_completed &&
    remoteDto.status?.transaction_verified &&
    remoteDto.transaction?.txid === knownTxid
  ) {
    assertWorkerTestnetA2uDto(remoteDto, {
      expectedPaymentId: row.pi_a2u_payment_id,
      expectedRecipientPiUid: row.recipient_pi_uid,
      expectedAmountStroops: row.amount_stroops,
      requireCompleted: true,
      expectedTxid: knownTxid,
    });
    await db
      .prepare(
        `UPDATE testnet_a2u_payouts
         SET status = 'COMPLETED', txid = ?, from_address = COALESCE(?, from_address),
             to_address = COALESCE(?, to_address),
             recipient_wallet_address = COALESCE(recipient_wallet_address, ?),
             error_code = NULL, error_message = NULL,
             completed_at = COALESCE(completed_at, datetime('now')),
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(
        knownTxid,
        remoteDto.from_address || null,
        remoteDto.to_address || null,
        remoteDto.to_address || null,
        row.id
      )
      .run();
    const updated = await db
      .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
      .bind(row.id)
      .first<WorkerTestnetA2uPayoutRow>();
    if (leaseToken) await releaseNativeA2uLease(db, row.id, leaseToken);
    return {
      recovered: true,
      idempotent: false,
      payout: { ...updated!, amountPi: stroopsToPi(updated!.amount_stroops) },
    };
  }

  await db
    .prepare(
      "UPDATE testnet_a2u_payouts SET retry_count = retry_count + 1, updated_at = datetime('now') WHERE id = ?"
    )
    .bind(row.id)
    .run();

  const finalized = await submitAndCompleteWorkerPayout(
    db,
    cfg,
    effectiveMode,
    row.id,
    {
      piPaymentId: row.pi_a2u_payment_id,
      existingTxid: knownTxid,
      recipientPiUid: row.recipient_pi_uid,
      amountStroops: row.amount_stroops,
      leaseToken,
    },
    a2uFetch
  );

  return {
    recovered: true,
    idempotent: false,
    payout: finalized,
  };
}

export async function cancelWorkerTestnetA2uPayout(
  db: D1Database,
  cfg: WorkerRuntimeConfig,
  payoutId: string,
  reason: string,
  a2uFetch: typeof fetch = globalThis.fetch
): Promise<WorkerTestnetA2uPayoutRow & { amountPi: string }> {
  const row = await db
    .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
    .bind(payoutId)
    .first<WorkerTestnetA2uPayoutRow>();
  if (!row) {
    throw new WorkerA2uError('PAYOUT_NOT_FOUND', 404, 'Testnet A2U payout record not found.');
  }
  const effectiveMode = await assertWorkerFeatureEnabled(db, cfg, row.purpose);

  if (row.status === 'COMPLETED') {
    throw new WorkerA2uError('CANNOT_CANCEL_COMPLETED_PAYOUT', 409, 'Completed A2U payouts cannot be cancelled.');
  }
  if (row.txid) {
    throw new WorkerA2uError(
      'CANNOT_CANCEL_SUBMITTED_PAYOUT',
      409,
      'This payout already has a submitted Testnet blockchain txid; recover and complete it instead of cancelling.',
      { payoutId: row.id, piPaymentId: row.pi_a2u_payment_id, txid: row.txid }
    );
  }

  if (row.pi_a2u_payment_id) {
    const { dto: remoteDto } = await callNodeA2uExecutor<{ dto: PaymentDTO }>(
      cfg,
      effectiveMode,
      '/payment',
      { piPaymentId: row.pi_a2u_payment_id },
      a2uFetch,
      db
    );
    assertWorkerTestnetA2uIdentity(remoteDto, {
      expectedPaymentId: row.pi_a2u_payment_id,
      expectedRecipientPiUid: row.recipient_pi_uid,
      expectedAmountStroops: row.amount_stroops,
    });
    if (remoteDto.status?.cancelled || remoteDto.status?.user_cancelled) {
      await db.prepare(
        "UPDATE testnet_a2u_payouts SET status = 'CANCELLED', error_code = 'CANCELLED_BY_ADMIN', error_message = ?, updated_at = datetime('now') WHERE id = ?"
      ).bind(redactSensitiveText(reason).slice(0, 400), row.id).run();
      const cancelled = await db.prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?').bind(row.id).first<WorkerTestnetA2uPayoutRow>();
      return { ...cancelled!, amountPi: stroopsToPi(cancelled!.amount_stroops) };
    }
    if (remoteDto.transaction?.txid) {
      await db
        .prepare(
          "UPDATE testnet_a2u_payouts SET txid = ?, status = 'TX_SUBMITTED', updated_at = datetime('now') WHERE id = ?"
        )
        .bind(remoteDto.transaction.txid, row.id)
        .run();
      throw new WorkerA2uError(
        'CANNOT_CANCEL_SUBMITTED_PAYOUT',
        409,
        'Pi Platform already has a blockchain txid for this payment; recover and complete it instead.',
        { payoutId: row.id, piPaymentId: row.pi_a2u_payment_id, txid: remoteDto.transaction.txid }
      );
    }
    const leaseToken = effectiveMode === 'testnet_live' && cfg.piA2uWalletPrivateSeed && cfg.piApiKey
      ? await acquireNativeA2uLease(db, row.id)
      : '';
    try {
      await callNodeA2uExecutor<{ dto: PaymentDTO }>(
        cfg,
        effectiveMode,
        '/cancel',
        { piPaymentId: row.pi_a2u_payment_id, leaseToken },
        a2uFetch,
        db
      );
    } catch (error) {
      if (leaseToken) await releaseNativeA2uLease(db, row.id, leaseToken).catch(() => undefined);
      throw error;
    }
  }

  await db
    .prepare(
      `UPDATE testnet_a2u_payouts
       SET status = 'CANCELLED', error_code = 'CANCELLED_BY_ADMIN', error_message = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(redactSensitiveText(reason).slice(0, 400), row.id)
    .run();

  const updated = await db
    .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
    .bind(row.id)
    .first<WorkerTestnetA2uPayoutRow>();
  return { ...updated!, amountPi: stroopsToPi(updated!.amount_stroops) };
}

export async function inspectWorkerIncompleteA2uPayments(
  db: D1Database,
  cfg: WorkerRuntimeConfig,
  a2uFetch: typeof fetch = globalThis.fetch
): Promise<{
  incompletePayments: Array<{
    identifier: string;
    user_uid: string;
    amount: number;
    network: string;
    direction: string;
    txid: string | null;
    localPayoutId: string | null;
    localStatus: string | null;
  }>;
}> {
  const { effectiveMode } = await resolveEffectivePiMode(cfg, db);
  if (effectiveMode === 'mainnet') {
    throw new WorkerA2uError('MAINNET_A2U_FORBIDDEN', 403, 'Mainnet A2U inspection is strictly blocked.');
  }

  const res = await callNodeA2uExecutor<{ incompletePayments: PaymentDTO[] }>(
    cfg,
    effectiveMode,
    '/incomplete',
    {},
    a2uFetch,
      db
  );

  const list = Array.isArray(res.incompletePayments) ? res.incompletePayments : [];
  const results: Array<{
    identifier: string;
    user_uid: string;
    amount: number;
    network: string;
    direction: string;
    txid: string | null;
    localPayoutId: string | null;
    localStatus: string | null;
  }> = [];

  for (const dto of list) {
    if (dto.network !== 'Pi Testnet' || dto.direction !== 'app_to_user') continue;
    const local = await db
      .prepare('SELECT id, status FROM testnet_a2u_payouts WHERE pi_a2u_payment_id = ?')
      .bind(dto.identifier)
      .first<{ id: string; status: string }>();
    results.push({
      identifier: dto.identifier,
      user_uid: dto.user_uid,
      amount: dto.amount,
      network: dto.network,
      direction: dto.direction,
      txid: dto.transaction?.txid ?? null,
      localPayoutId: local?.id ?? null,
      localStatus: local?.status ?? null,
    });
  }

  return { incompletePayments: results };
}
