import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import workerEntry, { createWorkerApp, runScheduledMaintenance } from '../../apps/worker/src/index.ts';
import {
  decryptSecretAsync,
  encryptSecretAsync,
  generateTotpCodeAsync,
  hashPasswordAsync,
  signHmacPayloadAsync,
  verifyHmacSignatureAsync,
  verifyPasswordAsync,
} from '../../apps/worker/src/crypto.ts';
import { buildConfigDiagnostics, loadWorkerConfig } from '../../apps/worker/src/config.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';
import { decryptSecret, encryptSecret, hashPassword } from '../../packages/security/src/crypto.ts';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { runMigrations } from '../../packages/payment-core/src/migrate.ts';
import { exportSqliteToD1Sql } from '../../scripts/export-sqlite-to-d1.ts';

/**
 * Genuine SQLite-backed D1Database adapter executing the exact
 * `database/d1/migrations/0001..0007_*.sql` migrations for Worker testing.
 */
function createSqliteD1Adapter(): { db: Database.Database; d1: D1Database } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');

  const migrationsDir = path.resolve(process.cwd(), 'database/d1/migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  for (const f of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, f), 'utf8');
    sqlite.exec(sql);
  }

  function makePrepared(sql: string, boundArgs: unknown[] = []): D1PreparedStatement {
    const stmt: D1PreparedStatement = {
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
      raw: (async () => {
        return sqlite.prepare(sql).raw().all(...boundArgs);
      }) as D1PreparedStatement['raw'],
    };
    return stmt;
  }

  const d1: D1Database = {
    prepare(query: string) {
      return makePrepared(query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
      const tx = sqlite.transaction((stmts: D1PreparedStatement[]) => stmts);
      tx(statements);
      // Run sequentially inside explicit BEGIN/COMMIT
      sqlite.exec('BEGIN');
      try {
        for (const s of statements) {
          results.push(await s.run<T>());
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      sqlite.exec(query);
      return { count: 1, duration: 0.1 };
    },
    withSession() {
      return d1 as unknown as D1DatabaseSession;
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
  };

  return { db: sqlite, d1 };
}

function createMemoryKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      store.set(key, String(value));
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as unknown as KVNamespace;
}

function createMemoryR2(files: Record<string, string>): R2Bucket {
  return {
    async get(key: string) {
      if (!(key in files)) return null;
      const bytes = new TextEncoder().encode(files[key]);
      return {
        body: bytes,
        writeHttpMetadata(headers: Headers) {
          headers.set('etag', `"mock-${key}"`);
        },
      };
    },
  } as unknown as R2Bucket;
}

function createTestEnv(d1: D1Database, overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    DB: d1,
    KV_STORE: createMemoryKv(),
    STORAGE_BUCKET: createMemoryR2({
      'PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip': 'PK_TEST_ZIP_BYTES',
    }),
    ASSETS: {
      async fetch() {
        return new Response('<html>SPA</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      },
    } as unknown as Fetcher,
    ENVIRONMENT: 'production',
    APP_URL: 'https://pi-app.farhanfaiz-author.workers.dev',
    ALLOWED_ORIGINS: 'https://pi-app.farhanfaiz-author.workers.dev',
    WEBAUTHN_RP_ID: 'pi-app.farhanfaiz-author.workers.dev',
    WEBAUTHN_ORIGIN: 'https://pi-app.farhanfaiz-author.workers.dev',
    PI_NETWORK_MODE: 'testnet_sandbox',
    PI_API_BASE_URL: 'https://api.minepi.com/v2',
    SESSION_SECRET: '1'.repeat(64),
    COOKIE_SECRET: '2'.repeat(64),
    WEBHOOK_SIGNING_SECRET: '3'.repeat(64),
    CREDENTIAL_ENCRYPTION_KEY: '4'.repeat(64),
    ENABLE_CUSTODIAL_A2U_PAYOUTS: 'false',
    ENABLE_HIGH_VALUE_PAYMENTS: 'false',
    ...overrides,
  };
}

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  return raw.split(';')[0];
}

describe('Testnet owner provisioning end-to-end', () => {
  it('requires the armed Testnet database marker and atomically promotes, audits, revokes sessions, and consumes the marker', async () => {
    const { db, d1 } = createSqliteD1Adapter();
    const token = 'testnet-owner-provisioning-token-'.padEnd(48, 'x');
    const ownerId = 'usr_ad55f7ce4e034209ac11aa3f646561d5';
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const env = createTestEnv(d1, {
      APP_URL: 'https://testnet.pi-trade-connect.site',
      PI_APP_ID: 'trade-connect-pi-bcay',
      PI_NETWORK_MODE: 'testnet_live',
      TESTNET_OWNER_PROVISIONING_TOKEN: token,
    });

    db.prepare(
      "INSERT INTO users (id, email, password_hash, role, full_name, email_verified, mfa_enabled, mfa_secret, status) VALUES (?, ?, ?, 'BUYER', ?, 1, 1, ?, 'ACTIVE')"
    ).run(ownerId, 'author.farhanfaiz@gmail.com', 'test-password-hash', 'Platform Owner', totpSecret);

    const legacyId = 'usr_9c4bda872b6b43589f30a6502b16072f';
    db.prepare(
      "INSERT INTO users (id, email, password_hash, role, full_name, email_verified, mfa_enabled, mfa_secret, status) VALUES (?, ?, ?, 'SUPER_ADMIN', ?, 1, 0, NULL, 'ACTIVE')"
    ).run(legacyId, 'alp128916@gmail.com', 'legacy-test-password-hash', 'Legacy Testnet Admin');
    db.prepare(
      "INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at) VALUES ('sess_legacy_admin_test', ?, 'legacy_admin_token_hash', 'legacy_admin_csrf', datetime('now', '+1 day'))"
    ).run(legacyId);
    db.prepare(
      "INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at) VALUES ('sess_owner_provision_test', ?, 'owner_provision_token_hash', 'owner_provision_csrf', datetime('now', '+1 day'))"
    ).run(ownerId);

    const endpoint = 'https://testnet.pi-trade-connect.site/api/v1/internal/owner-provision';
    const send = (authorization: string, mfaCode: string) =>
      workerEntry.fetch(
        new Request(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: authorization },
          body: JSON.stringify({ mfaCode }),
        }),
        env,
        {} as ExecutionContext
      );

    try {
      const validCode = await generateTotpCodeAsync(totpSecret);
      const unarmed = await send(`Bearer ${token}`, validCode);
      expect(unarmed.status).toBe(404);
      expect(db.prepare('SELECT role FROM users WHERE id = ?').get(ownerId)).toMatchObject({ role: 'BUYER' });

      db.prepare(
        "INSERT INTO system_settings (key, value, description) VALUES ('testnet_owner_provisioning_state', 'armed', 'One-time owner provisioning marker for canonical Testnet D1 only')"
      ).run();

      const promoted = await send(`Bearer ${token}`, validCode);
      expect(promoted.status).toBe(200);
      expect(await promoted.json()).toMatchObject({
        provisioned: true,
        role: 'SUPER_ADMIN',
        sessionsRevoked: 2,
        legacySuperAdminDemoted: true,
        legacyAccountId: legacyId,
        provisioningMarker: 'consumed',
      });
      expect(db.prepare('SELECT role, mfa_enabled FROM users WHERE id = ?').get(ownerId)).toMatchObject({
        role: 'SUPER_ADMIN',
        mfa_enabled: 1,
      });
      expect(db.prepare('SELECT role, email_verified, mfa_enabled FROM users WHERE id = ?').get(legacyId)).toMatchObject({
        role: 'BUYER',
        email_verified: 1,
        mfa_enabled: 0,
      });
      expect(db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE user_id = ?').get(legacyId)).toMatchObject({
        count: 0,
      });
      expect(db.prepare("SELECT COUNT(*) AS count FROM admin_actions WHERE action_type = 'SUPER_ADMIN_LEGACY_DEMOTED'").get()).toMatchObject({
        count: 1,
      });
      expect(db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE user_id = ?').get(ownerId)).toMatchObject({
        count: 0,
      });
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM admin_actions WHERE action_type = 'SUPER_ADMIN_OWNER_PROVISIONED'").get()
      ).toMatchObject({ count: 1 });
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'SUPER_ADMIN_OWNER_PROVISIONED'").get()
      ).toMatchObject({ count: 1 });
      expect(
        db.prepare("SELECT value FROM system_settings WHERE key = 'testnet_owner_provisioning_state'").get()
      ).toMatchObject({ value: 'consumed' });

      const repeated = await send(`Bearer ${token}`, validCode);
      expect(repeated.status).toBe(404);
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM admin_actions WHERE action_type = 'SUPER_ADMIN_OWNER_PROVISIONED'").get()
      ).toMatchObject({ count: 1 });
    } finally {
      db.close();
    }
  });
});


describe('Cloudflare Workers + Hono + D1 Full-Stack Suite', () => {
  it('maintains byte-for-byte cryptographic & password interoperability between Node/Express and Workers Web Crypto', async () => {
    const masterKey = '9'.repeat(64);
    const prevKey = process.env.CREDENTIAL_ENCRYPTION_KEY;
    process.env.CREDENTIAL_ENCRYPTION_KEY = masterKey;
    try {
      const nodeCiphertext = encryptSecret('whsec_interoperable_secret_01');
      const workerPlain = await decryptSecretAsync(nodeCiphertext, { CREDENTIAL_ENCRYPTION_KEY: masterKey });
      expect(workerPlain).toBe('whsec_interoperable_secret_01');

      const workerCiphertext = await encryptSecretAsync('TOTP_BASE32_SECRET_XYZ', {
        CREDENTIAL_ENCRYPTION_KEY: masterKey,
      });
      expect(decryptSecret(workerCiphertext)).toBe('TOTP_BASE32_SECRET_XYZ');
    } finally {
      if (prevKey === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY;
      else process.env.CREDENTIAL_ENCRYPTION_KEY = prevKey;
    }

    // Legacy scrypt SQLite hash verifies cleanly in Workers + native Workers PBKDF2 verifies cleanly
    const legacyScryptHash = hashPassword('StrongPassword123!');
    expect(legacyScryptHash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPasswordAsync('StrongPassword123!', legacyScryptHash)).toBe(true);
    expect(await verifyPasswordAsync('WrongPassword123!', legacyScryptHash)).toBe(false);

    const pbkdf2Hash = await hashPasswordAsync('WorkerPassword456!');
    expect(pbkdf2Hash.startsWith('pbkdf2$sha256$')).toBe(true);
    expect(await verifyPasswordAsync('WorkerPassword456!', pbkdf2Hash)).toBe(true);
    expect(await verifyPasswordAsync('WrongPassword456!', pbkdf2Hash)).toBe(false);

    // HMAC webhook signatures match Worker async verify
    const payload = JSON.stringify({ event: 'payment.completed', amountPi: '12.5' });
    const ts = Math.floor(Date.now() / 1000);
    const sig = await signHmacPayloadAsync('whsec_test', ts, payload);
    expect((await verifyHmacSignatureAsync('whsec_test', String(ts), `sha256=${sig}`, payload)).valid).toBe(true);
  });

  it('executes end-to-end auth, MFA, merchant catalog, WooCommerce payment, risk gates, audit chain, R2, and Cron on D1', async () => {
    const { db, d1 } = createSqliteD1Adapter();
    try {
      const env = createTestEnv(d1);

      // 1. Health & Public Config endpoints
      const healthRes = await workerEntry.fetch(new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/health'), env, {} as ExecutionContext);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        status: string;
        runtime: string;
        version: string;
        configReady: boolean;
        bindings: { d1: boolean; kv: boolean; r2: boolean };
        diagnostics: {
          errors: string[];
          warnings: string[];
          variables: Array<{ name: string; status: string; requiredInProduction: boolean; scope: string }>;
        };
      };
      expect(health.status).toBe('healthy');
      expect(health.runtime).toBe('cloudflare-workers-hono-d1');
      expect(health.version).toBe('1.0.1');
      expect(health.configReady).toBe(true);
      expect(health.bindings).toMatchObject({ d1: true, kv: true, r2: true });
      expect(health.diagnostics.errors).toEqual([]);
      expect(health.diagnostics.variables.map((variable) => variable.name)).toEqual(
        expect.arrayContaining([
          'SESSION_SECRET',
          'COOKIE_SECRET',
          'WEBHOOK_SIGNING_SECRET',
          'CREDENTIAL_ENCRYPTION_KEY',
          'PI_API_KEY',
        ])
      );
      expect(JSON.stringify(health.diagnostics)).not.toContain('1'.repeat(64));
      expect(JSON.stringify(health.diagnostics)).not.toContain('2'.repeat(64));
      expect(JSON.stringify(health.diagnostics)).not.toContain('3'.repeat(64));
      expect(JSON.stringify(health.diagnostics)).not.toContain('4'.repeat(64));

      // Missing API path returns explicit JSON 404 (never HTML SPA)
      const api404 = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/does-not-exist'),
        env,
        {} as ExecutionContext
      );
      expect(api404.status).toBe(404);
      expect(api404.headers.get('content-type')).toContain('application/json');

      // 2. ADMIN_BOOTSTRAP is removed (400); register sole authorized SUPER_ADMIN (author.farhanfaiz@gmail.com)
      const removedBootstrap = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'https://pi-app.farhanfaiz-author.workers.dev' },
          body: JSON.stringify({
            email: 'attacker@pitradeconnect.test',
            password: 'AdminPassword123!',
            fullName: 'Attacker',
            accountType: 'ADMIN_BOOTSTRAP',
          }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(removedBootstrap.status).toBe(400);

      const adminReg = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'https://pi-app.farhanfaiz-author.workers.dev' },
          body: JSON.stringify({
            email: 'author.farhanfaiz@gmail.com',
            password: 'AdminPassword123!',
            fullName: 'Platform Owner',
            accountType: 'BUYER',
          }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(adminReg.status).toBe(201);
      const adminRegJson = (await adminReg.json()) as { user: { id: string } };
      db.prepare("UPDATE users SET role = 'SUPER_ADMIN', email_verified = 1 WHERE id = ?").run(adminRegJson.user.id);
      const adminLogin = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'author.farhanfaiz@gmail.com', password: 'AdminPassword123!' }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(adminLogin.status).toBe(200);
      const adminCookie = extractSessionCookie(adminLogin);

      // 3. Register Merchant, enroll SVG-QR TOTP MFA, test CSRF + MFA login
      const merchReg = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'merchant@pitradeconnect.test',
            password: 'MerchantPassword123!',
            fullName: 'Atlas Electronics',
            accountType: 'MERCHANT',
            businessName: 'Atlas Electronics LLC',
            country: 'US',
          }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(merchReg.status).toBe(201);
      const merchRegData = (await merchReg.json()) as { user: { id: string; merchantId: string } };
      db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(merchRegData.user.id);
      const merchLogin = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'merchant@pitradeconnect.test', password: 'MerchantPassword123!' }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(merchLogin.status).toBe(200);
      const merchLoginData = (await merchLogin.json()) as { csrfToken: string };
      const merchCookie = extractSessionCookie(merchLogin);

      // CSRF protection check (missing X-CSRF-Token must fail with 403)
      const noCsrfRes = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/merchants/api-keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: merchCookie },
          body: JSON.stringify({ label: 'Blocked', environment: 'TESTNET' }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(noCsrfRes.status).toBe(403);

      // TOTP MFA Setup -> SVG data URL + verification
      const mfaSetupRes = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/auth/mfa/setup', {
          method: 'POST',
          headers: { Cookie: merchCookie, 'X-CSRF-Token': merchLoginData.csrfToken },
        }),
        env,
        {} as ExecutionContext
      );
      expect(mfaSetupRes.status).toBe(200);
      const mfaSetup = (await mfaSetupRes.json()) as { secret: string; qrCodeDataUrl: string };
      expect(mfaSetup.qrCodeDataUrl.startsWith('data:image/svg+xml;utf8,')).toBe(true);

      const totpCode = await generateTotpCodeAsync(mfaSetup.secret);
      const mfaEnableRes = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/auth/mfa/enable', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: merchCookie,
            'X-CSRF-Token': merchLoginData.csrfToken,
          },
          body: JSON.stringify({ code: totpCode }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(mfaEnableRes.status).toBe(200);

      // Create API key + Webhook + Product
      const keyRes = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/merchants/api-keys', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: merchCookie,
            'X-CSRF-Token': merchLoginData.csrfToken,
          },
          body: JSON.stringify({ label: 'WooCommerce Key', environment: 'TESTNET' }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(keyRes.status).toBe(201);
      const { apiKey } = (await keyRes.json()) as { apiKey: string };
      expect(apiKey.startsWith('ptc_test_')).toBe(true);

      const whRes = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/merchants/webhooks', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: merchCookie,
            'X-CSRF-Token': merchLoginData.csrfToken,
          },
          body: JSON.stringify({ url: 'https://merchant-store.example.com/wc-api/pi_trade_connect' }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(whRes.status).toBe(201);

      // Verify webhook secret is stored encrypted in D1
      const storedWh = db.prepare('SELECT signing_secret_enc FROM webhook_endpoints LIMIT 1').get() as {
        signing_secret_enc: string;
      };
      expect(storedWh.signing_secret_enc.startsWith('v1.')).toBe(true);

      // 4. WooCommerce Order via Bearer API Key -> 3-phase Pi Payment -> Ledger & Audit Chain
      const orderRes = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/commerce/orders', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            listingType: 'EXTERNAL_CART',
            externalOrderId: 'WC-CLOUDFLARE-101',
            externalAmountPi: '20',
            externalTitle: 'Cloudflare Worker Test Order #101',
            buyerEmail: 'buyer@pitradeconnect.test',
            sourcePlatform: 'WOOCOMMERCE',
          }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(orderRes.status).toBe(201);
      const { order } = (await orderRes.json()) as {
        order: { id: string; totalPi: string; guestCheckoutToken?: string };
      };
      expect(order.totalPi).toBe('20');
      expect(typeof order.guestCheckoutToken).toBe('string');

      const guestPayHeaders = {
        'Content-Type': 'application/json',
        'X-Guest-Checkout-Token': order.guestCheckoutToken!,
      };

      const piPaymentId = `pi_worker_${crypto.randomBytes(6).toString('hex')}`;
      const payCreateRes = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/payments/create', {
          method: 'POST',
          headers: { ...guestPayHeaders, 'Idempotency-Key': 'idem_worker_101' },
          body: JSON.stringify({ orderId: order.id, piPaymentId }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(payCreateRes.status).toBe(201);

      const approveRes = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/payments/approve', {
          method: 'POST',
          headers: guestPayHeaders,
          body: JSON.stringify({ piPaymentId }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(approveRes.status).toBe(200);

      const txid = `tx_cf_${crypto.randomBytes(10).toString('hex')}`;
      const completeRes = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/payments/complete', {
          method: 'POST',
          headers: guestPayHeaders,
          body: JSON.stringify({ piPaymentId, txid }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(completeRes.status).toBe(200);
      const compData = (await completeRes.json()) as {
        completed: boolean;
        orderStatus: string;
        receipt: { feePi: string };
      };
      expect(compData.completed).toBe(true);
      expect(compData.orderStatus).toBe('PAID');
      expect(compData.receipt.feePi).toBe('0.3'); // 1.50% FREE tier on 20 Pi

      // Verify Admin Overview sees intact immutable hash-chained audit_logs
      const adminOverviewRes = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/admin/overview', {
          headers: { Cookie: adminCookie },
        }),
        env,
        {} as ExecutionContext
      );
      expect(adminOverviewRes.status).toBe(200);
      const overview = (await adminOverviewRes.json()) as {
        chainVerification: { valid: boolean; totalEntries: number };
      };
      expect(overview.chainVerification.valid).toBe(true);
      expect(overview.chainVerification.totalEntries).toBeGreaterThanOrEqual(5);

      // 5. Strict separation: testnet_live rejects pi_sandbox_* IDs
      const liveApp = createWorkerApp();
      const liveEnv = createTestEnv(d1, {
        PI_NETWORK_MODE: 'testnet_live',
        PI_API_KEY: 'live_pi_server_key_for_unit_check_only_012345',
        PI_APP_ID: 'pi-trade-connect-testnet',
      });
      const sandboxBlocked = await liveApp.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/api/v1/payments/create', {
          method: 'POST',
          headers: guestPayHeaders,
          body: JSON.stringify({ orderId: order.id, piPaymentId: 'pi_sandbox_fake' }),
        }),
        liveEnv
      );
      expect(sandboxBlocked.status).toBe(400);
      const blockedJson = (await sandboxBlocked.json()) as { error: string };
      expect(blockedJson.error).toBe('SANDBOX_PAYLOAD_REJECTED_IN_LIVE_MODE');

      // 6. R2 Download route serves archive stream
      const dlRes = await workerEntry.fetch(
        new Request('https://pi-app.farhanfaiz-author.workers.dev/downloads/PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip'),
        env,
        {} as ExecutionContext
      );
      expect(dlRes.status).toBe(200);
      expect(await dlRes.text()).toBe('PK_TEST_ZIP_BYTES');

      // 7. Cron Trigger Maintenance expires stale PENDING payments and purges expired sessions
      db.prepare(
        `INSERT INTO payments (id, order_id, merchant_id, pi_payment_id, network_environment, amount_stroops, status, idempotency_key, expires_at)
         VALUES ('pay_stale_1', ?, ?, 'pi_stale_1', 'TESTNET', 10000000, 'PENDING', 'idem_stale_1', datetime('now', '-2 hours'))`
      ).run(order.id, merchRegData.user.merchantId);

      const cronSummary = await runScheduledMaintenance(env);
      expect(cronSummary.expiredPayments).toBe(1);
    } finally {
      db.close();
    }
  });

  it('treats Cloudflare Preview as production for security gates and reports missing secrets without leaking values', async () => {
    const previewEnv = {
      ENVIRONMENT: 'preview',
      APP_URL: 'https://b6be0b5a-pi-app.farhanfaiz-author.workers.dev',
      PI_NETWORK_MODE: 'testnet_live',
      PI_API_KEY: '',
      SESSION_SECRET: '',
      COOKIE_SECRET: '',
      WEBHOOK_SIGNING_SECRET: '',
      CREDENTIAL_ENCRYPTION_KEY: '',
    } as Partial<WorkerEnv>;

    const config = loadWorkerConfig(previewEnv);
    expect(config.environment).toBe('production');
    expect(config.isProduction).toBe(true);
    expect(config.securitySecretsReady).toBe(false);

    const report = await buildConfigDiagnostics(config, undefined, previewEnv);
    expect(report.overallReady).toBe(false);
    expect(report.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('SESSION_SECRET'),
        expect.stringContaining('COOKIE_SECRET'),
        expect.stringContaining('WEBHOOK_SIGNING_SECRET'),
        expect.stringContaining('CREDENTIAL_ENCRYPTION_KEY'),
        expect.stringContaining('PI_API_KEY'),
        expect.stringContaining('D1 binding "DB"'),
      ])
    );
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('SESSION_SECRET=');
    expect(serialized).not.toContain('COOKIE_SECRET=');
    expect(serialized).not.toContain('WEBHOOK_SIGNING_SECRET=');
    expect(serialized).not.toContain('CREDENTIAL_ENCRYPTION_KEY=');
    expect(serialized).not.toContain('PI_API_KEY=');
  });

  it('allows Cloudflare preview worker origins only when ENVIRONMENT=preview and blocks them in production', async () => {
    const { db, d1 } = createSqliteD1Adapter();
    try {
      const previewOrigin = 'https://pr2-pi-app.farhanfaiz-author.workers.dev';
      const untrustedOrigin = 'https://evil-phish.example.com';

      const previewEnv = createTestEnv(d1, {
        ENVIRONMENT: 'preview',
        APP_URL: 'https://pi-app.farhanfaiz-author.workers.dev',
        ALLOWED_ORIGINS: 'https://testnet.pi-trade-connect.site',
      });
      const previewCfg = loadWorkerConfig(previewEnv);
      expect(previewCfg.isPreview).toBe(true);
      expect(previewCfg.isProduction).toBe(true);

      const previewAllowed = await workerEntry.fetch(
        new Request('https://pr2-pi-app.farhanfaiz-author.workers.dev/api/v1/health', {
          headers: { Origin: previewOrigin },
        }),
        previewEnv,
        {} as ExecutionContext
      );
      expect(previewAllowed.status).toBe(200);
      expect(previewAllowed.headers.get('access-control-allow-origin')).toBe(previewOrigin);

      const previewBlocked = await workerEntry.fetch(
        new Request('https://pr2-pi-app.farhanfaiz-author.workers.dev/api/v1/health', {
          headers: { Origin: untrustedOrigin },
        }),
        previewEnv,
        {} as ExecutionContext
      );
      expect(previewBlocked.headers.get('access-control-allow-origin')).toBeNull();

      // Arbitrary *.workers.dev origins must NOT bypass preview CORS (no wildcard workers.dev allowlist)
      const otherWorkersDevBlocked = await workerEntry.fetch(
        new Request('https://pr2-pi-app.farhanfaiz-author.workers.dev/api/v1/health', {
          headers: { Origin: 'https://other-worker.farhanfaiz-author.workers.dev' },
        }),
        previewEnv,
        {} as ExecutionContext
      );
      expect(otherWorkersDevBlocked.headers.get('access-control-allow-origin')).toBeNull();

      const previewPreflight = await workerEntry.fetch(
        new Request('https://pr2-pi-app.farhanfaiz-author.workers.dev/api/v1/auth/me', {
          method: 'OPTIONS',
          headers: {
            Origin: previewOrigin,
            'Access-Control-Request-Method': 'POST',
          },
        }),
        previewEnv,
        {} as ExecutionContext
      );
      expect(previewPreflight.status).toBe(204);
      expect(previewPreflight.headers.get('access-control-allow-origin')).toBe(previewOrigin);
      expect(previewPreflight.headers.get('access-control-allow-credentials')).toBe('true');

      const prodEnv = createTestEnv(d1, {
        ENVIRONMENT: 'production',
        APP_URL: 'https://testnet.pi-trade-connect.site',
        ALLOWED_ORIGINS: 'https://testnet.pi-trade-connect.site',
      });
      const prodCfg = loadWorkerConfig(prodEnv);
      expect(prodCfg.isPreview).toBe(false);

      const prodBlocksPreviewOrigin = await workerEntry.fetch(
        new Request('https://testnet.pi-trade-connect.site/api/v1/health', {
          headers: { Origin: previewOrigin },
        }),
        prodEnv,
        {} as ExecutionContext
      );
      expect(prodBlocksPreviewOrigin.headers.get('access-control-allow-origin')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('audits Cloudflare Worker config readiness and verifies SQLite-to-D1 exporter produces clean D1 SQL', async () => {
    const { db, d1 } = createSqliteD1Adapter();
    try {
      const env = createTestEnv(d1, {
        PI_NETWORK_MODE: 'testnet_live',
        PI_API_KEY: '', // intentionally missing for error verification
      });
      const diag = await buildConfigDiagnostics(
        {
          environment: 'production',
          isProduction: true,
          isPreview: false,
          appUrl: 'https://pi-app.farhanfaiz-author.workers.dev',
          sessionSecret: '1'.repeat(64),
          cookieSecret: '2'.repeat(64),
          webhookSigningSecret: '3'.repeat(64),
          credentialEncryptionKeyConfigured: true,
          securitySecretsReady: true,
          allowedOrigins: ['https://pi-app.farhanfaiz-author.workers.dev'],
          webauthnOrigin: 'https://pi-app.farhanfaiz-author.workers.dev',
          webauthnRpId: 'pi-app.farhanfaiz-author.workers.dev',
          piNetworkMode: 'testnet_live',
          piApiBaseUrl: 'https://api.minepi.com/v2',
          piApiKey: '',
          piAppId: '',
          piOauthClientId: '',
          enableCustodialA2uPayouts: false,
          enableHighValuePayments: false,
          enableTestnetA2uEligibility: false,
          piA2uNodeServiceUrl: '',
          piA2uNodeServiceSecret: '',
          highValueThresholdStroops: 10_000_000_000,
          singleTxMaxStroops: 50_000_000_000,
          requireManualReviewAboveStroops: 5_000_000_000,
          viteApiBaseUrl: '',
        },
        d1,
        env
      );
      expect(diag.overallReady).toBe(false);
      expect(diag.errors.some((e) => e.includes('PI_API_KEY'))).toBe(true);
    } finally {
      db.close();
    }

    // Verify non-destructive SQLite -> D1 exporter on a real migrated SQLite file
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-d1-export-'));
    const sqliteFile = path.join(tmpDir, 'source.db');
    const outSqlFile = path.join(tmpDir, 'export.sql');
    try {
      const sourceDb = openConfiguredDatabase(sqliteFile);
      runMigrations(sourceDb);
      sourceDb.prepare(
        `INSERT INTO users (id, email, password_hash, role, full_name, email_verified)
         VALUES ('usr_export_1', 'exported@example.com', 'scrypt$16384$8$1$abc$def', 'BUYER', 'Exported Buyer', 1)`
      ).run();
      sourceDb.close();

      const summary = exportSqliteToD1Sql({ sqlitePath: sqliteFile, outPath: outSqlFile });
      expect(summary.totalRowsExported).toBeGreaterThanOrEqual(1);

      const { db: d1Sqlite } = createSqliteD1Adapter();
      const dumpedSql = fs.readFileSync(outSqlFile, 'utf8');
      d1Sqlite.exec(dumpedSql);
      const imported = d1Sqlite
        .prepare("SELECT email, full_name FROM users WHERE id = 'usr_export_1'")
        .get() as { email: string; full_name: string } | undefined;
      expect(imported?.email).toBe('exported@example.com');
      expect(imported?.full_name).toBe('Exported Buyer');
      d1Sqlite.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
