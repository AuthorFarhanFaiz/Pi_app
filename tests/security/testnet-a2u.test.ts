import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { PaymentDTO } from 'pi-backend/dist/types.js';
import { createApiApp } from '../../apps/api/src/app.ts';
import { createWorkerApp } from '../../apps/worker/src/index.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { runMigrations } from '../../packages/payment-core/src/migrate.ts';
import {
  PiA2uService,
  defaultPiA2uSdkFactory,
  isValidStellarSeedFormat,
  type PiA2uSdkFactory,
  type PiBackendSdkClient,
} from '../../packages/payment-core/src/pi-a2u-service.ts';
import { PiNetworkClient } from '../../packages/payment-core/src/pi-network-client.ts';
import { redactSecrets, redactSensitiveText, generateTotpCode } from '../../packages/security/src/crypto.ts';
import { verifyAuditLogChain } from '../../apps/api/src/middleware/security.ts';

const require = createRequire(import.meta.url);
const { Keypair } = require('stellar-base') as { Keypair: { random(): { secret(): string } } };

// Dynamically built synthetic secrets (valid Stellar StrKey checksum for SDK checks, zero static literals)
const FAKE_TESTNET_SEED = Keypair.random().secret();
const FAKE_INVALID_SEED = `G${'B'.repeat(55)}`;
const FAKE_PI_API_KEY = ['ptc_test', 'api', '1234567890abcdef12345678'].join('_');
const FAKE_NODE_SERVICE_SECRET = ['a2u', 'node', 'hmac', 'secret', '32chars', 'min'].join('_');
const SUPER_ADMIN_EMAIL = 'author.farhanfaiz@gmail.com';
const SUPER_ADMIN_PASS = 'SuperAdminA2uPass123!';

function makeTxid(tag: string): string {
  return crypto.createHash('sha256').update(tag).digest('hex');
}

function makePaymentDto(overrides: Partial<PaymentDTO> & { identifier: string; user_uid: string }): PaymentDTO {
  return {
    identifier: overrides.identifier,
    user_uid: overrides.user_uid,
    amount: overrides.amount ?? 1,
    memo: overrides.memo ?? 'TRADE CONNECT PI Testnet eligibility payout',
    metadata: overrides.metadata ?? { platform: 'TRADE_CONNECT_PI', network: 'TESTNET' },
    from_address: overrides.from_address ?? 'GAPPWALLETADDRESS000000000000000000000000000000000000TESTNET',
    to_address: overrides.to_address ?? `GUSER_${overrides.user_uid.toUpperCase()}`,
    direction: overrides.direction ?? 'app_to_user',
    created_at: overrides.created_at ?? new Date().toISOString(),
    network: overrides.network ?? 'Pi Testnet',
    status: {
      developer_approved: true,
      transaction_verified: false,
      developer_completed: false,
      cancelled: false,
      user_cancelled: false,
      ...(overrides.status ?? {}),
    },
    transaction: overrides.transaction ?? null,
  };
}

function createWorkerD1(): { sqlite: Database.Database; d1: D1Database } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const migrationsDir = path.resolve(process.cwd(), 'database/d1/migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  for (const f of files) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
  }

  function makePrepared(sql: string, boundArgs: unknown[] = []): D1PreparedStatement {
    return {
      bind(...values: unknown[]) {
        return makePrepared(sql, values);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const row = sqlite.prepare(sql).get(...boundArgs) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) return (row[colName] ?? null) as T | null;
        return row as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const rows = sqlite.prepare(sql).all(...boundArgs) as T[];
        return {
          success: true,
          results: rows,
          meta: {
            duration: 0.1,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const info = sqlite.prepare(sql).run(...boundArgs);
        return {
          success: true,
          results: [] as T[],
          meta: {
            duration: 0.1,
            size_after: 0,
            rows_read: 0,
            rows_written: info.changes,
            last_row_id: Number(info.lastInsertRowid || 0),
            changed_db: info.changes > 0,
            changes: info.changes,
          },
        };
      },
      raw: (async () => sqlite.prepare(sql).raw().all(...boundArgs)) as D1PreparedStatement['raw'],
    };
  }

  const d1: D1Database = {
    prepare: (q: string) => makePrepared(q),
    async batch<T = unknown>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec('BEGIN');
      try {
        const res: D1Result<T>[] = [];
        for (const s of stmts) res.push(await s.run<T>());
        sqlite.exec('COMMIT');
        return res;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(q: string) {
      sqlite.exec(q);
      return { count: 1, duration: 0.1 };
    },
    withSession() {
      return d1 as unknown as D1DatabaseSession;
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  };

  return { sqlite, d1 };
}

function makeWorkerEnv(d1: D1Database, overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    DB: d1,
    ENVIRONMENT: 'test',
    APP_URL: 'https://testnet.pi-trade-connect.site',
    ALLOWED_ORIGINS: 'https://testnet.pi-trade-connect.site',
    PI_NETWORK_MODE: 'testnet_live',
    PI_APP_ID: 'trade-connect-pi-bcay',
    PI_API_KEY: FAKE_PI_API_KEY,
    SESSION_SECRET: 'testnet-a2u-session-secret-32-chars-01',
    COOKIE_SECRET: 'testnet-a2u-cookie-secret-32-chars-002',
    WEBHOOK_SIGNING_SECRET: 'testnet-a2u-webhook-secret-32-chars-03',
    CREDENTIAL_ENCRYPTION_KEY: 'testnet-a2u-cred-key-32-chars-00000004',
    ENABLE_CUSTODIAL_A2U_PAYOUTS: 'false',
    ENABLE_HIGH_VALUE_PAYMENTS: 'false',
    ENABLE_TESTNET_A2U_ELIGIBILITY: 'false',
    ...overrides,
  };
}

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const match = raw.match(/ptc_session=[^;]+/);
  return match ? match[0] : '';
}

async function withExpressServer<T>(
  app: http.RequestListener,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const baseUrl =
    addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : 'http://127.0.0.1';
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

interface FakeSdkRecorder {
  factory: PiA2uSdkFactory;
  created: Array<{ amount: number; uid: string; memo: string }>;
  submitted: string[];
  completed: Array<{ paymentId: string; txid: string }>;
  cancelled: string[];
  payments: Map<string, PaymentDTO>;
}

function createFakeSdkRecorder(options?: {
  onCreate?: (args: { amount: number; memo: string; metadata: object; uid: string }) => string;
  onGet?: (paymentId: string, current: PaymentDTO | undefined) => PaymentDTO;
  onSubmit?: (paymentId: string) => string;
  onComplete?: (paymentId: string, txid: string, current: PaymentDTO) => PaymentDTO;
  incompletePayments?: PaymentDTO[];
}): FakeSdkRecorder {
  let seq = 0;
  const created: Array<{ amount: number; uid: string; memo: string }> = [];
  const submitted: string[] = [];
  const completed: Array<{ paymentId: string; txid: string }> = [];
  const cancelled: string[] = [];
  const payments = new Map<string, PaymentDTO>();

  const factory: PiA2uSdkFactory = (apiKey, walletSeed) => {
    if (!apiKey || !walletSeed.startsWith('S')) {
      throw new Error('Invalid SDK credentials');
    }
    const client: PiBackendSdkClient = {
      async createPayment(args) {
        created.push({ amount: args.amount, uid: args.uid, memo: args.memo });
        const paymentId = options?.onCreate
          ? options.onCreate(args)
          : `pi_a2u_pay_${++seq}_${args.uid}`;
        const toAddress = `GUSER${args.uid.replace(/[^A-Z0-9]/gi, '').toUpperCase().padEnd(46, 'X').slice(0, 50)}`;
        payments.set(
          paymentId,
          makePaymentDto({
            identifier: paymentId,
            user_uid: args.uid,
            amount: args.amount,
            memo: args.memo,
            metadata: args.metadata as Record<string, unknown>,
            to_address: toAddress,
          })
        );
        return paymentId;
      },
      async getPayment(paymentId) {
        const cur = payments.get(paymentId);
        if (options?.onGet) return options.onGet(paymentId, cur);
        if (!cur) throw new Error(`Payment ${paymentId} not found`);
        return cur;
      },
      async submitPayment(paymentId) {
        submitted.push(paymentId);
        const txid = options?.onSubmit ? options.onSubmit(paymentId) : makeTxid(paymentId);
        const cur = payments.get(paymentId);
        if (cur) {
          payments.set(paymentId, {
            ...cur,
            status: { ...cur.status, transaction_verified: true },
            transaction: {
              txid,
              verified: true,
              _link: `https://blockexplorer.minepi.com/testnet/tx/${txid}`,
            },
          });
        }
        return txid;
      },
      async completePayment(paymentId, txid) {
        completed.push({ paymentId, txid });
        const cur = payments.get(paymentId) ?? makePaymentDto({ identifier: paymentId, user_uid: 'unknown' });
        const next = options?.onComplete
          ? options.onComplete(paymentId, txid, cur)
          : {
              ...cur,
              status: {
                ...cur.status,
                transaction_verified: true,
                developer_completed: true,
              },
              transaction: {
                txid,
                verified: true,
                _link: `https://blockexplorer.minepi.com/testnet/tx/${txid}`,
              },
            };
        payments.set(paymentId, next);
        return next;
      },
      async cancelPayment(paymentId) {
        cancelled.push(paymentId);
        const cur = payments.get(paymentId) ?? makePaymentDto({ identifier: paymentId, user_uid: 'unknown' });
        const next: PaymentDTO = {
          ...cur,
          status: { ...cur.status, cancelled: true },
        };
        payments.set(paymentId, next);
        return next;
      },
      async getIncompleteServerPayments() {
        return options?.incompletePayments ?? [];
      },
    };
    return client;
  };

  return { factory, created, submitted, completed, cancelled, payments };
}

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

async function setupNodeSuperAdmin(baseUrl: string, db: Database.Database) {
  const regRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: SUPER_ADMIN_EMAIL,
      password: SUPER_ADMIN_PASS,
      fullName: 'Authorized Super Admin',
      accountType: 'BUYER',
    }),
  });
  expect([200, 201]).toContain(regRes.status);
  db.prepare(
    "UPDATE users SET role = 'SUPER_ADMIN', email_verified = 1 WHERE LOWER(email) = LOWER(?)"
  ).run(SUPER_ADMIN_EMAIL);

  const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: SUPER_ADMIN_EMAIL,
      password: SUPER_ADMIN_PASS,
    }),
  });
  expect(loginRes.status).toBe(200);
  const cookie = extractSessionCookie(loginRes);
  const data = (await loginRes.json()) as { csrfToken: string; user: { id: string; role: string } };
  expect(data.user.role).toBe('SUPER_ADMIN');

  // Enable TOTP MFA on Super Admin account so governance PATCH /settings is permitted
  const mfaSetupRes = await fetch(`${baseUrl}/api/v1/auth/mfa/setup`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': data.csrfToken },
  });
  expect(mfaSetupRes.status).toBe(200);
  const { secret: mfaSecret } = (await mfaSetupRes.json()) as { secret: string };
  const mfaEnableRes = await fetch(`${baseUrl}/api/v1/auth/mfa/enable`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': data.csrfToken,
    },
    body: JSON.stringify({ code: generateTotpCode(mfaSecret) }),
  });
  expect(mfaEnableRes.status).toBe(200);

  return { cookie, csrf: data.csrfToken, userId: data.user.id, mfaSecret };
}

function insertVerifiedPioneerUser(
  db: Database.Database,
  opts: { id: string; piUid: string; piUsername: string; wallet?: string; role?: string }
) {
  db.prepare(
    `INSERT INTO users (
       id, email, password_hash, full_name, role, status, email_verified,
       pi_uid, pi_username, pi_wallet_address, pi_linked_at
     ) VALUES (?, ?, '', ?, ?, 'ACTIVE', 1, ?, ?, ?, datetime('now'))`
  ).run(
    opts.id,
    `${opts.piUsername}@pi-pioneer.test`,
    `Pioneer ${opts.piUsername}`,
    opts.role ?? 'BUYER',
    opts.piUid,
    opts.piUsername,
    opts.wallet ?? null
  );
}

describe('Testnet A2U 5-Unique-Wallet Eligibility & Mainnet Isolation Suite', () => {
  const originalEnvSnapshot = {
    PI_NETWORK_MODE: process.env.PI_NETWORK_MODE,
    PI_API_KEY: process.env.PI_API_KEY,
    PI_APP_ID: process.env.PI_APP_ID,
    PI_TESTNET_WALLET_PRIVATE_SEED: process.env.PI_TESTNET_WALLET_PRIVATE_SEED,
    PI_A2U_NODE_SERVICE_URL: process.env.PI_A2U_NODE_SERVICE_URL,
    PI_A2U_NODE_SERVICE_SECRET: process.env.PI_A2U_NODE_SERVICE_SECRET,
    ENABLE_TESTNET_A2U_ELIGIBILITY: process.env.ENABLE_TESTNET_A2U_ELIGIBILITY,
    ENABLE_CUSTODIAL_A2U_PAYOUTS: process.env.ENABLE_CUSTODIAL_A2U_PAYOUTS,
  };

  afterEach(() => {
    for (const [k, v] of Object.entries(originalEnvSnapshot)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('validates Stellar seed format, constructs real pi-backend PiNetwork client cleanly, and redacts seeds/secrets everywhere', () => {
    expect(isValidStellarSeedFormat(FAKE_TESTNET_SEED)).toBe(true);
    expect(isValidStellarSeedFormat(FAKE_INVALID_SEED)).toBe(false);
    expect(isValidStellarSeedFormat('S_TOO_SHORT')).toBe(false);

    // Instantiates the official pi-backend PiNetwork SDK client without throwing
    const sdkClient = defaultPiA2uSdkFactory(FAKE_PI_API_KEY, FAKE_TESTNET_SEED, {
      baseUrl: 'https://api.minepi.com',
    });
    expect(typeof sdkClient.createPayment).toBe('function');
    expect(typeof sdkClient.submitPayment).toBe('function');
    expect(typeof sdkClient.completePayment).toBe('function');
    expect(typeof sdkClient.getPayment).toBe('function');
    expect(typeof sdkClient.cancelPayment).toBe('function');
    expect(typeof sdkClient.getIncompleteServerPayments).toBe('function');

    // Secret redaction removes Stellar S... seeds and server credentials
    const rawMsg = `SDK failure with seed ${FAKE_TESTNET_SEED} and api key ${FAKE_PI_API_KEY}`;
    const redacted = redactSensitiveText(rawMsg);
    expect(redacted).not.toContain(FAKE_TESTNET_SEED);
    expect(redacted).not.toContain(FAKE_PI_API_KEY);

    const objRedacted = redactSecrets({
      walletPrivateSeed: FAKE_TESTNET_SEED,
      piApiKey: FAKE_PI_API_KEY,
      safeField: 'visible',
    });
    expect(objRedacted.walletPrivateSeed).toBe('[REDACTED]');
    expect(objRedacted.piApiKey).toBe('[REDACTED]');
    expect(objRedacted.safeField).toBe('visible');
  });

  it('executes full 5-unique-wallet Testnet A2U flow via Pi-authenticated Pioneers with audit trail and progress tracking', async () => {
    await withEnv(
      {
        PI_NETWORK_MODE: 'testnet_live',
        PI_APP_ID: 'trade-connect-pi-bcay',
        PI_API_KEY: FAKE_PI_API_KEY,
        PI_TESTNET_WALLET_PRIVATE_SEED: FAKE_TESTNET_SEED,
        ENABLE_TESTNET_A2U_ELIGIBILITY: 'false',
        ENABLE_CUSTODIAL_A2U_PAYOUTS: 'false',
      },
      async () => {
        const db = openConfiguredDatabase(':memory:');
        const recorder = createFakeSdkRecorder();

        // Stub PiNetworkClient to simulate Pi /v2/me authentication for Pioneer #1
        const piClient = new PiNetworkClient({
          mode: 'testnet_live',
          apiKey: FAKE_PI_API_KEY,
        });
        piClient.verifyUserAccessToken = async (token: string) => ({
          uid: `live_uid_${token.slice(-8)}`,
          username: `pioneer_${token.slice(-8)}`,
          wallet_address: `GUSER_VERIFIED_${token.slice(-8).toUpperCase()}`,
        });

        const { app } = createApiApp({ db, piClient, piA2uSdkFactory: recorder.factory });

        await withExpressServer(app, async (baseUrl) => {
          const superAdmin = await setupNodeSuperAdmin(baseUrl, db);

          // Step 1: Must fail closed before Super Admin enables testnet_a2u_eligibility_enabled
          insertVerifiedPioneerUser(db, {
            id: 'usr_p2',
            piUid: 'live_uid_pioneer2',
            piUsername: 'pioneer2',
          });
          const blockedBeforeEnable = await fetch(`${baseUrl}/api/v1/admin/a2u/testnet/payouts`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Cookie: superAdmin.cookie,
              'X-CSRF-Token': superAdmin.csrf,
            },
            body: JSON.stringify({
              recipientUserId: 'usr_p2',
              amountPi: '0.25',
              memo: 'Test before gate enabled',
              reauthPassword: SUPER_ADMIN_PASS,
            }),
          });
          expect(blockedBeforeEnable.status).toBe(403);
          const blockedJson = (await blockedBeforeEnable.json()) as { error: string };
          expect(blockedJson.error).toBe('TESTNET_A2U_DISABLED');

          // Step 2: Enable Testnet A2U eligibility via Super Admin governance PATCH /settings
          const enableRes = await fetch(`${baseUrl}/api/v1/admin/settings`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Cookie: superAdmin.cookie,
              'X-CSRF-Token': superAdmin.csrf,
            },
            body: JSON.stringify({
              key: 'testnet_a2u_eligibility_enabled',
              value: 'true',
              reason: 'Enable 5-unique-wallet Testnet A2U eligibility payouts',
              reauthPassword: SUPER_ADMIN_PASS,
            }),
          });
          expect(enableRes.status).toBe(200);

          // Step 3: Authenticate Pioneer #1 via real /api/v1/auth/pi-sdk-login (/v2/me) endpoint
          const piLoginRes = await fetch(`${baseUrl}/api/v1/auth/pi-sdk-login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accessToken: 'pi_access_token_pioneer1' }),
          });
          expect(piLoginRes.status).toBe(200);
          const piLoginJson = (await piLoginRes.json()) as { user: { id: string; piUid: string } };
          expect(piLoginJson.user.piUid).toBe('live_uid_pioneer1');

          // Seed remaining 3 distinct verified Testnet Pioneers (total = 5 unique wallets)
          insertVerifiedPioneerUser(db, { id: 'usr_p3', piUid: 'live_uid_pioneer3', piUsername: 'pioneer3' });
          insertVerifiedPioneerUser(db, { id: 'usr_p4', piUid: 'live_uid_pioneer4', piUsername: 'pioneer4' });
          insertVerifiedPioneerUser(db, { id: 'usr_p5', piUid: 'live_uid_pioneer5', piUsername: 'pioneer5' });

          const recipients = [
            { id: piLoginJson.user.id, uid: 'live_uid_pioneer1' },
            { id: 'usr_p2', uid: 'live_uid_pioneer2' },
            { id: 'usr_p3', uid: 'live_uid_pioneer3' },
            { id: 'usr_p4', uid: 'live_uid_pioneer4' },
            { id: 'usr_p5', uid: 'live_uid_pioneer5' },
          ];

          for (let i = 0; i < recipients.length; i++) {
            const rec = recipients[i];
            const res = await fetch(`${baseUrl}/api/v1/admin/a2u/testnet/payouts`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Cookie: superAdmin.cookie,
                'X-CSRF-Token': superAdmin.csrf,
              },
              body: JSON.stringify({
                recipientUserId: rec.id,
                expectedPiUid: rec.uid,
                amountPi: '0.1',
                memo: `Eligibility wallet ${i + 1} of 5`,
                purpose: 'ELIGIBILITY_FIVE_WALLETS',
                idempotencyKey: `elig_wallet_key_${i + 1}`,
                reauthPassword: SUPER_ADMIN_PASS,
              }),
            });
            expect(res.status).toBe(201);
            const body = (await res.json()) as {
              idempotent: boolean;
              payout: {
                status: string;
                pi_a2u_payment_id: string;
                txid: string;
                from_address: string;
                to_address: string;
                recipient_pi_uid: string;
              };
              eligibilityProgress: {
                completedUniquePiUids: number;
                completedUniqueWallets: number;
                eligibleForMainnetWalletApplication: boolean;
              };
            };
            expect(body.idempotent).toBe(false);
            expect(body.payout.status).toBe('COMPLETED');
            expect(body.payout.pi_a2u_payment_id).toContain(rec.uid);
            expect(body.payout.txid).toHaveLength(64);
            expect(body.payout.from_address).toBeTruthy();
            expect(body.payout.to_address).toBeTruthy();
            expect(body.payout.recipient_pi_uid).toBe(rec.uid);
            expect(body.eligibilityProgress.completedUniquePiUids).toBe(i + 1);
          }

          // Step 4: Verify 5/5 eligibility threshold reached + audit chain valid + zero leaked secrets
          const statusRes = await fetch(`${baseUrl}/api/v1/admin/a2u/testnet/status`, {
            headers: { Cookie: superAdmin.cookie },
          });
          expect(statusRes.status).toBe(200);
          const statusJson = (await statusRes.json()) as {
            mainnetBlocked: boolean;
            readyForExecution: boolean;
            eligibilityProgress: {
              completedUniquePiUids: number;
              completedUniqueWallets: number;
              targetUniqueWallets: number;
              eligibleForMainnetWalletApplication: boolean;
              totalCompletedPayouts: number;
              totalCompletedPi: string;
            };
          };
          expect(statusJson.mainnetBlocked).toBe(false);
          expect(statusJson.readyForExecution).toBe(true);
          expect(statusJson.eligibilityProgress.completedUniquePiUids).toBe(5);
          expect(statusJson.eligibilityProgress.completedUniqueWallets).toBe(5);
          expect(statusJson.eligibilityProgress.targetUniqueWallets).toBe(5);
          expect(statusJson.eligibilityProgress.eligibleForMainnetWalletApplication).toBe(true);
          expect(statusJson.eligibilityProgress.totalCompletedPayouts).toBe(5);
          expect(statusJson.eligibilityProgress.totalCompletedPi).toBe('0.5');

          // Idempotent replay with same idempotencyKey returns 200 without creating a 2nd payment
          const replayRes = await fetch(`${baseUrl}/api/v1/admin/a2u/testnet/payouts`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Cookie: superAdmin.cookie,
              'X-CSRF-Token': superAdmin.csrf,
            },
            body: JSON.stringify({
              recipientUserId: 'usr_p2',
              amountPi: '0.1',
              memo: 'Eligibility wallet 2 of 5',
              purpose: 'ELIGIBILITY_FIVE_WALLETS',
              idempotencyKey: 'elig_wallet_key_2',
              reauthPassword: SUPER_ADMIN_PASS,
            }),
          });
          expect(replayRes.status).toBe(200);
          const replayJson = (await replayRes.json()) as { idempotent: boolean };
          expect(replayJson.idempotent).toBe(true);
          expect(recorder.created.length).toBe(5);
          expect(recorder.submitted.length).toBe(5);
          expect(recorder.completed.length).toBe(5);

          // Duplicate recipient for ELIGIBILITY_FIVE_WALLETS with new idempotency key is rejected (409)
          const dupRecipientRes = await fetch(`${baseUrl}/api/v1/admin/a2u/testnet/payouts`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Cookie: superAdmin.cookie,
              'X-CSRF-Token': superAdmin.csrf,
            },
            body: JSON.stringify({
              recipientUserId: 'usr_p2',
              amountPi: '0.1',
              memo: 'Duplicate recipient check',
              purpose: 'ELIGIBILITY_FIVE_WALLETS',
              idempotencyKey: 'elig_wallet_key_dup_attempt',
              reauthPassword: SUPER_ADMIN_PASS,
            }),
          });
          expect(dupRecipientRes.status).toBe(409);
          const dupRecipientJson = (await dupRecipientRes.json()) as { error: string };
          expect(dupRecipientJson.error).toBe('DUPLICATE_ELIGIBILITY_RECIPIENT');

          // Audit hash chain verification passes cleanly
          expect(verifyAuditLogChain(db).valid).toBe(true);

          // Public endpoints, status endpoints, DB audit logs, and DB payout rows never leak secrets
          const pubRes = await fetch(`${baseUrl}/api/v1/config/public`);
          const pubText = await pubRes.text();
          const statusText = JSON.stringify(statusJson);
          const auditDump = JSON.stringify(db.prepare('SELECT * FROM audit_logs').all());
          const payoutDump = JSON.stringify(db.prepare('SELECT * FROM testnet_a2u_payouts').all());
          for (const blob of [pubText, statusText, auditDump, payoutDump]) {
            expect(blob).not.toContain(FAKE_TESTNET_SEED);
            expect(blob).not.toContain(FAKE_PI_API_KEY);
          }
        });
        db.close();
      }
    );
  });

  it('prevents invalid recipients, fabricated completion, double-submission, and unsafe cancellation while supporting recovery', async () => {
    await withEnv(
      {
        PI_NETWORK_MODE: 'testnet_live',
        PI_API_KEY: FAKE_PI_API_KEY,
        PI_TESTNET_WALLET_PRIVATE_SEED: FAKE_TESTNET_SEED,
        ENABLE_TESTNET_A2U_ELIGIBILITY: 'true',
      },
      async () => {
        const db = openConfiguredDatabase(':memory:');
        runMigrations(db);
        db.prepare(
          "INSERT OR REPLACE INTO system_settings (key, value) VALUES ('testnet_a2u_eligibility_enabled', 'true')"
        ).run();

        db.prepare(
          `INSERT INTO users (id, email, password_hash, full_name, role, status, email_verified)
           VALUES ('admin_1', 'admin1@example.com', '', 'Admin 1', 'SUPER_ADMIN', 'ACTIVE', 1)`
        ).run();
        // User missing Pi UID, user with sandbox UID in testnet_live, and valid user
        db.prepare(
          `INSERT INTO users (id, email, password_hash, full_name, role, status, email_verified)
           VALUES ('usr_nopi', 'nopi@example.com', '', 'No Pi Auth', 'BUYER', 'ACTIVE', 1)`
        ).run();
        insertVerifiedPioneerUser(db, {
          id: 'usr_sandbox',
          piUid: 'sandbox_uid_spoofed',
          piUsername: 'sandbox_user',
        });
        insertVerifiedPioneerUser(db, {
          id: 'usr_fail_create',
          piUid: 'live_uid_failcreate',
          piUsername: 'failcreate',
        });
        insertVerifiedPioneerUser(db, {
          id: 'usr_mainnet_dto',
          piUid: 'live_uid_mainnetdto',
          piUsername: 'mainnetdto',
        });
        insertVerifiedPioneerUser(db, {
          id: 'usr_recover',
          piUid: 'live_uid_recover',
          piUsername: 'recoveruser',
        });
        insertVerifiedPioneerUser(db, {
          id: 'usr_cancel',
          piUid: 'live_uid_cancel',
          piUsername: 'canceluser',
        });

        let shouldFailComplete = true;
        let shouldFailSubmit = false;
        const recorder = createFakeSdkRecorder({
          onCreate: (args) => {
            if (args.uid === 'live_uid_failcreate') {
              throw new Error(`Horizon create error with seed ${FAKE_TESTNET_SEED}`);
            }
            return `pi_pay_${args.uid}`;
          },
          onGet: (paymentId, current) => {
            if (!current) throw new Error('Not found');
            if (paymentId === 'pi_pay_live_uid_mainnetdto') {
              return { ...current, network: 'Pi Network' };
            }
            return current;
          },
          onSubmit: (paymentId) => {
            if (shouldFailSubmit) {
              throw new Error('Stellar horizon tx_bad_seq');
            }
            return makeTxid(paymentId);
          },
          onComplete: (_paymentId, txid, current) => {
            if (shouldFailComplete) {
              throw new Error('Pi /complete transient 503');
            }
            return {
              ...current,
              status: { ...current.status, transaction_verified: true, developer_completed: true },
              transaction: { txid, verified: true, _link: '' },
            };
          },
        });

        const service = new PiA2uService(db, { sdkFactory: recorder.factory });

        // 1. Unauthenticated recipient rejected
        await expect(
          service.executeTestnetA2uPayout({
            recipientUserId: 'usr_nopi',
            amountStroops: 10_000_000,
            memo: 'No Pi auth test',
            initiatedByUserId: 'admin_1',
          })
        ).rejects.toMatchObject({ code: 'RECIPIENT_PI_AUTH_REQUIRED', httpStatus: 400 });

        // 2. Sandbox UID rejected in testnet_live
        await expect(
          service.executeTestnetA2uPayout({
            recipientUserId: 'usr_sandbox',
            amountStroops: 10_000_000,
            memo: 'Sandbox spoof test',
            initiatedByUserId: 'admin_1',
          })
        ).rejects.toMatchObject({ code: 'INVALID_TESTNET_RECIPIENT', httpStatus: 400 });

        // 3. Mismatched expectedPiUid rejected
        await expect(
          service.executeTestnetA2uPayout({
            recipientUserId: 'usr_recover',
            expectedPiUid: 'live_uid_wrong',
            amountStroops: 10_000_000,
            memo: 'Mismatch check',
            initiatedByUserId: 'admin_1',
          })
        ).rejects.toMatchObject({ code: 'RECIPIENT_UID_MISMATCH', httpStatus: 409 });

        // 4. createPayment failure marks FAILED and redacts leaked seed from error_message
        await expect(
          service.executeTestnetA2uPayout({
            recipientUserId: 'usr_fail_create',
            amountStroops: 10_000_000,
            memo: 'Create fail test',
            initiatedByUserId: 'admin_1',
          })
        ).rejects.toMatchObject({ code: 'PI_A2U_CREATE_FAILED' });
        const failedRow = db
          .prepare('SELECT status, txid, error_message FROM testnet_a2u_payouts WHERE recipient_user_id = ?')
          .get('usr_fail_create') as { status: string; txid: string | null; error_message: string };
        expect(failedRow.status).toBe('FAILED');
        expect(failedRow.txid).toBeNull();
        expect(failedRow.error_message).not.toContain(FAKE_TESTNET_SEED);

        // 5. Preflight rejects Mainnet PaymentDTO returned by API
        await expect(
          service.executeTestnetA2uPayout({
            recipientUserId: 'usr_mainnet_dto',
            amountStroops: 10_000_000,
            memo: 'Mainnet DTO check',
            initiatedByUserId: 'admin_1',
          })
        ).rejects.toMatchObject({ code: 'MAINNET_A2U_FORBIDDEN', httpStatus: 403 });

        // 6. completePayment failure keeps status TX_SUBMITTED with persisted txid (NEVER marks COMPLETED)
        let capturedPayoutId = '';
        try {
          await service.executeTestnetA2uPayout({
            recipientUserId: 'usr_recover',
            amountStroops: 10_000_000,
            memo: 'Recoverable payout test',
            idempotencyKey: 'recover_key_1',
            initiatedByUserId: 'admin_1',
          });
          throw new Error('Expected failure');
        } catch (err: unknown) {
          const e = err as { code: string; payoutId: string; txid: string };
          expect(e.code).toBe('PI_A2U_COMPLETE_FAILED');
          capturedPayoutId = e.payoutId;
          expect(e.txid).toHaveLength(64);
        }

        const submittedCountBeforeRecover = recorder.submitted.length;
        const inFlightRow = db
          .prepare('SELECT status, txid, pi_a2u_payment_id FROM testnet_a2u_payouts WHERE id = ?')
          .get(capturedPayoutId) as { status: string; txid: string; pi_a2u_payment_id: string };
        expect(inFlightRow.status).toBe('TX_SUBMITTED');
        expect(inFlightRow.txid).toHaveLength(64);

        // Duplicate payout attempt with same idempotencyKey blocks resubmission
        await expect(
          service.executeTestnetA2uPayout({
            recipientUserId: 'usr_recover',
            amountStroops: 10_000_000,
            memo: 'Recoverable payout test',
            idempotencyKey: 'recover_key_1',
            initiatedByUserId: 'admin_1',
          })
        ).rejects.toMatchObject({ code: 'DUPLICATE_PAYOUT_IN_FLIGHT', httpStatus: 409 });

        // Cancelling after txid exists is strictly forbidden (409)
        await expect(service.cancelPayout(capturedPayoutId, 'Attempt unsafe cancel')).rejects.toMatchObject({
          code: 'CANNOT_CANCEL_SUBMITTED_PAYOUT',
          httpStatus: 409,
        });

        // Recover completes existing txid WITHOUT calling submitPayment a second time!
        shouldFailComplete = false;
        const recovered = await service.recoverPayout(capturedPayoutId);
        expect(recovered.payout.status).toBe('COMPLETED');
        expect(recovered.payout.txid).toBe(inFlightRow.txid);
        expect(recorder.submitted.length).toBe(submittedCountBeforeRecover);

        // Cannot cancel once COMPLETED
        await expect(service.cancelPayout(capturedPayoutId, 'Attempt cancel after completion')).rejects.toMatchObject({
          code: 'CANNOT_CANCEL_COMPLETED_PAYOUT',
          httpStatus: 409,
        });

        // 7. Failed submitPayment (no txid on Pi) allows clean admin cancellation
        shouldFailSubmit = true;
        let cancelPayoutId = '';
        try {
          await service.executeTestnetA2uPayout({
            recipientUserId: 'usr_cancel',
            amountStroops: 10_000_000,
            memo: 'Unsubmitted cancel test',
            idempotencyKey: 'cancel_key_1',
            initiatedByUserId: 'admin_1',
          });
        } catch (err: unknown) {
          cancelPayoutId = (err as { payoutId: string }).payoutId;
        }
        const cancelled = await service.cancelPayout(cancelPayoutId, 'Submit failed cleanly; cancel before retry');
        expect(cancelled.status).toBe('CANCELLED');
        expect(recorder.cancelled).toContain('pi_pay_live_uid_cancel');

        // 8. Missing seed fails closed with 503 PI_A2U_WALLET_PROVISIONING_REQUIRED
        const serviceNoSeed = new PiA2uService(db, {
          env: { PI_NETWORK_MODE: 'testnet_live', PI_API_KEY: FAKE_PI_API_KEY },
        });
        insertVerifiedPioneerUser(db, {
          id: 'usr_noseed',
          piUid: 'live_uid_noseed',
          piUsername: 'noseed',
        });
        await expect(
          serviceNoSeed.executeTestnetA2uPayout({
            recipientUserId: 'usr_noseed',
            amountStroops: 10_000_000,
            memo: 'Missing seed fail closed',
            initiatedByUserId: 'admin_1',
          })
        ).rejects.toMatchObject({ code: 'PI_A2U_WALLET_PROVISIONING_REQUIRED', httpStatus: 503 });

        db.close();
      }
    );
  });

  it('enforces RBAC, step-up authentication, and strict Mainnet A2U isolation on Node & Worker', async () => {
    // Part A: Node Express RBAC + Step-up in testnet_live, then Mainnet block
    await withEnv(
      {
        PI_NETWORK_MODE: 'testnet_live',
        PI_API_KEY: FAKE_PI_API_KEY,
        PI_TESTNET_WALLET_PRIVATE_SEED: FAKE_TESTNET_SEED,
        ENABLE_TESTNET_A2U_ELIGIBILITY: 'true',
      },
      async () => {
        const db = openConfiguredDatabase(':memory:');
        const recorder = createFakeSdkRecorder();
        const { app } = createApiApp({ db, piA2uSdkFactory: recorder.factory });

        await withExpressServer(app, async (baseUrl) => {
          const superAdmin = await setupNodeSuperAdmin(baseUrl, db);

          // Register normal buyer
          const buyerRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: 'normal-buyer-a2u@example.com',
              password: 'BuyerPassword123!',
              fullName: 'Normal Buyer',
              accountType: 'BUYER',
            }),
          });
          const buyerCookie = extractSessionCookie(buyerRes);
          const buyerData = (await buyerRes.json()) as { csrfToken: string };

          // Non-admin blocked from viewing status and executing A2U
          const buyerStatusRes = await fetch(`${baseUrl}/api/v1/admin/a2u/testnet/status`, {
            headers: { Cookie: buyerCookie },
          });
          expect(buyerStatusRes.status).toBe(403);

          const buyerExecRes = await fetch(`${baseUrl}/api/v1/admin/a2u/testnet/payouts`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Cookie: buyerCookie,
              'X-CSRF-Token': buyerData.csrfToken,
            },
            body: JSON.stringify({
              recipientUserId: 'usr_x',
              amountPi: '0.1',
              memo: 'Unauthorized attempt',
            }),
          });
          expect(buyerExecRes.status).toBe(403);

          // Promote another user to ADMIN -> blocked from PATCH /settings, must pass step-up on A2U
          const adminRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: 'ops-admin-a2u@example.com',
              password: 'OpsAdminPassword123!',
              fullName: 'Ops Admin',
              accountType: 'BUYER',
            }),
          });
          expect([200, 201]).toContain(adminRes.status);
          db.prepare("UPDATE users SET role = 'ADMIN', email_verified = 1 WHERE email = ?").run(
            'ops-admin-a2u@example.com'
          );
          const adminLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: 'ops-admin-a2u@example.com',
              password: 'OpsAdminPassword123!',
            }),
          });
          const adminCookie = extractSessionCookie(adminLogin);
          const adminData = (await adminLogin.json()) as { csrfToken: string };

          // Non-Super-Admin cannot flip testnet_a2u_eligibility_enabled setting
          const opsSettingRes = await fetch(`${baseUrl}/api/v1/admin/settings`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Cookie: adminCookie,
              'X-CSRF-Token': adminData.csrfToken,
            },
            body: JSON.stringify({
              key: 'testnet_a2u_eligibility_enabled',
              value: 'true',
              reason: 'Ops escalation check',
              reauthPassword: 'OpsAdminPassword123!',
            }),
          });
          expect(opsSettingRes.status).toBe(403);

          // Admin A2U payout without step-up fails (403 STEP_UP_VERIFICATION_REQUIRED)
          insertVerifiedPioneerUser(db, {
            id: 'usr_rbac_target',
            piUid: 'live_uid_rbac',
            piUsername: 'rbactarget',
          });
          const noStepUpRes = await fetch(`${baseUrl}/api/v1/admin/a2u/testnet/payouts`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Cookie: adminCookie,
              'X-CSRF-Token': adminData.csrfToken,
            },
            body: JSON.stringify({
              recipientUserId: 'usr_rbac_target',
              amountPi: '0.1',
              memo: 'Missing step up check',
            }),
          });
          expect(noStepUpRes.status).toBe(403);
          const noStepUpJson = (await noStepUpRes.json()) as { error: string };
          expect(noStepUpJson.error).toBe('STEP_UP_VERIFICATION_REQUIRED');

          // Super Admin switching to Mainnet env blocks everything cleanly
          expect(superAdmin.cookie).toBeTruthy();
        });
        db.close();
      }
    );

    // Part B: Node Express Mainnet isolation (403 MAINNET_A2U_FORBIDDEN)
    await withEnv(
      {
        PI_NETWORK_MODE: 'mainnet',
        PI_APP_ID: 'trade-connect-pi-zq2q',
        PI_API_KEY: FAKE_PI_API_KEY,
        PI_TESTNET_WALLET_PRIVATE_SEED: FAKE_TESTNET_SEED,
        PI_A2U_NODE_SERVICE_SECRET: FAKE_NODE_SERVICE_SECRET,
        ENABLE_TESTNET_A2U_ELIGIBILITY: 'true',
        ENABLE_CUSTODIAL_A2U_PAYOUTS: 'true',
      },
      async () => {
        const db = openConfiguredDatabase(':memory:');
        const { app } = createApiApp({ db });

        await withExpressServer(app, async (baseUrl) => {
          const superAdmin = await setupNodeSuperAdmin(baseUrl, db);

          const statusRes = await fetch(`${baseUrl}/api/v1/admin/a2u/testnet/status`, {
            headers: { Cookie: superAdmin.cookie },
          });
          expect(statusRes.status).toBe(200);
          const status = (await statusRes.json()) as {
            piNetworkMode: string;
            mainnetBlocked: boolean;
            readyForExecution: boolean;
          };
          expect(status.piNetworkMode).toBe('mainnet');
          expect(status.mainnetBlocked).toBe(true);
          expect(status.readyForExecution).toBe(false);

          const blockedSetting = await fetch(`${baseUrl}/api/v1/admin/settings`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Cookie: superAdmin.cookie,
              'X-CSRF-Token': superAdmin.csrf,
            },
            body: JSON.stringify({
              key: 'testnet_a2u_eligibility_enabled',
              value: 'true',
              reason: 'Mainnet isolation check',
              reauthPassword: SUPER_ADMIN_PASS,
            }),
          });
          expect(blockedSetting.status).toBe(403);
          expect(((await blockedSetting.json()) as { error: string }).error).toBe('MAINNET_A2U_FORBIDDEN');

          const blockedPayout = await fetch(`${baseUrl}/api/v1/admin/a2u/testnet/payouts`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Cookie: superAdmin.cookie,
              'X-CSRF-Token': superAdmin.csrf,
            },
            body: JSON.stringify({
              recipientUserId: 'usr_any',
              amountPi: '0.1',
              memo: 'Mainnet blocked payout',
              reauthPassword: SUPER_ADMIN_PASS,
            }),
          });
          expect(blockedPayout.status).toBe(403);
          expect(((await blockedPayout.json()) as { error: string }).error).toBe('MAINNET_A2U_FORBIDDEN');

          // Internal Node A2U executor also rejects Mainnet + rejects unauthenticated calls
          const unauthInternal = await fetch(`${baseUrl}/api/v1/internal/a2u/incomplete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          });
          expect(unauthInternal.status).toBe(403);
        });
        db.close();
      }
    );
  });

  it('supports Worker D1 delegation over HTTPS HMAC to Node A2U executor and fails closed when unconfigured or on Mainnet', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const recorder = createFakeSdkRecorder({
      incompletePayments: [
        makePaymentDto({
          identifier: 'incomplete_srv_1',
          user_uid: 'live_uid_worker1',
          amount: 0.5,
        }),
      ],
    });

    await withEnv(
      {
        PI_NETWORK_MODE: 'testnet_live',
        PI_API_KEY: FAKE_PI_API_KEY,
        PI_TESTNET_WALLET_PRIVATE_SEED: FAKE_TESTNET_SEED,
        PI_A2U_NODE_SERVICE_SECRET: FAKE_NODE_SERVICE_SECRET,
      },
      async () => {
        const { app: nodeApp, db: nodeDb } = createApiApp({
          db: openConfiguredDatabase(':memory:'),
          piA2uSdkFactory: recorder.factory,
        });

        await withExpressServer(nodeApp, async (nodeBaseUrl) => {
          // 1. Worker without PI_A2U_NODE_SERVICE_URL fails closed (501 NODE_A2U_EXECUTOR_REQUIRED)
          const envNoDelegate = makeWorkerEnv(d1, { ENABLE_TESTNET_A2U_ELIGIBILITY: 'true' });
          const workerNoDelegate = createWorkerApp();
          const originHeaders = { Origin: 'https://testnet.pi-trade-connect.site' };

          // Register Super Admin on Worker D1
          const regRes = await workerNoDelegate.fetch(
            new Request('https://testnet.pi-trade-connect.site/api/v1/auth/register', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...originHeaders },
              body: JSON.stringify({
                email: SUPER_ADMIN_EMAIL,
                password: SUPER_ADMIN_PASS,
                fullName: 'Worker Super Admin',
                accountType: 'BUYER',
              }),
            }),
            envNoDelegate,
            {} as ExecutionContext
          );
          expect([200, 201]).toContain(regRes.status);
          sqlite
            .prepare("UPDATE users SET role = 'SUPER_ADMIN', email_verified = 1 WHERE LOWER(email) = LOWER(?)")
            .run(SUPER_ADMIN_EMAIL);

          const loginRes = await workerNoDelegate.fetch(
            new Request('https://testnet.pi-trade-connect.site/api/v1/auth/login', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...originHeaders },
              body: JSON.stringify({
                email: SUPER_ADMIN_EMAIL,
                password: SUPER_ADMIN_PASS,
              }),
            }),
            envNoDelegate,
            {} as ExecutionContext
          );
          expect(loginRes.status).toBe(200);
          const cookie = extractSessionCookie(loginRes);
          const { csrfToken } = (await loginRes.json()) as { csrfToken: string };

          // Enable TOTP MFA on Worker Super Admin so PATCH /settings governance is unlocked
          const workerMfaSetup = await workerNoDelegate.fetch(
            new Request('https://testnet.pi-trade-connect.site/api/v1/auth/mfa/setup', {
              method: 'POST',
              headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken, ...originHeaders },
            }),
            envNoDelegate,
            {} as ExecutionContext
          );
          expect(workerMfaSetup.status).toBe(200);
          const { secret: workerMfaSecret } = (await workerMfaSetup.json()) as { secret: string };
          const workerMfaEnable = await workerNoDelegate.fetch(
            new Request('https://testnet.pi-trade-connect.site/api/v1/auth/mfa/enable', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Cookie: cookie,
                'X-CSRF-Token': csrfToken,
                ...originHeaders,
              },
              body: JSON.stringify({ code: generateTotpCode(workerMfaSecret) }),
            }),
            envNoDelegate,
            {} as ExecutionContext
          );
          expect(workerMfaEnable.status).toBe(200);

          // Enable Testnet A2U setting in D1 first so delegation gate (501) is reached cleanly
          const patchRes = await workerNoDelegate.fetch(
            new Request('https://testnet.pi-trade-connect.site/api/v1/admin/settings', {
              method: 'PATCH',
              headers: {
                'Content-Type': 'application/json',
                Cookie: cookie,
                'X-CSRF-Token': csrfToken,
                ...originHeaders,
              },
              body: JSON.stringify({
                key: 'testnet_a2u_eligibility_enabled',
                value: 'true',
                reason: 'Enable Worker Testnet A2U eligibility',
                reauthPassword: SUPER_ADMIN_PASS,
              }),
            }),
            envNoDelegate,
            {} as ExecutionContext
          );
          expect(patchRes.status).toBe(200);

          // Seed verified Pioneer + Seller Merchant with unpaid ledger payout in Worker D1
          sqlite.prepare(
            `INSERT INTO users (id, email, password_hash, full_name, role, status, email_verified, pi_uid, pi_username, pi_linked_at)
             VALUES ('usr_worker_p1', 'wp1@example.com', '', 'Worker Pioneer 1', 'BUYER', 'ACTIVE', 1, 'live_uid_worker1', 'wpioneer1', datetime('now'))`
          ).run();

          const missingExecRes = await workerNoDelegate.fetch(
            new Request('https://testnet.pi-trade-connect.site/api/v1/admin/a2u/testnet/payouts', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Cookie: cookie,
                'X-CSRF-Token': csrfToken,
                ...originHeaders,
              },
              body: JSON.stringify({
                recipientUserId: 'usr_worker_p1',
                amountPi: '0.2',
                memo: 'Missing executor test',
                reauthPassword: SUPER_ADMIN_PASS,
              }),
            }),
            envNoDelegate,
            {} as ExecutionContext
          );
          expect(missingExecRes.status).toBe(501);
          expect(((await missingExecRes.json()) as { error: string }).error).toBe('NODE_A2U_EXECUTOR_REQUIRED');

          // 2. Worker WITH HTTPS-bridged Node A2U executor executes HMAC-signed delegation cleanly!
          const envWithDelegate = makeWorkerEnv(d1, {
            ENABLE_TESTNET_A2U_ELIGIBILITY: 'true',
            ENABLE_CUSTODIAL_A2U_PAYOUTS: 'true',
            PI_A2U_NODE_SERVICE_URL: 'https://internal-a2u-node.test',
            PI_A2U_NODE_SERVICE_SECRET: FAKE_NODE_SERVICE_SECRET,
          });
          const bridgedFetch: typeof fetch = (input, init) => {
            const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            const rewritten = rawUrl.replace('https://internal-a2u-node.test', nodeBaseUrl);
            return globalThis.fetch(rewritten, init);
          };
          const workerWithDelegate = createWorkerApp({ a2uFetch: bridgedFetch });

          const workerPayoutRes = await workerWithDelegate.fetch(
            new Request('https://testnet.pi-trade-connect.site/api/v1/admin/a2u/testnet/payouts', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Cookie: cookie,
                'X-CSRF-Token': csrfToken,
                ...originHeaders,
              },
              body: JSON.stringify({
                recipientUserId: 'usr_worker_p1',
                amountPi: '0.2',
                memo: 'Worker delegated A2U payout 1',
                purpose: 'ELIGIBILITY_FIVE_WALLETS',
                idempotencyKey: 'worker_delegated_1',
                reauthPassword: SUPER_ADMIN_PASS,
              }),
            }),
            envWithDelegate,
            {} as ExecutionContext
          );
          expect(workerPayoutRes.status).toBe(201);
          const workerPayoutJson = (await workerPayoutRes.json()) as {
            payout: { status: string; pi_a2u_payment_id: string; txid: string };
            eligibilityProgress: { completedUniquePiUids: number };
          };
          expect(workerPayoutJson.payout.status).toBe('COMPLETED');
          expect(workerPayoutJson.payout.txid).toHaveLength(64);
          expect(workerPayoutJson.eligibilityProgress.completedUniquePiUids).toBe(1);

          // Reconcile incomplete server payments works through Worker -> Node HMAC bridge
          const reconcileRes = await workerWithDelegate.fetch(
            new Request('https://testnet.pi-trade-connect.site/api/v1/admin/a2u/testnet/reconcile-incomplete', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Cookie: cookie,
                'X-CSRF-Token': csrfToken,
                ...originHeaders,
              },
              body: '{}',
            }),
            envWithDelegate,
            {} as ExecutionContext
          );
          expect(reconcileRes.status).toBe(200);
          const reconcileJson = (await reconcileRes.json()) as {
            incompletePayments: Array<{ identifier: string }>;
          };
          expect(reconcileJson.incompletePayments[0]?.identifier).toBe('incomplete_srv_1');

          // Seller AUTO_A2U payout through Worker -> Node settles ledger ONLY with real txid + pi_a2u_payment_id
          const merchReg = await workerWithDelegate.fetch(
            new Request('https://testnet.pi-trade-connect.site/api/v1/auth/register', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...originHeaders },
              body: JSON.stringify({
                email: 'seller-a2u@example.com',
                password: 'SellerPassword123!',
                fullName: 'Seller A2U',
                accountType: 'MERCHANT',
                businessName: 'Seller A2U Store',
              }),
            }),
            envWithDelegate,
            {} as ExecutionContext
          );
          expect([200, 201]).toContain(merchReg.status);
          const merchCookie = extractSessionCookie(merchReg);
          const merchData = (await merchReg.json()) as { csrfToken: string; user: { id: string } };
          const merchRow = sqlite
            .prepare('SELECT id FROM merchants WHERE user_id = ?')
            .get(merchData.user.id) as { id: string };
          sqlite
            .prepare("UPDATE users SET pi_uid = 'live_uid_seller1', pi_username = 'seller1', pi_linked_at = datetime('now') WHERE id = ?")
            .run(merchData.user.id);
          sqlite
            .prepare(
              `INSERT INTO orders (id, order_reference, merchant_id, buyer_user_id, buyer_email, subtotal_stroops, total_stroops, status)
               VALUES ('ord_a2u_1', 'PTC-A2U-1', ?, 'usr_worker_p1', 'wp1@example.com', 10000000, 10000000, 'PAID')`
            )
            .run(merchRow.id);
          sqlite
            .prepare(
              `INSERT INTO payments (id, order_id, merchant_id, pi_payment_id, network_environment, amount_stroops, status, idempotency_key, expires_at)
               VALUES ('pay_a2u_1', 'ord_a2u_1', ?, 'pi_buyer_1', 'TESTNET', 10000000, 'COMPLETED', 'idem_buyer_1', datetime('now', '+1 day'))`
            )
            .run(merchRow.id);
          sqlite
            .prepare(
              `INSERT INTO seller_payouts (id, merchant_id, order_id, payment_id, network_environment, gross_stroops, commission_stroops, net_payout_stroops, status, idempotency_key)
               VALUES ('sp_a2u_1', ?, 'ord_a2u_1', 'pay_a2u_1', 'TESTNET', 10000000, 500000, 9500000, 'READY_FOR_PAYOUT', 'sp_idem_a2u_1')`
            )
            .run(merchRow.id);

          const enableCustodialRes = await workerWithDelegate.fetch(
            new Request('https://testnet.pi-trade-connect.site/api/v1/admin/settings', {
              method: 'PATCH',
              headers: {
                'Content-Type': 'application/json',
                Cookie: cookie,
                'X-CSRF-Token': csrfToken,
                ...originHeaders,
              },
              body: JSON.stringify({
                key: 'custodial_a2u_payouts_enabled',
                value: 'true',
                reason: 'Enable Testnet custodial seller AUTO_A2U settlement test',
                reauthPassword: SUPER_ADMIN_PASS,
              }),
            }),
            envWithDelegate,
            {} as ExecutionContext
          );
          expect(enableCustodialRes.status).toBe(200);

          const autoPayoutRes = await workerWithDelegate.fetch(
            new Request('https://testnet.pi-trade-connect.site/api/v1/merchants/payouts/sp_a2u_1/request', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Cookie: merchCookie,
                'X-CSRF-Token': merchData.csrfToken,
                ...originHeaders,
              },
              body: JSON.stringify({ mode: 'AUTO_A2U' }),
            }),
            envWithDelegate,
            {} as ExecutionContext
          );
          expect(autoPayoutRes.status).toBe(200);
          const autoPayoutJson = (await autoPayoutRes.json()) as {
            status: string;
            payoutMethod: string;
            piA2uPaymentId: string;
            payoutTxid: string;
          };
          expect(autoPayoutJson.status).toBe('SETTLED');
          expect(autoPayoutJson.payoutMethod).toBe('PI_A2U_OFFICIAL');
          expect(autoPayoutJson.piA2uPaymentId).toBeTruthy();
          expect(autoPayoutJson.payoutTxid).toHaveLength(64);

          // 3. Worker in Mainnet blocks Testnet A2U + AUTO_A2U even if flags are set
          const mainnetWorkerEnv = makeWorkerEnv(d1, {
            APP_URL: 'https://pi-trade-connect.site',
            ALLOWED_ORIGINS: 'https://pi-trade-connect.site',
            PI_NETWORK_MODE: 'mainnet',
            PI_APP_ID: 'trade-connect-pi-zq2q',
            ENABLE_TESTNET_A2U_ELIGIBILITY: 'true',
            ENABLE_CUSTODIAL_A2U_PAYOUTS: 'true',
            PI_A2U_NODE_SERVICE_URL: 'https://internal-a2u-node.test',
            PI_A2U_NODE_SERVICE_SECRET: FAKE_NODE_SERVICE_SECRET,
          });
          const mainnetBlockedRes = await workerWithDelegate.fetch(
            new Request('https://pi-trade-connect.site/api/v1/admin/a2u/testnet/payouts', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Cookie: cookie,
                'X-CSRF-Token': csrfToken,
                Origin: 'https://pi-trade-connect.site',
              },
              body: JSON.stringify({
                recipientUserId: 'usr_worker_p1',
                amountPi: '0.2',
                memo: 'Mainnet worker block check',
                reauthPassword: SUPER_ADMIN_PASS,
              }),
            }),
            mainnetWorkerEnv,
            {} as ExecutionContext
          );
          expect(mainnetBlockedRes.status).toBe(403);
          expect(((await mainnetBlockedRes.json()) as { error: string }).error).toBe('MAINNET_A2U_FORBIDDEN');
        });
        nodeDb.close();
      }
    );
    sqlite.close();
  });
});
