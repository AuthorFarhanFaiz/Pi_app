import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createApiApp } from '../../apps/api/src/app.ts';
import workerEntry from '../../apps/worker/src/index.ts';
import { generateTotpCodeAsync } from '../../apps/worker/src/crypto.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';
import { redactPossibleSecrets } from '../../packages/ai-core/src/service.ts';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { generateTotpCode } from '../../packages/security/src/crypto.ts';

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

function makeEnv(d1: D1Database): WorkerEnv {
  return {
    DB: d1,
    ENVIRONMENT: 'development',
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
  };
}

describe('Testnet Completion Security, RBAC & Concurrency Regression Suite', () => {
  it('enforces single authorized Super Admin governance, step-up MFA/password, user role promotion/demotion with session revocation on Worker+D1', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeEnv(d1);
    const call = (p: string, init: RequestInit = {}) =>
      workerEntry.fetch(new Request(`https://pi-app.farhanfaiz-author.workers.dev${p}`, init), env, {} as ExecutionContext);

    try {
      // 1. Register candidate accounts
      const ownerRes = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'Author.FarhanFaiz@gmail.com', // mixed case normalized
          password: 'OwnerPassword123!',
          fullName: 'Farhan Faiz',
          accountType: 'BUYER',
        }),
      });
      expect(ownerRes.status).toBe(201);
      const ownerCookie = ownerRes.headers.get('set-cookie')!.split(';')[0];
      const ownerJson = (await ownerRes.json()) as { csrfToken: string; user: { id: string } };

      const buyerRes = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'governance-buyer@example.com',
          password: 'BuyerPassword123!',
          fullName: 'Gov Buyer',
          accountType: 'BUYER',
        }),
      });
      expect(buyerRes.status).toBe(201);
      const buyerCookie = buyerRes.headers.get('set-cookie')!.split(';')[0];
      const buyerJson = (await buyerRes.json()) as { user: { id: string } };

      const merchRes = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'governance-merchant@example.com',
          password: 'MerchPassword123!',
          fullName: 'Gov Merchant',
          accountType: 'MERCHANT',
          businessName: 'Gov Locked Store',
        }),
      });
      expect(merchRes.status).toBe(201);
      const merchJson = (await merchRes.json()) as { user: { id: string } };

      // 2. Non-authorized SUPER_ADMIN email is blocked even if DB row is manually tampered
      sqlite.prepare("UPDATE users SET role = 'SUPER_ADMIN', email_verified = 1 WHERE id = ?").run(buyerJson.user.id);
      const impostorUsers = await call('/api/v1/admin/users', { headers: { Cookie: buyerCookie } });
      expect(impostorUsers.status).toBe(403);
      expect(((await impostorUsers.json()) as { error: string }).error).toBe('SUPER_ADMIN_LOCKED');

      // 3. Unique partial index prevents a second SUPER_ADMIN row simultaneously
      expect(() => {
        sqlite.prepare("UPDATE users SET role = 'SUPER_ADMIN' WHERE id = ?").run(ownerJson.user.id);
      }).toThrow();

      // Restore buyer role & set sole authorized SUPER_ADMIN
      sqlite.prepare("UPDATE users SET role = 'BUYER' WHERE id = ?").run(buyerJson.user.id);
      sqlite.prepare("UPDATE users SET role = 'SUPER_ADMIN', email_verified = 0 WHERE id = ?").run(ownerJson.user.id);

      // Unverified email blocked
      const unverifiedRes = await call('/api/v1/admin/users', { headers: { Cookie: ownerCookie } });
      expect(unverifiedRes.status).toBe(403);
      expect(((await unverifiedRes.json()) as { error: string }).error).toBe('EMAIL_VERIFICATION_REQUIRED');

      sqlite.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(ownerJson.user.id);

      // Missing MFA blocked
      const noMfaRes = await call('/api/v1/admin/users', { headers: { Cookie: ownerCookie } });
      expect(noMfaRes.status).toBe(403);
      expect(((await noMfaRes.json()) as { error: string }).error).toBe('MFA_SETUP_REQUIRED');

      // Setup + enable MFA for authorized Super Admin
      const mfaSetupRes = await call('/api/v1/auth/mfa/setup', {
        method: 'POST',
        headers: { Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
      });
      const { secret } = (await mfaSetupRes.json()) as { secret: string };
      await call('/api/v1/auth/mfa/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({ code: await generateTotpCodeAsync(secret) }),
      });

      // 4. GET /api/v1/admin/users lists accounts safely without leaking password_hash or mfa_secret
      const usersListRes = await call('/api/v1/admin/users', { headers: { Cookie: ownerCookie } });
      expect(usersListRes.status).toBe(200);
      const usersRaw = await usersListRes.text();
      expect(usersRaw).not.toContain('password_hash');
      expect(usersRaw).not.toContain('mfa_secret');

      // 5. Mutating governance routes require step-up verification
      const missingStepUp = await call(`/api/v1/admin/users/${buyerJson.user.id}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({ role: 'ADMIN', reason: 'Missing step up check' }),
      });
      expect(missingStepUp.status).toBe(403);
      expect(((await missingStepUp.json()) as { error: string }).error).toBe('STEP_UP_VERIFICATION_REQUIRED');

      const badStepUp = await call(`/api/v1/admin/users/${buyerJson.user.id}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({ role: 'ADMIN', reason: 'Bad password test', reauthPassword: 'WrongPassword!' }),
      });
      expect(badStepUp.status).toBe(401);
      expect(((await badStepUp.json()) as { error: string }).error).toBe('INVALID_STEP_UP_CREDENTIALS');

      // Valid TOTP promotes buyer -> ADMIN and revokes buyer's existing session
      const promoteRes = await call(`/api/v1/admin/users/${buyerJson.user.id}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({
          role: 'ADMIN',
          reason: 'Promote trusted operations lead to ADMIN',
          mfaCode: await generateTotpCodeAsync(secret),
        }),
      });
      expect(promoteRes.status).toBe(200);
      expect(((await promoteRes.json()) as { role: string }).role).toBe('ADMIN');

      const buyerOldSessionMe = await call('/api/v1/auth/me', { headers: { Cookie: buyerCookie } });
      expect(((await buyerOldSessionMe.json()) as { authenticated: boolean }).authenticated).toBe(false);

      // Re-demote back using reauthPassword
      const demoteRes = await call(`/api/v1/admin/users/${buyerJson.user.id}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({
          role: 'BUYER',
          reason: 'Demote operations user back to BUYER',
          reauthPassword: 'OwnerPassword123!',
        }),
      });
      expect(demoteRes.status).toBe(200);
      expect(((await demoteRes.json()) as { role: string }).role).toBe('BUYER');

      // Cannot alter Super Admin or Merchant roles
      const superImmutable = await call(`/api/v1/admin/users/${ownerJson.user.id}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({ role: 'BUYER', reason: 'Cannot demote self', reauthPassword: 'OwnerPassword123!' }),
      });
      expect(superImmutable.status).toBe(403);
      expect(((await superImmutable.json()) as { error: string }).error).toBe('SUPER_ADMIN_IMMUTABLE');

      const merchantLocked = await call(`/api/v1/admin/users/${merchJson.user.id}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({ role: 'ADMIN', reason: 'Cannot convert merchant', reauthPassword: 'OwnerPassword123!' }),
      });
      expect(merchantLocked.status).toBe(409);
      expect(((await merchantLocked.json()) as { error: string }).error).toBe('MERCHANT_ROLE_LOCKED');
    } finally {
      sqlite.close();
    }
  });

  it('prevents oversell race conditions, duplicate transactions, unauthenticated guest-token bypasses, and unsafe URLs on Worker+D1', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeEnv(d1);
    const call = (p: string, init: RequestInit = {}) =>
      workerEntry.fetch(new Request(`https://pi-app.farhanfaiz-author.workers.dev${p}`, init), env, {} as ExecutionContext);

    try {
      const merchReg = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'race-merchant@example.com',
          password: 'MerchPassword123!',
          fullName: 'Race Seller',
          accountType: 'MERCHANT',
          businessName: 'Limited Inventory Store',
          websiteUrl: 'javascript:alert(1)', // rejected!
        }),
      });
      expect(merchReg.status).toBe(400);

      const merchOk = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'race-merchant@example.com',
          password: 'MerchPassword123!',
          fullName: 'Race Seller',
          accountType: 'MERCHANT',
          businessName: 'Limited Inventory Store',
          websiteUrl: 'https://store.example.com',
        }),
      });
      expect(merchOk.status).toBe(201);
      const merchCookie = merchOk.headers.get('set-cookie')!.split(';')[0];
      const merchJson = (await merchOk.json()) as { csrfToken: string; user: { merchantId: string } };

      // Unsafe storeUrl & imageUrl rejected
      const badStore = await call('/api/v1/merchants/stores', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
        body: JSON.stringify({ platform: 'CUSTOM', storeName: 'Bad', storeUrl: 'data:text/html,<script>' }),
      });
      expect(badStore.status).toBe(400);

      const badProd = await call('/api/v1/merchants/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
        body: JSON.stringify({
          sku: 'BAD-IMG',
          title: 'XSS Product',
          description: 'Invalid image scheme test item',
          categoryId: 'cat_electronics',
          pricePi: '5',
          stock: 1,
          imageUrl: 'javascript:alert(document.cookie)',
        }),
      });
      expect(badProd.status).toBe(400);

      // Valid product with stock = 1
      const prodRes = await call('/api/v1/merchants/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
        body: JSON.stringify({
          sku: 'SINGLE-1',
          title: 'Single Unit Hardware',
          description: 'Only one unit available in stock',
          categoryId: 'cat_electronics',
          pricePi: '5',
          stock: 1,
          imageUrl: 'https://cdn.example.com/item.jpg',
        }),
      });
      expect(prodRes.status).toBe(201);
      const { productId } = (await prodRes.json()) as { productId: string };

      // Two separate guest buyers create orders while stock is 1
      const o1Res = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'g1@example.com' }),
      });
      const o2Res = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'g2@example.com' }),
      });
      const { order: o1 } = (await o1Res.json()) as { order: { id: string; guestCheckoutToken: string } };
      const { order: o2 } = (await o2Res.json()) as { order: { id: string; guestCheckoutToken: string } };

      // Unauthorized order GET & payment creation without X-Guest-Checkout-Token fail (401)
      expect((await call(`/api/v1/commerce/orders/${o1.id}`)).status).toBe(401);
      expect((await call(`/api/v1/commerce/orders/${o1.id}`, { headers: { 'X-Guest-Checkout-Token': o1.guestCheckoutToken } })).status).toBe(200);
      expect(
        (
          await call('/api/v1/payments/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ orderId: o1.id, piPaymentId: 'pi_unauth_01' }),
          })
        ).status
      ).toBe(401);

      const h1 = { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': o1.guestCheckoutToken };
      const h2 = { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': o2.guestCheckoutToken };

      // Idempotency key replay must still be gated behind authorization
      expect(
        (
          await call('/api/v1/payments/create', {
            method: 'POST',
            headers: { ...h1, 'Idempotency-Key': 'idem_race_1' },
            body: JSON.stringify({ orderId: o1.id, piPaymentId: 'pi_race_1' }),
          })
        ).status
      ).toBe(201);
      expect(
        (
          await call('/api/v1/payments/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem_race_1' },
            body: JSON.stringify({ orderId: o1.id, piPaymentId: 'pi_race_1' }),
          })
        ).status
      ).toBe(401);

      // Active payment guard prevents creating a 2nd concurrent payment on o1
      const dupActiveRes = await call('/api/v1/payments/create', {
        method: 'POST',
        headers: h1,
        body: JSON.stringify({ orderId: o1.id, piPaymentId: 'pi_race_1_second' }),
      });
      expect(dupActiveRes.status).toBe(409);
      expect(((await dupActiveRes.json()) as { error: string }).error).toBe('ACTIVE_PAYMENT_EXISTS');

      expect((await call('/api/v1/payments/create', { method: 'POST', headers: h2, body: JSON.stringify({ orderId: o2.id, piPaymentId: 'pi_race_2' }) })).status).toBe(201);
      expect((await call('/api/v1/payments/approve', { method: 'POST', headers: h1, body: JSON.stringify({ piPaymentId: 'pi_race_1' }) })).status).toBe(200);
      expect((await call('/api/v1/payments/approve', { method: 'POST', headers: h2, body: JSON.stringify({ piPaymentId: 'pi_race_2' }) })).status).toBe(200);

      // Concurrent /complete on single-unit stock: strictly 1 succeeds (200) and 1 fails (409), stock never < 0
      const [c1, c2] = await Promise.all([
        call('/api/v1/payments/complete', { method: 'POST', headers: h1, body: JSON.stringify({ piPaymentId: 'pi_race_1', txid: 'tx_race_1_abc' }) }),
        call('/api/v1/payments/complete', { method: 'POST', headers: h2, body: JSON.stringify({ piPaymentId: 'pi_race_2', txid: 'tx_race_2_def' }) }),
      ]);
      const statuses = [c1.status, c2.status].sort();
      expect(statuses).toEqual([200, 409]);

      const invRow = sqlite.prepare('SELECT quantity_available FROM inventory WHERE product_id = ?').get(productId) as {
        quantity_available: number;
      };
      expect(invRow.quantity_available).toBe(0);

      // Replay /complete on already-paid order does NOT create duplicate transactions
      const replayComplete = await call('/api/v1/payments/complete', {
        method: 'POST',
        headers: h1,
        body: JSON.stringify({ piPaymentId: 'pi_race_1', txid: 'tx_race_1_abc' }),
      });
      expect([200, 409]).toContain(replayComplete.status);
      const txCount = sqlite.prepare('SELECT COUNT(*) AS c FROM transactions').get() as { c: number };
      expect(txCount.c).toBe(1);

      // Already-paid order rejects new /payments/create with 409 ORDER_NOT_PAYABLE
      const paidOrderId = c1.status === 200 ? o1.id : o2.id;
      const paidHeaders = c1.status === 200 ? h1 : h2;
      const alreadyPaidRes = await call('/api/v1/payments/create', {
        method: 'POST',
        headers: paidHeaders,
        body: JSON.stringify({ orderId: paidOrderId, piPaymentId: 'pi_after_paid' }),
      });
      expect(alreadyPaidRes.status).toBe(409);
      expect(((await alreadyPaidRes.json()) as { error: string }).error).toBe('ORDER_ALREADY_PAID');

      const unpaidOrderId = c1.status === 200 ? o2.id : o1.id;
      const unpaidHeaders = c1.status === 200 ? h2 : h1;
      sqlite.prepare("UPDATE orders SET status = 'CANCELLED' WHERE id = ?").run(unpaidOrderId);
      const cancelledRes = await call('/api/v1/payments/create', {
        method: 'POST',
        headers: unpaidHeaders,
        body: JSON.stringify({ orderId: unpaidOrderId, piPaymentId: 'pi_after_cancelled' }),
      });
      expect(cancelledRes.status).toBe(409);
      expect(((await cancelledRes.json()) as { error: string }).error).toBe('ORDER_NOT_PAYABLE');

      // Unsafe dispute evidence URL is rejected cleanly
      const badDispute = await call('/api/v1/payments/disputes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'bad_ev' },
        body: JSON.stringify({
          orderId: paidOrderId,
          reasonCategory: 'OTHER',
          description: 'Testing dispute evidence URL validation fails safely',
          evidence: 'Proof summary text',
          evidenceUrls: ['javascript:alert(1)'],
        }),
      });
      // Requires authentication first (401); check with registered buyer on Express below as well
      expect([400, 401]).toContain(badDispute.status);
    } finally {
      sqlite.close();
    }
  });

  it('enforces concurrent oversell prevention, Super Admin user governance, dispute evidence validation, and AI secret/length guards on Express', async () => {
    const db = openConfiguredDatabase(':memory:');
    const { app } = createApiApp({ db });
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      // AI secret redaction & input length checks
      const redacted = redactPossibleSecrets(
        'Test ptc_test_abc123456789 whsec_secret_abcdef012345 and otpauth://totp/Pi:user?secret=JBSWY3DPEHPK3PXP'
      );
      expect(redacted).not.toContain('ptc_test_abc123456789');
      expect(redacted).not.toContain('whsec_secret_abcdef012345');
      expect(redacted).not.toContain('otpauth://totp/');

      const longAiRes = await fetch(`${baseUrl}/api/v1/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'x'.repeat(4005) }),
      });
      expect(longAiRes.status).toBe(400);

      // Register sole Super Admin + Merchant + Buyer
      const ownerRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'author.farhanfaiz@gmail.com',
          password: 'OwnerPassword123!',
          fullName: 'Owner Super Admin',
          accountType: 'BUYER',
        }),
      });
      const ownerCookie = ownerRes.headers.get('set-cookie')!;
      const ownerJson = (await ownerRes.json()) as { csrfToken: string; user: { id: string } };
      db.prepare("UPDATE users SET role = 'SUPER_ADMIN', email_verified = 1 WHERE id = ?").run(ownerJson.user.id);
      const mfaSetupRes = await fetch(`${baseUrl}/api/v1/auth/mfa/setup`, {
        method: 'POST',
        headers: { Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
      });
      const { secret } = (await mfaSetupRes.json()) as { secret: string };
      await fetch(`${baseUrl}/api/v1/auth/mfa/enable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({ code: generateTotpCode(secret) }),
      });

      const merchRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'exp-race-merch@example.com',
          password: 'MerchPassword123!',
          fullName: 'Express Race Merch',
          accountType: 'MERCHANT',
          businessName: 'Express Limited Goods',
        }),
      });
      const merchCookie = merchRes.headers.get('set-cookie')!;
      const merchJson = (await merchRes.json()) as { csrfToken: string; user: { merchantId: string } };

      const buyerRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'exp-race-buyer@example.com',
          password: 'BuyerPassword123!',
          fullName: 'Express Buyer',
          accountType: 'BUYER',
        }),
      });
      const buyerCookie = buyerRes.headers.get('set-cookie')!;
      const buyerJson = (await buyerRes.json()) as { csrfToken: string; user: { id: string } };

      // User governance works on Express as well
      const promRes = await fetch(`${baseUrl}/api/v1/admin/users/${buyerJson.user.id}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({ role: 'ADMIN', reason: 'Express admin promote check', mfaCode: generateTotpCode(secret) }),
      });
      expect(promRes.status).toBe(200);
      await fetch(`${baseUrl}/api/v1/admin/users/${buyerJson.user.id}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({ role: 'BUYER', reason: 'Express admin demote check', reauthPassword: 'OwnerPassword123!' }),
      });

      // Product stock = 1 race test on Express
      const prodRes = await fetch(`${baseUrl}/api/v1/merchants/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
        body: JSON.stringify({
          sku: 'EXP-RACE-1',
          title: 'Express Single Unit',
          description: 'Single unit stock guard test',
          categoryId: 'cat_electronics',
          pricePi: '5',
          stock: 1,
        }),
      });
      const { productId } = (await prodRes.json()) as { productId: string };

      const o1 = ((await (await fetch(`${baseUrl}/api/v1/commerce/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'exp-race-buyer@example.com' }),
      })).json()) as { order: { id: string; guestCheckoutToken: string } }).order;

      const o2 = ((await (await fetch(`${baseUrl}/api/v1/commerce/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'other-guest@example.com' }),
      })).json()) as { order: { id: string; guestCheckoutToken: string } }).order;

      const h1 = { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': o1.guestCheckoutToken };
      const h2 = { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': o2.guestCheckoutToken };

      await fetch(`${baseUrl}/api/v1/payments/create`, { method: 'POST', headers: h1, body: JSON.stringify({ orderId: o1.id, piPaymentId: 'pi_exp_1' }) });
      await fetch(`${baseUrl}/api/v1/payments/create`, { method: 'POST', headers: h2, body: JSON.stringify({ orderId: o2.id, piPaymentId: 'pi_exp_2' }) });
      await fetch(`${baseUrl}/api/v1/payments/approve`, { method: 'POST', headers: h1, body: JSON.stringify({ piPaymentId: 'pi_exp_1' }) });
      await fetch(`${baseUrl}/api/v1/payments/approve`, { method: 'POST', headers: h2, body: JSON.stringify({ piPaymentId: 'pi_exp_2' }) });

      const [r1, r2] = await Promise.all([
        fetch(`${baseUrl}/api/v1/payments/complete`, { method: 'POST', headers: h1, body: JSON.stringify({ piPaymentId: 'pi_exp_1', txid: 'tx_exp_1_aaa' }) }),
        fetch(`${baseUrl}/api/v1/payments/complete`, { method: 'POST', headers: h2, body: JSON.stringify({ piPaymentId: 'pi_exp_2', txid: 'tx_exp_2_bbb' }) }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 409]);

      const stockRow = db.prepare('SELECT quantity_available FROM inventory WHERE product_id = ?').get(productId) as {
        quantity_available: number;
      };
      expect(stockRow.quantity_available).toBe(0);

      // Re-login buyer (previous session revoked when promoted/demoted) and verify unsafe dispute evidenceUrl rejection
      const loginBuyer = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'exp-race-buyer@example.com', password: 'BuyerPassword123!' }),
      });
      const freshBuyerCookie = loginBuyer.headers.get('set-cookie')!;
      const freshBuyerJson = (await loginBuyer.json()) as { csrfToken: string };
      void buyerCookie;

      const paidId = r1.status === 200 ? o1.id : o2.id;
      if (paidId === o1.id) {
        const badEv = await fetch(`${baseUrl}/api/v1/payments/disputes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: freshBuyerCookie, 'X-CSRF-Token': freshBuyerJson.csrfToken },
          body: JSON.stringify({
            orderId: paidId,
            reasonCategory: 'NON_DELIVERY',
            description: 'Checking javascript evidence URL rejection cleanly',
            evidence: 'Attachment screenshot',
            evidenceUrls: ['javascript:alert(1)'],
          }),
        });
        expect(badEv.status).toBe(400);
        expect(((await badEv.json()) as { error: string }).error).toBe('INVALID_EVIDENCE_URL');
      }

      // Verify suspended merchant is excluded from public listings
      const beforeSuspendListings = (await (await fetch(`${baseUrl}/api/v1/commerce/listings`)).json()) as {
        products: Array<{ id: string }>;
      };
      expect(beforeSuspendListings.products.some((p) => p.id === productId)).toBe(true);

      await fetch(`${baseUrl}/api/v1/admin/merchants/${merchJson.user.merchantId}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({ decision: 'SUSPENDED', notes: 'Hide suspended storefront listings' }),
      });
      const listingsRes = await fetch(`${baseUrl}/api/v1/commerce/listings`);
      const listingsJson = (await listingsRes.json()) as { products: Array<{ id: string }> };
      expect(listingsJson.products.some((p) => p.id === productId)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
});
