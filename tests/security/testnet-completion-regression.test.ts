import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createApiApp } from '../../apps/api/src/app.ts';
import workerEntry, { createWorkerApp } from '../../apps/worker/src/index.ts';
import { WorkerPiNetworkClient } from '../../apps/worker/src/pi-client.ts';
import { verifyAuditLogChain } from '../../apps/worker/src/security.ts';
import { generateTotpCodeAsync } from '../../apps/worker/src/crypto.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';
import { redactPossibleSecrets } from '../../packages/ai-core/src/service.ts';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { PiNetworkClient } from '../../packages/payment-core/src/pi-network-client.ts';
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
  it('fails closed when an immutable audit row has no hash proof', async () => {
    const { sqlite, d1 } = createWorkerD1();
    try {
      sqlite.prepare(
        `INSERT INTO audit_logs
          (id, action, entity_type, entity_id, metadata_json, nature_of_change, prev_hash, entry_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'aud_missing_hash',
        'TEST_AUDIT',
        'test',
        'test',
        '{}',
        'test audit row',
        'GENESIS_0000000000000000',
        '',
        '2026-12-26 00:00:00'
      );
      const result = await verifyAuditLogChain(d1);
      expect(result.valid).toBe(false);
      expect(result.brokenEntryId).toBe('aud_missing_hash');
      expect(result.brokenReason).toBe('MISSING_ENTRY_HASH');
    } finally {
      sqlite.close();
    }
  });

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

      // Session metadata is sensitive: require step-up, accept proof only in a POST body,
      // and never return internal session IDs, session tokens, or token hashes.
      const legacySessionGet = await call(`/api/v1/admin/users/${buyerJson.user.id}/sessions`, {
        headers: { Cookie: ownerCookie },
      });
      expect(legacySessionGet.status).toBe(404);

      const missingSessionStepUp = await call(`/api/v1/admin/users/${buyerJson.user.id}/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: ownerCookie,
          'X-CSRF-Token': ownerJson.csrfToken,
        },
        body: JSON.stringify({}),
      });
      expect(missingSessionStepUp.status).toBe(403);
      expect(((await missingSessionStepUp.json()) as { error: string }).error).toBe('STEP_UP_VERIFICATION_REQUIRED');

      const invalidSessionStepUp = await call(`/api/v1/admin/users/${buyerJson.user.id}/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: ownerCookie,
          'X-CSRF-Token': ownerJson.csrfToken,
        },
        body: JSON.stringify({ mfaCode: 'not-a-code' }),
      });
      expect(invalidSessionStepUp.status).toBe(401);
      expect(((await invalidSessionStepUp.json()) as { error: string }).error).toBe('INVALID_STEP_UP_CREDENTIALS');

      const stepUpCode = await generateTotpCodeAsync(secret, 1);
      const validSessionStepUp = await call(`/api/v1/admin/users/${buyerJson.user.id}/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: ownerCookie,
          'X-CSRF-Token': ownerJson.csrfToken,
        },
        body: JSON.stringify({ mfaCode: stepUpCode }),
      });
      expect(validSessionStepUp.status).toBe(200);
      const sessionInspection = (await validSessionStepUp.json()) as {
        sessions: Array<Record<string, unknown>>;
        activeSessionCount: number;
      };
      expect(sessionInspection.activeSessionCount).toBeGreaterThan(0);
      expect(sessionInspection.sessions[0]).toEqual(
        expect.objectContaining({
          created_at: expect.any(String),
          expires_at: expect.any(String),
        })
      );
      expect(sessionInspection.sessions[0]).toHaveProperty('ip_address');
      expect(sessionInspection.sessions[0]).toHaveProperty('user_agent');
      expect(sessionInspection.sessions[0]).not.toHaveProperty('id');
      expect(JSON.stringify(sessionInspection)).not.toMatch(/session[_-]?token|token[_-]?hash/i);
      expect(JSON.stringify(sessionInspection)).not.toContain('ptc_session');

      // The same TOTP time-step must not authorize a second privileged action.
      const replayedStepUp = await call(`/api/v1/admin/users/${buyerJson.user.id}/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: ownerCookie,
          'X-CSRF-Token': ownerJson.csrfToken,
        },
        body: JSON.stringify({ mfaCode: stepUpCode }),
      });
      expect(replayedStepUp.status).toBe(401);
      expect(((await replayedStepUp.json()) as { error: string }).error).toBe('INVALID_STEP_UP_CREDENTIALS');

      // The protected Super Admin account must not be inspectable through user governance,
      // even when the caller supplies valid fresh step-up proof.
      const protectedOwnerSessions = await call(`/api/v1/admin/users/${ownerJson.user.id}/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: ownerCookie,
          'X-CSRF-Token': ownerJson.csrfToken,
        },
        body: JSON.stringify({ reauthPassword: 'OwnerPassword123!' }),
      });
      expect(protectedOwnerSessions.status).toBe(403);
      expect(((await protectedOwnerSessions.json()) as { error: string }).error).toBe('SUPER_ADMIN_IMMUTABLE');

      // LOCKED is a supported governance state; reactivation does not restore revoked sessions.
      const lockBuyer = await call(`/api/v1/admin/users/${buyerJson.user.id}/status`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: ownerCookie,
          'X-CSRF-Token': ownerJson.csrfToken,
        },
        body: JSON.stringify({
          status: 'LOCKED',
          reason: 'Regression test account lock',
          reauthPassword: 'OwnerPassword123!',
        }),
      });
      expect(lockBuyer.status).toBe(200);
      expect(((await lockBuyer.json()) as { status: string }).status).toBe('LOCKED');

      const unlockBuyer = await call(`/api/v1/admin/users/${buyerJson.user.id}/status`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: ownerCookie,
          'X-CSRF-Token': ownerJson.csrfToken,
        },
        body: JSON.stringify({
          status: 'ACTIVE',
          reason: 'Regression test account reactivation',
          reauthPassword: 'OwnerPassword123!',
        }),
      });
      expect(unlockBuyer.status).toBe(200);
      expect(((await unlockBuyer.json()) as { status: string }).status).toBe('ACTIVE');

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
          reauthPassword: 'OwnerPassword123!',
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
        body: JSON.stringify({ role: 'ADMIN', reason: 'Express admin promote check', mfaCode: generateTotpCode(secret, 1) }),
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
        body: JSON.stringify({ decision: 'SUSPENDED', notes: 'Hide suspended storefront listings', reauthPassword: 'OwnerPassword123!' }),
      });
      const listingsRes = await fetch(`${baseUrl}/api/v1/commerce/listings`);
      const listingsJson = (await listingsRes.json()) as { products: Array<{ id: string }> };
      expect(listingsJson.products.some((p) => p.id === productId)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('upgrades 0001..0009 schemas non-destructively via 0010 and enables null-email Pi OAuth buyers across Worker+D1 and Express', async () => {
    // 1. Verify non-destructive 0009 -> 0010 migration on both D1 and Express SQLite schemas
    const preUpgradeSqlite = new Database(':memory:');
    preUpgradeSqlite.pragma('foreign_keys = ON');
    const migrationsDir = path.resolve(process.cwd(), 'database/d1/migrations');
    const migrationFiles = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));

    for (const f of migrationFiles.filter((name) => parseInt(name, 10) < 10)) {
      preUpgradeSqlite.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
    }

    preUpgradeSqlite
      .prepare(
        `INSERT INTO users (id, email, password_hash, role, full_name, email_verified)
         VALUES ('usr_pre_0010', 'legacy@example.com', 'hash_val', 'BUYER', 'Legacy Buyer', 1)`
      )
      .run();
    preUpgradeSqlite
      .prepare(
        `INSERT INTO merchants (id, user_id, business_name, legal_entity_type, country, support_email, verification_status, plan_tier)
         VALUES ('mer_pre_0010', 'usr_pre_0010', 'Legacy Shop', 'INDIVIDUAL', 'GLOBAL', 'legacy@example.com', 'VERIFIED', 'FREE')`
      )
      .run();
    preUpgradeSqlite
      .prepare(
        `INSERT INTO orders (id, order_reference, merchant_id, buyer_user_id, buyer_email, subtotal_stroops, discount_stroops, service_fee_stroops, total_stroops, status, source_platform)
         VALUES ('ord_pre_0010', 'PTC-LEGACY-1', 'mer_pre_0010', 'usr_pre_0010', 'legacy@example.com', 10000000, 0, 200000, 10000000, 'AWAITING_PAYMENT', 'DIRECT_WEB')`
      )
      .run();
    preUpgradeSqlite
      .prepare(
        `INSERT INTO payments (id, order_id, merchant_id, pi_payment_id, amount_stroops, status, network_environment, idempotency_key, expires_at)
         VALUES ('pay_pre_0010', 'ord_pre_0010', 'mer_pre_0010', 'pi_legacy_0010', 10000000, 'PENDING', 'TESTNET', 'idem_pre_0010', datetime('now', '+1 hour'))`
      )
      .run();

    const m0010 = fs.readFileSync(path.join(migrationsDir, '0010_pi_oauth_and_recovery.sql'), 'utf8');
    preUpgradeSqlite.exec(`BEGIN;\n${m0010}\nCOMMIT;`);
    const m0011 = fs.readFileSync(path.join(migrationsDir, '0011_auth_2fa_recovery.sql'), 'utf8');
    preUpgradeSqlite.exec(`BEGIN;\n${m0011}\nCOMMIT;`);

    const legacyUser = preUpgradeSqlite
      .prepare('SELECT email, password_hash, pi_wallet_address FROM users WHERE id = ?')
      .get('usr_pre_0010') as { email: string | null; password_hash: string | null; pi_wallet_address: string | null };
    expect(legacyUser.email).toBe('legacy@example.com');
    expect(legacyUser.password_hash).toBe('hash_val');
    expect(legacyUser.pi_wallet_address).toBeNull();

    // Ensure child records (merchants/orders/payments) were NOT dropped or cascaded by 0010 or 0011
    expect((preUpgradeSqlite.prepare('SELECT COUNT(*) as c FROM merchants').get() as { c: number }).c).toBe(1);
    expect((preUpgradeSqlite.prepare('SELECT COUNT(*) as c FROM orders').get() as { c: number }).c).toBe(1);
    expect((preUpgradeSqlite.prepare('SELECT COUNT(*) as c FROM payments').get() as { c: number }).c).toBe(1);
    expect(
      (preUpgradeSqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='password_reset_tokens'").get() as { name?: string } | undefined)?.name
    ).toBe('password_reset_tokens');
    const userCols = preUpgradeSqlite
      .prepare('PRAGMA table_info(users)')
      .all()
      .map((r) => (r as { name: string }).name);
    expect(userCols).toEqual(
      expect.arrayContaining(['mfa_pending_secret', 'mfa_last_used_step', 'mfa_recovery_codes_json', 'pi_linked_at'])
    );

    const legacyPayment = preUpgradeSqlite
      .prepare('SELECT local_settlement_status, recovery_attempts, pi_completed_at, last_recovery_error FROM payments WHERE id = ?')
      .get('pay_pre_0010') as {
      local_settlement_status: string;
      recovery_attempts: number;
      pi_completed_at: string | null;
      last_recovery_error: string | null;
    };
    expect(legacyPayment.local_settlement_status).toBe('NONE');
    expect(legacyPayment.recovery_attempts).toBe(0);
    expect(legacyPayment.pi_completed_at).toBeNull();
    expect(legacyPayment.last_recovery_error).toBeNull();
    preUpgradeSqlite.close();

    // 2. Full Worker+D1 Pi OAuth 2.0 + Null-email end-to-end compatibility + /pi-verify 409 check
    const { sqlite, d1 } = createWorkerD1();
    const env = makeEnv(d1);
    const call = (p: string, init: RequestInit = {}) =>
      workerEntry.fetch(new Request(`https://pi-app.farhanfaiz-author.workers.dev${p}`, init), env, {} as ExecutionContext);

    try {
      // Missing or mismatched OAuth state fails with 403 INVALID_OAUTH_STATE
      const missingCookieCallback = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_alpha_123456', state: 'state_that_was_never_issued_123456' }),
      });
      expect(missingCookieCallback.status).toBe(403);
      expect(((await missingCookieCallback.json()) as { error: string }).error).toBe('INVALID_OAUTH_STATE');

      const startRes = await call('/api/v1/auth/pi-oauth/start', { method: 'POST' });
      expect(startRes.status).toBe(200);
      const stateCookie = startRes.headers.get('set-cookie')!.split(';')[0];
      const { state, authorizeUrl, redirectUri } = (await startRes.json()) as {
        state: string;
        authorizeUrl: string;
        redirectUri: string;
      };
      expect(redirectUri).toBe('https://pi-app.farhanfaiz-author.workers.dev/signin/callback');
      const authUrlObj = new URL(authorizeUrl);
      expect(`${authUrlObj.origin}${authUrlObj.pathname}`).toBe('https://accounts.pinet.com/oauth/authorize');
      expect(authUrlObj.searchParams.get('scope')).toBe('username wallet_address');
      expect(authUrlObj.searchParams.get('scope')).not.toContain('payments');
      expect(authUrlObj.searchParams.get('redirect_uri')).toBe('https://pi-app.farhanfaiz-author.workers.dev/signin/callback');

      // Mismatched state against valid signed cookie fails with 403 (both success and error callbacks)
      const tamperedStateRes = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: stateCookie },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_alpha_123456', state: 'tampered_state_value_99999999' }),
      });
      expect(tamperedStateRes.status).toBe(403);

      const tamperedErrRes = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: stateCookie },
        body: JSON.stringify({ error: 'access_denied', state: 'tampered_state_value_99999999' }),
      });
      expect(tamperedErrRes.status).toBe(403);

      // Valid error callback passes state check, logs denial cleanly, and consumes state single-use
      const validErrRes = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: stateCookie },
        body: JSON.stringify({ error: 'access_denied', errorDescription: 'User cancelled', state }),
      });
      expect(validErrRes.status).toBe(400);
      const validErrJson = (await validErrRes.json()) as { error: string; stateValidated: boolean };
      expect(validErrJson.error).toBe('PI_OAUTH_PROVIDER_ERROR');
      expect(validErrJson.stateValidated).toBe(true);

      // Reusing the same state/cookie after error callback is rejected with 403 INVALID_OAUTH_STATE
      const reusedAfterErrRes = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: stateCookie },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_alpha_123456', state }),
      });
      expect(reusedAfterErrRes.status).toBe(403);
      expect(((await reusedAfterErrRes.json()) as { error: string }).error).toBe('INVALID_OAUTH_STATE');

      // Fresh start -> valid callback creates null-email, password-less BUYER
      const startOkRes = await call('/api/v1/auth/pi-oauth/start', { method: 'POST' });
      const okStateCookie = startOkRes.headers.get('set-cookie')!.split(';')[0];
      const { state: okState } = (await startOkRes.json()) as { state: string };

      const piToken = 'pi_sandbox_token_pioneer_oauth_001';
      const cbRes = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: okStateCookie },
        body: JSON.stringify({ accessToken: piToken, state: okState }),
      });
      expect(cbRes.status).toBe(200);
      const piSessionCookie = cbRes.headers.get('set-cookie')?.match(/ptc_session=[^;,]+/)?.[0] || '';
      expect(piSessionCookie).toMatch(/^ptc_session=/);
      const cbJson = (await cbRes.json()) as {
        csrfToken: string;
        isNewUser: boolean;
        user: { id: string; email: string | null; hasPassword: boolean; role: string; piUid: string; piUsername: string };
      };
      expect(cbJson.isNewUser).toBe(true);
      expect(cbJson.user.email).toBeNull();
      expect(cbJson.user.hasPassword).toBe(false);
      expect(cbJson.user.role).toBe('BUYER');

      const meRes = await call('/api/v1/auth/me', { headers: { Cookie: piSessionCookie } });
      expect(meRes.status).toBe(200);
      const meJson = (await meRes.json()) as { user: { email: string | null; hasPassword: boolean; piUid: string } };
      expect(meJson.user.email).toBeNull();
      expect(meJson.user.hasPassword).toBe(false);
      expect(meJson.user.piUid).toBe(cbJson.user.piUid);

      // Register a second email/password account and test /pi-verify 409 PI_IDENTITY_ALREADY_LINKED
      const otherReg = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'other-link-attempt@example.com',
          password: 'OtherPassword123!',
          fullName: 'Other User',
          accountType: 'BUYER',
        }),
      });
      const otherCookie = otherReg.headers.get('set-cookie')!.split(';')[0];
      const otherJson = (await otherReg.json()) as { csrfToken: string };
      const dupLinkRes = await call('/api/v1/auth/pi-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: otherCookie, 'X-CSRF-Token': otherJson.csrfToken },
        body: JSON.stringify({ accessToken: piToken }),
      });
      expect(dupLinkRes.status).toBe(409);
      expect(((await dupLinkRes.json()) as { error: string }).error).toBe('PI_IDENTITY_ALREADY_LINKED');

      // Dedicated native account linking requires CSRF + fresh password/TOTP step-up.
      const noStepUpLinkRes = await call('/api/v1/auth/pi-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: otherCookie, 'X-CSRF-Token': otherJson.csrfToken },
        body: JSON.stringify({ accessToken: piToken }),
      });
      expect(noStepUpLinkRes.status).toBe(403);
      expect(((await noStepUpLinkRes.json()) as { error: string }).error).toBe('STEP_UP_VERIFICATION_REQUIRED');

      const verifiedConflictLinkRes = await call('/api/v1/auth/pi-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: otherCookie, 'X-CSRF-Token': otherJson.csrfToken },
        body: JSON.stringify({ accessToken: piToken, reauthPassword: 'OtherPassword123!' }),
      });
      expect(verifiedConflictLinkRes.status).toBe(409);
      expect(((await verifiedConflictLinkRes.json()) as { error: string }).error).toBe('PI_IDENTITY_ALREADY_LINKED');

      // Pi-only buyer can checkout without buyerEmail, pay, view history, add private note, file dispute, check invoices
      const merchReg = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'pi-buyer-seller@example.com',
          password: 'SellerPassword123!',
          fullName: 'Pi Buyer Seller',
          accountType: 'MERCHANT',
          businessName: 'Zero Email Merch',
        }),
      });
      const merchCookie = merchReg.headers.get('set-cookie')!.split(';')[0];
      const merchJson = (await merchReg.json()) as { csrfToken: string };
      const prodRes = await call('/api/v1/merchants/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
        body: JSON.stringify({
          sku: 'NULL-EMAIL-1',
          title: 'Pi OAuth Buyer Product',
          description: 'Product purchasable by a null-email Pi OAuth buyer',
          categoryId: 'cat_electronics',
          pricePi: '4',
          stock: 3,
        }),
      });
      const { productId } = (await prodRes.json()) as { productId: string };

      const piOrderRes = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: piSessionCookie, 'X-CSRF-Token': cbJson.csrfToken },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1 }),
      });
      expect(piOrderRes.status).toBe(201);
      const { order: piOrder } = (await piOrderRes.json()) as { order: { id: string } };

      const piPayCreate = await call('/api/v1/payments/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: piSessionCookie, 'X-CSRF-Token': cbJson.csrfToken },
        body: JSON.stringify({ orderId: piOrder.id, piPaymentId: 'pi_oauth_null_email_1' }),
      });
      expect(piPayCreate.status).toBe(201);
      const { payment: createdPiPay } = (await piPayCreate.json()) as { payment: { id: string } };
      const piPayId = createdPiPay.id;
      expect(
        (
          await call('/api/v1/payments/approve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: piSessionCookie, 'X-CSRF-Token': cbJson.csrfToken },
            body: JSON.stringify({ piPaymentId: 'pi_oauth_null_email_1' }),
          })
        ).status
      ).toBe(200);
      expect(
        (
          await call('/api/v1/payments/complete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: piSessionCookie, 'X-CSRF-Token': cbJson.csrfToken },
            body: JSON.stringify({ piPaymentId: 'pi_oauth_null_email_1', txid: 'tx_oauth_null_email_001' }),
          })
        ).status
      ).toBe(200);

      expect((await call('/api/v1/commerce/invoices/me', { headers: { Cookie: piSessionCookie } })).status).toBe(200);
      const historyRes = await call('/api/v1/payments/history/me', { headers: { Cookie: piSessionCookie } });
      expect(historyRes.status).toBe(200);
      const historyJson = (await historyRes.json()) as { payments: Array<{ id: string }> };
      expect(historyJson.payments.some((p) => p.id === piPayId)).toBe(true);

      const noteRes = await call(`/api/v1/payments/${piPayId}/note`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: piSessionCookie, 'X-CSRF-Token': cbJson.csrfToken },
        body: JSON.stringify({ label: 'Hardware Order', note: 'Null-email buyer receipt note' }),
      });
      expect(noteRes.status).toBe(200);

      // Password-less user cannot bypass MFA disable without step-up verification
      const disableNoStepUp = await call('/api/v1/auth/mfa/disable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: piSessionCookie, 'X-CSRF-Token': cbJson.csrfToken },
        body: JSON.stringify({}),
      });
      expect(disableNoStepUp.status).toBe(403);
      expect(((await disableNoStepUp.json()) as { error: string }).error).toBe('STEP_UP_VERIFICATION_REQUIRED');

      // Null-email buyer can set initial password without currentPassword
      const setPwdRes = await call('/api/v1/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: piSessionCookie, 'X-CSRF-Token': cbJson.csrfToken },
        body: JSON.stringify({ newPassword: 'InitialPiUserPass123!' }),
      });
      expect(setPwdRes.status).toBe(200);
      expect(((await setPwdRes.json()) as { passwordSet: boolean }).passwordSet).toBe(true);

      // Null-email buyer can enroll MFA and shows up cleanly in Super Admin governance
      const mfaPiSetup = await call('/api/v1/auth/mfa/setup', {
        method: 'POST',
        headers: { Cookie: piSessionCookie, 'X-CSRF-Token': cbJson.csrfToken },
      });
      expect(mfaPiSetup.status).toBe(200);
      const { secret: piUserMfa } = (await mfaPiSetup.json()) as { secret: string };
      expect(
        (
          await call('/api/v1/auth/mfa/enable', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: piSessionCookie, 'X-CSRF-Token': cbJson.csrfToken },
            body: JSON.stringify({ code: await generateTotpCodeAsync(piUserMfa) }),
          })
        ).status
      ).toBe(200);

      // Re-playing the consumed success state/cookie is rejected with 403 INVALID_OAUTH_STATE
      const replaySuccessRes = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: okStateCookie },
        body: JSON.stringify({ accessToken: piToken, state: okState }),
      });
      expect(replaySuccessRes.status).toBe(403);
      expect(((await replaySuccessRes.json()) as { error: string }).error).toBe('INVALID_OAUTH_STATE');

      // Promote Pi-only user to ADMIN via Super Admin; MFA-enabled account must NOT bypass MFA on Pi OAuth
      const ownerReg = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'author.farhanfaiz@gmail.com',
          password: 'OwnerPassword123!',
          fullName: 'Farhan Owner',
          accountType: 'BUYER',
        }),
      });
      const ownerCookie = ownerReg.headers.get('set-cookie')!.split(';')[0];
      const ownerJson = (await ownerReg.json()) as { csrfToken: string; user: { id: string } };
      sqlite.prepare("UPDATE users SET role = 'SUPER_ADMIN', email_verified = 1 WHERE id = ?").run(ownerJson.user.id);
      const ownerMfaSetup = await call('/api/v1/auth/mfa/setup', {
        method: 'POST',
        headers: { Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
      });
      expect(ownerMfaSetup.status).toBe(200);
      const { secret: ownerMfaSecret } = (await ownerMfaSetup.json()) as { secret: string };
      expect(
        (
          await call('/api/v1/auth/mfa/enable', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
            body: JSON.stringify({ code: await generateTotpCodeAsync(ownerMfaSecret) }),
          })
        ).status
      ).toBe(200);

      const adminListRes = await call('/api/v1/admin/users', { headers: { Cookie: ownerCookie } });
      expect(adminListRes.status).toBe(200);
      const adminListJson = (await adminListRes.json()) as { users: Array<{ id: string; email: string | null }> };
      expect(adminListJson.users.find((u) => u.id === cbJson.user.id)?.email).toBeNull();

      const promotePiRes = await call(`/api/v1/admin/users/${cbJson.user.id}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
        body: JSON.stringify({
          role: 'ADMIN',
          reason: 'Promote Pi OAuth account cleanly',
          reauthPassword: 'OwnerPassword123!',
        }),
      });
      expect(promotePiRes.status).toBe(200);

      // Re-login without mfaCode fails with 401 MFA_REQUIRED
      const reStartNoMfa = await call('/api/v1/auth/pi-oauth/start', { method: 'POST' });
      const reCookieNoMfa = reStartNoMfa.headers.get('set-cookie')!.split(';')[0];
      const { state: reStateNoMfa } = (await reStartNoMfa.json()) as { state: string };
      const reCbNoMfa = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: reCookieNoMfa },
        body: JSON.stringify({ accessToken: piToken, state: reStateNoMfa }),
      });
      expect(reCbNoMfa.status).toBe(401);
      expect(((await reCbNoMfa.json()) as { error: string }).error).toBe('MFA_REQUIRED');

      // Re-login with valid MFA code succeeds & preserves ADMIN role
      const reStart = await call('/api/v1/auth/pi-oauth/start', { method: 'POST' });
      const reCookie = reStart.headers.get('set-cookie')!.split(';')[0];
      const { state: reState } = (await reStart.json()) as { state: string };
      const reCb = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: reCookie },
        body: JSON.stringify({
          accessToken: piToken,
          state: reState,
          mfaCode: await generateTotpCodeAsync(piUserMfa, 1),
        }),
      });
      expect(reCb.status).toBe(200);
      const reCbJson = (await reCb.json()) as { isNewUser: boolean; user: { role: string } };
      expect(reCbJson.isNewUser).toBe(false);
      expect(reCbJson.user.role).toBe('ADMIN');

      // Privileged accounts (SUPER_ADMIN & MERCHANT) cannot bypass password/2FA via Pi OAuth
      const superPiToken = 'pi_sandbox_token_super_admin_link_01';
      expect(
        (
          await call('/api/v1/auth/pi-verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
            body: JSON.stringify({ accessToken: superPiToken }),
          })
        ).status
      ).toBe(200);

      const superStart = await call('/api/v1/auth/pi-oauth/start', { method: 'POST' });
      const superCookie = superStart.headers.get('set-cookie')!.split(';')[0];
      const { state: superState } = (await superStart.json()) as { state: string };
      const superBlockedCb = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: superCookie },
        body: JSON.stringify({ accessToken: superPiToken, state: superState }),
      });
      expect(superBlockedCb.status).toBe(403);
      expect(((await superBlockedCb.json()) as { error: string }).error).toBe('PRIVILEGED_AUTH_REQUIRED');

      const merchPiToken = 'pi_sandbox_token_merchant_link_01';
      expect(
        (
          await call('/api/v1/auth/pi-verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
            body: JSON.stringify({ accessToken: merchPiToken }),
          })
        ).status
      ).toBe(200);

      const merchStart = await call('/api/v1/auth/pi-oauth/start', { method: 'POST' });
      const merchStateCookie = merchStart.headers.get('set-cookie')!.split(';')[0];
      const { state: merchState } = (await merchStart.json()) as { state: string };
      const merchBlockedCb = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchStateCookie },
        body: JSON.stringify({ accessToken: merchPiToken, state: merchState }),
      });
      expect(merchBlockedCb.status).toBe(403);
      expect(((await merchBlockedCb.json()) as { error: string }).error).toBe('PRIVILEGED_AUTH_REQUIRED');
    } finally {
      sqlite.close();
    }

    // 3. Express Pi OAuth parity check (official endpoint/scopes, error/replay checks, null-email buyer)
    const expDb = openConfiguredDatabase(':memory:');
    const { app: expApp } = createApiApp({ db: expDb });
    const expServer = await new Promise<http.Server>((resolve) => {
      const s = expApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const expUrl = `http://127.0.0.1:${(expServer.address() as { port: number }).port}`;
    try {
      const startExp = await fetch(`${expUrl}/api/v1/auth/pi-oauth/start`, { method: 'POST' });
      expect(startExp.status).toBe(200);
      const expStateCookie = startExp.headers.get('set-cookie')!.split(';')[0];
      const { state: expState, authorizeUrl: expAuthorizeUrl } = (await startExp.json()) as {
        state: string;
        authorizeUrl: string;
      };
      const expUrlObj = new URL(expAuthorizeUrl);
      expect(`${expUrlObj.origin}${expUrlObj.pathname}`).toBe('https://accounts.pinet.com/oauth/authorize');
      expect(expUrlObj.searchParams.get('scope')).toBe('username wallet_address');
      expect(expUrlObj.searchParams.get('scope')).not.toContain('payments');

      const cbExp = await fetch(`${expUrl}/api/v1/auth/pi-oauth/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: expStateCookie },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_express_user_001', state: expState }),
      });
      expect(cbExp.status).toBe(200);
      const cbExpJson = (await cbExp.json()) as { isNewUser: boolean; user: { email: string | null; hasPassword: boolean; role: string } };
      expect(cbExpJson.isNewUser).toBe(true);
      expect(cbExpJson.user.email).toBeNull();
      expect(cbExpJson.user.hasPassword).toBe(false);
      expect(cbExpJson.user.role).toBe('BUYER');

      const replayExp = await fetch(`${expUrl}/api/v1/auth/pi-oauth/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: expStateCookie },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_express_user_001', state: expState }),
      });
      expect(replayExp.status).toBe(403);
      expect(((await replayExp.json()) as { error: string }).error).toBe('INVALID_OAUTH_STATE');
    } finally {
      await new Promise<void>((resolve) => expServer.close(() => resolve()));
      expDb.close();
    }
  });

  it('prevents /approve concurrency corruption, enforces atomic multi-item inventory rollback, and recovers crash-interrupted /complete cleanly via /reconcile', async () => {
    const { sqlite, d1 } = createWorkerD1();
    let piCompleteBehavior: 'normal' | 'fail_on_reentry' = 'normal';
    let reconcilePiCompleted = false;
    let completeCallsCount = 0;

    class MockControlledWorkerPiClient extends WorkerPiNetworkClient {
      constructor() {
        super({ mode: 'testnet_live', apiKey: 'test_live_mock_key_0123456789' });
      }
      override isSandboxHarnessActive(): boolean {
        return false;
      }
      override async approvePayment(paymentId: string) {
        const payRow = sqlite
          .prepare('SELECT amount_stroops, order_id FROM payments WHERE pi_payment_id = ?')
          .get(paymentId) as { amount_stroops: number; order_id: string } | undefined;
        if (paymentId === 'pi_approve_race_001') {
          // Simulate a concurrent worker updating payment status right before our guarded UPDATE commits
          sqlite.prepare("UPDATE payments SET status = 'CANCELLED' WHERE pi_payment_id = ?").run(paymentId);
        }
        return {
          identifier: paymentId,
          user_uid: 'pi_uid_test_1',
          amount: (payRow?.amount_stroops ?? 50000000) / 10000000,
          memo: 'Race test',
          metadata: { orderId: String(payRow?.order_id || '') },
          from_address: 'G_FROM',
          to_address: 'G_TO',
          direction: 'user_to_app' as const,
          created_at: new Date().toISOString(),
          network: 'Pi Testnet' as const,
          status: {
            developer_approved: true,
            transaction_verified: false,
            developer_completed: false,
            cancelled: false,
            user_cancelled: false,
          },
          transaction: null,
        };
      }
      override async completePayment(paymentId: string, txid: string) {
        completeCallsCount += 1;
        if (piCompleteBehavior === 'fail_on_reentry') {
          throw new Error('Pi /complete must NOT be called twice after durable pi_completed_at checkpoint!');
        }
        const payRow = sqlite
          .prepare('SELECT amount_stroops, order_id FROM payments WHERE pi_payment_id = ?')
          .get(paymentId) as { amount_stroops: number; order_id: string } | undefined;
        return {
          identifier: paymentId,
          user_uid: 'pi_uid_test_1',
          amount: (payRow?.amount_stroops ?? 100000000) / 10000000,
          memo: 'Complete test',
          metadata: { orderId: String(payRow?.order_id || '') },
          from_address: 'G_FROM',
          to_address: 'G_TO',
          direction: 'user_to_app' as const,
          created_at: new Date().toISOString(),
          network: 'Pi Testnet' as const,
          status: {
            developer_approved: true,
            transaction_verified: true,
            developer_completed: true,
            cancelled: false,
            user_cancelled: false,
          },
          transaction: { txid, verified: true, _link: '' },
        };
      }
      override async getPayment(paymentId: string) {
        const payRow = sqlite
          .prepare('SELECT amount_stroops, pi_txid, order_id FROM payments WHERE pi_payment_id = ?')
          .get(paymentId) as { amount_stroops: number; pi_txid: string | null; order_id: string } | undefined;
        return {
          identifier: paymentId,
          user_uid: 'pi_uid_test_1',
          amount: (payRow?.amount_stroops ?? 100000000) / 10000000,
          memo: 'Reconcile test',
          metadata: { orderId: String(payRow?.order_id || '') },
          from_address: 'G_FROM',
          to_address: 'G_TO',
          direction: 'user_to_app' as const,
          created_at: new Date().toISOString(),
          network: 'Pi Testnet' as const,
          status: {
            developer_approved: true,
            transaction_verified: reconcilePiCompleted,
            developer_completed: reconcilePiCompleted,
            cancelled: false,
            user_cancelled: false,
          },
          transaction: reconcilePiCompleted
            ? { txid: payRow?.pi_txid || 'tx_reconcile_recovered_001', verified: true, _link: '' }
            : null,
        };
      }
    }

    const controlledClient = new MockControlledWorkerPiClient();
    const workerApp = createWorkerApp({ piClient: controlledClient });
    const env = makeEnv(d1);
    const call = (p: string, init: RequestInit = {}) =>
      workerApp.fetch(new Request(`https://pi-app.farhanfaiz-author.workers.dev${p}`, init), env, {} as ExecutionContext);

    try {
      // Register merchant & create two products (Item A stock=5, Item B stock=5 -> later B goes to 0)
      const merchRes = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'atomic-seller@example.com',
          password: 'SellerPassword123!',
          fullName: 'Atomic Seller',
          accountType: 'MERCHANT',
          businessName: 'Atomic Recovery Store',
        }),
      });
      const merchCookie = merchRes.headers.get('set-cookie')!.split(';')[0];
      const merchJson = (await merchRes.json()) as { csrfToken: string; user: { id: string; merchantId: string } };

      const pA = await call('/api/v1/merchants/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
        body: JSON.stringify({
          sku: 'ATOM-A',
          title: 'Atomic Item Alpha',
          description: 'Item A with ample stock for multi-item rollback verification',
          categoryId: 'cat_electronics',
          pricePi: '5',
          stock: 5,
        }),
      });
      const pB = await call('/api/v1/merchants/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
        body: JSON.stringify({
          sku: 'ATOM-B',
          title: 'Atomic Item Beta',
          description: 'Item B depleted atomically during settlement',
          categoryId: 'cat_electronics',
          pricePi: '5',
          stock: 1,
        }),
      });
      const { productId: itemA } = (await pA.json()) as { productId: string };
      const { productId: itemB } = (await pB.json()) as { productId: string };

      // A. /approve concurrency conflict returns 409 PAYMENT_STATE_CONFLICT without spurious FAILED event
      const raceOrdRes = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: itemA, quantity: 1, buyerEmail: 'race-app@example.com' }),
      });
      const { order: raceOrd } = (await raceOrdRes.json()) as { order: { id: string; guestCheckoutToken: string } };
      const raceHeaders = { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': raceOrd.guestCheckoutToken };
      await call('/api/v1/payments/create', {
        method: 'POST',
        headers: raceHeaders,
        body: JSON.stringify({ orderId: raceOrd.id, piPaymentId: 'pi_approve_race_001', payerPiUid: 'pi_uid_test_1' }),
      });

      const appConflictRes = await call('/api/v1/payments/approve', {
        method: 'POST',
        headers: raceHeaders,
        body: JSON.stringify({ piPaymentId: 'pi_approve_race_001' }),
      });
      expect(appConflictRes.status).toBe(409);
      expect(((await appConflictRes.json()) as { error: string }).error).toBe('PAYMENT_STATE_CONFLICT');
      const errEvents = sqlite
        .prepare("SELECT COUNT(*) as c FROM payment_events WHERE event_source = 'PI_APPROVE_ERROR'")
        .get() as { c: number };
      expect(errEvents.c).toBe(0);

      // B. Multi-item atomic rollback: order with itemA (stock=5) + itemB (stock=0) rejects with 409 and preserves itemA=5
      const multiOrdRes = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: itemA, quantity: 1, buyerEmail: 'multi@example.com' }),
      });
      const { order: multiOrd } = (await multiOrdRes.json()) as { order: { id: string; guestCheckoutToken: string } };
      sqlite
        .prepare(
          `INSERT INTO order_items (id, order_id, item_type, item_id, title, quantity, unit_price_stroops, line_total_stroops)
           VALUES ('oit_multi_b', ?, 'PRODUCT', ?, 'Atomic Item Beta', 1, 50000000, 50000000)`
        )
        .run(multiOrd.id, itemB);
      sqlite.prepare('UPDATE orders SET total_stroops = 100000000, subtotal_stroops = 100000000 WHERE id = ?').run(multiOrd.id);

      const multiHeaders = { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': multiOrd.guestCheckoutToken };
      await call('/api/v1/payments/create', {
        method: 'POST',
        headers: multiHeaders,
        body: JSON.stringify({ orderId: multiOrd.id, piPaymentId: 'pi_multi_rollback_1', payerPiUid: 'pi_uid_test_1' }),
      });
      await call('/api/v1/payments/approve', {
        method: 'POST',
        headers: multiHeaders,
        body: JSON.stringify({ piPaymentId: 'pi_multi_rollback_1' }),
      });
      // Deplete itemB right before /complete to test atomic multi-item rollback
      sqlite.prepare('UPDATE inventory SET quantity_available = 0 WHERE product_id = ?').run(itemB);

      const multiFail = await call('/api/v1/payments/complete', {
        method: 'POST',
        headers: multiHeaders,
        body: JSON.stringify({ piPaymentId: 'pi_multi_rollback_1', txid: 'tx_multi_rollback_001' }),
      });
      expect(multiFail.status).toBe(409);
      expect(((await multiFail.json()) as { error: string }).error).toBe('INSUFFICIENT_INVENTORY');
      expect((sqlite.prepare('SELECT quantity_available FROM inventory WHERE product_id = ?').get(itemA) as { quantity_available: number }).quantity_available).toBe(5);
      expect((sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(multiOrd.id) as { status: string }).status).toBe('AWAITING_PAYMENT');
      expect((sqlite.prepare('SELECT COUNT(*) as c FROM transactions').get() as { c: number }).c).toBe(0);

      // C. Crash-safe /complete boundary & authoritative /reconcile recovery
      // Restore itemB to 1, complete passes Pi /complete -> simulate local post-Pi crash (PI_COMPLETE_CONFIRMED / RECOVERY_REQUIRED)
      // Trigger a post-Pi inventory check constraint failure cleanly via recovery flow on a fresh payment:
      // Simulate Pi /complete already succeeded & recorded checkpoint, then local settlement failed once -> recovery_attempts = 1
      const recOrdRes = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: itemA, quantity: 1, buyerEmail: 'recover@example.com' }),
      });
      const { order: recOrd } = (await recOrdRes.json()) as { order: { id: string; guestCheckoutToken: string } };
      // Also attach itemB (still stock=0 temporarily) so pre-Pi or post-Pi can be simulated:
      sqlite.prepare('UPDATE inventory SET quantity_available = 1 WHERE product_id = ?').run(itemB);
      const recHeaders = { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': recOrd.guestCheckoutToken };
      await call('/api/v1/payments/create', {
        method: 'POST',
        headers: recHeaders,
        body: JSON.stringify({ orderId: recOrd.id, piPaymentId: 'pi_recovery_flow_1', payerPiUid: 'pi_uid_test_1' }),
      });
      await call('/api/v1/payments/approve', {
        method: 'POST',
        headers: recHeaders,
        body: JSON.stringify({ piPaymentId: 'pi_recovery_flow_1' }),
      });

      // Simulate crash right after Pi Platform confirmed /complete (pi_completed_at set, local status still APPROVED, settlement = RECOVERY_REQUIRED)
      sqlite
        .prepare(
          `UPDATE payments
           SET pi_txid = 'tx_recovery_flow_001',
               verified_by_pi_api = 1,
               pi_completed_at = datetime('now'),
               local_settlement_status = 'RECOVERY_REQUIRED',
               recovery_attempts = 1,
               last_recovery_error = 'Simulated worker timeout after Pi complete'
           WHERE pi_payment_id = 'pi_recovery_flow_1'`
        )
        .run();

      piCompleteBehavior = 'fail_on_reentry'; // Ensures recovery NEVER re-calls piClient.completePayment!
      const prevCompletes = completeCallsCount;

      // Mismatched txid during recovery is blocked cleanly with 409 TXID_MISMATCH_ON_RECOVERY
      const badTxRecovery = await call('/api/v1/payments/complete', {
        method: 'POST',
        headers: recHeaders,
        body: JSON.stringify({ piPaymentId: 'pi_recovery_flow_1', txid: 'tx_wrong_replacement_999' }),
      });
      expect(badTxRecovery.status).toBe(409);
      expect(((await badTxRecovery.json()) as { error: string }).error).toBe('TXID_MISMATCH_ON_RECOVERY');
      expect(completeCallsCount).toBe(prevCompletes);

      // Authoritative /reconcile settles RECOVERY_REQUIRED -> COMPLETED/SETTLED idempotently
      reconcilePiCompleted = true;
      const reconcileRes = await call('/api/v1/payments/pi_recovery_flow_1/reconcile', {
        method: 'POST',
        headers: { Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
      });
      expect(reconcileRes.status).toBe(200);
      const recJson = (await reconcileRes.json()) as {
        actionTaken: string;
        localStatus: string;
        localSettlementStatus: string;
      };
      expect(recJson.actionTaken).toBe('RECOVERED_COMPLETED');
      expect(recJson.localStatus).toBe('COMPLETED');
      expect(recJson.localSettlementStatus).toBe('SETTLED');

      // Verify single ledger entry & single stock decrement
      expect((sqlite.prepare('SELECT COUNT(*) as c FROM transactions').get() as { c: number }).c).toBe(1);
      expect((sqlite.prepare('SELECT quantity_available FROM inventory WHERE product_id = ?').get(itemA) as { quantity_available: number }).quantity_available).toBe(4);

      // Calling /complete or /reconcile again stays idempotent without re-calling Pi or double-charging stock
      const idempComplete = await call('/api/v1/payments/complete', {
        method: 'POST',
        headers: recHeaders,
        body: JSON.stringify({ piPaymentId: 'pi_recovery_flow_1', txid: 'tx_recovery_flow_001' }),
      });
      expect(idempComplete.status).toBe(200);
      expect(((await idempComplete.json()) as { idempotent: boolean }).idempotent).toBe(true);
      expect(completeCallsCount).toBe(prevCompletes);
      expect((sqlite.prepare('SELECT COUNT(*) as c FROM transactions').get() as { c: number }).c).toBe(1);
      expect((sqlite.prepare('SELECT quantity_available FROM inventory WHERE product_id = ?').get(itemA) as { quantity_available: number }).quantity_available).toBe(4);
    } finally {
      sqlite.close();
    }
  });

  it('enforces DB-level negative inventory constraint, concurrent /complete atomicity with audit hash integrity, and external-completion /complete recovery across Worker+D1 and Express', async () => {
    // 1. Worker+D1 concurrency & external-completion recovery
    const { sqlite, d1 } = createWorkerD1();
    let completeThrowsAlreadyCompleted = false;
    let externalCompletedTxid = '';

    class MockRaceWorkerPiClient extends WorkerPiNetworkClient {
      constructor() {
        super({ mode: 'testnet_live', apiKey: 'test_live_mock_key_0123456789' });
      }
      override isSandboxHarnessActive(): boolean {
        return false;
      }
      override async approvePayment(paymentId: string) {
        const payRow = sqlite
          .prepare('SELECT amount_stroops, order_id FROM payments WHERE pi_payment_id = ?')
          .get(paymentId) as { amount_stroops: number; order_id: string } | undefined;
        return {
          identifier: paymentId,
          user_uid: 'pi_uid_race_1',
          amount: (payRow?.amount_stroops ?? 50000000) / 10000000,
          memo: 'Concurrency test',
          metadata: { orderId: String(payRow?.order_id || '') },
          from_address: 'G_FROM',
          to_address: 'G_TO',
          direction: 'user_to_app' as const,
          created_at: new Date().toISOString(),
          network: 'Pi Testnet' as const,
          status: {
            developer_approved: true,
            transaction_verified: false,
            developer_completed: false,
            cancelled: false,
            user_cancelled: false,
          },
          transaction: null,
        };
      }
      override async completePayment(paymentId: string, txid: string) {
        if (completeThrowsAlreadyCompleted) {
          throw new Error('Pi /complete failed (400): Payment already completed externally');
        }
        const payRow = sqlite
          .prepare('SELECT amount_stroops, order_id FROM payments WHERE pi_payment_id = ?')
          .get(paymentId) as { amount_stroops: number; order_id: string } | undefined;
        return {
          identifier: paymentId,
          user_uid: 'pi_uid_race_1',
          amount: (payRow?.amount_stroops ?? 50000000) / 10000000,
          memo: 'Concurrency test',
          metadata: { orderId: String(payRow?.order_id || '') },
          from_address: 'G_FROM',
          to_address: 'G_TO',
          direction: 'user_to_app' as const,
          created_at: new Date().toISOString(),
          network: 'Pi Testnet' as const,
          status: {
            developer_approved: true,
            transaction_verified: true,
            developer_completed: true,
            cancelled: false,
            user_cancelled: false,
          },
          transaction: { txid, verified: true, _link: '' },
        };
      }
      override async getPayment(paymentId: string) {
        const payRow = sqlite
          .prepare('SELECT amount_stroops, order_id FROM payments WHERE pi_payment_id = ?')
          .get(paymentId) as { amount_stroops: number; order_id: string } | undefined;
        return {
          identifier: paymentId,
          user_uid: 'pi_uid_race_1',
          amount: (payRow?.amount_stroops ?? 50000000) / 10000000,
          memo: 'External recovery check',
          metadata: { orderId: String(payRow?.order_id || '') },
          from_address: 'G_FROM',
          to_address: 'G_TO',
          direction: 'user_to_app' as const,
          created_at: new Date().toISOString(),
          network: 'Pi Testnet' as const,
          status: {
            developer_approved: true,
            transaction_verified: Boolean(externalCompletedTxid),
            developer_completed: Boolean(externalCompletedTxid),
            cancelled: false,
            user_cancelled: false,
          },
          transaction: externalCompletedTxid ? { txid: externalCompletedTxid, verified: true, _link: '' } : null,
        };
      }
    }

    const workerApp = createWorkerApp({ piClient: new MockRaceWorkerPiClient() });
    const env = makeEnv(d1);
    const call = (p: string, init: RequestInit = {}) =>
      workerApp.fetch(new Request(`https://pi-app.farhanfaiz-author.workers.dev${p}`, init), env, {} as ExecutionContext);

    try {
      const merchRes = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'race-guard-seller@example.com',
          password: 'SellerPassword123!',
          fullName: 'Race Guard Seller',
          accountType: 'MERCHANT',
          businessName: 'Race Guard Shop',
        }),
      });
      const merchCookie = merchRes.headers.get('set-cookie')!.split(';')[0];
      const merchJson = (await merchRes.json()) as { csrfToken: string };

      const pRes = await call('/api/v1/merchants/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
        body: JSON.stringify({
          sku: 'CHECK-INV-1',
          title: 'Strict Stock Product',
          description: 'Verifies DB CHECK constraint and concurrent /complete atomicity',
          categoryId: 'cat_electronics',
          pricePi: '5',
          stock: 2,
        }),
      });
      const { productId } = (await pRes.json()) as { productId: string };

      // Database-level CHECK constraint prevents negative quantity_available directly
      expect(() => {
        sqlite.prepare('UPDATE inventory SET quantity_available = -1 WHERE product_id = ?').run(productId);
      }).toThrow(/CHECK constraint failed/);

      // Concurrent duplicate /complete requests on same payment settle inventory, ledger, and audit chain cleanly
      const ord1Res = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'race1@example.com' }),
      });
      const { order: ord1 } = (await ord1Res.json()) as { order: { id: string; guestCheckoutToken: string } };
      const ord1Headers = { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': ord1.guestCheckoutToken };
      await call('/api/v1/payments/create', {
        method: 'POST',
        headers: ord1Headers,
        body: JSON.stringify({ orderId: ord1.id, piPaymentId: 'pi_concurrent_complete_1', payerPiUid: 'pi_uid_race_1' }),
      });
      await call('/api/v1/payments/approve', {
        method: 'POST',
        headers: ord1Headers,
        body: JSON.stringify({ piPaymentId: 'pi_concurrent_complete_1' }),
      });

      const [c1, c2] = await Promise.all([
        call('/api/v1/payments/complete', {
          method: 'POST',
          headers: ord1Headers,
          body: JSON.stringify({ piPaymentId: 'pi_concurrent_complete_1', txid: 'tx_concurrent_complete_001' }),
        }),
        call('/api/v1/payments/complete', {
          method: 'POST',
          headers: ord1Headers,
          body: JSON.stringify({ piPaymentId: 'pi_concurrent_complete_1', txid: 'tx_concurrent_complete_001' }),
        }),
      ]);
      expect(c1.status).toBe(200);
      expect(c2.status).toBe(200);
      expect(
        (sqlite.prepare('SELECT quantity_available FROM inventory WHERE product_id = ?').get(productId) as { quantity_available: number })
          .quantity_available
      ).toBe(1);
      expect(
        (sqlite.prepare("SELECT COUNT(*) as c FROM transactions WHERE payment_id IN (SELECT id FROM payments WHERE pi_payment_id = 'pi_concurrent_complete_1')").get() as { c: number }).c
      ).toBe(1);
      expect(
        (sqlite.prepare("SELECT COUNT(*) as c FROM commissions").get() as { c: number }).c
      ).toBe(1);
      expect((await verifyAuditLogChain(d1)).valid).toBe(true);

      // External Pi completion followed by local crash before checkpoint -> retrying /complete recovers via getPayment once
      const ord2Res = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'extrec@example.com' }),
      });
      const { order: ord2 } = (await ord2Res.json()) as { order: { id: string; guestCheckoutToken: string } };
      const ord2Headers = { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': ord2.guestCheckoutToken };
      await call('/api/v1/payments/create', {
        method: 'POST',
        headers: ord2Headers,
        body: JSON.stringify({ orderId: ord2.id, piPaymentId: 'pi_ext_completed_rec_2', payerPiUid: 'pi_uid_race_1' }),
      });
      await call('/api/v1/payments/approve', {
        method: 'POST',
        headers: ord2Headers,
        body: JSON.stringify({ piPaymentId: 'pi_ext_completed_rec_2' }),
      });

      completeThrowsAlreadyCompleted = true;
      externalCompletedTxid = 'tx_ext_completed_002';

      const recoveredComplete = await call('/api/v1/payments/complete', {
        method: 'POST',
        headers: ord2Headers,
        body: JSON.stringify({ piPaymentId: 'pi_ext_completed_rec_2', txid: 'tx_ext_completed_002' }),
      });
      expect(recoveredComplete.status).toBe(200);
      expect(
        (sqlite.prepare('SELECT quantity_available FROM inventory WHERE product_id = ?').get(productId) as { quantity_available: number })
          .quantity_available
      ).toBe(0);
      expect((sqlite.prepare('SELECT COUNT(*) as c FROM transactions').get() as { c: number }).c).toBe(2);
      expect((await verifyAuditLogChain(d1)).valid).toBe(true);
    } finally {
      sqlite.close();
    }

    // 2. Express SQLite parity: CHECK constraint & external-completion recovery without duplicate ledger
    const expDb = openConfiguredDatabase(':memory:');
    class MockExpressRecoveryClient extends PiNetworkClient {
      constructor() {
        super({ mode: 'testnet_live', apiKey: 'test_live_exp_key_0123456789' });
      }
      override isSandboxHarnessActive(): boolean {
        return false;
      }
      override async approvePayment(paymentId: string) {
        const payRow = expDb.prepare('SELECT amount_stroops, order_id FROM payments WHERE pi_payment_id = ?').get(paymentId) as { amount_stroops: number; order_id: string };
        return {
          identifier: paymentId,
          user_uid: 'pi_exp_uid_1',
          amount: payRow.amount_stroops / 10000000,
          memo: 'Express recovery',
          metadata: { orderId: String(payRow?.order_id || '') },
          from_address: 'G_FROM',
          to_address: 'G_TO',
          direction: 'user_to_app' as const,
          created_at: new Date().toISOString(),
          network: 'Pi Testnet' as const,
          status: { developer_approved: true, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false },
          transaction: null,
        };
      }
      override async completePayment(): Promise<never> {
        throw new Error('Pi /complete failed (400): Payment already completed externally');
      }
      override async getPayment(paymentId: string) {
        const payRow = expDb.prepare('SELECT amount_stroops, order_id FROM payments WHERE pi_payment_id = ?').get(paymentId) as { amount_stroops: number; order_id: string };
        return {
          identifier: paymentId,
          user_uid: 'pi_exp_uid_1',
          amount: payRow.amount_stroops / 10000000,
          memo: 'Express recovery',
          metadata: { orderId: String(payRow?.order_id || '') },
          from_address: 'G_FROM',
          to_address: 'G_TO',
          direction: 'user_to_app' as const,
          created_at: new Date().toISOString(),
          network: 'Pi Testnet' as const,
          status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false, user_cancelled: false },
          transaction: { txid: 'tx_express_ext_recovery_001', verified: true, _link: '' },
        };
      }
    }
    const { app: expApp } = createApiApp({ db: expDb, piClient: new MockExpressRecoveryClient() });
    const expServer = await new Promise<http.Server>((resolve) => {
      const s = expApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const expUrl = `http://127.0.0.1:${(expServer.address() as { port: number }).port}`;
    try {
      const mReg = await fetch(`${expUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'exp-rec-seller@example.com',
          password: 'SellerPassword123!',
          fullName: 'Exp Rec Seller',
          accountType: 'MERCHANT',
          businessName: 'Express Recovery Shop',
        }),
      });
      const mCookie = mReg.headers.get('set-cookie')!.split(';')[0];
      const mJson = (await mReg.json()) as { csrfToken: string };
      const pRes = await fetch(`${expUrl}/api/v1/merchants/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: mCookie, 'X-CSRF-Token': mJson.csrfToken },
        body: JSON.stringify({
          sku: 'EXP-REC-1',
          title: 'Express Recovery Item',
          description: 'Verifies SQLite CHECK constraint and recovery idempotency',
          categoryId: 'cat_electronics',
          pricePi: '5',
          stock: 1,
        }),
      });
      const { productId } = (await pRes.json()) as { productId: string };

      expect(() => {
        expDb.prepare('UPDATE inventory SET quantity_available = -1 WHERE product_id = ?').run(productId);
      }).toThrow(/CHECK constraint failed/);

      const ordRes = await fetch(`${expUrl}/api/v1/commerce/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'exprec@example.com' }),
      });
      const { order } = (await ordRes.json()) as { order: { id: string; guestCheckoutToken: string } };
      const guestHeaders = { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': order.guestCheckoutToken };
      await fetch(`${expUrl}/api/v1/payments/create`, {
        method: 'POST',
        headers: guestHeaders,
        body: JSON.stringify({ orderId: order.id, piPaymentId: 'pi_exp_ext_rec_1', payerPiUid: 'pi_exp_uid_1' }),
      });
      await fetch(`${expUrl}/api/v1/payments/approve`, {
        method: 'POST',
        headers: guestHeaders,
        body: JSON.stringify({ piPaymentId: 'pi_exp_ext_rec_1' }),
      });

      // Concurrent /complete calls on Express both return 200, stock decremented once, single ledger entry
      const [e1, e2] = await Promise.all([
        fetch(`${expUrl}/api/v1/payments/complete`, {
          method: 'POST',
          headers: guestHeaders,
          body: JSON.stringify({ piPaymentId: 'pi_exp_ext_rec_1', txid: 'tx_express_ext_recovery_001' }),
        }),
        fetch(`${expUrl}/api/v1/payments/complete`, {
          method: 'POST',
          headers: guestHeaders,
          body: JSON.stringify({ piPaymentId: 'pi_exp_ext_rec_1', txid: 'tx_express_ext_recovery_001' }),
        }),
      ]);
      expect(e1.status).toBe(200);
      expect(e2.status).toBe(200);
      expect(
        (expDb.prepare('SELECT quantity_available FROM inventory WHERE product_id = ?').get(productId) as { quantity_available: number })
          .quantity_available
      ).toBe(0);
      expect((expDb.prepare('SELECT COUNT(*) as c FROM transactions').get() as { c: number }).c).toBe(1);
      expect((expDb.prepare('SELECT COUNT(*) as c FROM commissions').get() as { c: number }).c).toBe(1);
    } finally {
      await new Promise<void>((resolve) => expServer.close(() => resolve()));
      expDb.close();
    }
  });

  it('enforces 403 PAYER_PI_UID_MISMATCH on Worker+D1 and preserves WooCommerce live Pi payment compatibility contract', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeEnv(d1);
    const call = (p: string, init: RequestInit = {}) =>
      workerEntry.fetch(new Request(`https://pi-app.farhanfaiz-author.workers.dev${p}`, init), env, {} as ExecutionContext);

    try {
      const merchRes = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'worker-uid-merch@example.com',
          password: 'MerchPassword123!',
          fullName: 'Worker UID Merch',
          accountType: 'MERCHANT',
          businessName: 'Worker UID Store',
        }),
      });
      expect(merchRes.status).toBe(201);
      const merchCookie = merchRes.headers.get('set-cookie')!.split(';')[0];
      const merchJson = (await merchRes.json()) as { csrfToken: string };

      const prodRes = await call('/api/v1/merchants/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
        body: JSON.stringify({
          sku: 'UID-WRK-1',
          title: 'Worker Payer Binding Product',
          description: 'Verifies linked pi_uid enforcement on /payments/create',
          categoryId: 'cat_electronics',
          pricePi: '7',
          stock: 3,
        }),
      });
      expect(prodRes.status).toBe(201);
      const { productId } = (await prodRes.json()) as { productId: string };

      const buyerRes = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'worker-uid-buyer@example.com',
          password: 'BuyerPassword123!',
          fullName: 'Worker UID Buyer',
          accountType: 'BUYER',
        }),
      });
      expect(buyerRes.status).toBe(201);
      const buyerCookie = buyerRes.headers.get('set-cookie')!.split(';')[0];
      const buyerJson = (await buyerRes.json()) as { csrfToken: string; user: { id: string } };
      sqlite.prepare('UPDATE users SET pi_uid = ? WHERE id = ?').run('pi_bound_worker_1', buyerJson.user.id);

      const ordRes = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: buyerCookie, 'X-CSRF-Token': buyerJson.csrfToken },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1 }),
      });
      expect(ordRes.status).toBe(201);
      const { order } = (await ordRes.json()) as { order: { id: string } };

      const mismatchRes = await call('/api/v1/payments/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: buyerCookie, 'X-CSRF-Token': buyerJson.csrfToken },
        body: JSON.stringify({
          orderId: order.id,
          piPaymentId: 'pi_worker_uid_mismatch_1',
          payerPiUid: 'pi_other_wallet_999',
        }),
      });
      expect(mismatchRes.status).toBe(403);
      expect(((await mismatchRes.json()) as { error: string }).error).toBe('PAYER_PI_UID_MISMATCH');

      const matchRes = await call('/api/v1/payments/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: buyerCookie, 'X-CSRF-Token': buyerJson.csrfToken },
        body: JSON.stringify({
          orderId: order.id,
          piPaymentId: 'pi_worker_uid_match_1',
          payerPiUid: 'pi_bound_worker_1',
        }),
      });
      expect(matchRes.status).toBe(201);
    } finally {
      sqlite.close();
    }

    // Verify WooCommerce plugin & SDK live Pi validation contract
    const wcCheckoutJs = fs.readFileSync(path.resolve(process.cwd(), 'integrations/woocommerce/assets/js/ptc-checkout.js'), 'utf8');
    const wcGatewayPhp = fs.readFileSync(path.resolve(process.cwd(), 'integrations/woocommerce/includes/class-ptc-gateway.php'), 'utf8');
    const wcApiClientPhp = fs.readFileSync(path.resolve(process.cwd(), 'integrations/woocommerce/includes/class-ptc-api-client.php'), 'utf8');

    expect(wcCheckoutJs).toContain('authResult.user.uid');
    expect(wcCheckoutJs).toContain('orderId: ptcOrderId');
    expect(wcCheckoutJs).toContain('return postAjax(');
    expect(wcCheckoutJs).toContain("action: 'ptc_approve_payment'");
    expect(wcCheckoutJs).toContain('payerPiUid: payerPiUid');
    expect(wcCheckoutJs).toContain("action: 'ptc_cancel_payment'");
    expect(wcCheckoutJs).toContain("action: 'ptc_reconcile_payment'");

    expect(wcGatewayPhp).toContain("wp_ajax_ptc_cancel_payment");
    expect(wcGatewayPhp).toContain("wp_ajax_ptc_reconcile_payment");
    expect(wcGatewayPhp).toContain("'payerPiUid'  => $payer_pi_uid");
    expect(wcGatewayPhp).toContain('ajax_cancel_payment');
    expect(wcGatewayPhp).toContain('ajax_reconcile_payment');

    expect(wcApiClientPhp).toContain('/api/v1/payments/cancel');
    expect(wcApiClientPhp).toContain('/reconcile');
  });

  it('enforces Wrangler v4 isolated preview D1 configuration and non-production PR #2 workflow guards', () => {
    const wranglerToml = fs.readFileSync(path.resolve(process.cwd(), 'wrangler.toml'), 'utf8');
    const previewWorkflow = fs.readFileSync(
      path.resolve(process.cwd(), '.github/workflows/pr2-testnet-preview.yml'),
      'utf8'
    );

    const prodDbId = '58608f7e-4d97-40e6-89cc-cc107160110f';
    const previewDbId = '74baa04d-21a6-4db7-a585-1e2af1d3f341';

    const primaryD1Section = wranglerToml.match(/\[\[d1_databases\]\][\s\S]*?(?=\n\[|\s*$)/)?.[0] ?? '';
    const previewsD1Section = wranglerToml.match(/\[\[previews\.d1_databases\]\][\s\S]*?(?=\n\[|\s*$)/)?.[0] ?? '';
    const previewsVarsSection = wranglerToml.match(/\[previews\.vars\][\s\S]*?(?=\n\[|\s*$)/)?.[0] ?? '';

    expect(primaryD1Section).toContain('database_name = "pi-trade-connect-db"');
    expect(primaryD1Section).toContain(`database_id = "${prodDbId}"`);
    expect(primaryD1Section).toContain(`preview_database_id = "${previewDbId}"`);

    expect(previewsD1Section).toContain('database_name = "pi-app-preview-db"');
    expect(previewsD1Section).toContain(`database_id = "${previewDbId}"`);
    expect(previewsD1Section).not.toContain(prodDbId);

    expect(previewsVarsSection).toContain('ENVIRONMENT = "preview"');
    expect(previewsVarsSection).toContain('PI_NETWORK_MODE = "testnet_live"');
    expect(previewsVarsSection).toContain('ENABLE_CUSTODIAL_A2U_PAYOUTS = "false"');

    // Workflow must never execute non-dry-run deploy or non-preview D1 migrations
    const workflowLines = previewWorkflow.split(/\r?\n/).map((line) => line.trim());
    const wranglerCmdLines = workflowLines.filter((line) => /^(?:npx(?:\s+--yes)?\s+)?wrangler(?:@\S+)?\s+/.test(line));
    expect(wranglerCmdLines.length).toBeGreaterThanOrEqual(3);
    for (const cmd of wranglerCmdLines) {
      expect(cmd).not.toMatch(/\bdeploy\b(?![^\n]*--dry-run)/);
      if (/\bd1\s+migrations\b/.test(cmd)) {
        expect(cmd).toContain('--preview');
        expect(cmd).toContain('--remote');
        expect(cmd).toContain('--config wrangler.toml');
      }
    }
    expect(previewWorkflow).toContain(
      'd1 migrations apply pi-trade-connect-db --preview --remote --config wrangler.toml --force'
    );
    expect(previewWorkflow).toContain(
      'd1 migrations list pi-trade-connect-db --preview --remote --config wrangler.toml'
    );
    expect(previewWorkflow).toContain(
      'wrangler@4.166.0 preview --config wrangler.toml --name pi-app-pr2-recovery'
    );
  });
});

