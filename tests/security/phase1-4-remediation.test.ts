import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { createApiApp } from '../../apps/api/src/app.ts';
import { createWorkerApp } from '../../apps/worker/src/index.ts';
import { WorkerPiNetworkClient } from '../../apps/worker/src/pi-client.ts';
import { PiNetworkClient } from '../../packages/payment-core/src/pi-network-client.ts';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';

const WORKER_SECRETS = {
  SESSION_SECRET: 'test-session-secret-32-chars-minimum-0001',
  COOKIE_SECRET: 'test-cookie-secret-32-chars-minimum-0002',
  WEBHOOK_SIGNING_SECRET: 'test-webhook-secret-32-chars-minimum-0003',
  CREDENTIAL_ENCRYPTION_KEY: 'test-cred-enc-key-32-chars-minimum-0004',
};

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

function makeWorkerEnv(
  d1: D1Database,
  overrides: Partial<WorkerEnv> = {}
): WorkerEnv {
  return {
    DB: d1,
    ENVIRONMENT: 'test',
    APP_URL: 'https://testnet.pi-trade-connect.site',
    ALLOWED_ORIGINS: 'https://testnet.pi-trade-connect.site',
    PI_NETWORK_MODE: 'testnet_sandbox',
    ...WORKER_SECRETS,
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

describe('Phase 1–4 Security & Release Remediation Regression Suite', () => {
  let horizonServer: http.Server;
  let horizonBaseUrl = '';
  const VERIFIED_TXID = `tx_horizon_verified_${'a'.repeat(40)}`;
  const WRONG_AMOUNT_TXID = `tx_horizon_wrongamt_${'b'.repeat(40)}`;
  const UNVERIFIED_TXID = `tx_horizon_notfound_${'c'.repeat(40)}`;

  beforeAll(async () => {
    horizonServer = http.createServer((req, res) => {
      const url = req.url || '';
      if (url === `/transactions/${VERIFIED_TXID}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: VERIFIED_TXID, hash: VERIFIED_TXID, successful: true, ledger: 123456 }));
        return;
      }
      if (url.startsWith(`/transactions/${VERIFIED_TXID}/operations`)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            _embedded: {
              records: [
                {
                  type: 'payment',
                  amount: '15.0000000',
                  transaction_successful: true,
                },
              ],
            },
          })
        );
        return;
      }
      if (url === `/transactions/${WRONG_AMOUNT_TXID}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: WRONG_AMOUNT_TXID, hash: WRONG_AMOUNT_TXID, successful: true, ledger: 123457 }));
        return;
      }
      if (url.startsWith(`/transactions/${WRONG_AMOUNT_TXID}/operations`)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            _embedded: {
              records: [
                {
                  type: 'payment',
                  amount: '1.0000000',
                  transaction_successful: true,
                },
              ],
            },
          })
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 404, title: 'Resource Missing' }));
    });

    await new Promise<void>((resolve) => {
      horizonServer.listen(0, '127.0.0.1', () => {
        const addr = horizonServer.address();
        if (addr && typeof addr === 'object') {
          horizonBaseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => horizonServer.close(() => resolve()));
  });

  it('verifies wrangler.toml Testnet alignment, Pi SDK sandbox mode, capability flags, CSP framing, and canonical pricing', async () => {
    const wranglerToml = fs.readFileSync(path.resolve(process.cwd(), 'wrangler.toml'), 'utf8');
    expect(wranglerToml).toMatch(/PI_NETWORK_MODE\s*=\s*"testnet_live"/);

    const headersFile = fs.readFileSync(path.resolve(process.cwd(), 'public/_headers'), 'utf8');
    expect(headersFile).not.toMatch(/X-Frame-Options:\s*DENY/i);
    expect(headersFile).toContain('https://minepi.com');
    expect(headersFile).toContain('https://*.minepi.com');
    expect(headersFile).toContain('https://pinet.com');
    expect(headersFile).toContain('https://*.pinet.com');
    expect(headersFile).toContain('https://*.socialchain.app');
    expect(headersFile).toContain('https://api.testnet.minepi.com');

    const merchantPortalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/pages/MerchantPortalPage.tsx'),
      'utf8'
    );
    expect(merchantPortalSrc).toContain('SUBSCRIPTION_PLANS');
    expect(merchantPortalSrc).not.toContain("'$19/mo'");
    expect(merchantPortalSrc).not.toContain("'$49/mo'");
    expect(merchantPortalSrc).not.toContain("'2.0% fee'");
    expect(merchantPortalSrc).not.toContain("'0.40% fee'");

    // Worker live Testnet config & headers check
    const { d1 } = createWorkerD1();
    const workerApp = createWorkerApp();
    const env = makeWorkerEnv(d1, {
      PI_NETWORK_MODE: 'testnet_live',
      PI_API_KEY: 'live_testnet_key_for_config_check_00001',
    });

    const pubRes = await workerApp.request('https://testnet.pi-trade-connect.site/api/v1/config/public', {}, env);
    expect(pubRes.status).toBe(200);
    expect(pubRes.headers.get('x-frame-options')).toBeNull();
    const workerCsp = pubRes.headers.get('content-security-policy') || '';
    expect(workerCsp).toContain('frame-ancestors');
    expect(workerCsp).toContain('https://minepi.com');
    expect(workerCsp).toContain('https://*.pinet.com');
    expect(workerCsp).toContain('https://*.socialchain.app');
    expect(workerCsp).toContain('https://api.testnet.minepi.com');

    const pubJson = (await pubRes.json()) as Record<string, unknown>;
    expect(pubJson.piNetworkMode).toBe('testnet_live');
    expect(pubJson.piSdkSandboxMode).toBe(true);
    expect(pubJson.sandboxHarnessActive).toBe(false);
    expect(pubJson.downloadsReady).toBe(false);
    expect(pubJson.emailDeliveryConfigured).toBe(false);
    expect(pubJson.aiProviderConfigured).toBe(false);

    // Express headers check
    const expressDb = openConfiguredDatabase(':memory:');
    const { app: expressApp } = createApiApp({ db: expressDb });
    await withExpressServer(expressApp, async (baseUrl) => {
      const expRes = await fetch(`${baseUrl}/api/v1/config/public`);
      expect(expRes.status).toBe(200);
      expect(expRes.headers.get('x-frame-options')).toBeNull();
      const expCsp = expRes.headers.get('content-security-policy') || '';
      expect(expCsp).toContain('frame-ancestors');
      expect(expCsp).toContain('https://minepi.com');
      expect(expCsp).toContain('https://*.pinet.com');
      expect(expCsp).toContain('https://*.socialchain.app');
      expect(expCsp).toContain('https://api.testnet.minepi.com');
    });
  });

  it('eliminates pre-authentication order and payment existence oracles across Worker D1 and Express SQLite', async () => {
    // --- WORKER D1 ---
    const { d1 } = createWorkerD1();
    const workerApp = createWorkerApp();
    const env = makeWorkerEnv(d1);

    // Register Merchant & create 2 guest orders (Order A and Order B) + payment on Order A
    const mReg = await workerApp.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'oracle-merch@example.com',
          password: 'Password123!',
          confirmPassword: 'Password123!',
          fullName: 'Oracle Merchant',
          accountType: 'MERCHANT',
          businessName: 'Oracle Shop',
        }),
      },
      env
    );
    expect(mReg.status).toBe(201);
    const mCookie = extractSessionCookie(mReg);
    const mCsrf = ((await mReg.json()) as { csrfToken: string }).csrfToken;

    const pCreate = await workerApp.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/products',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: mCookie, 'X-CSRF-Token': mCsrf },
        body: JSON.stringify({
          categoryId: 'cat_electronics',
          sku: 'ORC-001',
          title: 'Oracle Test Item',
          description: 'Test product for oracle regression verification',
          pricePi: '10',
          stock: 10,
        }),
      },
      env
    );
    expect(pCreate.status).toBe(201);
    const productId = ((await pCreate.json()) as { productId: string }).productId;

    const ordARes = await workerApp.request(
      'https://testnet.pi-trade-connect.site/api/v1/commerce/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'guestA@example.com' }),
      },
      env
    );
    expect(ordARes.status).toBe(201);
    const ordA = (await ordARes.json()) as { order: { id: string; guestCheckoutToken: string } };
    const ordBRes = await workerApp.request(
      'https://testnet.pi-trade-connect.site/api/v1/commerce/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'guestB@example.com' }),
      },
      env
    );
    expect(ordBRes.status).toBe(201);
    const ordB = (await ordBRes.json()) as { order: { id: string; guestCheckoutToken: string } };

    // Create a payment on Order A using Order A's valid guest token
    const payCreateA = await workerApp.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/create',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': ordA.order.guestCheckoutToken },
        body: JSON.stringify({ orderId: ordA.order.id, piPaymentId: 'pi_sandbox_oracle_A' }),
      },
      env
    );
    expect(payCreateA.status).toBe(201);

    // 1) Unauthenticated calls for EXISTING vs NONEXISTENT IDs must return identical 401 (never 404)
    for (const [label, existingReq, missingReq] of [
      [
        'GET /commerce/orders/:id',
        workerApp.request(`https://testnet.pi-trade-connect.site/api/v1/commerce/orders/${ordA.order.id}`, {}, env),
        workerApp.request('https://testnet.pi-trade-connect.site/api/v1/commerce/orders/ord_nonexistent_999', {}, env),
      ],
      [
        'GET /payments/:id',
        workerApp.request('https://testnet.pi-trade-connect.site/api/v1/payments/pi_sandbox_oracle_A', {}, env),
        workerApp.request('https://testnet.pi-trade-connect.site/api/v1/payments/pi_nonexistent_999', {}, env),
      ],
      [
        'POST /payments/create',
        workerApp.request('https://testnet.pi-trade-connect.site/api/v1/payments/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: ordB.order.id, piPaymentId: 'pi_sandbox_probe_1' }),
        }, env),
        workerApp.request('https://testnet.pi-trade-connect.site/api/v1/payments/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: 'ord_nonexistent_999', piPaymentId: 'pi_sandbox_probe_2' }),
        }, env),
      ],
      [
        'POST /payments/approve',
        workerApp.request('https://testnet.pi-trade-connect.site/api/v1/payments/approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ piPaymentId: 'pi_sandbox_oracle_A' }),
        }, env),
        workerApp.request('https://testnet.pi-trade-connect.site/api/v1/payments/approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ piPaymentId: 'pi_nonexistent_999' }),
        }, env),
      ],
      [
        'POST /payments/complete',
        workerApp.request('https://testnet.pi-trade-connect.site/api/v1/payments/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ piPaymentId: 'pi_sandbox_oracle_A', txid: 'tx_probe_1234567890' }),
        }, env),
        workerApp.request('https://testnet.pi-trade-connect.site/api/v1/payments/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ piPaymentId: 'pi_nonexistent_999', txid: 'tx_probe_1234567890' }),
        }, env),
      ],
      [
        'POST /payments/cancel',
        workerApp.request('https://testnet.pi-trade-connect.site/api/v1/payments/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ piPaymentId: 'pi_sandbox_oracle_A' }),
        }, env),
        workerApp.request('https://testnet.pi-trade-connect.site/api/v1/payments/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ piPaymentId: 'pi_nonexistent_999' }),
        }, env),
      ],
    ] as const) {
      const [rExist, rMiss] = await Promise.all([existingReq, missingReq]);
      expect(rExist.status, `${label} existing`).toBe(401);
      expect(rMiss.status, `${label} nonexistent`).toBe(401);
      const bExist = (await rExist.json()) as { error: string };
      const bMiss = (await rMiss.json()) as { error: string };
      expect(bExist.error).toBe('AUTHENTICATION_OR_CHECKOUT_TOKEN_REQUIRED');
      expect(bMiss.error).toBe('AUTHENTICATION_OR_CHECKOUT_TOKEN_REQUIRED');
    }

    // 2) Forged guest token MUST fail with 401 INVALID_CHECKOUT_TOKEN identically for existing vs nonexistent
    const forgedToken = 'gct_eyJvcmRlcklkIjoiZmFrZSIsImV4cCI6OTk5OTk5OTk5OTk5OX0.' + '0'.repeat(64);
    const [forgedExist, forgedMiss] = await Promise.all([
      workerApp.request(`https://testnet.pi-trade-connect.site/api/v1/commerce/orders/${ordA.order.id}`, {
        headers: { 'X-Guest-Checkout-Token': forgedToken },
      }, env),
      workerApp.request('https://testnet.pi-trade-connect.site/api/v1/commerce/orders/ord_nonexistent_999', {
        headers: { 'X-Guest-Checkout-Token': forgedToken },
      }, env),
    ]);
    expect(forgedExist.status).toBe(401);
    expect(forgedMiss.status).toBe(401);
    expect(((await forgedExist.json()) as { error: string }).error).toBe('INVALID_CHECKOUT_TOKEN');
    expect(((await forgedMiss.json()) as { error: string }).error).toBe('INVALID_CHECKOUT_TOKEN');

    // 3) Valid token for Order A probing Order B (existing) vs Order C (nonexistent) MUST both return 401 INVALID_CHECKOUT_TOKEN
    const [crossExist, crossMiss] = await Promise.all([
      workerApp.request(`https://testnet.pi-trade-connect.site/api/v1/commerce/orders/${ordB.order.id}`, {
        headers: { 'X-Guest-Checkout-Token': ordA.order.guestCheckoutToken },
      }, env),
      workerApp.request('https://testnet.pi-trade-connect.site/api/v1/commerce/orders/ord_nonexistent_999', {
        headers: { 'X-Guest-Checkout-Token': ordA.order.guestCheckoutToken },
      }, env),
    ]);
    expect(crossExist.status).toBe(401);
    expect(crossMiss.status).toBe(401);
    expect(((await crossExist.json()) as { error: string }).error).toBe('INVALID_CHECKOUT_TOKEN');
    expect(((await crossMiss.json()) as { error: string }).error).toBe('INVALID_CHECKOUT_TOKEN');

    // 4) Valid token for Order A accessing its OWN order & payment succeeds (no regression)
    const ownOrder = await workerApp.request(
      `https://testnet.pi-trade-connect.site/api/v1/commerce/orders/${ordA.order.id}`,
      { headers: { 'X-Guest-Checkout-Token': ordA.order.guestCheckoutToken } },
      env
    );
    expect(ownOrder.status).toBe(200);
    const ownPay = await workerApp.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/pi_sandbox_oracle_A',
      { headers: { 'X-Guest-Checkout-Token': ordA.order.guestCheckoutToken } },
      env
    );
    expect(ownPay.status).toBe(200);

    // 5) Authenticated unrelated buyer probing existing vs nonexistent returns uniform 403 FORBIDDEN
    const bReg = await workerApp.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'oracle-unrelated-buyer@example.com',
          password: 'Password123!',
          confirmPassword: 'Password123!',
          fullName: 'Unrelated Buyer',
          accountType: 'BUYER',
        }),
      },
      env
    );
    const bCookie = extractSessionCookie(bReg);
    const [authExist, authMiss] = await Promise.all([
      workerApp.request(`https://testnet.pi-trade-connect.site/api/v1/commerce/orders/${ordA.order.id}`, {
        headers: { Cookie: bCookie },
      }, env),
      workerApp.request('https://testnet.pi-trade-connect.site/api/v1/commerce/orders/ord_nonexistent_999', {
        headers: { Cookie: bCookie },
      }, env),
    ]);
    expect(authExist.status).toBe(403);
    expect(authMiss.status).toBe(403);

    // --- EXPRESS SQLITE PARITY ---
    const eDb = openConfiguredDatabase(':memory:');
    const { app: expressApp } = createApiApp({ db: eDb });
    await withExpressServer(expressApp, async (baseUrl) => {
      const eMissOrder = await fetch(`${baseUrl}/api/v1/commerce/orders/ord_nonexistent_exp`);
      expect(eMissOrder.status).toBe(401);
      expect(((await eMissOrder.json()) as { error: string }).error).toBe('AUTHENTICATION_OR_CHECKOUT_TOKEN_REQUIRED');

      const eForgedPay = await fetch(`${baseUrl}/api/v1/payments/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': forgedToken },
        body: JSON.stringify({ piPaymentId: 'pi_nonexistent_exp' }),
      });
      expect(eForgedPay.status).toBe(401);
      expect(((await eForgedPay.json()) as { error: string }).error).toBe('INVALID_CHECKOUT_TOKEN');
    });
  });

  it('enforces safe verified Pi refund workflow on Worker D1 (testnet_live with Horizon verification) and Express SQLite', async () => {
    // --- WORKER D1 with testnet_live PiClient pointing at local mock Horizon ---
    const { sqlite: wSqlite, d1 } = createWorkerD1();
    const liveWorkerPi = new WorkerPiNetworkClient({
      mode: 'testnet_live',
      apiBaseUrl: 'https://api.minepi.com/v2',
      apiKey: 'live_testnet_server_key_for_refund_test_001',
      horizonBaseUrl,
    });
    const workerApp = createWorkerApp({ piClient: liveWorkerPi });
    const env = makeWorkerEnv(d1, {
      PI_NETWORK_MODE: 'testnet_live',
      PI_API_KEY: 'live_testnet_server_key_for_refund_test_001',
    });

    const regUser = async (payload: Record<string, unknown>) => {
      const res = await workerApp.request(
        'https://testnet.pi-trade-connect.site/api/v1/auth/register',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
        env
      );
      expect(res.status).toBe(201);
      const cookie = extractSessionCookie(res);
      const data = (await res.json()) as { csrfToken: string; user: { id: string; merchantId?: string } };
      return { cookie, csrf: data.csrfToken, user: data.user };
    };

    const merchA = await regUser({
      email: 'refund-merch-a@example.com',
      password: 'Password123!',
      confirmPassword: 'Password123!',
      fullName: 'Merchant A',
      accountType: 'MERCHANT',
      businessName: 'Refund Shop A',
    });
    const merchB = await regUser({
      email: 'refund-merch-b@example.com',
      password: 'Password123!',
      confirmPassword: 'Password123!',
      fullName: 'Merchant B',
      accountType: 'MERCHANT',
      businessName: 'Refund Shop B',
    });
    const buyer = await regUser({
      email: 'refund-buyer@example.com',
      password: 'Password123!',
      confirmPassword: 'Password123!',
      fullName: 'Refund Buyer',
      accountType: 'BUYER',
    });

    // Seed two COMPLETED orders + payments (15.0 Pi each = 150,000,000 stroops)
    const seedCompletedOrder = (suffix: string, origTxid: string) => {
      const orderId = `ord_ref_${suffix}`;
      const paymentId = `pay_ref_${suffix}`;
      wSqlite
        .prepare(
          `INSERT INTO orders (id, order_reference, merchant_id, buyer_user_id, buyer_email, subtotal_stroops, discount_stroops, service_fee_stroops, total_stroops, status, source_platform)
           VALUES (?, ?, ?, ?, 'refund-buyer@example.com', 150000000, 0, 2250000, 150000000, 'PAID', 'DIRECT_WEB')`
        )
        .run(orderId, `PTC-REF-${suffix}`, merchA.user.merchantId, buyer.user.id);
      wSqlite
        .prepare(
          `INSERT INTO payments (id, order_id, merchant_id, pi_payment_id, pi_txid, network_environment, amount_stroops, status, idempotency_key, verified_by_pi_api, expires_at)
           VALUES (?, ?, ?, ?, ?, 'TESTNET', 150000000, 'COMPLETED', ?, 1, datetime('now', '+1 hour'))`
        )
        .run(paymentId, orderId, merchA.user.merchantId, `pi_live_pay_${suffix}`, origTxid, `idem_ref_${suffix}`);
      return { orderId, paymentId };
    };

    const origTx1 = `tx_orig_capture_${'1'.repeat(48)}`;
    const { orderId: ord1, paymentId: pay1 } = seedCompletedOrder('01', origTx1);
    const { orderId: ord2, paymentId: pay2 } = seedCompletedOrder('02', `tx_orig_capture_${'2'.repeat(48)}`);

    // Buyer requests refund on Order 1
    const reqRef1 = await workerApp.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/refunds',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: buyer.cookie, 'X-CSRF-Token': buyer.csrf },
        body: JSON.stringify({ orderId: ord1, reason: 'Item arrived damaged during shipping' }),
      },
      env
    );
    expect(reqRef1.status).toBe(201);
    const refundId1 = ((await reqRef1.json()) as { refundId: string }).refundId;

    // Cross-merchant IDOR blocked
    const idorRes = await workerApp.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/refunds/${refundId1}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchB.cookie, 'X-CSRF-Token': merchB.csrf },
        body: JSON.stringify({ action: 'APPROVE_FOR_SETTLEMENT' }),
      },
      env
    );
    expect(idorRes.status).toBe(404);

    // Merchant approves for settlement -> MUST NOT mark payment/order/refund as REFUNDED
    const approveRes = await workerApp.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/refunds/${refundId1}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchA.cookie, 'X-CSRF-Token': merchA.csrf },
        body: JSON.stringify({ action: 'APPROVE_FOR_SETTLEMENT', notes: 'Approved, sending Pi refund now.' }),
      },
      env
    );
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as { status: string; paymentStatus: string; orderStatus: string; settled: boolean };
    expect(approveBody.status).toBe('APPROVED_FOR_MANUAL_EXECUTION');
    expect(approveBody.paymentStatus).toBe('REFUND_PENDING');
    expect(approveBody.orderStatus).toBe('REFUND_PENDING');
    expect(approveBody.settled).toBe(false);

    // Missing txid rejected
    const missingTxRes = await workerApp.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/refunds/${refundId1}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchA.cookie, 'X-CSRF-Token': merchA.csrf },
        body: JSON.stringify({ action: 'CONFIRM_SETTLED' }),
      },
      env
    );
    expect(missingTxRes.status).toBe(400);
    expect(((await missingTxRes.json()) as { error: string }).error).toBe('REFUND_TXID_REQUIRED');

    // Reusing original payment capture txid rejected (409 DUPLICATE_REFUND_TXID)
    const replayTxRes = await workerApp.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/refunds/${refundId1}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchA.cookie, 'X-CSRF-Token': merchA.csrf },
        body: JSON.stringify({ action: 'CONFIRM_SETTLED', refundTxid: origTx1 }),
      },
      env
    );
    expect(replayTxRes.status).toBe(409);
    expect(((await replayTxRes.json()) as { error: string }).error).toBe('DUPLICATE_REFUND_TXID');

    // Sandbox txid rejected in testnet_live mode
    const sandboxTxRes = await workerApp.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/refunds/${refundId1}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchA.cookie, 'X-CSRF-Token': merchA.csrf },
        body: JSON.stringify({ action: 'CONFIRM_SETTLED', refundTxid: 'tx_sandbox_fake_refund_12345' }),
      },
      env
    );
    expect(sandboxTxRes.status).toBe(400);
    expect(((await sandboxTxRes.json()) as { error: string }).error).toBe('REFUND_TX_VERIFICATION_FAILED');

    // Nonexistent txid on Horizon rejected
    const unverifiedRes = await workerApp.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/refunds/${refundId1}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchA.cookie, 'X-CSRF-Token': merchA.csrf },
        body: JSON.stringify({ action: 'CONFIRM_SETTLED', refundTxid: UNVERIFIED_TXID }),
      },
      env
    );
    expect(unverifiedRes.status).toBe(400);
    expect(((await unverifiedRes.json()) as { error: string }).error).toBe('REFUND_TX_VERIFICATION_FAILED');

    // Wrong-amount txid on Horizon rejected
    const wrongAmtRes = await workerApp.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/refunds/${refundId1}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchA.cookie, 'X-CSRF-Token': merchA.csrf },
        body: JSON.stringify({ action: 'CONFIRM_SETTLED', refundTxid: WRONG_AMOUNT_TXID }),
      },
      env
    );
    expect(wrongAmtRes.status).toBe(400);
    expect(((await wrongAmtRes.json()) as { error: string }).error).toBe('REFUND_TX_VERIFICATION_FAILED');

    // Confirm payment is STILL REFUND_PENDING after all failed verification attempts
    const stillPending = wSqlite.prepare('SELECT status FROM payments WHERE id = ?').get(pay1) as { status: string };
    expect(stillPending.status).toBe('REFUND_PENDING');

    // Submit real verified Horizon txid matching 15.0 Pi -> transitions atomically to REFUNDED
    const confirmRes = await workerApp.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/refunds/${refundId1}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchA.cookie, 'X-CSRF-Token': merchA.csrf },
        body: JSON.stringify({ action: 'CONFIRM_SETTLED', refundTxid: VERIFIED_TXID }),
      },
      env
    );
    expect(confirmRes.status).toBe(200);
    const confirmBody = (await confirmRes.json()) as {
      status: string;
      paymentStatus: string;
      orderStatus: string;
      verification: { source: string; verified: boolean };
    };
    expect(confirmBody.status).toBe('REFUNDED');
    expect(confirmBody.paymentStatus).toBe('REFUNDED');
    expect(confirmBody.orderStatus).toBe('REFUNDED');
    expect(confirmBody.verification.verified).toBe(true);
    expect(confirmBody.verification.source).toBe('PI_HORIZON');

    // Verify REFUND_REVERSAL ledger row exists
    const ledgerRow = wSqlite
      .prepare("SELECT tx_type, gross_stroops, blockchain_txid FROM transactions WHERE payment_id = ? AND tx_type = 'REFUND_REVERSAL'")
      .get(pay1) as { tx_type: string; gross_stroops: number; blockchain_txid: string } | undefined;
    expect(ledgerRow?.tx_type).toBe('REFUND_REVERSAL');
    expect(ledgerRow?.gross_stroops).toBe(-150000000);
    expect(ledgerRow?.blockchain_txid).toBe(VERIFIED_TXID);

    // Terminal state guard: cannot re-settle or reject after REFUNDED
    const reSettleRes = await workerApp.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/refunds/${refundId1}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchA.cookie, 'X-CSRF-Token': merchA.csrf },
        body: JSON.stringify({ action: 'REJECT', notes: 'Attempting illegal transition' }),
      },
      env
    );
    expect(reSettleRes.status).toBe(409);
    expect(((await reSettleRes.json()) as { error: string }).error).toBe('INVALID_REFUND_STATE');

    // Order 2: REJECT workflow restores payment COMPLETED & order PAID
    const reqRef2 = await workerApp.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/refunds',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: buyer.cookie, 'X-CSRF-Token': buyer.csrf },
        body: JSON.stringify({ orderId: ord2, reason: 'Changed my mind after digital delivery' }),
      },
      env
    );
    expect(reqRef2.status).toBe(201);
    const refundId2 = ((await reqRef2.json()) as { refundId: string }).refundId;

    const rejectRes = await workerApp.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/refunds/${refundId2}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchA.cookie, 'X-CSRF-Token': merchA.csrf },
        body: JSON.stringify({ action: 'REJECT', notes: 'Digital license key was already redeemed and verified.' }),
      },
      env
    );
    expect(rejectRes.status).toBe(200);
    const rejectBody = (await rejectRes.json()) as { status: string; paymentStatus: string; orderStatus: string };
    expect(rejectBody.status).toBe('REJECTED');
    expect(rejectBody.paymentStatus).toBe('COMPLETED');
    expect(rejectBody.orderStatus).toBe('PAID');
    const restoredPay2 = wSqlite.prepare('SELECT status FROM payments WHERE id = ?').get(pay2) as { status: string };
    expect(restoredPay2.status).toBe('COMPLETED');

    // --- EXPRESS SQLITE PARITY ---
    const eDb = openConfiguredDatabase(':memory:');
    const liveNodePi = new PiNetworkClient({
      mode: 'testnet_live',
      apiBaseUrl: 'https://api.minepi.com/v2',
      apiKey: 'live_testnet_server_key_for_refund_test_002',
      horizonBaseUrl,
    });
    const { app: expressApp } = createApiApp({ db: eDb, piClient: liveNodePi });

    await withExpressServer(expressApp, async (baseUrl) => {
      const emReg = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'exp-ref-merch@example.com',
          password: 'Password123!',
          confirmPassword: 'Password123!',
          fullName: 'Express Refund Merchant',
          accountType: 'MERCHANT',
          businessName: 'Express Refund Shop',
        }),
      });
      expect(emReg.status).toBe(201);
      const emCookie = extractSessionCookie(emReg);
      const emData = (await emReg.json()) as { csrfToken: string; user: { merchantId: string } };

      const ebReg = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'exp-ref-buyer@example.com',
          password: 'Password123!',
          confirmPassword: 'Password123!',
          fullName: 'Express Refund Buyer',
          accountType: 'BUYER',
        }),
      });
      expect(ebReg.status).toBe(201);
      const ebCookie = extractSessionCookie(ebReg);
      const ebData = (await ebReg.json()) as { csrfToken: string; user: { id: string } };

      const eOrdId = `ord_exp_${crypto.randomBytes(4).toString('hex')}`;
      const ePayId = `pay_exp_${crypto.randomBytes(4).toString('hex')}`;
      eDb
        .prepare(
          `INSERT INTO orders (id, order_reference, merchant_id, buyer_user_id, buyer_email, subtotal_stroops, discount_stroops, service_fee_stroops, total_stroops, status, source_platform)
           VALUES (?, ?, ?, ?, 'exp-ref-buyer@example.com', 150000000, 0, 2250000, 150000000, 'PAID', 'DIRECT_WEB')`
        )
        .run(eOrdId, 'PTC-EXP-REF-1', emData.user.merchantId, ebData.user.id);
      eDb
        .prepare(
          `INSERT INTO payments (id, order_id, merchant_id, pi_payment_id, pi_txid, network_environment, amount_stroops, status, idempotency_key, verified_by_pi_api, expires_at)
           VALUES (?, ?, ?, ?, ?, 'TESTNET', 150000000, 'COMPLETED', ?, 1, datetime('now', '+1 hour'))`
        )
        .run(ePayId, eOrdId, emData.user.merchantId, 'pi_live_exp_pay_1', `tx_orig_exp_${'9'.repeat(48)}`, 'idem_exp_ref_1');

      const eReqRef = await fetch(`${baseUrl}/api/v1/payments/refunds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ebCookie, 'X-CSRF-Token': ebData.csrfToken },
        body: JSON.stringify({ orderId: eOrdId, reason: 'Express parity refund verification test' }),
      });
      expect(eReqRef.status).toBe(201);
      const eRefundId = ((await eReqRef.json()) as { refundId: string }).refundId;

      const eApprove = await fetch(`${baseUrl}/api/v1/merchants/refunds/${eRefundId}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: emCookie, 'X-CSRF-Token': emData.csrfToken },
        body: JSON.stringify({ action: 'APPROVE_FOR_SETTLEMENT' }),
      });
      expect(eApprove.status).toBe(200);
      const eApproveBody = (await eApprove.json()) as { status: string; paymentStatus: string };
      expect(eApproveBody.status).toBe('APPROVED_FOR_MANUAL_EXECUTION');
      expect(eApproveBody.paymentStatus).toBe('REFUND_PENDING');

      const eFail = await fetch(`${baseUrl}/api/v1/merchants/refunds/${eRefundId}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: emCookie, 'X-CSRF-Token': emData.csrfToken },
        body: JSON.stringify({ action: 'CONFIRM_SETTLED', refundTxid: UNVERIFIED_TXID }),
      });
      expect(eFail.status).toBe(400);
      expect(((await eFail.json()) as { error: string }).error).toBe('REFUND_TX_VERIFICATION_FAILED');

      const eConfirm = await fetch(`${baseUrl}/api/v1/merchants/refunds/${eRefundId}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: emCookie, 'X-CSRF-Token': emData.csrfToken },
        body: JSON.stringify({ action: 'CONFIRM_SETTLED', refundTxid: VERIFIED_TXID }),
      });
      expect(eConfirm.status).toBe(200);
      const eConfirmBody = (await eConfirm.json()) as { status: string; paymentStatus: string; orderStatus: string };
      expect(eConfirmBody.status).toBe('REFUNDED');
      expect(eConfirmBody.paymentStatus).toBe('REFUNDED');
      expect(eConfirmBody.orderStatus).toBe('REFUNDED');
    });
  });
});
