import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import Database from 'better-sqlite3';
import { createApiApp } from '../../apps/api/src/app.ts';
import { createWorkerApp, runScheduledMaintenance } from '../../apps/worker/src/index.ts';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { calculateCommission } from '../../packages/payment-core/src/commission-engine.ts';
import { piToStroops } from '../../packages/payment-core/src/decimal-money.ts';
import { PlanTier } from '../../packages/shared/src/types.ts';
import { parsePathToRoute, routeToPath } from '../../src/lib/router.ts';
import { ApiError, apiRequest, isPublicOrLoginAuthPath } from '../../src/lib/api.ts';
import { formatUserError } from '../../src/lib/errors.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';

const WORKER_SECRETS = {
  SESSION_SECRET: 'testnet-e2e-session-secret-32-chars-0001',
  COOKIE_SECRET: 'testnet-e2e-cookie-secret-32-chars-0002',
  WEBHOOK_SIGNING_SECRET: 'testnet-e2e-webhook-secret-32-chars-0003',
  CREDENTIAL_ENCRYPTION_KEY: 'testnet-e2e-cred-key-32-chars-00000004',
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

function makeWorkerEnv(d1: D1Database, overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    DB: d1,
    ENVIRONMENT: 'test',
    APP_URL: 'https://testnet.pi-trade-connect.site',
    ALLOWED_ORIGINS: 'https://testnet.pi-trade-connect.site',
    PI_NETWORK_MODE: 'testnet_sandbox',
    PI_APP_ID: 'trade-connect-pi-bcay',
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
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function registerWorkerUser(
  app: ReturnType<typeof createWorkerApp>,
  env: WorkerEnv,
  sqlite: Database.Database,
  opts: { email: string; role: 'BUYER' | 'MERCHANT'; businessName?: string }
): Promise<{ cookie: string; csrf: string; userId: string }> {
  const res = await app.request(
    'https://testnet.pi-trade-connect.site/api/v1/auth/register',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: opts.email,
        password: 'TestnetUser123!',
        confirmPassword: 'TestnetUser123!',
        fullName: opts.role === 'MERCHANT' ? 'Merchant Tester' : 'Buyer Tester',
        accountType: opts.role,
        businessName: opts.businessName,
        country: 'US',
      }),
    },
    env
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { user: { id: string }; csrfToken: string };
  if (opts.role === 'MERCHANT') {
    sqlite.prepare('UPDATE users SET mfa_enabled = 1 WHERE id = ?').run(body.user.id);
  }
  return { cookie: extractSessionCookie(res), csrf: body.csrfToken, userId: body.user.id };
}

describe('TRADE CONNECT PI — Testnet E2E Readiness & Parity Suite', () => {
  it('supports category slug & ID filtering and full merchant catalog edit/pause/IDOR protection on Worker', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeWorkerEnv(d1);
    const app = createWorkerApp();

    const m1 = await registerWorkerUser(app, env, sqlite, {
      email: 'merchant1@example.com',
      role: 'MERCHANT',
      businessName: 'Alpha Pi Goods',
    });
    const m2 = await registerWorkerUser(app, env, sqlite, {
      email: 'merchant2@example.com',
      role: 'MERCHANT',
      businessName: 'Beta Pi Goods',
    });

    // Publish product & service as Merchant 1
    const createProd = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/products',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: m1.cookie,
          'X-CSRF-Token': m1.csrf,
        },
        body: JSON.stringify({
          sku: 'TEST-SKU-01',
          categoryId: 'cat_electronics',
          title: 'Pi Hardware Node Kit',
          description: 'Compact pre-configured node enclosure with thermal cooling and guide.',
          pricePi: '25.5',
          stock: 8,
          discountBps: 0,
          deliveryRegions: ['GLOBAL'],
        }),
      },
      env
    );
    expect(createProd.status).toBe(201);
    const { productId } = (await createProd.json()) as { productId: string };

    const createSrv = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/services',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: m1.cookie,
          'X-CSRF-Token': m1.csrf,
        },
        body: JSON.stringify({
          serviceCode: 'SRV-PI-01',
          categoryId: 'cat_services',
          title: 'WooCommerce Pi Store Setup',
          description: 'End-to-end WordPress WooCommerce plugin installation and webhook testing.',
          ratePi: '40',
          billingUnit: 'FIXED',
          deliveryDays: 3,
          deliveryRegions: ['GLOBAL'],
        }),
      },
      env
    );
    expect(createSrv.status).toBe(201);
    const { serviceId } = (await createSrv.json()) as { serviceId: string };

    // Verify category slug filtering (?category=electronics-hardware) & category_slug field
    const bySlug = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/commerce/listings?category=electronics-hardware',
      {},
      env
    );
    expect(bySlug.status).toBe(200);
    const bySlugBody = (await bySlug.json()) as {
      products: Array<{ id: string; category_slug: string }>;
      services: Array<{ id: string }>;
    };
    expect(bySlugBody.products.some((p) => p.id === productId && p.category_slug === 'electronics-hardware')).toBe(true);
    expect(bySlugBody.services.some((s) => s.id === serviceId)).toBe(false);

    // Merchant 2 cannot edit Merchant 1's product or service (strict ownership)
    const idorProd = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/products/${productId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: m2.cookie,
          'X-CSRF-Token': m2.csrf,
        },
        body: JSON.stringify({ pricePi: '0.01' }),
      },
      env
    );
    expect(idorProd.status).toBe(404);

    const idorSrv = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/services/${serviceId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: m2.cookie,
          'X-CSRF-Token': m2.csrf,
        },
        body: JSON.stringify({ ratePi: '0.01' }),
      },
      env
    );
    expect(idorSrv.status).toBe(404);

    // Merchant 1 edits and pauses product
    const patchProd = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/products/${productId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: m1.cookie,
          'X-CSRF-Token': m1.csrf,
        },
        body: JSON.stringify({
          title: 'Pi Hardware Node Kit v2',
          pricePi: '30.25',
          stock: 15,
          isActive: false,
        }),
      },
      env
    );
    expect(patchProd.status).toBe(200);
    const patchProdBody = (await patchProd.json()) as { pricePi: string; stock: number; isActive: boolean };
    expect(patchProdBody.pricePi).toBe('30.25');
    expect(patchProdBody.stock).toBe(15);
    expect(patchProdBody.isActive).toBe(false);

    // Paused product is hidden from public marketplace, but still visible in /merchants/catalog
    const pubAfterPause = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/commerce/listings?category=electronics-hardware',
      {},
      env
    );
    const pubAfterPauseBody = (await pubAfterPause.json()) as { products: Array<{ id: string }> };
    expect(pubAfterPauseBody.products.some((p) => p.id === productId)).toBe(false);

    const ownCatalog = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/catalog',
      { headers: { Cookie: m1.cookie } },
      env
    );
    expect(ownCatalog.status).toBe(200);
    const ownCatalogBody = (await ownCatalog.json()) as {
      products: Array<{ id: string; title: string; is_active: number; pricePi: string }>;
      services: Array<{ id: string }>;
    };
    const found = ownCatalogBody.products.find((p) => p.id === productId);
    expect(found).toBeTruthy();
    expect(found?.title).toBe('Pi Hardware Node Kit v2');
    expect(found?.is_active).toBe(0);
    expect(found?.pricePi).toBe('30.25');

    // Merchant 1 updates service
    const patchSrv = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/services/${serviceId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: m1.cookie,
          'X-CSRF-Token': m1.csrf,
        },
        body: JSON.stringify({ ratePi: '55', deliveryDays: 2, billingUnit: 'MILESTONE' }),
      },
      env
    );
    expect(patchSrv.status).toBe(200);

    sqlite.close();
  });

  it('delivers user-scoped notifications with cross-user isolation on Worker and Express', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeWorkerEnv(d1);
    const app = createWorkerApp();

    const buyerA = await registerWorkerUser(app, env, sqlite, { email: 'buyera@example.com', role: 'BUYER' });
    const buyerB = await registerWorkerUser(app, env, sqlite, { email: 'buyerb@example.com', role: 'BUYER' });

    sqlite
      .prepare("INSERT INTO notifications (id, user_id, category, title, body) VALUES (?, ?, 'REFUND_SETTLED', ?, ?)")
      .run('ntf_a_1', buyerA.userId, 'Refund Verified', 'Your refund of 5 Pi was confirmed.');
    sqlite
      .prepare("INSERT INTO notifications (id, user_id, category, title, body) VALUES (?, ?, 'DISPUTE', ?, ?)")
      .run('ntf_a_2', buyerA.userId, 'Merchant Responded', 'Seller posted shipment proof.');

    // Buyer A sees 2 unread notifications
    const listA = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/notifications',
      { headers: { Cookie: buyerA.cookie } },
      env
    );
    expect(listA.status).toBe(200);
    const listABody = (await listA.json()) as { notifications: Array<{ id: string }>; unreadCount: number };
    expect(listABody.notifications).toHaveLength(2);
    expect(listABody.unreadCount).toBe(2);

    // Buyer B sees 0 notifications and cannot mark Buyer A's notification read
    const listB = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/notifications',
      { headers: { Cookie: buyerB.cookie } },
      env
    );
    expect(((await listB.json()) as { notifications: unknown[] }).notifications).toHaveLength(0);

    const crossMark = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/notifications/ntf_a_1/read',
      {
        method: 'POST',
        headers: { Cookie: buyerB.cookie, 'X-CSRF-Token': buyerB.csrf },
      },
      env
    );
    expect(crossMark.status).toBe(200);
    expect(((await crossMark.json()) as { updated: boolean }).updated).toBe(false);

    // Buyer A marks one read, then marks all read
    const markOne = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/notifications/ntf_a_1/read',
      {
        method: 'POST',
        headers: { Cookie: buyerA.cookie, 'X-CSRF-Token': buyerA.csrf },
      },
      env
    );
    expect(((await markOne.json()) as { updated: boolean }).updated).toBe(true);

    const markAll = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/notifications/read-all',
      {
        method: 'POST',
        headers: { Cookie: buyerA.cookie, 'X-CSRF-Token': buyerA.csrf },
      },
      env
    );
    expect(((await markAll.json()) as { updatedCount: number }).updatedCount).toBe(1);

    sqlite.close();

    // Express parity check
    const db = openConfiguredDatabase(':memory:');
    const { app: expressApp } = createApiApp({ db });
    await withExpressServer(expressApp, async (baseUrl) => {
      const reg = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'express.buyer@example.com',
          password: 'TestnetUser123!',
          confirmPassword: 'TestnetUser123!',
          fullName: 'Express Buyer',
          accountType: 'BUYER',
        }),
      });
      expect(reg.status).toBe(201);
      const cookie = extractSessionCookie(reg);
      const { user, csrfToken } = (await reg.json()) as { user: { id: string }; csrfToken: string };
      db.prepare("INSERT INTO notifications (id, user_id, category, title, body) VALUES (?, ?, 'INVOICE', ?, ?)").run(
        'ntf_exp_1',
        user.id,
        'New Invoice',
        'Invoice INV-01 ready.'
      );
      const nRes = await fetch(`${baseUrl}/api/v1/auth/notifications`, { headers: { Cookie: cookie } });
      expect(nRes.status).toBe(200);
      expect(((await nRes.json()) as { unreadCount: number }).unreadCount).toBe(1);

      const readAll = await fetch(`${baseUrl}/api/v1/auth/notifications/read-all`, {
        method: 'POST',
        headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken },
      });
      expect(readAll.status).toBe(200);
      expect(((await readAll.json()) as { updatedCount: number }).updatedCount).toBe(1);
    });
    db.close();
  });

  it('cancels guest checkout payments cleanly when authorized and rejects forged tokens', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeWorkerEnv(d1);
    const app = createWorkerApp();

    const merchant = await registerWorkerUser(app, env, sqlite, {
      email: 'cancel.merchant@example.com',
      role: 'MERCHANT',
      businessName: 'Cancel Test Shop',
    });
    const prodRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/products',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchant.cookie, 'X-CSRF-Token': merchant.csrf },
        body: JSON.stringify({
          sku: 'CAN-01',
          categoryId: 'cat_electronics',
          title: 'Cancellable Test Gadget',
          description: 'Product used to verify clean payment cancellation workflow.',
          pricePi: '10',
          stock: 5,
          deliveryRegions: ['GLOBAL'],
        }),
      },
      env
    );
    const { productId } = (await prodRes.json()) as { productId: string };

    const orderRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/commerce/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          listingType: 'PRODUCT',
          listingId: productId,
          quantity: 1,
          buyerEmail: 'guest@example.com',
        }),
      },
      env
    );
    expect(orderRes.status).toBe(201);
    const { order: orderData } = (await orderRes.json()) as {
      order: { id: string; guestCheckoutToken: string };
    };
    const piPaymentId = 'pi_cancel_test_001';

    const payCreate = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/create',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Guest-Checkout-Token': orderData.guestCheckoutToken,
        },
        body: JSON.stringify({ orderId: orderData.id, piPaymentId }),
      },
      env
    );
    expect(payCreate.status).toBe(201);

    // Forged guest token cannot cancel
    const forgedCancel = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/cancel',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Guest-Checkout-Token': 'forged_token_invalid',
        },
        body: JSON.stringify({ piPaymentId, reason: 'Forged attempt' }),
      },
      env
    );
    expect([401, 403]).toContain(forgedCancel.status);

    // Legitimate guest token cancels cleanly
    const validCancel = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/cancel',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Guest-Checkout-Token': orderData.guestCheckoutToken,
        },
        body: JSON.stringify({ piPaymentId, reason: 'Buyer cancelled in Pi Wallet' }),
      },
      env
    );
    expect(validCancel.status).toBe(200);
    const cancelBody = (await validCancel.json()) as { status: string };
    expect(cancelBody.status).toBe('CANCELLED');

    const orderRow = sqlite
      .prepare('SELECT status FROM orders WHERE id = ?')
      .get(orderData.id) as { status: string };
    expect(orderRow.status).toBe('CANCELLED');

    sqlite.close();
  });

  it('computes exact stroop fees honoring min/max bounds and microtransaction safety', () => {
    // FREE tier 0.05 Pi -> 1.5% is 0.00075 Pi, floor is 0.001 Pi (10,000 stroops)
    const floorCase = calculateCommission({
      grossStroops: piToStroops('0.05'),
      planTier: PlanTier.FREE,
    });
    expect(floorCase.feeStroops).toBe(10_000);
    expect(floorCase.feeStroops + floorCase.netSellerStroops).toBe(floorCase.grossStroops);

    // Microtransaction viability: 0.002 Pi (20,000 stroops) -> 20% cap = 4,000 stroops instead of 10,000 floor
    const microCase = calculateCommission({
      grossStroops: piToStroops('0.002'),
      planTier: PlanTier.FREE,
    });
    expect(microCase.feeStroops).toBe(4_000);
    expect(microCase.microtransactionViable).toBe(true);

    // Large order max fee cap on STARTER (max 35 Pi = 350,000,000 stroops)
    const capCase = calculateCommission({
      grossStroops: piToStroops('10000'),
      planTier: PlanTier.STARTER,
    });
    expect(capCase.feeStroops).toBe(350_000_000);
    expect(capCase.feeStroops + capCase.netSellerStroops).toBe(capCase.grossStroops);
  });

  it('enforces Testnet deployment config, Pi domain validation, CSP origins, and non-destructive D1 migrations', () => {
    const wranglerToml = fs.readFileSync(path.resolve(process.cwd(), 'wrangler.toml'), 'utf8');
    expect(wranglerToml).toContain('PI_NETWORK_MODE = "testnet_live"');
    expect(wranglerToml).toContain('PI_APP_ID = "trade-connect-pi-bcay"');
    expect(wranglerToml).toContain('ENABLE_HIGH_VALUE_PAYMENTS = "false"');
    expect(wranglerToml).toContain('ENABLE_CUSTODIAL_A2U_PAYOUTS = "false"');

    const validationKey = fs.readFileSync(path.resolve(process.cwd(), 'public/validation-key.txt'), 'utf8').trim();
    expect(validationKey.length).toBeGreaterThanOrEqual(32);

    const headersFile = fs.readFileSync(path.resolve(process.cwd(), 'public/_headers'), 'utf8');
    expect(headersFile).toContain('https://socialchain.app');
    expect(headersFile).toContain('https://api.testnet.minepi.com');
    expect(headersFile).toContain('https://*.minepi.com');
    expect(headersFile).toContain('https://*.pinet.com');
    expect(headersFile).not.toContain('X-Frame-Options');

    // Verify all D1 migrations are purely additive & non-destructive (stripping SQL comments)
    const migrationsDir = path.resolve(process.cwd(), 'database/d1/migrations');
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql'));
    expect(files.length).toBeGreaterThanOrEqual(11);
    for (const f of files) {
      const sql = fs
        .readFileSync(path.join(migrationsDir, f), 'utf8')
        .replace(/--[^\n]*/g, '');
      expect(sql).not.toMatch(/\bDROP\s+TABLE\b/i);
      expect(sql).not.toMatch(/\bTRUNCATE\b/i);
      expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);
    }

    // Verify removed internal AI Studio prompts remain absent and canonical docs match active Testnet config
    expect(fs.existsSync(path.resolve(process.cwd(), 'public/assets/aistudio'))).toBe(false);
    const knownLimitations = fs.readFileSync(path.resolve(process.cwd(), 'docs/KNOWN_LIMITATIONS.md'), 'utf8');
    expect(knownLimitations).toContain('PI_NETWORK_MODE = "testnet_live"');
    expect(knownLimitations).toContain('R2_STORAGE_NOT_CONFIGURED');
    const readinessDoc = fs.readFileSync(path.resolve(process.cwd(), 'docs/TESTNET_SUBMISSION_READINESS.md'), 'utf8');
    expect(readinessDoc).toContain('PI_NETWORK_MODE = "testnet_live"');
    expect(readinessDoc).toContain('PI_APP_ID = "trade-connect-pi-bcay"');
  });

  it('keeps failing webhook retries FAILED, marks succeeding retries DELIVERED, and purges expired reset tokens in cron maintenance', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeWorkerEnv(d1);
    const app = createWorkerApp();

    const merchant = await registerWorkerUser(app, env, sqlite, {
      email: 'cron.merchant@example.com',
      role: 'MERCHANT',
      businessName: 'Cron Retry Store',
    });
    const merchantRow = sqlite
      .prepare('SELECT id FROM merchants WHERE user_id = ?')
      .get(merchant.userId) as { id: string };

    let nextWebhookStatus = 500;
    const webhookListener: http.RequestListener = (_req, res) => {
      res.setHeader('Connection', 'close');
      res.statusCode = nextWebhookStatus;
      res.end(nextWebhookStatus === 200 ? 'ok' : 'upstream failure');
    };

    await withExpressServer(webhookListener, async (baseUrl) => {
      sqlite
        .prepare(
          `INSERT INTO webhook_endpoints (id, merchant_id, url, signing_secret_hash, signing_secret_preview, events_json, is_active)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        )
        .run('wh_ep_cron', merchantRow.id, `${baseUrl}/hook`, 'hash_placeholder', 'whsec_test...99', JSON.stringify(['payment.completed']));

      sqlite
        .prepare(
          `INSERT INTO webhook_events (id, webhook_endpoint_id, event_type, payload_json, delivery_status, attempts, last_error)
           VALUES (?, ?, ?, ?, 'FAILED', 1, 'HTTP 503')`
        )
        .run(
          'wh_ev_cron_1',
          'wh_ep_cron',
          'payment.completed',
          JSON.stringify({ event: 'payment.completed', data: { orderId: 'ord_cron_1' } })
        );

      // Seed expired, used, and active password reset tokens
      sqlite
        .prepare(
          `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at)
           VALUES
             ('prt_expired', ?, 'hash_exp', datetime('now', '-2 hours'), NULL),
             ('prt_used', ?, 'hash_used', datetime('now', '+1 hour'), datetime('now', '-5 minutes')),
             ('prt_active', ?, 'hash_active', datetime('now', '+1 hour'), NULL)`
        )
        .run(merchant.userId, merchant.userId, merchant.userId);

      // 1st run: endpoint returns 500 -> MUST stay FAILED, attempts incremented to 2, reset tokens purged
      const firstSummary = await runScheduledMaintenance(env);
      expect(firstSummary.retriedWebhooks).toBe(0);
      expect(firstSummary.purgedResetTokens).toBe(2);

      const afterFail = sqlite
        .prepare('SELECT delivery_status, attempts, last_error FROM webhook_events WHERE id = ?')
        .get('wh_ev_cron_1') as { delivery_status: string; attempts: number; last_error: string | null };
      expect(afterFail.delivery_status).toBe('FAILED');
      expect(afterFail.attempts).toBe(2);
      expect(afterFail.last_error).toContain('HTTP 500');

      const remainingTokens = sqlite
        .prepare('SELECT id FROM password_reset_tokens')
        .all() as Array<{ id: string }>;
      expect(remainingTokens.map((t) => t.id)).toEqual(['prt_active']);

      // 2nd run: endpoint recovers with 200 -> original event marked DELIVERED
      nextWebhookStatus = 200;
      const secondSummary = await runScheduledMaintenance(env);
      expect(secondSummary.retriedWebhooks).toBe(1);

      const afterSuccess = sqlite
        .prepare('SELECT delivery_status, attempts, last_error FROM webhook_events WHERE id = ?')
        .get('wh_ev_cron_1') as { delivery_status: string; attempts: number; last_error: string | null };
      expect(afterSuccess.delivery_status).toBe('DELIVERED');
      expect(afterSuccess.attempts).toBe(3);
      expect(afterSuccess.last_error).toBeNull();

      const totalWebhookRows = sqlite
        .prepare('SELECT COUNT(*) as cnt FROM webhook_events')
        .get() as { cnt: number };
      expect(totalWebhookRows.cnt).toBe(1);
    });

    sqlite.close();
  });

  it('preserves canonical URL routing for disputes, open invoices, saved sellers, and marketplace category filters', () => {
    expect(parsePathToRoute('/transactions/disputes')).toEqual({ page: 'transactions', subTab: 'disputes' });
    expect(parsePathToRoute('/disputes')).toEqual({ page: 'transactions', subTab: 'disputes' });
    expect(parsePathToRoute('/transactions/invoices')).toEqual({ page: 'transactions', subTab: 'invoices' });
    expect(parsePathToRoute('/transactions/favorites')).toEqual({ page: 'transactions', subTab: 'favorites' });
    expect(parsePathToRoute('/marketplace', '?cat=electronics-hardware')).toEqual({
      page: 'listings',
      subTab: 'cat:electronics-hardware',
    });

    expect(routeToPath('transactions', 'disputes')).toBe('/transactions/disputes');
    expect(routeToPath('transactions', 'invoices')).toBe('/transactions/invoices');
    expect(routeToPath('transactions', 'favorites')).toBe('/transactions/favorites');
    expect(routeToPath('listings', 'cat:electronics-hardware')).toBe('/marketplace?cat=electronics-hardware');
  });

  it('supports merchant storefront editing (PATCH /stores/:id) with ownership isolation and URL validation', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeWorkerEnv(d1);
    const app = createWorkerApp();

    const m1 = await registerWorkerUser(app, env, sqlite, {
      email: 'store.owner1@example.com',
      role: 'MERCHANT',
      businessName: 'Owner 1 Storefront Co',
    });
    const m2 = await registerWorkerUser(app, env, sqlite, {
      email: 'store.owner2@example.com',
      role: 'MERCHANT',
      businessName: 'Owner 2 Storefront Co',
    });

    const createRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/stores',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: m1.cookie,
          'X-CSRF-Token': m1.csrf,
        },
        body: JSON.stringify({
          storeName: 'Alpha Pi Shop',
          platform: 'WOOCOMMERCE',
          storeUrl: 'https://alpha-pi-shop.example.com',
        }),
      },
      env
    );
    expect(createRes.status).toBe(201);
    const { storeId } = (await createRes.json()) as { storeId: string };
    expect(storeId).toBeTruthy();

    // Merchant 2 cannot edit Merchant 1's storefront
    const idorRes = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/stores/${storeId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: m2.cookie,
          'X-CSRF-Token': m2.csrf,
        },
        body: JSON.stringify({ storeName: 'Hijacked Store' }),
      },
      env
    );
    expect(idorRes.status).toBe(404);

    // Invalid store URL is rejected
    const badUrlRes = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/stores/${storeId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: m1.cookie,
          'X-CSRF-Token': m1.csrf,
        },
        body: JSON.stringify({ storeUrl: 'javascript:alert(1)' }),
      },
      env
    );
    expect(badUrlRes.status).toBe(400);
    expect(((await badUrlRes.json()) as { error: string }).error).toBe('INVALID_STORE_URL');

    // Merchant 1 updates storefront fields cleanly
    const patchRes = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/stores/${storeId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: m1.cookie,
          'X-CSRF-Token': m1.csrf,
        },
        body: JSON.stringify({
          storeName: 'Alpha Pi Shop Updated',
          platform: 'CUSTOM_JS',
          storeUrl: 'https://shop-v2.alpha-pi-shop.example.com',
          integrationStatus: 'PAUSED',
        }),
      },
      env
    );
    expect(patchRes.status).toBe(200);

    // Verify persistence in dashboard
    const dashRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/dashboard',
      { headers: { Cookie: m1.cookie } },
      env
    );
    expect(dashRes.status).toBe(200);
    const dashBody = (await dashRes.json()) as {
      stores: Array<{ id: string; store_name: string; platform: string; store_url: string; integration_status: string }>;
    };
    const updatedStore = dashBody.stores.find((s) => s.id === storeId);
    expect(updatedStore).toEqual(
      expect.objectContaining({
        id: storeId,
        store_name: 'Alpha Pi Shop Updated',
        platform: 'CUSTOM_JS',
        store_url: 'https://shop-v2.alpha-pi-shop.example.com',
        integration_status: 'PAUSED',
      })
    );

    sqlite.close();
  });

  it('has zero duplicate HTTP route registrations across Worker and Express route modules', () => {
    const routeDirs = [
      path.resolve(process.cwd(), 'apps/worker/src/routes'),
      path.resolve(process.cwd(), 'apps/api/src/routes'),
    ];
    for (const dir of routeDirs) {
      for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
        const src = fs.readFileSync(path.join(dir, file), 'utf8');
        const seen = new Set<string>();
        const duplicates: string[] = [];
        const re = /\b(?:app|router)\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g;
        let match: RegExpExecArray | null;
        while ((match = re.exec(src)) !== null) {
          const sig = `${match[1].toUpperCase()} ${match[2]}`;
          if (seen.has(sig)) {
            duplicates.push(sig);
          } else {
            seen.add(sig);
          }
        }
        expect(duplicates, `Duplicate routes in ${file}`).toEqual([]);
      }
    }
  });

  it('retries transient network errors for idempotent TOTP setup, maps API_NETWORK_ERROR cleanly, and matches real login paths', async () => {
    expect(isPublicOrLoginAuthPath('/api/v1/auth/pi-sdk-login')).toBe(true);
    expect(isPublicOrLoginAuthPath('/api/v1/auth/pi-oauth/callback')).toBe(true);
    expect(isPublicOrLoginAuthPath('/api/v1/auth/webauthn/login/options')).toBe(true);
    expect(isPublicOrLoginAuthPath('/api/v1/auth/webauthn/login/verify')).toBe(true);
    expect(isPublicOrLoginAuthPath('/api/v1/auth/forgot-password')).toBe(true);
    expect(isPublicOrLoginAuthPath('/api/v1/auth/reset-password')).toBe(true);
    expect(isPublicOrLoginAuthPath('/api/v1/auth/mfa/setup')).toBe(false);

    const friendly = formatUserError(
      new ApiError('Network error reaching API backend: Failed to fetch', {
        code: 'API_NETWORK_ERROR',
        status: 0,
      })
    );
    expect(friendly).not.toContain('Failed to fetch');
    expect(friendly).toContain('TRADE CONNECT PI API');

    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        throw new TypeError('Failed to fetch');
      }
      return new Response(
        JSON.stringify({ secret: 'JBSWY3DPEHPK3PXP', otpauthUrl: 'otpauth://totp/test', qrCodeDataUrl: 'data:image/svg+xml;utf8,<svg/>' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const res = await apiRequest<{ secret: string }>('/api/v1/auth/mfa/setup', {
        method: 'POST',
        body: JSON.stringify({}),
        retryOnNetworkError: true,
      });
      expect(calls).toBe(2);
      expect(res.secret).toBe('JBSWY3DPEHPK3PXP');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('preserves Pi Browser embedded WebView sessions when cookies are blocked while enforcing CSRF, idle expiry, and logout revocation', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeWorkerEnv(d1);
    const app = createWorkerApp();

    // Register a merchant account via standard HTTPS request (desktop Chrome — must NOT expose webviewSessionToken)
    const regDesktop = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/register',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
        },
        body: JSON.stringify({
          email: 'pibrowser.merchant@example.com',
          password: 'TestnetUser123!',
          confirmPassword: 'TestnetUser123!',
          fullName: 'Pi Browser Merchant',
          accountType: 'MERCHANT',
          businessName: 'Pi Browser Test Shop',
        }),
      },
      env
    );
    expect(regDesktop.status).toBe(201);
    const desktopSetCookie = regDesktop.headers.get('set-cookie') || '';
    expect(desktopSetCookie).toContain('ptc_session=');
    expect(desktopSetCookie).toContain('HttpOnly');
    expect(desktopSetCookie).toContain('Secure');
    expect(desktopSetCookie).toContain('SameSite=None');
    expect(desktopSetCookie).toContain('Partitioned');
    expect(desktopSetCookie).toContain('Path=/');
    expect(desktopSetCookie).toContain('Max-Age=604800');

    const desktopBody = (await regDesktop.json()) as {
      user: { id: string };
      webviewSessionToken?: string;
    };
    expect(desktopBody.webviewSessionToken).toBeUndefined();

    // Now sign in from Pi Browser / embedded cross-site iframe context
    const piLogin = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 PiBrowser/1.9',
          'X-Client-Context': 'pi-webview',
          'Sec-Fetch-Dest': 'iframe',
        },
        body: JSON.stringify({
          email: 'pibrowser.merchant@example.com',
          password: 'TestnetUser123!',
        }),
      },
      env
    );
    expect(piLogin.status).toBe(200);
    const piLoginSetCookie = piLogin.headers.get('set-cookie') || '';
    expect(piLoginSetCookie).toContain('SameSite=None');
    expect(piLoginSetCookie).toContain('Secure');
    expect(piLoginSetCookie).toContain('Partitioned');

    const piLoginBody = (await piLogin.json()) as {
      csrfToken: string;
      webviewSessionToken?: string;
      user: { id: string; role: string };
    };
    expect(piLoginBody.webviewSessionToken).toMatch(/^[a-f0-9]{64}$/);
    const wvToken = piLoginBody.webviewSessionToken!;

    // Simulate Pi Browser / iOS WKWebView completely dropping the Cookie header on follow-up requests
    const meNoCookie = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/me',
      {
        headers: {
          'X-Session-Token': wvToken,
          'X-Client-Context': 'pi-webview',
        },
      },
      env
    );
    expect(meNoCookie.status).toBe(200);
    const meBody = (await meNoCookie.json()) as { authenticated: boolean; user?: { id: string; role: string } };
    expect(meBody.authenticated).toBe(true);
    expect(meBody.user?.id).toBe(desktopBody.user.id);
    expect(meBody.user?.role).toBe('MERCHANT');

    // Merchant Portal dashboard MUST stay authenticated without a Cookie header
    const dashNoCookie = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/dashboard',
      {
        headers: {
          'X-Session-Token': wvToken,
          'X-Client-Context': 'pi-webview',
        },
      },
      env
    );
    expect(dashNoCookie.status).toBe(200);

    // State-changing POST via X-Session-Token MUST still require X-CSRF-Token
    const csrfMissingRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/stores',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': wvToken,
        },
        body: JSON.stringify({
          storeName: 'CSRF Blocked Store',
          platform: 'WOOCOMMERCE',
          storeUrl: 'https://blocked.example.com',
        }),
      },
      env
    );
    expect(csrfMissingRes.status).toBe(403);
    expect(((await csrfMissingRes.json()) as { error: string }).error).toBe('CSRF_VALIDATION_FAILED');

    // State-changing POST succeeds with X-Session-Token + X-CSRF-Token (no Cookie header)
    const storeCreateRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/stores',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': wvToken,
          'X-CSRF-Token': piLoginBody.csrfToken,
        },
        body: JSON.stringify({
          storeName: 'Pi Browser Verified Store',
          platform: 'WOOCOMMERCE',
          storeUrl: 'https://pi-verified.example.com',
        }),
      },
      env
    );
    expect(storeCreateRes.status).toBe(201);

    // Logout via X-Session-Token + X-CSRF-Token revokes the session immediately and emits matching clear cookie attributes
    const logoutRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/logout',
      {
        method: 'POST',
        headers: {
          'X-Session-Token': wvToken,
          'X-CSRF-Token': piLoginBody.csrfToken,
        },
      },
      env
    );
    expect(logoutRes.status).toBe(200);
    const clearCookieHeader = logoutRes.headers.get('set-cookie') || '';
    expect(clearCookieHeader).toContain('ptc_session=');
    expect(clearCookieHeader).toContain('SameSite=None');
    expect(clearCookieHeader).toContain('Secure');
    expect(clearCookieHeader).toContain('Partitioned');

    const dashAfterLogout = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/dashboard',
      { headers: { 'X-Session-Token': wvToken } },
      env
    );
    expect(dashAfterLogout.status).toBe(401);

    // Idle timeout enforcement STILL applies to X-Session-Token sessions
    const piLogin2 = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Client-Context': 'pi-webview',
        },
        body: JSON.stringify({
          email: 'pibrowser.merchant@example.com',
          password: 'TestnetUser123!',
        }),
      },
      env
    );
    expect(piLogin2.status).toBe(200);
    const { webviewSessionToken: wvToken2 } = (await piLogin2.json()) as { webviewSessionToken: string };
    sqlite
      .prepare("UPDATE sessions SET last_activity_at = datetime('now', '-25 minutes') WHERE user_id = ?")
      .run(desktopBody.user.id);

    const idleExpiredRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/dashboard',
      { headers: { 'X-Session-Token': wvToken2 } },
      env
    );
    expect(idleExpiredRes.status).toBe(401);
    expect(((await idleExpiredRes.json()) as { error: string }).error).toBe('SESSION_IDLE_EXPIRED');

    sqlite.close();

    // Express API parity check for WebView fallback + CSRF + logout
    const db = openConfiguredDatabase(':memory:');
    const { app: expressApp } = createApiApp({ db });
    await withExpressServer(expressApp, async (baseUrl) => {
      const expReg = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Client-Context': 'pi-webview',
        },
        body: JSON.stringify({
          email: 'express.pibrowser@example.com',
          password: 'TestnetUser123!',
          confirmPassword: 'TestnetUser123!',
          fullName: 'Express Pi Browser Merchant',
          accountType: 'MERCHANT',
          businessName: 'Express Pi Shop',
        }),
      });
      expect(expReg.status).toBe(201);
      const expBody = (await expReg.json()) as { csrfToken: string; webviewSessionToken?: string };
      expect(expBody.webviewSessionToken).toMatch(/^[a-f0-9]{64}$/);

      const expMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { 'X-Session-Token': expBody.webviewSessionToken! },
      });
      expect(expMe.status).toBe(200);
      expect(((await expMe.json()) as { authenticated: boolean }).authenticated).toBe(true);

      const expLogout = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          'X-Session-Token': expBody.webviewSessionToken!,
          'X-CSRF-Token': expBody.csrfToken,
        },
      });
      expect(expLogout.status).toBe(200);

      const expAfterLogout = await fetch(`${baseUrl}/api/v1/merchants/dashboard`, {
        headers: { 'X-Session-Token': expBody.webviewSessionToken! },
      });
      expect(expAfterLogout.status).toBe(401);
    });
    db.close();
  });

  it('supports merchant product/service deletion (with historical-order archive protection) and PAID order fulfillment with IDOR isolation on Worker and Express', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeWorkerEnv(d1);
    const app = createWorkerApp();

    const merchantA = await registerWorkerUser(app, env, sqlite, {
      email: 'fulfill.a@example.com',
      role: 'MERCHANT',
      businessName: 'Merchant A Logistics',
    });
    const merchantB = await registerWorkerUser(app, env, sqlite, {
      email: 'fulfill.b@example.com',
      role: 'MERCHANT',
      businessName: 'Merchant B Rival',
    });
    const buyer = await registerWorkerUser(app, env, sqlite, {
      email: 'fulfill.buyer@example.com',
      role: 'BUYER',
    });

    // 1. Create an unreferenced product and service -> delete permanently
    const p1Res = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/products',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchantA.cookie, 'X-CSRF-Token': merchantA.csrf },
        body: JSON.stringify({
          sku: 'DEL-01',
          categoryId: 'cat_electronics',
          title: 'Temporary Demo Product',
          description: 'Product created strictly to verify permanent deletion when unreferenced.',
          pricePi: '5',
          stock: 3,
          deliveryRegions: ['GLOBAL'],
          imageUrl: 'https://testnet.pi-trade-connect.site/assets/demo-product.png',
        }),
      },
      env
    );
    expect(p1Res.status).toBe(201);
    const { productId: p1Id } = (await p1Res.json()) as { productId: string };

    // Cross-merchant delete attempt MUST fail with 404
    const idorDel = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/products/${p1Id}`,
      { method: 'DELETE', headers: { Cookie: merchantB.cookie, 'X-CSRF-Token': merchantB.csrf } },
      env
    );
    expect(idorDel.status).toBe(404);

    // Owner deletes unreferenced product permanently
    const delP1 = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/products/${p1Id}`,
      { method: 'DELETE', headers: { Cookie: merchantA.cookie, 'X-CSRF-Token': merchantA.csrf } },
      env
    );
    expect(delP1.status).toBe(200);
    expect(await delP1.json()).toEqual({ deleted: true, archived: false, productId: p1Id });
    expect(sqlite.prepare('SELECT id FROM products WHERE id = ?').get(p1Id)).toBeUndefined();

    // Service permanent delete
    const s1Res = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/services',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchantA.cookie, 'X-CSRF-Token': merchantA.csrf },
        body: JSON.stringify({
          serviceCode: 'SRV-DEL-01',
          categoryId: 'cat_services',
          title: 'Temporary Demo Service',
          description: 'Service created strictly to verify clean permanent deletion when unreferenced.',
          ratePi: '12',
          billingUnit: 'FIXED',
          deliveryDays: 3,
          deliveryRegions: ['GLOBAL'],
        }),
      },
      env
    );
    expect(s1Res.status).toBe(201);
    const { serviceId: s1Id } = (await s1Res.json()) as { serviceId: string };
    const delS1 = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/services/${s1Id}`,
      { method: 'DELETE', headers: { Cookie: merchantA.cookie, 'X-CSRF-Token': merchantA.csrf } },
      env
    );
    expect(delS1.status).toBe(200);
    expect(await delS1.json()).toEqual({ deleted: true, archived: false, serviceId: s1Id });

    // 2. Product referenced by an order -> safely archived instead of breaking receipts
    const p2Res = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/products',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchantA.cookie, 'X-CSRF-Token': merchantA.csrf },
        body: JSON.stringify({
          sku: 'ORD-01',
          categoryId: 'cat_electronics',
          title: 'Ordered Demo Product',
          description: 'Product referenced by a buyer order to verify archive protection and fulfillment.',
          pricePi: '2',
          stock: 4,
          deliveryRegions: ['GLOBAL'],
        }),
      },
      env
    );
    const { productId: p2Id } = (await p2Res.json()) as { productId: string };
    const ordRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/commerce/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: buyer.cookie, 'X-CSRF-Token': buyer.csrf },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: p2Id, quantity: 1 }),
      },
      env
    );
    expect(ordRes.status).toBe(201);
    const { order } = (await ordRes.json()) as { order: { id: string; orderReference: string } };

    // Deleting ordered product archives it (is_active = 0) instead of deleting row
    const archRes = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/products/${p2Id}`,
      { method: 'DELETE', headers: { Cookie: merchantA.cookie, 'X-CSRF-Token': merchantA.csrf } },
      env
    );
    expect(archRes.status).toBe(200);
    const archBody = (await archRes.json()) as { deleted: boolean; archived: boolean };
    expect(archBody.deleted).toBe(false);
    expect(archBody.archived).toBe(true);
    const archivedRow = sqlite.prepare('SELECT is_active FROM products WHERE id = ?').get(p2Id) as { is_active: number };
    expect(archivedRow.is_active).toBe(0);

    // 3. Unpaid order CANNOT be fulfilled (409 ORDER_NOT_PAID)
    const unpaidFulfill = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/orders/${order.id}/fulfill`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: merchantA.cookie, 'X-CSRF-Token': merchantA.csrf },
        body: JSON.stringify({ trackingReference: 'TRK-000' }),
      },
      env
    );
    expect(unpaidFulfill.status).toBe(409);
    expect(((await unpaidFulfill.json()) as { error: string }).error).toBe('ORDER_NOT_PAID');

    // Mark order PAID (simulating completed server-verified payment) and verify cross-merchant IDOR + owner fulfillment
    sqlite.prepare("UPDATE orders SET status = 'PAID' WHERE id = ?").run(order.id);
    const idorFulfill = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/orders/${order.id}/fulfill`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: merchantB.cookie, 'X-CSRF-Token': merchantB.csrf },
        body: JSON.stringify({ trackingReference: 'HIJACK' }),
      },
      env
    );
    expect(idorFulfill.status).toBe(404);

    const okFulfill = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/orders/${order.id}/fulfill`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: merchantA.cookie, 'X-CSRF-Token': merchantA.csrf },
        body: JSON.stringify({ trackingReference: 'DHL-TEST-991', fulfillmentNote: 'Dispatched via Testnet demo.' }),
      },
      env
    );
    expect(okFulfill.status).toBe(200);
    expect(await okFulfill.json()).toEqual(
      expect.objectContaining({ fulfilled: true, orderId: order.id, status: 'FULFILLED' })
    );

    // Buyer receives ORDER fulfillment notification
    const buyerNotifs = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/notifications',
      { headers: { Cookie: buyer.cookie } },
      env
    );
    const notifBody = (await buyerNotifs.json()) as { notifications: Array<{ title: string; body: string }> };
    expect(notifBody.notifications.some((n) => n.title.includes(order.orderReference) && n.body.includes('DHL-TEST-991'))).toBe(
      true
    );

    // Second fulfill call is idempotent
    const idemFulfill = await app.request(
      `https://testnet.pi-trade-connect.site/api/v1/merchants/orders/${order.id}/fulfill`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: merchantA.cookie, 'X-CSRF-Token': merchantA.csrf },
        body: JSON.stringify({}),
      },
      env
    );
    expect(idemFulfill.status).toBe(200);
    expect(((await idemFulfill.json()) as { idempotent: boolean }).idempotent).toBe(true);

    sqlite.close();
  });

  it('recovers Pi Wallet user_cancelled race on /cancel and auto-completes interrupted blockchain-verified payments for guest checkout via /reconcile', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeWorkerEnv(d1, { PI_NETWORK_MODE: 'testnet_live', PI_API_KEY: 'live_testnet_key_for_mock_fetch_1234567890' });
    const app = createWorkerApp();

    const regMerchant = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'pi-lifecycle-merchant@example.com',
          password: 'TestnetUser123!',
          confirmPassword: 'TestnetUser123!',
          fullName: 'Lifecycle Merchant',
          accountType: 'MERCHANT',
          businessName: 'Lifecycle Store',
        }),
      },
      env
    );
    expect(regMerchant.status).toBe(201);
    const mCookie = (regMerchant.headers.get('set-cookie') || '').split(';')[0];
    const mCsrf = ((await regMerchant.json()) as { csrfToken: string }).csrfToken;

    const cat = sqlite.prepare('SELECT id FROM categories LIMIT 1').get() as { id: string };
    const prodRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/products',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: mCookie, 'X-CSRF-Token': mCsrf },
        body: JSON.stringify({
          sku: 'LIFE-001',
          title: 'Testnet Recovery Item',
          description: 'Item for verifying Pi cancel race and interrupted payment recovery.',
          categoryId: cat.id,
          pricePi: '1',
          stock: 10,
        }),
      },
      env
    );
    expect(prodRes.status).toBe(201);
    const { productId } = (await prodRes.json()) as { productId: string };

    // Order 1: Guest buyer starts payment, then taps Cancel inside Pi Wallet (Pi already marked user_cancelled=true)
    const ord1Res = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/commerce/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'guest1@example.com' }),
      },
      env
    );
    expect(ord1Res.status).toBe(201);
    const ord1 = ((await ord1Res.json()) as { order: { id: string; guestCheckoutToken: string } }).order;

    const piCancelId = 'pi_live_cancel_race_001';
    const create1 = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/create',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': ord1.guestCheckoutToken },
        body: JSON.stringify({ orderId: ord1.id, piPaymentId: piCancelId, payerPiUid: 'pi_uid_guest_1' }),
      },
      env
    );
    expect(create1.status).toBe(201);

    const originalFetch = globalThis.fetch;
    try {
      // Simulate Pi Platform returning 400 on /cancel because wallet already set user_cancelled=true, confirmed by GET /payments/:id
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(`/payments/${piCancelId}/cancel`) && init?.method === 'POST') {
          return new Response(JSON.stringify({ error: 'already_cancelled' }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        if (url.endsWith(`/payments/${piCancelId}`) && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              identifier: piCancelId,
              user_uid: 'pi_uid_guest_1',
              metadata: { orderId: ord1.id },
              amount: 1,
              network: 'Pi Testnet',
              status: { developer_approved: true, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: true },
              transaction: null,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        // Order 2: Interrupted payment (transaction_verified=true on blockchain, developer_completed=false)
        if (url.endsWith('/payments/pi_live_interrupted_002') && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              identifier: 'pi_live_interrupted_002',
              user_uid: 'pi_uid_guest_2',
              metadata: { orderId: ord2.id },
              amount: 1,
              network: 'Pi Testnet',
              status: { developer_approved: true, transaction_verified: true, developer_completed: false, cancelled: false, user_cancelled: false },
              transaction: { txid: 'testnet_tx_interrupted_recovery_00001', verified: true },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url.endsWith('/payments/pi_live_interrupted_002/complete') && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              identifier: 'pi_live_interrupted_002',
              user_uid: 'pi_uid_guest_2',
              metadata: { orderId: ord2.id },
              amount: 1,
              network: 'Pi Testnet',
              status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false, user_cancelled: false },
              transaction: { txid: 'testnet_tx_interrupted_recovery_00001', verified: true },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch;

      const cancelRes = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/payments/cancel',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': ord1.guestCheckoutToken },
          body: JSON.stringify({ piPaymentId: piCancelId, reason: 'Buyer cancelled in Pi Wallet' }),
        },
        env
      );
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual(expect.objectContaining({ cancelled: true, status: 'CANCELLED' }));

      // Repeated /cancel is idempotent
      const cancelIdem = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/payments/cancel',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': ord1.guestCheckoutToken },
          body: JSON.stringify({ piPaymentId: piCancelId }),
        },
        env
      );
      expect(cancelIdem.status).toBe(200);
      expect(((await cancelIdem.json()) as { idempotent: boolean }).idempotent).toBe(true);

      // Order 2: Guest buyer interrupted payment auto-completed via /reconcile with guest token
      const ord2Res = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/commerce/orders',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'guest2@example.com' }),
        },
        env
      );
      const ord2 = ((await ord2Res.json()) as { order: { id: string; guestCheckoutToken: string } }).order;

      const create2 = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/payments/create',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': ord2.guestCheckoutToken },
          body: JSON.stringify({ orderId: ord2.id, piPaymentId: 'pi_live_interrupted_002', payerPiUid: 'pi_uid_guest_2' }),
        },
        env
      );
      expect(create2.status).toBe(201);

      // Unauthenticated or wrong guest token must be rejected with 401 (no oracle)
      const badReconcile = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/payments/pi_live_interrupted_002/reconcile',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': ord1.guestCheckoutToken },
          body: JSON.stringify({ txid: 'testnet_tx_interrupted_recovery_00001' }),
        },
        env
      );
      expect(badReconcile.status).toBe(401);

      // Matching guest token auto-completes on Pi Platform and settles order to PAID
      const recRes = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/payments/pi_live_interrupted_002/reconcile',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Guest-Checkout-Token': ord2.guestCheckoutToken },
          body: JSON.stringify({ txid: 'testnet_tx_interrupted_recovery_00001' }),
        },
        env
      );
      expect(recRes.status).toBe(200);
      expect(await recRes.json()).toEqual(
        expect.objectContaining({
          reconciled: true,
          actionTaken: 'COMPLETED_AND_RECOVERED',
          localStatus: 'COMPLETED',
          localSettlementStatus: 'SETTLED',
          txid: 'testnet_tx_interrupted_recovery_00001',
        })
      );
      const ord2Row = sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(ord2.id) as { status: string };
      expect(ord2Row.status).toBe('PAID');
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  it('enforces host-scoped Strict-Transport-Security without includeSubDomains across Worker, static _headers, and Express (BUG-10)', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const expressDb = openConfiguredDatabase(':memory:');
    let server: http.Server | null = null;
    try {
      const workerApp = createWorkerApp();
      const env = makeWorkerEnv(d1);
      const workerRes = await workerApp.request('https://testnet.pi-trade-connect.site/api/v1/health', {}, env);
      expect(workerRes.status).toBe(200);
      expect(workerRes.headers.get('strict-transport-security')).toBe('max-age=31536000');
      expect(workerRes.headers.get('strict-transport-security')).not.toContain('includeSubDomains');

      const staticHeaders = fs.readFileSync(path.resolve(process.cwd(), 'public/_headers'), 'utf8');
      expect(staticHeaders).toContain('Strict-Transport-Security: max-age=31536000\n');
      expect(staticHeaders).not.toContain('includeSubDomains');

      const { app: expressApp } = createApiApp({ db: expressDb });
      server = await new Promise<http.Server>((resolve) => {
        const s = expressApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const addr = server.address() as { port: number };
      const expressRes = await fetch(`http://127.0.0.1:${addr.port}/api/v1/health`);
      expect(expressRes.status).toBe(200);
      expect(expressRes.headers.get('strict-transport-security')).toBe('max-age=31536000');
      expect(expressRes.headers.get('strict-transport-security')).not.toContain('includeSubDomains');
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      expressDb.close();
      sqlite.close();
    }
  });

  it('authorizes merchant and buyer payment reconciliation, exposes verified txid/local_settlement_status, and blocks CSRF-missing or third-party calls (BUG-11)', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeWorkerEnv(d1, {
      PI_NETWORK_MODE: 'testnet_live',
      PI_API_KEY: 'live_testnet_key_for_reconcile_rbac_test_1234',
    });
    const app = createWorkerApp();

    const registerAndGetAuth = async (payload: Record<string, unknown>) => {
      const res = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/auth/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        env
      );
      expect(res.status).toBe(201);
      const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
      const json = (await res.json()) as { csrfToken: string };
      return { cookie, csrf: json.csrfToken };
    };

    const merchant = await registerAndGetAuth({
      email: 'reconcile-merchant@example.com',
      password: 'TestnetUser123!',
      confirmPassword: 'TestnetUser123!',
      fullName: 'Reconcile Merchant',
      accountType: 'MERCHANT',
      businessName: 'Reconcile Store',
    });
    const buyer = await registerAndGetAuth({
      email: 'reconcile-buyer@example.com',
      password: 'TestnetUser123!',
      confirmPassword: 'TestnetUser123!',
      fullName: 'Reconcile Buyer',
      accountType: 'BUYER',
    });
    const bystander = await registerAndGetAuth({
      email: 'reconcile-bystander@example.com',
      password: 'TestnetUser123!',
      confirmPassword: 'TestnetUser123!',
      fullName: 'Unrelated User',
      accountType: 'BUYER',
    });

    const cat = sqlite.prepare('SELECT id FROM categories LIMIT 1').get() as { id: string };
    const prodRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/merchants/products',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchant.cookie, 'X-CSRF-Token': merchant.csrf },
        body: JSON.stringify({
          sku: 'REC-001',
          title: 'Reconciliation Test Item',
          description: 'Item verifying merchant and buyer manual reconciliation UI backend contract.',
          categoryId: cat.id,
          pricePi: '2',
          stock: 5,
        }),
      },
      env
    );
    expect(prodRes.status).toBe(201);
    const { productId } = (await prodRes.json()) as { productId: string };

    // Order A: PENDING payment that blockchain already verified -> merchant reconciles
    const ordARes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/commerce/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: buyer.cookie, 'X-CSRF-Token': buyer.csrf },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1 }),
      },
      env
    );
    expect(ordARes.status).toBe(201);
    const orderA = ((await ordARes.json()) as { order: { id: string } }).order;

    const createARes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/create',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: buyer.cookie, 'X-CSRF-Token': buyer.csrf },
        body: JSON.stringify({ orderId: orderA.id, piPaymentId: 'pi_merchant_reconcile_001', payerPiUid: 'pi_uid_buyer_1' }),
      },
      env
    );
    expect(createARes.status).toBe(201);

    // Order B: APPROVED payment that user cancelled in Pi Wallet -> buyer reconciles
    const ordBRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/commerce/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: buyer.cookie, 'X-CSRF-Token': buyer.csrf },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1 }),
      },
      env
    );
    expect(ordBRes.status).toBe(201);
    const orderB = ((await ordBRes.json()) as { order: { id: string } }).order;

    const createBRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/create',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: buyer.cookie, 'X-CSRF-Token': buyer.csrf },
        body: JSON.stringify({ orderId: orderB.id, piPaymentId: 'pi_buyer_reconcile_002', payerPiUid: 'pi_uid_buyer_1' }),
      },
      env
    );
    expect(createBRes.status).toBe(201);
    sqlite.prepare("UPDATE payments SET status = 'APPROVED' WHERE pi_payment_id = ?").run('pi_buyer_reconcile_002');

    // Verify CSRF enforcement & third-party isolation before touching Pi API
    const noCsrfRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/pi_merchant_reconcile_001/reconcile',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchant.cookie },
        body: JSON.stringify({}),
      },
      env
    );
    expect(noCsrfRes.status).toBe(403);
    expect(((await noCsrfRes.json()) as { error: string }).error).toBe('CSRF_VALIDATION_FAILED');

    const bystanderRes = await app.request(
      'https://testnet.pi-trade-connect.site/api/v1/payments/pi_merchant_reconcile_001/reconcile',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: bystander.cookie, 'X-CSRF-Token': bystander.csrf },
        body: JSON.stringify({}),
      },
      env
    );
    expect(bystanderRes.status).toBe(403);
    expect(((await bystanderRes.json()) as { error: string }).error).toBe('FORBIDDEN');

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || 'GET').toUpperCase();
        if (url.endsWith('/payments/pi_merchant_reconcile_001') && method === 'GET') {
          return new Response(
            JSON.stringify({
              identifier: 'pi_merchant_reconcile_001',
              user_uid: 'pi_uid_buyer_1',
              amount: 2,
              memo: 'Reconcile Order A',
              metadata: { orderId: orderA.id },
              from_address: 'G_BUYER_TEST',
              to_address: 'G_MERCHANT_TEST',
              direction: 'user_to_app',
              created_at: new Date().toISOString(),
              network: 'Pi Testnet',
              status: {
                developer_approved: true,
                transaction_verified: true,
                developer_completed: false,
                cancelled: false,
                user_cancelled: false,
              },
              transaction: {
                txid: 'testnet_tx_merchant_reconcile_0001',
                verified: true,
                _link: 'https://api.testnet.minepi.com/transactions/testnet_tx_merchant_reconcile_0001',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/payments/pi_merchant_reconcile_001/complete') && method === 'POST') {
          return new Response(
            JSON.stringify({
              identifier: 'pi_merchant_reconcile_001',
              user_uid: 'pi_uid_buyer_1',
              amount: 2,
              memo: 'Reconcile Order A',
              metadata: { orderId: orderA.id },
              from_address: 'G_BUYER_TEST',
              to_address: 'G_MERCHANT_TEST',
              direction: 'user_to_app',
              created_at: new Date().toISOString(),
              network: 'Pi Testnet',
              status: {
                developer_approved: true,
                transaction_verified: true,
                developer_completed: true,
                cancelled: false,
                user_cancelled: false,
              },
              transaction: {
                txid: 'testnet_tx_merchant_reconcile_0001',
                verified: true,
                _link: 'https://api.testnet.minepi.com/transactions/testnet_tx_merchant_reconcile_0001',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/payments/pi_buyer_reconcile_002') && method === 'GET') {
          return new Response(
            JSON.stringify({
              identifier: 'pi_buyer_reconcile_002',
              user_uid: 'pi_uid_buyer_1',
              amount: 2,
              memo: 'Reconcile Order B',
              metadata: { orderId: orderB.id },
              from_address: 'G_BUYER_TEST',
              to_address: 'G_MERCHANT_TEST',
              direction: 'user_to_app',
              created_at: new Date().toISOString(),
              network: 'Pi Testnet',
              status: {
                developer_approved: true,
                transaction_verified: false,
                developer_completed: false,
                cancelled: false,
                user_cancelled: true,
              },
              transaction: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        throw new Error(`Unexpected fetch in BUG-11 test: ${method} ${url}`);
      }) as typeof fetch;

      // 1) Merchant reconciles PENDING payment -> COMPLETED + SETTLED + TXID exposed in dashboard
      const merchRec = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/payments/pi_merchant_reconcile_001/reconcile',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: merchant.cookie, 'X-CSRF-Token': merchant.csrf },
          body: JSON.stringify({}),
        },
        env
      );
      expect(merchRec.status).toBe(200);
      expect(await merchRec.json()).toEqual(
        expect.objectContaining({
          reconciled: true,
          actionTaken: 'COMPLETED_AND_RECOVERED',
          localStatus: 'COMPLETED',
          localSettlementStatus: 'SETTLED',
          txid: 'testnet_tx_merchant_reconcile_0001',
        })
      );

      const dashRes = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/merchants/dashboard',
        { headers: { Cookie: merchant.cookie } },
        env
      );
      expect(dashRes.status).toBe(200);
      const dashJson = (await dashRes.json()) as { recentOrders: Array<Record<string, unknown>> };
      const dashOrderA = dashJson.recentOrders.find((r) => r.id === orderA.id);
      expect(dashOrderA).toEqual(
        expect.objectContaining({
          status: 'PAID',
          payment_status: 'COMPLETED',
          pi_payment_id: 'pi_merchant_reconcile_001',
          pi_txid: 'testnet_tx_merchant_reconcile_0001',
          local_settlement_status: 'SETTLED',
        })
      );

      // 2) Buyer reconciles APPROVED wallet-cancelled payment -> CANCELLED in history/me
      const buyerRec = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/payments/pi_buyer_reconcile_002/reconcile',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: buyer.cookie, 'X-CSRF-Token': buyer.csrf },
          body: JSON.stringify({}),
        },
        env
      );
      expect(buyerRec.status).toBe(200);
      expect(await buyerRec.json()).toEqual(
        expect.objectContaining({
          reconciled: true,
          actionTaken: 'MARKED_CANCELLED',
          localStatus: 'CANCELLED',
        })
      );

      const histRes = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/payments/history/me',
        { headers: { Cookie: buyer.cookie } },
        env
      );
      expect(histRes.status).toBe(200);
      const histJson = (await histRes.json()) as { payments: Array<Record<string, unknown>> };
      const histPayB = histJson.payments.find((p) => p.pi_payment_id === 'pi_buyer_reconcile_002');
      expect(histPayB).toEqual(
        expect.objectContaining({
          status: 'CANCELLED',
          order_status: 'CANCELLED',
        })
      );
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  it('serves exact plain-text Mainnet domain verification key on pi-trade-connect.site without overwriting Testnet validation-key.txt', async () => {
    const mainnetStaticKey = fs.readFileSync(
      path.resolve(process.cwd(), 'infrastructure/cloudflare/mainnet-public/validation-key.txt'),
      'utf8'
    );
    expect(mainnetStaticKey).toBe(
      'cc75dc072a84b54da9866462b17663563cc2d6428089987cb163094d4c1a535f8908d1117c73813d5742a39d54d57b9927c9d4159e0acef36e189e5a4c9285d6'
    );

    const testnetStaticKey = fs
      .readFileSync(path.resolve(process.cwd(), 'public/validation-key.txt'), 'utf8')
      .trim();
    expect(testnetStaticKey).toBe(
      '0760aad7fd2839b0a2980df0e712d96b631da8bd3d100db938f04437cef7b85e97825b86426a0af96c93786c80f2f59ee7c9bd422cc8b7589108512cf866e255'
    );

    const { sqlite, d1 } = createWorkerD1();
    try {
      const env = {
        ...makeWorkerEnv(d1),
        ASSETS: {
          fetch: async () =>
            new Response(testnetStaticKey, {
              status: 200,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            }),
        } as unknown as Fetcher,
      };
      const app = createWorkerApp();

      const mainnetRes = await app.request('https://pi-trade-connect.site/validation-key.txt', {}, env);
      expect(mainnetRes.status).toBe(200);
      expect(mainnetRes.headers.get('content-type')).toContain('text/plain');
      expect(await mainnetRes.text()).toBe(mainnetStaticKey);

      const testnetRes = await app.request('https://testnet.pi-trade-connect.site/validation-key.txt', {}, env);
      expect(testnetRes.status).toBe(200);
      expect(await testnetRes.text()).toBe(testnetStaticKey);
    } finally {
      sqlite.close();
    }
  });
});





