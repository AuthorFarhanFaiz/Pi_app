import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import PiNetwork from 'pi-backend';
import type { AxiosClientOptions, PaymentArgs, PaymentDTO } from 'pi-backend/dist/types.js';
import { OFFICIAL_PI_API_BASE_URL } from '../../shared/src/pi-constants.ts';
import { isPlaceholderSecretValue, redactSensitiveText } from '../../security/src/crypto.ts';
import { stroopsToPi } from './decimal-money.ts';
import type { PiNetworkMode } from './pi-network-client.ts';

export type TestnetA2uPurpose =
  | 'ELIGIBILITY_FIVE_WALLETS'
  | 'TESTNET_SELLER_PAYOUT'
  | 'TESTNET_TEST_PAYOUT';

export type TestnetA2uStatus =
  | 'PENDING_CREATE'
  | 'PAYMENT_CREATED'
  | 'TX_SUBMITTED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export const TESTNET_A2U_ELIGIBILITY_TARGET_WALLETS = 5;
export const TESTNET_A2U_MAX_SINGLE_ELIGIBILITY_STROOPS = 100_000_000; // 10 Pi cap per Testnet eligibility payout

export interface PiBackendSdkClient {
  createPayment(paymentData: PaymentArgs): Promise<string>;
  submitPayment(paymentId: string): Promise<string>;
  completePayment(paymentId: string, txid: string): Promise<PaymentDTO>;
  getPayment(paymentId: string): Promise<PaymentDTO>;
  cancelPayment(paymentId: string): Promise<PaymentDTO>;
  getIncompleteServerPayments(): Promise<Array<PaymentDTO>>;
}

export type PiA2uSdkFactory = (
  apiKey: string,
  walletPrivateSeed: string,
  options?: AxiosClientOptions
) => PiBackendSdkClient;

export class PiA2uError extends Error {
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
    this.name = 'PiA2uError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.payoutId = extra?.payoutId;
    this.piPaymentId = extra?.piPaymentId;
    this.txid = extra?.txid;
  }
}

export interface TestnetA2uPayoutRow {
  id: string;
  network_environment: 'TESTNET';
  purpose: TestnetA2uPurpose;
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
  status: TestnetA2uStatus;
  seller_payout_id: string | null;
  initiated_by_user_id: string;
  error_code: string | null;
  error_message: string | null;
  retry_count: number;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ExecuteTestnetA2uInput {
  recipientUserId: string;
  expectedPiUid?: string;
  amountStroops: number;
  memo: string;
  purpose?: TestnetA2uPurpose;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
  sellerPayoutId?: string;
  initiatedByUserId: string;
}

export interface TestnetA2uStatusSummary {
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
  payouts: Array<TestnetA2uPayoutRow & { amountPi: string }>;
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

function normalizeSdkBaseUrl(apiBaseUrl?: string): string {
  const raw = (apiBaseUrl || OFFICIAL_PI_API_BASE_URL).trim().replace(/\/+$/, '');
  return raw.replace(/\/v2$/, '');
}

export function isValidStellarSeedFormat(seed: string): boolean {
  return /^S[A-Z2-7]{55}$/.test(seed.trim());
}

export function defaultPiA2uSdkFactory(
  apiKey: string,
  walletPrivateSeed: string,
  options?: AxiosClientOptions
): PiBackendSdkClient {
  const pkg = PiNetwork as unknown as { default?: typeof PiNetwork } | typeof PiNetwork;
  const PiNetworkCtor =
    typeof pkg === 'function' ? pkg : (pkg as { default: typeof PiNetwork }).default;
  return new PiNetworkCtor(apiKey, walletPrivateSeed, options);
}

export function sanitizeA2uErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown Pi A2U error');
  return redactSensitiveText(raw).slice(0, 400);
}

export function resolveEffectivePiNetworkMode(
  db: Database.Database,
  env: Record<string, string | undefined> = process.env
): PiNetworkMode {
  const rawEnv = env.PI_NETWORK_MODE?.trim();
  if (rawEnv === 'mainnet' || rawEnv === 'testnet_live') {
    return rawEnv;
  }
  try {
    const row = db
      .prepare("SELECT value FROM system_settings WHERE key = 'pi_network_mode'")
      .get() as { value: string } | undefined;
    if (row?.value === 'mainnet' || row?.value === 'testnet_live' || row?.value === 'testnet_sandbox') {
      return row.value;
    }
  } catch {
    // ignore before migrations
  }
  return rawEnv === 'testnet_sandbox' ? 'testnet_sandbox' : 'testnet_sandbox';
}

export function readSystemSettingFlag(
  db: Database.Database,
  key: string,
  envFallback: boolean
): boolean {
  try {
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    if (row && typeof row.value === 'string') {
      return row.value === 'true';
    }
  } catch {
    // fallback to env
  }
  return envFallback;
}

export function assertVerifiedTestnetA2uDto(
  dto: PaymentDTO,
  opts: {
    expectedPaymentId: string;
    expectedRecipientPiUid: string;
    expectedAmountStroops: number;
    requireCompleted?: boolean;
    expectedTxid?: string;
  }
): void {
  if (!dto || dto.identifier !== opts.expectedPaymentId) {
    throw new PiA2uError(
      'PI_A2U_PAYMENT_MISMATCH',
      502,
      'Pi Platform returned a mismatched A2U payment identifier.'
    );
  }
  if (dto.network !== 'Pi Testnet') {
    throw new PiA2uError(
      'MAINNET_A2U_FORBIDDEN',
      403,
      `Refusing non-Testnet A2U payment (network=${String(dto.network || 'unknown')}).`,
      { piPaymentId: dto.identifier }
    );
  }
  if (dto.direction !== 'app_to_user') {
    throw new PiA2uError(
      'INVALID_A2U_DIRECTION',
      502,
      `Expected direction="app_to_user", received "${String(dto.direction || 'unknown')}".`,
      { piPaymentId: dto.identifier }
    );
  }
  if (dto.user_uid !== opts.expectedRecipientPiUid) {
    throw new PiA2uError(
      'RECIPIENT_UID_MISMATCH',
      409,
      'Pi Platform A2U payment user_uid does not match the verified recipient account.',
      { piPaymentId: dto.identifier }
    );
  }
  if (typeof dto.amount !== 'number' || Math.round(dto.amount * 10_000_000) !== opts.expectedAmountStroops) {
    throw new PiA2uError(
      'PI_A2U_AMOUNT_MISMATCH',
      502,
      'Pi Platform A2U payment amount does not match the server ledger amount.',
      { piPaymentId: dto.identifier }
    );
  }
  if (dto.status?.cancelled || dto.status?.user_cancelled) {
    throw new PiA2uError(
      'PI_A2U_PAYMENT_CANCELLED',
      409,
      'Pi Platform A2U payment was cancelled.',
      { piPaymentId: dto.identifier }
    );
  }
  if (opts.requireCompleted) {
    if (!dto.status?.developer_completed || !dto.status?.transaction_verified) {
      throw new PiA2uError(
        'PI_A2U_INCOMPLETE_STATUS',
        502,
        'Pi Platform did not confirm developer_completed and transaction_verified for this A2U payout.',
        { piPaymentId: dto.identifier, txid: opts.expectedTxid ?? dto.transaction?.txid ?? null }
      );
    }
    if (opts.expectedTxid && dto.transaction?.txid !== opts.expectedTxid) {
      throw new PiA2uError(
        'PI_A2U_TXID_MISMATCH',
        502,
        'Pi Platform completion receipt txid does not match submitted blockchain txid.',
        { piPaymentId: dto.identifier, txid: opts.expectedTxid }
      );
    }
  }
}

export class PiA2uService {
  private readonly db: Database.Database;
  private readonly sdkFactory: PiA2uSdkFactory;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: Database.Database,
    options?: {
      sdkFactory?: PiA2uSdkFactory;
      env?: Record<string, string | undefined>;
    }
  ) {
    this.db = db;
    this.sdkFactory = options?.sdkFactory ?? defaultPiA2uSdkFactory;
    this.env = options?.env ?? process.env;
  }

  private getCredentials(): {
    apiKey: string;
    walletPrivateSeed: string;
    sdkBaseUrl: string;
  } {
    const rawKey = (this.env.PI_API_KEY || '').trim();
    const apiKey = rawKey && !isPlaceholderSecretValue(rawKey) ? rawKey : '';

    const rawSeed = (this.env.PI_TESTNET_WALLET_PRIVATE_SEED || '').trim();
    const walletPrivateSeed =
      rawSeed && !isPlaceholderSecretValue(rawSeed) ? rawSeed : '';

    return {
      apiKey,
      walletPrivateSeed,
      sdkBaseUrl: normalizeSdkBaseUrl(this.env.PI_API_BASE_URL),
    };
  }

  private createSdkClient(): PiBackendSdkClient {
    const mode = resolveEffectivePiNetworkMode(this.db, this.env);
    if (mode === 'mainnet') {
      throw new PiA2uError(
        'MAINNET_A2U_FORBIDDEN',
        403,
        'Testnet A2U execution is strictly forbidden in Mainnet mode.'
      );
    }

    const { apiKey, walletPrivateSeed, sdkBaseUrl } = this.getCredentials();
    if (!apiKey) {
      throw new PiA2uError(
        'PI_A2U_WALLET_PROVISIONING_REQUIRED',
        503,
        'Server PI_API_KEY must be configured before executing Testnet A2U payments.'
      );
    }
    if (!walletPrivateSeed || !isValidStellarSeedFormat(walletPrivateSeed)) {
      throw new PiA2uError(
        'PI_A2U_WALLET_PROVISIONING_REQUIRED',
        503,
        'A valid 56-character Stellar Testnet App Wallet private seed (PI_TESTNET_WALLET_PRIVATE_SEED starting with "S") must be provisioned server-side.'
      );
    }

    try {
      return this.sdkFactory(apiKey, walletPrivateSeed, { baseUrl: sdkBaseUrl });
    } catch (err) {
      throw new PiA2uError(
        'PI_A2U_WALLET_SEED_INVALID',
        503,
        `Failed to initialize Pi Backend A2U client: ${sanitizeA2uErrorMessage(err)}`
      );
    }
  }

  private assertFeatureEnabled(purpose: TestnetA2uPurpose): PiNetworkMode {
    const mode = resolveEffectivePiNetworkMode(this.db, this.env);
    if (mode === 'mainnet') {
      throw new PiA2uError(
        'MAINNET_A2U_FORBIDDEN',
        403,
        'Automated App-to-User payouts and Testnet eligibility tools are strictly disabled on Mainnet.'
      );
    }

    if (purpose === 'TESTNET_SELLER_PAYOUT') {
      const custodialEnabled = readSystemSettingFlag(
        this.db,
        'custodial_a2u_payouts_enabled',
        this.env.ENABLE_CUSTODIAL_A2U_PAYOUTS === 'true'
      );
      if (!custodialEnabled) {
        throw new PiA2uError(
          'CUSTODIAL_A2U_PAYOUTS_DISABLED',
          403,
          'Automated custodial A2U seller payouts are currently disabled.'
        );
      }
      return mode;
    }

    const eligibilityEnabled = readSystemSettingFlag(
      this.db,
      'testnet_a2u_eligibility_enabled',
      this.env.ENABLE_TESTNET_A2U_ELIGIBILITY === 'true'
    );
    if (!eligibilityEnabled) {
      throw new PiA2uError(
        'TESTNET_A2U_DISABLED',
        403,
        'Testnet A2U eligibility payouts are locked off. Enable testnet_a2u_eligibility_enabled via Super Admin governance first.'
      );
    }
    return mode;
  }

  public getStatusSummary(): TestnetA2uStatusSummary {
    const piNetworkMode = resolveEffectivePiNetworkMode(this.db, this.env);
    const mainnetBlocked = piNetworkMode === 'mainnet';
    const testnetA2uEligibilityEnabled =
      !mainnetBlocked &&
      readSystemSettingFlag(
        this.db,
        'testnet_a2u_eligibility_enabled',
        this.env.ENABLE_TESTNET_A2U_ELIGIBILITY === 'true'
      );
    const custodialA2uPayoutsEnabled =
      !mainnetBlocked &&
      readSystemSettingFlag(
        this.db,
        'custodial_a2u_payouts_enabled',
        this.env.ENABLE_CUSTODIAL_A2U_PAYOUTS === 'true'
      );

    const { apiKey, walletPrivateSeed } = this.getCredentials();
    const piApiKeyConfigured = Boolean(apiKey);
    const testnetWalletSeedConfigured = isValidStellarSeedFormat(walletPrivateSeed);
    const testnetA2uExecutorConfigured = piApiKeyConfigured && testnetWalletSeedConfigured;

    const payouts = this.db
      .prepare('SELECT * FROM testnet_a2u_payouts ORDER BY created_at DESC LIMIT 100')
      .all() as TestnetA2uPayoutRow[];

    const completedRows = payouts.filter((p) => p.status === 'COMPLETED' && Boolean(p.txid));
    const eligibilityCompletedUids = new Set<string>();
    const eligibilityCompletedWallets = new Set<string>();
    const activeByUid = new Map<string, string>();
    const paidEligibilityUidSet = new Set<string>();
    const paidEligibilityUserSet = new Set<string>();

    let totalCompletedStroops = 0;
    for (const row of payouts) {
      if (row.status === 'PENDING_CREATE' || row.status === 'PAYMENT_CREATED' || row.status === 'TX_SUBMITTED') {
        activeByUid.set(row.recipient_pi_uid, row.id);
      }
      if (row.status === 'COMPLETED' && row.txid) {
        totalCompletedStroops += Number(row.amount_stroops || 0);
        eligibilityCompletedUids.add(row.recipient_pi_uid);
        const wallet = (row.to_address || row.recipient_wallet_address || '').trim();
        if (wallet) {
          eligibilityCompletedWallets.add(wallet);
        }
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

    const userRows = this.db
      .prepare(
        `SELECT id, full_name, role, pi_uid, pi_username, pi_wallet_address, pi_linked_at
         FROM users
         WHERE status = 'ACTIVE' AND pi_uid IS NOT NULL AND TRIM(pi_uid) != ''
         ORDER BY pi_linked_at DESC, created_at DESC
         LIMIT 100`
      )
      .all() as Array<{
      id: string;
      full_name: string;
      role: string;
      pi_uid: string;
      pi_username: string | null;
      pi_wallet_address: string | null;
      pi_linked_at: string | null;
    }>;

    const uniqueUniqueWalletCount = Math.max(
      eligibilityCompletedUids.size,
      eligibilityCompletedWallets.size
    );

    return {
      piNetworkMode,
      mainnetBlocked,
      testnetA2uEligibilityEnabled,
      custodialA2uPayoutsEnabled,
      piApiKeyConfigured,
      testnetWalletSeedConfigured,
      testnetA2uExecutorConfigured,
      nodeSdkRuntimeAvailable: true,
      readyForExecution:
        !mainnetBlocked &&
        testnetA2uEligibilityEnabled &&
        piApiKeyConfigured &&
        testnetWalletSeedConfigured,
      eligibilityProgress: {
        completedUniquePiUids: eligibilityCompletedUids.size,
        completedUniqueWallets: eligibilityCompletedWallets.size,
        targetUniqueWallets: TESTNET_A2U_ELIGIBILITY_TARGET_WALLETS,
        eligibleForMainnetWalletApplication:
          eligibilityCompletedUids.size >= TESTNET_A2U_ELIGIBILITY_TARGET_WALLETS &&
          uniqueUniqueWalletCount >= TESTNET_A2U_ELIGIBILITY_TARGET_WALLETS,
        totalCompletedPayouts: completedRows.length,
        totalCompletedStroops,
        totalCompletedPi: stroopsToPi(totalCompletedStroops),
      },
      payouts: payouts.map((p) => ({
        ...p,
        amountPi: stroopsToPi(p.amount_stroops),
      })),
      verifiedTestnetUsers: userRows.map((u) => ({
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
          (piNetworkMode === 'testnet_sandbox' || !u.pi_uid.startsWith('sandbox_uid_')),
      })),
    };
  }

  public async executeTestnetA2uPayout(input: ExecuteTestnetA2uInput): Promise<{
    idempotent: boolean;
    payout: TestnetA2uPayoutRow & { amountPi: string };
  }> {
    const purpose: TestnetA2uPurpose = input.purpose ?? 'ELIGIBILITY_FIVE_WALLETS';
    const mode = this.assertFeatureEnabled(purpose);

    if (!Number.isSafeInteger(input.amountStroops) || input.amountStroops <= 0) {
      throw new PiA2uError('VALIDATION_ERROR', 400, 'amountStroops must be a positive integer.');
    }

    const singleTxCap =
      purpose === 'TESTNET_SELLER_PAYOUT'
        ? Math.max(10_000_000, Number(this.env.SINGLE_TX_MAX_STROOPS) || 50_000_000_000)
        : TESTNET_A2U_MAX_SINGLE_ELIGIBILITY_STROOPS;
    if (input.amountStroops > singleTxCap) {
      throw new PiA2uError(
        'A2U_AMOUNT_EXCEEDS_CAP',
        400,
        `Single Testnet A2U payout exceeds the safety limit of ${stroopsToPi(singleTxCap)} Pi.`
      );
    }

    const memo = input.memo.trim();
    if (memo.length < 3 || memo.length > 120) {
      throw new PiA2uError('VALIDATION_ERROR', 400, 'memo must be between 3 and 120 characters.');
    }

    const idempotencyKey =
      input.idempotencyKey?.trim() || `a2u_${purpose}_${input.recipientUserId}_${crypto.randomUUID()}`;

    const existingByIdem = this.db
      .prepare('SELECT * FROM testnet_a2u_payouts WHERE idempotency_key = ?')
      .get(idempotencyKey) as TestnetA2uPayoutRow | undefined;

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
        throw new PiA2uError(
          'DUPLICATE_PAYOUT_IN_FLIGHT',
          409,
          'An A2U payout with this idempotency key is already in progress. Use the recovery endpoint instead of resubmitting.',
          {
            payoutId: existingByIdem.id,
            piPaymentId: existingByIdem.pi_a2u_payment_id,
            txid: existingByIdem.txid,
          }
        );
      }
      throw new PiA2uError(
        'IDEMPOTENCY_KEY_ALREADY_USED',
        409,
        `Idempotency key was already consumed by a ${existingByIdem.status} payout (${existingByIdem.id}). Use a new idempotency key or recover/cancel the existing record.`,
        {
          payoutId: existingByIdem.id,
          piPaymentId: existingByIdem.pi_a2u_payment_id,
          txid: existingByIdem.txid,
        }
      );
    }

    const recipient = this.db
      .prepare(
        `SELECT id, status, full_name, pi_uid, pi_username, pi_wallet_address
         FROM users WHERE id = ?`
      )
      .get(input.recipientUserId) as
      | {
          id: string;
          status: string;
          full_name: string;
          pi_uid: string | null;
          pi_username: string | null;
          pi_wallet_address: string | null;
        }
      | undefined;

    if (!recipient) {
      throw new PiA2uError('RECIPIENT_USER_NOT_FOUND', 404, 'Recipient user account does not exist.');
    }
    if (recipient.status !== 'ACTIVE') {
      throw new PiA2uError(
        'RECIPIENT_ACCOUNT_INACTIVE',
        400,
        `Recipient account status is "${recipient.status}" and cannot receive payouts.`
      );
    }

    const recipientPiUid = String(recipient.pi_uid || '').trim();
    const recipientPiUsername = String(recipient.pi_username || '').trim();
    if (!recipientPiUid || recipientPiUid.length < 4) {
      throw new PiA2uError(
        'RECIPIENT_PI_AUTH_REQUIRED',
        400,
        'Recipient user must authenticate with Pi Network (/v2/me) so their verified Pi UID is bound before A2U payout.'
      );
    }
    if (!recipientPiUsername) {
      throw new PiA2uError(
        'RECIPIENT_PI_AUTH_REQUIRED',
        400,
        'Recipient user is missing a verified Pi username from Pi authentication.'
      );
    }
    if (input.expectedPiUid && input.expectedPiUid.trim() !== recipientPiUid) {
      throw new PiA2uError(
        'RECIPIENT_UID_MISMATCH',
        409,
        'Provided expectedPiUid does not match the recipient user’s verified Pi UID.'
      );
    }
    if (
      mode !== 'testnet_sandbox' &&
      (recipientPiUid.startsWith('sandbox_uid_') || /^(dummy|fake|test_uid_)/i.test(recipientPiUid))
    ) {
      throw new PiA2uError(
        'INVALID_TESTNET_RECIPIENT',
        400,
        'Sandbox or synthetic Pi UIDs cannot receive real Testnet A2U payouts in testnet_live mode.'
      );
    }

    const sdk = this.createSdkClient();

    const inFlightForUid = this.db
      .prepare(
        `SELECT id, pi_a2u_payment_id, txid
         FROM testnet_a2u_payouts
         WHERE recipient_pi_uid = ? AND status IN ('PENDING_CREATE', 'PAYMENT_CREATED', 'TX_SUBMITTED')`
      )
      .get(recipientPiUid) as { id: string; pi_a2u_payment_id: string | null; txid: string | null } | undefined;
    if (inFlightForUid) {
      throw new PiA2uError(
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
      const priorEligibility = this.db
        .prepare(
          `SELECT id, status, pi_a2u_payment_id, txid
           FROM testnet_a2u_payouts
           WHERE purpose = 'ELIGIBILITY_FIVE_WALLETS'
             AND (recipient_pi_uid = ? OR recipient_user_id = ?)
             AND status IN ('PENDING_CREATE', 'PAYMENT_CREATED', 'TX_SUBMITTED', 'COMPLETED')`
        )
        .get(recipientPiUid, recipient.id) as
        | { id: string; status: string; pi_a2u_payment_id: string | null; txid: string | null }
        | undefined;
      if (priorEligibility) {
        throw new PiA2uError(
          'DUPLICATE_ELIGIBILITY_RECIPIENT',
          409,
          'This Testnet Pi user already has an eligibility payout. Choose a different verified Testnet user to satisfy the 5-unique-wallet requirement.',
          {
            payoutId: priorEligibility.id,
            piPaymentId: priorEligibility.pi_a2u_payment_id,
            txid: priorEligibility.txid,
          }
        );
      }
    }

    const payoutId = `a2u_${crypto.randomUUID().replace(/-/g, '')}`;
    const metadataObj = {
      ...(input.metadata ?? {}),
      platform: 'TRADE_CONNECT_PI',
      network: 'TESTNET',
      purpose,
      localPayoutId: payoutId,
      recipientUserId: recipient.id,
    };

    try {
      this.db
        .prepare(
          `INSERT INTO testnet_a2u_payouts (
             id, network_environment, purpose, recipient_user_id, recipient_pi_uid, recipient_pi_username,
             recipient_wallet_address, amount_stroops, memo, metadata_json, idempotency_key,
             status, seller_payout_id, initiated_by_user_id
           ) VALUES (?, 'TESTNET', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_CREATE', ?, ?)`
        )
        .run(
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
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint/i.test(msg)) {
        throw new PiA2uError(
          'DUPLICATE_PAYOUT_CONFLICT',
          409,
          'Duplicate A2U payout blocked by database uniqueness constraint.'
        );
      }
      throw err;
    }

    return {
      idempotent: false,
      payout: await this.driveCreateSubmitComplete(sdk, payoutId, {
        amountStroops: input.amountStroops,
        memo,
        metadataObj,
        recipientPiUid,
      }),
    };
  }

  private async driveCreateSubmitComplete(
    sdk: PiBackendSdkClient,
    payoutId: string,
    params: {
      amountStroops: number;
      memo: string;
      metadataObj: Record<string, unknown>;
      recipientPiUid: string;
    }
  ): Promise<TestnetA2uPayoutRow & { amountPi: string }> {
    const amountNum = Number(stroopsToPi(params.amountStroops));

    let piPaymentId: string;
    try {
      piPaymentId = await sdk.createPayment({
        amount: amountNum,
        memo: params.memo,
        metadata: params.metadataObj,
        uid: params.recipientPiUid,
      });
      if (!piPaymentId || typeof piPaymentId !== 'string') {
        throw new Error('Pi Platform createPayment did not return a payment identifier.');
      }
    } catch (err) {
      const sanitized = sanitizeA2uErrorMessage(err);
      this.db
        .prepare(
          `UPDATE testnet_a2u_payouts
           SET status = 'FAILED', error_code = 'PI_A2U_CREATE_FAILED', error_message = ?, updated_at = datetime('now')
           WHERE id = ?`
        )
        .run(sanitized, payoutId);
      throw new PiA2uError('PI_A2U_CREATE_FAILED', 502, `Pi A2U createPayment failed: ${sanitized}`, {
        payoutId,
      });
    }

    this.db
      .prepare(
        `UPDATE testnet_a2u_payouts
         SET pi_a2u_payment_id = ?, status = 'PAYMENT_CREATED', updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(piPaymentId, payoutId);

    let preSubmitDto: PaymentDTO;
    try {
      preSubmitDto = await sdk.getPayment(piPaymentId);
      assertVerifiedTestnetA2uDto(preSubmitDto, {
        expectedPaymentId: piPaymentId,
        expectedRecipientPiUid: params.recipientPiUid,
        expectedAmountStroops: params.amountStroops,
        requireCompleted: false,
      });
    } catch (err) {
      const sanitized = sanitizeA2uErrorMessage(err);
      const code = err instanceof PiA2uError ? err.code : 'PI_A2U_PREFLIGHT_FAILED';
      const status = err instanceof PiA2uError ? err.httpStatus : 502;
      this.db
        .prepare(
          `UPDATE testnet_a2u_payouts
           SET status = 'FAILED', error_code = ?, error_message = ?, updated_at = datetime('now')
           WHERE id = ?`
        )
        .run(code, sanitized, payoutId);
      throw new PiA2uError(code, status, sanitized, { payoutId, piPaymentId });
    }

    this.db
      .prepare(
        `UPDATE testnet_a2u_payouts
         SET from_address = COALESCE(?, from_address),
             to_address = COALESCE(?, to_address),
             recipient_wallet_address = COALESCE(recipient_wallet_address, ?),
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(
        preSubmitDto.from_address || null,
        preSubmitDto.to_address || null,
        preSubmitDto.to_address || null,
        payoutId
      );

    return this.submitAndCompleteExistingPayment(sdk, payoutId, {
      piPaymentId,
      existingTxid: preSubmitDto.transaction?.txid || null,
      recipientPiUid: params.recipientPiUid,
      amountStroops: params.amountStroops,
    });
  }

  private async submitAndCompleteExistingPayment(
    sdk: PiBackendSdkClient,
    payoutId: string,
    opts: {
      piPaymentId: string;
      existingTxid: string | null;
      recipientPiUid: string;
      amountStroops: number;
    }
  ): Promise<TestnetA2uPayoutRow & { amountPi: string }> {
    let txid = opts.existingTxid;

    if (!txid) {
      try {
        txid = await sdk.submitPayment(opts.piPaymentId);
        if (!txid || typeof txid !== 'string' || txid.length < 16) {
          throw new Error('Blockchain submitPayment returned an invalid txid.');
        }
      } catch (err) {
        const sanitized = sanitizeA2uErrorMessage(err);
        this.db
          .prepare(
            `UPDATE testnet_a2u_payouts
             SET status = 'FAILED', error_code = 'PI_A2U_SUBMIT_FAILED', error_message = ?, updated_at = datetime('now')
             WHERE id = ?`
          )
          .run(sanitized, payoutId);
        throw new PiA2uError('PI_A2U_SUBMIT_FAILED', 502, `Pi A2U blockchain submit failed: ${sanitized}`, {
          payoutId,
          piPaymentId: opts.piPaymentId,
        });
      }
    }

    this.db
      .prepare(
        `UPDATE testnet_a2u_payouts
         SET txid = ?, status = 'TX_SUBMITTED', updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(txid, payoutId);

    let completedDto: PaymentDTO;
    try {
      completedDto = await sdk.completePayment(opts.piPaymentId, txid);
      assertVerifiedTestnetA2uDto(completedDto, {
        expectedPaymentId: opts.piPaymentId,
        expectedRecipientPiUid: opts.recipientPiUid,
        expectedAmountStroops: opts.amountStroops,
        requireCompleted: true,
        expectedTxid: txid,
      });
    } catch (err) {
      const sanitized = sanitizeA2uErrorMessage(err);
      const code = err instanceof PiA2uError ? err.code : 'PI_A2U_COMPLETE_FAILED';
      const httpStatus = err instanceof PiA2uError ? err.httpStatus : 502;
      this.db
        .prepare(
          `UPDATE testnet_a2u_payouts
           SET status = 'TX_SUBMITTED', error_code = ?, error_message = ?, updated_at = datetime('now')
           WHERE id = ?`
        )
        .run(code, sanitized, payoutId);
      throw new PiA2uError(code, httpStatus, `Pi A2U completion failed (TX preserved for recovery): ${sanitized}`, {
        payoutId,
        piPaymentId: opts.piPaymentId,
        txid,
      });
    }

    this.db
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
      .run(
        completedDto.from_address || null,
        completedDto.to_address || null,
        completedDto.to_address || null,
        payoutId
      );

    const updated = this.db
      .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
      .get(payoutId) as TestnetA2uPayoutRow;

    return {
      ...updated,
      amountPi: stroopsToPi(updated.amount_stroops),
    };
  }

  public async recoverPayout(payoutId: string): Promise<{
    recovered: boolean;
    idempotent: boolean;
    payout: TestnetA2uPayoutRow & { amountPi: string };
  }> {
    const row = this.db
      .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
      .get(payoutId) as TestnetA2uPayoutRow | undefined;
    if (!row) {
      throw new PiA2uError('PAYOUT_NOT_FOUND', 404, 'Testnet A2U payout record not found.');
    }
    this.assertFeatureEnabled(row.purpose);

    if (row.status === 'COMPLETED' && row.txid) {
      return {
        recovered: false,
        idempotent: true,
        payout: { ...row, amountPi: stroopsToPi(row.amount_stroops) },
      };
    }
    if (row.status === 'CANCELLED') {
      throw new PiA2uError('PAYOUT_ALREADY_CANCELLED', 409, 'Cancelled A2U payouts cannot be recovered.');
    }
    if (!row.pi_a2u_payment_id) {
      this.db
        .prepare(
          `UPDATE testnet_a2u_payouts
           SET status = 'FAILED', error_code = 'NO_PI_PAYMENT_CREATED',
               error_message = 'Failed before Pi payment identifier was issued; create a fresh payout instead.',
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .run(row.id);
      const updated = this.db
        .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
        .get(row.id) as TestnetA2uPayoutRow;
      return {
        recovered: false,
        idempotent: false,
        payout: { ...updated, amountPi: stroopsToPi(updated.amount_stroops) },
      };
    }

    const sdk = this.createSdkClient();
    const remoteDto = await sdk.getPayment(row.pi_a2u_payment_id);

    if (remoteDto.network !== 'Pi Testnet') {
      throw new PiA2uError(
        'MAINNET_A2U_FORBIDDEN',
        403,
        `Refusing recovery for non-Testnet payment (network=${String(remoteDto.network)}).`
      );
    }

    if (remoteDto.status?.cancelled || remoteDto.status?.user_cancelled) {
      this.db
        .prepare(
          `UPDATE testnet_a2u_payouts
           SET status = 'CANCELLED', error_code = 'PI_A2U_PAYMENT_CANCELLED',
               error_message = 'Cancelled on Pi Platform.',
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .run(row.id);
      const updated = this.db
        .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
        .get(row.id) as TestnetA2uPayoutRow;
      return {
        recovered: true,
        idempotent: false,
        payout: { ...updated, amountPi: stroopsToPi(updated.amount_stroops) },
      };
    }

    const knownTxid = row.txid || remoteDto.transaction?.txid || null;
    if (
      knownTxid &&
      remoteDto.status?.developer_completed &&
      remoteDto.status?.transaction_verified &&
      remoteDto.transaction?.txid === knownTxid
    ) {
      this.db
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
        .run(
          knownTxid,
          remoteDto.from_address || null,
          remoteDto.to_address || null,
          remoteDto.to_address || null,
          row.id
        );
      const updated = this.db
        .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
        .get(row.id) as TestnetA2uPayoutRow;
      return {
        recovered: true,
        idempotent: false,
        payout: { ...updated, amountPi: stroopsToPi(updated.amount_stroops) },
      };
    }

    this.db
      .prepare("UPDATE testnet_a2u_payouts SET retry_count = retry_count + 1, updated_at = datetime('now') WHERE id = ?")
      .run(row.id);

    const finalized = await this.submitAndCompleteExistingPayment(sdk, row.id, {
      piPaymentId: row.pi_a2u_payment_id,
      existingTxid: knownTxid,
      recipientPiUid: row.recipient_pi_uid,
      amountStroops: row.amount_stroops,
    });

    return {
      recovered: true,
      idempotent: false,
      payout: finalized,
    };
  }

  public async cancelPayout(payoutId: string, reason: string): Promise<TestnetA2uPayoutRow & { amountPi: string }> {
    const row = this.db
      .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
      .get(payoutId) as TestnetA2uPayoutRow | undefined;
    if (!row) {
      throw new PiA2uError('PAYOUT_NOT_FOUND', 404, 'Testnet A2U payout record not found.');
    }
    this.assertFeatureEnabled(row.purpose);

    if (row.status === 'COMPLETED') {
      throw new PiA2uError('CANNOT_CANCEL_COMPLETED_PAYOUT', 409, 'Completed A2U payouts cannot be cancelled.');
    }
    if (row.txid) {
      throw new PiA2uError(
        'CANNOT_CANCEL_SUBMITTED_PAYOUT',
        409,
        'This payout already has a submitted Testnet blockchain txid; recover and complete it instead of cancelling.',
        { payoutId: row.id, piPaymentId: row.pi_a2u_payment_id, txid: row.txid }
      );
    }

    if (row.pi_a2u_payment_id) {
      const sdk = this.createSdkClient();
      const remoteDto = await sdk.getPayment(row.pi_a2u_payment_id);
      if (remoteDto.network !== 'Pi Testnet') {
        throw new PiA2uError('MAINNET_A2U_FORBIDDEN', 403, 'Refusing to cancel non-Testnet payment.');
      }
      if (remoteDto.transaction?.txid) {
        this.db
          .prepare("UPDATE testnet_a2u_payouts SET txid = ?, status = 'TX_SUBMITTED', updated_at = datetime('now') WHERE id = ?")
          .run(remoteDto.transaction.txid, row.id);
        throw new PiA2uError(
          'CANNOT_CANCEL_SUBMITTED_PAYOUT',
          409,
          'Pi Platform already has a blockchain txid for this payment; recover and complete it instead.',
          { payoutId: row.id, piPaymentId: row.pi_a2u_payment_id, txid: remoteDto.transaction.txid }
        );
      }
      await sdk.cancelPayment(row.pi_a2u_payment_id);
    }

    this.db
      .prepare(
        `UPDATE testnet_a2u_payouts
         SET status = 'CANCELLED', error_code = 'CANCELLED_BY_ADMIN', error_message = ?, updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(redactSensitiveText(reason).slice(0, 400), row.id);

    const updated = this.db
      .prepare('SELECT * FROM testnet_a2u_payouts WHERE id = ?')
      .get(row.id) as TestnetA2uPayoutRow;
    return { ...updated, amountPi: stroopsToPi(updated.amount_stroops) };
  }

  public async inspectIncompleteServerPayments(): Promise<{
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
    const mode = resolveEffectivePiNetworkMode(this.db, this.env);
    if (mode === 'mainnet') {
      throw new PiA2uError('MAINNET_A2U_FORBIDDEN', 403, 'Mainnet A2U inspection is strictly blocked.');
    }

    const sdk = this.createSdkClient();
    const list = await sdk.getIncompleteServerPayments();
    const a2uRows = (Array.isArray(list) ? list : []).filter(
      (dto) => dto.direction === 'app_to_user' && dto.network === 'Pi Testnet'
    );

    const results = a2uRows.map((dto) => {
      const local = this.db
        .prepare('SELECT id, status FROM testnet_a2u_payouts WHERE pi_a2u_payment_id = ?')
        .get(dto.identifier) as { id: string; status: string } | undefined;
      return {
        identifier: dto.identifier,
        user_uid: dto.user_uid,
        amount: dto.amount,
        network: dto.network,
        direction: dto.direction,
        txid: dto.transaction?.txid ?? null,
        localPayoutId: local?.id ?? null,
        localStatus: local?.status ?? null,
      };
    });

    return { incompletePayments: results };
  }

  public async sdkCreateOnly(args: PaymentArgs): Promise<{ piPaymentId: string; dto: PaymentDTO }> {
    const sdk = this.createSdkClient();
    const piPaymentId = await sdk.createPayment(args);
    const dto = await sdk.getPayment(piPaymentId);
    if (dto.network !== 'Pi Testnet' || dto.direction !== 'app_to_user') {
      throw new PiA2uError(
        'MAINNET_A2U_FORBIDDEN',
        403,
        `Refusing non-Testnet A2U payment (network=${String(dto.network)}).`
      );
    }
    return { piPaymentId, dto };
  }

  public async sdkSubmitOnly(piPaymentId: string): Promise<{ txid: string; dto: PaymentDTO }> {
    const sdk = this.createSdkClient();
    const dto = await sdk.getPayment(piPaymentId);
    if (dto.network !== 'Pi Testnet' || dto.direction !== 'app_to_user') {
      throw new PiA2uError(
        'MAINNET_A2U_FORBIDDEN',
        403,
        `Refusing blockchain submit for non-Testnet payment (network=${String(dto.network)}).`
      );
    }
    if (dto.transaction?.txid) {
      return { txid: dto.transaction.txid, dto };
    }
    const txid = await sdk.submitPayment(piPaymentId);
    return { txid, dto };
  }

  public async sdkCompleteOnly(piPaymentId: string, txid: string): Promise<PaymentDTO> {
    const sdk = this.createSdkClient();
    const dto = await sdk.completePayment(piPaymentId, txid);
    if (dto.network !== 'Pi Testnet') {
      throw new PiA2uError('MAINNET_A2U_FORBIDDEN', 403, 'Non-Testnet payment rejected.');
    }
    return dto;
  }

  public async sdkGetPaymentOnly(piPaymentId: string): Promise<PaymentDTO> {
    const sdk = this.createSdkClient();
    const dto = await sdk.getPayment(piPaymentId);
    if (dto.network !== 'Pi Testnet') {
      throw new PiA2uError('MAINNET_A2U_FORBIDDEN', 403, 'Non-Testnet payment rejected.');
    }
    return dto;
  }

  public async sdkCancelOnly(piPaymentId: string): Promise<PaymentDTO> {
    const sdk = this.createSdkClient();
    const dto = await sdk.getPayment(piPaymentId);
    if (dto.network !== 'Pi Testnet') {
      throw new PiA2uError('MAINNET_A2U_FORBIDDEN', 403, 'Non-Testnet payment rejected.');
    }
    if (dto.transaction?.txid) {
      throw new PiA2uError('CANNOT_CANCEL_SUBMITTED_PAYOUT', 409, 'Payment already has blockchain txid.');
    }
    return sdk.cancelPayment(piPaymentId);
  }

  public async sdkGetIncompleteOnly(): Promise<PaymentDTO[]> {
    const sdk = this.createSdkClient();
    const list = await sdk.getIncompleteServerPayments();
    return (Array.isArray(list) ? list : []).filter(
      (dto) => dto.network === 'Pi Testnet' && dto.direction === 'app_to_user'
    );
  }
}
