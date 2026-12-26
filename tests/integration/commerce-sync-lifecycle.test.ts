import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import workerEntry from '../../apps/worker/src/index.ts';
import { signHmacPayloadAsync } from '../../apps/worker/src/crypto.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';
import { createApiApp } from '../../apps/api/src/app.ts';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { signHmacPayload } from '../../packages/security/src/crypto.ts';

function createSqliteD1Adapter(): { db: Database.Database; d1: D1Database } {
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
    prepare(query: string) {
      return makePrepared(query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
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

function createWorkerTestEnv(d1: D1Database): WorkerEnv {
  const kvStore = new Map<string, string>();
  return {
    DB: d1,
    KV_STORE: {
      async get(k: string) {
        return kvStore.get(k) ?? null;
      },
      async put(k: string, v: string) {
        kvStore.set(k, String(v));
      },
      async delete(k: string) {
        kvStore.delete(k);
      },
    } as unknown as KVNamespace,
    STORAGE_BUCKET: {
      async get() {
        return null;
      },
    } as unknown as R2Bucket,
    ASSETS: {
      async fetch() {
        return new Response('<html>SPA</html>', { status: 200 });
      },
    } as unknown as Fetcher,
    ENVIRONMENT: 'production',
    APP_URL: 'https://testnet.pi-trade-connect.site',
    ALLOWED_ORIGINS: 'https://testnet.pi-trade-connect.site',
    WEBAUTHN_RP_ID: 'testnet.pi-trade-connect.site',
    WEBAUTHN_ORIGIN: 'https://testnet.pi-trade-connect.site',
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

function extractCookie(res: Response): string {
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

describe('In-App Cart Checkout, Inventory Sync & Order Lifecycle / Returns (Worker D1 + Express Parity)', () => {
  it('executes full CSV import, webhook delta sync, bounded retry, multi-merchant cart checkout, oversell prevention, order tracking & returns on Worker D1', async () => {
    const { db, d1 } = createSqliteD1Adapter();
    const env = createWorkerTestEnv(d1);
    const origin = 'https://testnet.pi-trade-connect.site';

    const wFetch = (pathUrl: string, init?: RequestInit) =>
      workerEntry.fetch(new Request(`${origin}${pathUrl}`, init), env, {} as ExecutionContext);
    const verifyAndLoginWorker = async (email: string, password: string, userId: string) => {
      db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(userId);
      const response = await wFetch('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      expect(response.status).toBe(200);
      const data = (await response.json()) as { csrfToken: string };
      return { cookie: extractCookie(response), csrfToken: data.csrfToken };
    };

    try {
      // 1. Register two independent merchants + admin
      const regAdmin = await wFetch('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'author.farhanfaiz@gmail.com',
          password: 'AdminPassword123!',
          fullName: 'Founder Admin',
          accountType: 'BUYER',
        }),
      });
      expect(regAdmin.status).toBe(201);
      const adminJson = (await regAdmin.json()) as { user: { id: string } };
      db.prepare("UPDATE users SET role = 'SUPER_ADMIN', email_verified = 1 WHERE id = ?").run(adminJson.user.id);
      const adminSession = await verifyAndLoginWorker('author.farhanfaiz@gmail.com', 'AdminPassword123!', adminJson.user.id);
      const adminCookie = adminSession.cookie;

      const regM1 = await wFetch('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'seller1@example.com',
          password: 'Seller1Password!',
          fullName: 'Seller One',
          accountType: 'MERCHANT',
          businessName: 'Alpine Pi Gear',
          country: 'US',
        }),
      });
      expect(regM1.status).toBe(201);
      const m1Json = (await regM1.json()) as { user: { id: string; merchantId: string } };
      const m1Session = await verifyAndLoginWorker('seller1@example.com', 'Seller1Password!', m1Json.user.id);
      const m1Cookie = m1Session.cookie;

      const regM2 = await wFetch('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'seller2@example.com',
          password: 'Seller2Password!',
          fullName: 'Seller Two',
          accountType: 'MERCHANT',
          businessName: 'Nordic Digital Studio',
          country: 'DE',
        }),
      });
      expect(regM2.status).toBe(201);
      const m2Json = (await regM2.json()) as { user: { id: string; merchantId: string } };
      const m2Session = await verifyAndLoginWorker('seller2@example.com', 'Seller2Password!', m2Json.user.id);
      const m2Cookie = m2Session.cookie;

      // 2. Connect stores & test CSV dry-run + UPDATE / SKIP conflict behavior
      const s1Res = await wFetch('/api/v1/merchants/stores', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: m1Cookie, 'X-CSRF-Token': m1Session.csrfToken },
        body: JSON.stringify({
          storeName: 'Alpine Storefront',
          platform: 'WOOCOMMERCE',
          storeUrl: 'https://alpine.example.com',
        }),
      });
      expect(s1Res.status).toBe(201);
      const { storeId: store1Id } = (await s1Res.json()) as { storeId: string };

      const s2Res = await wFetch('/api/v1/merchants/stores', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: m2Cookie, 'X-CSRF-Token': m2Session.csrfToken },
        body: JSON.stringify({
          storeName: 'Nordic Storefront',
          platform: 'SHOPIFY',
          storeUrl: 'https://nordic.example.com',
        }),
      });
      expect(s2Res.status).toBe(201);
      const { storeId: store2Id } = (await s2Res.json()) as { storeId: string };

      const csvSample = [
        'sku,title,price_pi,stock,category,description,variants,attributes',
        'ALP-CAM-01,"Action Camera 4K",12.5,5,hardware,"Waterproof 4K action camera for riders","[{""sku"":""ALP-CAM-01-PRO"",""label"":""Pro Bundle"",""pricePi"":""15.0"",""stock"":5}]","{""resolution"":""4K""}"',
      ].join('\n');

      const dryRunRes = await wFetch(`/api/v1/merchants/stores/${store1Id}/import-csv`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: m1Cookie, 'X-CSRF-Token': m1Session.csrfToken },
        body: JSON.stringify({ csvContent: csvSample, conflictMode: 'UPDATE', dryRun: true }),
      });
      expect(dryRunRes.status).toBe(200);
      const dryJson = (await dryRunRes.json()) as { dryRun: boolean; totalValid: number };
      expect(dryJson.dryRun).toBe(true);
      expect(dryJson.totalValid).toBe(1);

      const csvImportRes = await wFetch(`/api/v1/merchants/stores/${store1Id}/import-csv`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: m1Cookie, 'X-CSRF-Token': m1Session.csrfToken },
        body: JSON.stringify({ csvContent: csvSample, conflictMode: 'UPDATE', dryRun: false }),
      });
      expect(csvImportRes.status).toBe(200);
      const importJson = (await csvImportRes.json()) as { itemsCreated: number; status: string };
      expect(importJson.status).toBe('SUCCEEDED');
      expect(importJson.itemsCreated).toBe(1);

      // SKIP conflict rule leaves existing SKU unmodified
      const csvSkipRes = await wFetch(`/api/v1/merchants/stores/${store1Id}/import-csv`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: m1Cookie, 'X-CSRF-Token': m1Session.csrfToken },
        body: JSON.stringify({
          csvContent: 'sku,title,price_pi,stock,category,description\nALP-CAM-01,"Should Not Overwrite",99.9,1,hardware,"Should skip duplicate SKU"',
          conflictMode: 'SKIP',
          dryRun: false,
        }),
      });
      expect(csvSkipRes.status).toBe(200);
      expect(((await csvSkipRes.json()) as { itemsSkipped: number }).itemsSkipped).toBe(1);

      // Sync item into Merchant 2 store via /sync items payload
      const m2SyncRes = await wFetch(`/api/v1/merchants/stores/${store2Id}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: m2Cookie, 'X-CSRF-Token': m2Session.csrfToken },
        body: JSON.stringify({
          syncType: 'FULL_IMPORT',
          items: [
            {
              id: 'shp_101',
              title: 'Nordic UI Design Kit',
              body_html: '<p>Complete Figma and React UI design kit</p>',
              status: 'active',
              variants: [{ sku: 'NRD-UI-01', title: 'Single License', price: '7.5', inventory_quantity: 10 }],
            },
          ],
        }),
      });
      expect(m2SyncRes.status).toBe(200);
      expect(((await m2SyncRes.json()) as { itemsCreated: number }).itemsCreated).toBe(1);

      // 3. Configure Connector + test HMAC Webhook Delta Sync + Bounded Retry
      const connRes = await wFetch(`/api/v1/merchants/stores/${store1Id}/connector`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: m1Cookie, 'X-CSRF-Token': m1Session.csrfToken },
        body: JSON.stringify({
          connectorType: 'WOOCOMMERCE',
          syncMode: 'WEBHOOK',
          apiBaseUrl: 'https://alpine.example.com',
          apiKey: 'ck_test_123',
          apiSecret: 'cs_test_456',
        }),
      });
      expect(connRes.status).toBe(200);
      const { webhookSecret } = (await connRes.json()) as { webhookSecret: string };
      expect(webhookSecret.startsWith('cwh_')).toBe(true);

      // Bad signature is rejected (401)
      const webhookBody = JSON.stringify({
        id: 'ALP-CAM-01',
        sku: 'ALP-CAM-01',
        name: 'Action Camera 4K',
        regular_price: '12.5',
        stock_quantity: 4,
      });
      const badHook = await wFetch(`/api/v1/merchants/stores/${store1Id}/connector-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-ptc-timestamp': String(Math.floor(Date.now() / 1000)),
          'x-ptc-signature': 'sha256=deadbeef',
        },
        body: webhookBody,
      });
      expect(badHook.status).toBe(401);

      // Valid HMAC signature updates stock from 5 -> 4
      const tsNow = Math.floor(Date.now() / 1000);
      const validSig = await signHmacPayloadAsync(webhookSecret, tsNow, webhookBody);
      const goodHook = await wFetch(`/api/v1/merchants/stores/${store1Id}/connector-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-ptc-timestamp': String(tsNow),
          'x-ptc-signature': `sha256=${validSig}`,
        },
        body: webhookBody,
      });
      expect(goodHook.status).toBe(200);
      expect(((await goodHook.json()) as { itemsUpdated: number }).itemsUpdated).toBe(1);

      // Verify bounded retries (max_retries = 3)
      const syncJobsRes = await wFetch('/api/v1/merchants/sync-jobs', { headers: { Cookie: m1Cookie } });
      const syncJobsJson = (await syncJobsRes.json()) as { jobs: Array<{ id: string }> };
      const retryJobId = syncJobsJson.jobs[0].id;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const r = await wFetch(`/api/v1/merchants/sync-jobs/${retryJobId}/retry`, {
          method: 'POST',
          headers: { Cookie: m1Cookie, 'X-CSRF-Token': m1Session.csrfToken },
        });
        expect(r.status).toBe(200);
      }
      const blockedRetry = await wFetch(`/api/v1/merchants/sync-jobs/${retryJobId}/retry`, {
        method: 'POST',
        headers: { Cookie: m1Cookie, 'X-CSRF-Token': m1Session.csrfToken },
      });
      expect(blockedRetry.status).toBe(409);
      expect(((await blockedRetry.json()) as { error: string }).error).toBe('RETRY_LIMIT_REACHED');

      // 4. Unified Catalog query sees synced SKU, variants, availability
      const catalogRes = await wFetch('/api/v1/commerce/listings?q=ALP-CAM-01');
      expect(catalogRes.status).toBe(200);
      const catalogJson = (await catalogRes.json()) as {
        products: Array<{ id: string; sku: string; quantity_available: number; availabilityStatus: string; variants: Array<{ sku: string }> }>;
      };
      expect(catalogJson.products.length).toBe(1);
      const prod1 = catalogJson.products[0];
      expect(prod1.quantity_available).toBe(4);
      expect(prod1.availabilityStatus).toBe('LOW_STOCK');

      const catalog2Res = await wFetch('/api/v1/commerce/listings?q=Nordic');
      const prod2 = ((await catalog2Res.json()) as { products: Array<{ id: string }> }).products[0];

      // 5. Persistent Cart & Multi-Merchant Checkout + Oversell rejection
      const cartSession = 'cart_sess_worker_integration_12345';
      const oversellAttempt = await wFetch('/api/v1/commerce/cart/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Cart-Session': cartSession },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: prod1.id, quantity: 99 }),
      });
      expect(oversellAttempt.status).toBe(409);
      expect(((await oversellAttempt.json()) as { error: string }).error).toBe('INSUFFICIENT_INVENTORY');

      // Add Merchant 1 item (variant Pro Bundle @ 15 Pi) & Merchant 2 item (7.5 Pi) as guest cart
      const add1 = await wFetch('/api/v1/commerce/cart/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Cart-Session': cartSession },
        body: JSON.stringify({
          listingType: 'PRODUCT',
          listingId: prod1.id,
          variantSku: 'ALP-CAM-01-PRO',
          variantLabel: 'Pro Bundle',
          quantity: 2,
        }),
      });
      expect(add1.status).toBe(201);

      const add2 = await wFetch('/api/v1/commerce/cart/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Cart-Session': cartSession },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: prod2.id, quantity: 1 }),
      });
      expect(add2.status).toBe(201);
      const cartState = ((await add2.json()) as { cart: { itemCount: number; totalPi: string; merchantGroups: unknown[] } }).cart;
      expect(cartState.itemCount).toBe(3);
      expect(cartState.merchantGroups.length).toBe(2);
      expect(cartState.totalPi).toBe('37.5'); // 2*15 + 1*7.5

      // Register Buyer, claim cart session, checkout-cart creates 2 merchant-isolated orders
      const buyerReg = await wFetch('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'buyer-lifecycle@example.com',
          password: 'BuyerPassword123!',
          fullName: 'Grace Buyer',
          accountType: 'BUYER',
        }),
      });
      const buyerRegJson = (await buyerReg.json()) as { user: { id: string } };
      const buyerSession = await verifyAndLoginWorker('buyer-lifecycle@example.com', 'BuyerPassword123!', buyerRegJson.user.id);
      const buyerCookie = buyerSession.cookie;

      const checkoutRes = await wFetch('/api/v1/commerce/orders/checkout-cart', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buyerCookie,
          'X-CSRF-Token': buyerSession.csrfToken,
          'X-Cart-Session': cartSession,
        },
        body: JSON.stringify({
          buyerEmail: 'buyer-lifecycle@example.com',
          shippingAddress: {
            recipientName: 'Grace Buyer',
            line1: '101 Pioneer Plaza',
            city: 'Austin',
            countryCode: 'US',
            postalCode: '78701',
          },
        }),
      });
      expect(checkoutRes.status).toBe(201);
      const checkoutJson = (await checkoutRes.json()) as {
        orders: Array<{ id: string; totalPi: string; merchant: { id: string } }>;
      };
      expect(checkoutJson.orders.length).toBe(2);
      const alpineOrder = checkoutJson.orders.find((o) => o.merchant.id === m1Json.user.merchantId)!;
      expect(alpineOrder.totalPi).toBe('30');

      // Inventory hold reduced available quantity from 4 -> 2
      const invRow = db.prepare('SELECT quantity_available, reserved_quantity FROM inventory WHERE product_id = ?').get(prod1.id) as {
        quantity_available: number;
        reserved_quantity: number;
      };
      expect(invRow.quantity_available).toBe(2);
      expect(invRow.reserved_quantity).toBe(2);

      // 6. Pay Alpine order -> Complete -> Advance Order Lifecycle -> Deliver -> Return -> Link Refund (REFUND_PENDING)
      const buyerPayHeaders = {
        'Content-Type': 'application/json',
        Cookie: buyerCookie,
        'X-CSRF-Token': buyerSession.csrfToken,
      };
      const pid = `pi_cart_${crypto.randomBytes(6).toString('hex')}`;
      expect(
        (
          await wFetch('/api/v1/payments/create', {
            method: 'POST',
            headers: buyerPayHeaders,
            body: JSON.stringify({ orderId: alpineOrder.id, piPaymentId: pid }),
          })
        ).status
      ).toBe(201);
      expect(
        (
          await wFetch('/api/v1/payments/approve', {
            method: 'POST',
            headers: buyerPayHeaders,
            body: JSON.stringify({ piPaymentId: pid }),
          })
        ).status
      ).toBe(200);
      expect(
        (
          await wFetch('/api/v1/payments/complete', {
            method: 'POST',
            headers: buyerPayHeaders,
            body: JSON.stringify({ piPaymentId: pid, txid: `tx_cart_${crypto.randomBytes(8).toString('hex')}` }),
          })
        ).status
      ).toBe(200);

      // Reserved stock was committed cleanly (reserved_quantity back to 0)
      const invAfterPay = db.prepare('SELECT quantity_available, reserved_quantity FROM inventory WHERE product_id = ?').get(prod1.id) as {
        quantity_available: number;
        reserved_quantity: number;
      };
      expect(invAfterPay.quantity_available).toBe(2);
      expect(invAfterPay.reserved_quantity).toBe(0);

      // Merchant progresses order: PAID -> CONFIRMED -> SHIPPED (with carrier + tracking) -> DELIVERED
      const m1Headers = { 'Content-Type': 'application/json', Cookie: m1Cookie, 'X-CSRF-Token': m1Session.csrfToken };
      expect(
        (
          await wFetch(`/api/v1/merchants/orders/${alpineOrder.id}/lifecycle`, {
            method: 'PATCH',
            headers: m1Headers,
            body: JSON.stringify({ lifecycleStage: 'CONFIRMED', notes: 'Stock verified in warehouse' }),
          })
        ).status
      ).toBe(200);

      const shipRes = await wFetch(`/api/v1/merchants/orders/${alpineOrder.id}/lifecycle`, {
        method: 'PATCH',
        headers: m1Headers,
        body: JSON.stringify({
          lifecycleStage: 'SHIPPED',
          carrier: 'DHL Express',
          trackingNumber: 'DHL-PI-998877',
          trackingUrl: 'https://tracking.example.com/DHL-PI-998877',
          estimatedDeliveryAt: '2027-01-04',
        }),
      });
      expect(shipRes.status).toBe(200);

      const deliveryEvidenceRes = await wFetch(`/api/v1/trust/orders/${alpineOrder.id}/evidence`, {
        method: 'POST',
        headers: m1Headers,
        body: JSON.stringify({
          evidenceType: 'DELIVERY_PROOF',
          evidenceRef: 'https://evidence.example.com/delivery/DHL-PI-998877',
          description: 'Test-only delivery proof attached by merchant.',
        }),
      });
      expect(deliveryEvidenceRes.status).toBe(201);

      expect(
        (
          await wFetch(`/api/v1/merchants/orders/${alpineOrder.id}/lifecycle`, {
            method: 'PATCH',
            headers: m1Headers,
            body: JSON.stringify({ lifecycleStage: 'DELIVERED', notes: 'Signed by buyer' }),
          })
        ).status
      ).toBe(200);

      // Invalid backward transition is rejected (409)
      const invalidBack = await wFetch(`/api/v1/merchants/orders/${alpineOrder.id}/lifecycle`, {
        method: 'PATCH',
        headers: m1Headers,
        body: JSON.stringify({ lifecycleStage: 'CONFIRMED' }),
      });
      expect(invalidBack.status).toBe(409);

      // Buyer inspects full order timeline & shipment tracking
      const detailRes = await wFetch(`/api/v1/commerce/orders/${alpineOrder.id}`, {
        headers: { Cookie: buyerCookie },
      });
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as {
        order: { lifecycleStage: string };
        shipment: { carrier: string; tracking_number: string };
        timeline: Array<{ stage: string }>;
      };
      expect(detailJson.order.lifecycleStage).toBe('DELIVERED');
      expect(detailJson.shipment.carrier).toBe('DHL Express');
      expect(detailJson.shipment.tracking_number).toBe('DHL-PI-998877');
      expect(detailJson.timeline.map((t) => t.stage)).toEqual(
        expect.arrayContaining(['AWAITING_PAYMENT', 'PAID', 'CONFIRMED', 'SHIPPED', 'DELIVERED'])
      );

      // Buyer opens Return Request -> Merchant approves & links Pi Refund Settlement (honest REFUND_PENDING)
      const retRes = await wFetch(`/api/v1/commerce/orders/${alpineOrder.id}/returns`, {
        method: 'POST',
        headers: buyerPayHeaders,
        body: JSON.stringify({
          reasonCategory: 'DAMAGED',
          description: 'Waterproof housing latch arrived cracked during transit.',
          evidenceRef: 'https://cdn.example.com/evidence-photo.jpg',
        }),
      });
      expect(retRes.status).toBe(201);
      const { returnRequest } = (await retRes.json()) as { returnRequest: { id: string; status: string } };
      expect(returnRequest.status).toBe('REQUESTED');

      const decRes = await wFetch(`/api/v1/merchants/returns/${returnRequest.id}/decision`, {
        method: 'POST',
        headers: m1Headers,
        body: JSON.stringify({
          decision: 'APPROVE',
          createRefundRequest: true,
          notes: 'Approved RMA and linked to merchant-managed Pi refund settlement.',
        }),
      });
      expect(decRes.status).toBe(200);
      const decJson = (await decRes.json()) as { status: string; lifecycleStage: string; refundId: string };
      expect(decJson.status).toBe('REFUND_LINKED');
      expect(decJson.lifecycleStage).toBe('REFUND_PENDING');
      expect(typeof decJson.refundId).toBe('string');

      // Admin Overview monitors syncJobs & returnRequests
      const adminOverview = await wFetch('/api/v1/admin/overview', { headers: { Cookie: adminCookie } });
      expect(adminOverview.status).toBe(200);
      const ovJson = (await adminOverview.json()) as {
        syncJobs: Array<{ id: string }>;
        returnRequests: Array<{ id: string; status: string }>;
      };
      expect(ovJson.syncJobs.length).toBeGreaterThanOrEqual(3);
      expect(ovJson.returnRequests.some((r) => r.id === returnRequest.id && r.status === 'REFUND_LINKED')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('maintains Express API parity for cart checkout, CSV import, webhook sync, order lifecycle, and returns', async () => {
    const db = openConfiguredDatabase(':memory:');
    const { app } = createApiApp({ db });
    let server: http.Server | undefined;
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;

    try {
      const mRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'express-merch@example.com',
          password: 'MerchPassword123!',
          fullName: 'Express Seller',
          accountType: 'MERCHANT',
          businessName: 'Express Commerce Shop',
        }),
      });
      const mCookie = extractCookie(mRes);
      const mJson = (await mRes.json()) as { csrfToken: string };
      const mHeaders = { 'Content-Type': 'application/json', Cookie: mCookie, 'X-CSRF-Token': mJson.csrfToken };

      const storeRes = await fetch(`${baseUrl}/api/v1/merchants/stores`, {
        method: 'POST',
        headers: mHeaders,
        body: JSON.stringify({
          storeName: 'Express Woo Store',
          platform: 'WOOCOMMERCE',
          storeUrl: 'https://express-woo.example.com',
        }),
      });
      const { storeId } = (await storeRes.json()) as { storeId: string };

      const connRes = await fetch(`${baseUrl}/api/v1/merchants/stores/${storeId}/connector`, {
        method: 'PUT',
        headers: mHeaders,
        body: JSON.stringify({ connectorType: 'CUSTOM_API', syncMode: 'WEBHOOK' }),
      });
      const { webhookSecret } = (await connRes.json()) as { webhookSecret: string };

      const csvRes = await fetch(`${baseUrl}/api/v1/merchants/stores/${storeId}/import-csv`, {
        method: 'POST',
        headers: mHeaders,
        body: JSON.stringify({
          csvContent: 'sku,title,price_pi,stock,category,description\nEXP-1,"Express Synced Keyboard",14.0,3,hardware,"Mechanical 75% keyboard"',
          conflictMode: 'UPDATE',
        }),
      });
      expect(csvRes.status).toBe(200);
      expect(((await csvRes.json()) as { itemsCreated: number }).itemsCreated).toBe(1);

      // Inbound HMAC webhook increases stock from 3 -> 6
      const hookPayload = JSON.stringify({
        eventType: 'inventory.updated',
        items: [{ id: 'EXP-1', sku: 'EXP-1', title: 'Express Synced Keyboard', pricePi: 14, stockQuantity: 6 }],
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = signHmacPayload(webhookSecret, ts, hookPayload);
      const hookRes = await fetch(`${baseUrl}/api/v1/merchants/stores/${storeId}/connector-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-ptc-timestamp': String(ts),
          'x-ptc-signature': `sha256=${sig}`,
        },
        body: hookPayload,
      });
      expect(hookRes.status).toBe(200);

      const catRes = await fetch(`${baseUrl}/api/v1/commerce/listings?q=EXP-1`);
      const prod = ((await catRes.json()) as { products: Array<{ id: string; quantity_available: number }> }).products[0];
      expect(prod.quantity_available).toBe(6);

      // Buyer cart checkout -> complete payment -> ship -> return
      const bRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'express-buyer@example.com',
          password: 'BuyerPassword123!',
          fullName: 'Express Buyer',
          accountType: 'BUYER',
        }),
      });
      const bCookie = extractCookie(bRes);
      const bJson = (await bRes.json()) as { csrfToken: string };
      const bHeaders = { 'Content-Type': 'application/json', Cookie: bCookie, 'X-CSRF-Token': bJson.csrfToken };

      expect(
        (
          await fetch(`${baseUrl}/api/v1/commerce/cart/items`, {
            method: 'POST',
            headers: bHeaders,
            body: JSON.stringify({ listingType: 'PRODUCT', listingId: prod.id, quantity: 2 }),
          })
        ).status
      ).toBe(201);

      const coRes = await fetch(`${baseUrl}/api/v1/commerce/orders/checkout-cart`, {
        method: 'POST',
        headers: bHeaders,
        body: JSON.stringify({ buyerEmail: 'express-buyer@example.com' }),
      });
      expect(coRes.status).toBe(201);
      const order = ((await coRes.json()) as { orders: Array<{ id: string; totalPi: string }> }).orders[0];
      expect(order.totalPi).toBe('28');

      const piPid = `pi_exp_${crypto.randomBytes(6).toString('hex')}`;
      expect((await fetch(`${baseUrl}/api/v1/payments/create`, { method: 'POST', headers: bHeaders, body: JSON.stringify({ orderId: order.id, piPaymentId: piPid }) })).status).toBe(201);
      expect((await fetch(`${baseUrl}/api/v1/payments/approve`, { method: 'POST', headers: bHeaders, body: JSON.stringify({ piPaymentId: piPid }) })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/v1/payments/complete`, { method: 'POST', headers: bHeaders, body: JSON.stringify({ piPaymentId: piPid, txid: 'tx_exp_verified_123456' }) })).status).toBe(200);

      expect(
        (
          await fetch(`${baseUrl}/api/v1/merchants/orders/${order.id}/lifecycle`, {
            method: 'PATCH',
            headers: mHeaders,
            body: JSON.stringify({ lifecycleStage: 'SHIPPED', carrier: 'FedEx', trackingNumber: 'FDX-552211' }),
          })
        ).status
      ).toBe(200);

      const retRes = await fetch(`${baseUrl}/api/v1/commerce/orders/${order.id}/returns`, {
        method: 'POST',
        headers: bHeaders,
        body: JSON.stringify({ reasonCategory: 'WRONG_ITEM', description: 'Received US ANSI layout instead of ISO layout.' }),
      });
      expect(retRes.status).toBe(201);
      const retId = ((await retRes.json()) as { returnRequest: { id: string } }).returnRequest.id;

      const decRes = await fetch(`${baseUrl}/api/v1/merchants/returns/${retId}/decision`, {
        method: 'POST',
        headers: mHeaders,
        body: JSON.stringify({ decision: 'LINK_REFUND', notes: 'Initiating refund pending TXID confirmation.' }),
      });
      expect(decRes.status).toBe(200);
      expect(((await decRes.json()) as { lifecycleStage: string }).lifecycleStage).toBe('REFUND_PENDING');
    } finally {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      db.close();
    }
  });
});
