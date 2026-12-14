import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createApiApp } from '../../apps/api/src/app.ts';
import workerEntry from '../../apps/worker/src/index.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import {
  buildPiBlockExplorerTxUrl,
  getPiNetworkDisplayLabel,
  isSafePiTxid,
  normalizePiNetwork,
  PI_BLOCK_EXPLORER_HOME,
} from '../../packages/shared/src/blockchain.ts';

function createWorkerD1(maxMigrationNumber = 999): { sqlite: Database.Database; d1: D1Database } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const migrationsDir = path.resolve(process.cwd(), 'database/d1/migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql') && parseInt(f, 10) <= maxMigrationNumber)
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
    SESSION_SECRET: 'master-final-session-secret-32-chars-01',
    COOKIE_SECRET: 'master-final-cookie-secret-32-chars-002',
    WEBHOOK_SIGNING_SECRET: 'master-final-webhook-secret-32-chars-03',
    CREDENTIAL_ENCRYPTION_KEY: 'master-final-cred-key-32-chars-00000004',
    ENABLE_CUSTODIAL_A2U_PAYOUTS: 'false',
    ENABLE_HIGH_VALUE_PAYMENTS: 'false',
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

describe('Master Finalization: Pi Block Explorer Helpers, Order Idempotency, Ledger Accounting & Seller Payouts', () => {
  it('builds safe official Pi Block Explorer URLs with strict Testnet/Mainnet separation', () => {
    expect(PI_BLOCK_EXPLORER_HOME).toBe('https://blockexplorer.minepi.com/');
    expect(normalizePiNetwork('testnet_live')).toBe('TESTNET');
    expect(normalizePiNetwork('TESTNET')).toBe('TESTNET');
    expect(normalizePiNetwork('mainnet')).toBe('MAINNET');
    expect(normalizePiNetwork('invalid_net')).toBeNull();

    const validTxid = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    expect(isSafePiTxid(validTxid)).toBe(true);
    expect(buildPiBlockExplorerTxUrl(validTxid, 'TESTNET')).toBe(
      `https://blockexplorer.minepi.com/testnet/tx/${validTxid}`
    );
    expect(buildPiBlockExplorerTxUrl(validTxid, 'MAINNET')).toBe(
      `https://blockexplorer.minepi.com/tx/${validTxid}`
    );

    // Reject unsafe, short, or XSS-bearing TXIDs and unknown networks
    expect(buildPiBlockExplorerTxUrl('javascript:alert(1)', 'TESTNET')).toBeNull();
    expect(buildPiBlockExplorerTxUrl('../mainnet/tx/evil', 'TESTNET')).toBeNull();
    expect(buildPiBlockExplorerTxUrl('short', 'TESTNET')).toBeNull();
    expect(buildPiBlockExplorerTxUrl(validTxid, 'UNKNOWN')).toBeNull();
    expect(getPiNetworkDisplayLabel('TESTNET')).toBe('Pi Testnet');
    expect(getPiNetworkDisplayLabel('MAINNET')).toBe('Pi Mainnet');
  });

  it('enforces BUG-13 order idempotency, BUG-12 refund accounting reversal, and BUG-14 seller payout ledger on Cloudflare Worker + D1', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeWorkerEnv(d1);
    const call = (p: string, init: RequestInit = {}) =>
      workerEntry.fetch(
        new Request(`https://testnet.pi-trade-connect.site${p}`, init),
        env,
        {} as ExecutionContext
      );

    try {
      // 1. Register merchant & create product
      const mReg = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'ledger-merchant@example.com',
          password: 'MerchantPassword123!',
          fullName: 'Ledger Merchant',
          accountType: 'MERCHANT',
          businessName: 'Ledger Test Store',
          country: 'US',
          supportEmail: 'ledger-merchant@example.com',
        }),
      });
      expect(mReg.status).toBe(201);
      const mCookie = extractSessionCookie(mReg);
      const mData = (await mReg.json()) as { csrfToken: string };
      const mHeaders = {
        'Content-Type': 'application/json',
        Cookie: mCookie,
        'X-CSRF-Token': mData.csrfToken,
      };

      const catRes = await call('/api/v1/commerce/categories');
      const cats = ((await catRes.json()) as { categories: Array<{ id: string }> }).categories;
      expect(cats.length).toBeGreaterThan(0);

      const prodRes = await call('/api/v1/merchants/products', {
        method: 'POST',
        headers: mHeaders,
        body: JSON.stringify({
          sku: 'SKU-LEDGER-001',
          categoryId: cats[0].id,
          title: 'Verified Ledger Widget',
          description: 'End-to-end financial ledger and payout verification test item.',
          pricePi: '10',
          stock: 5,
        }),
      });
      expect(prodRes.status).toBe(201);
      const prod = (await prodRes.json()) as { productId: string };

      // 2. Register two buyers to verify BUG-13 idempotency + caller isolation
      const b1Reg = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'ledger-buyer-1@example.com',
          password: 'BuyerPassword123!',
          fullName: 'Buyer One',
          accountType: 'BUYER',
        }),
      });
      expect(b1Reg.status).toBe(201);
      const b1Cookie = extractSessionCookie(b1Reg);
      const b1Data = (await b1Reg.json()) as { csrfToken: string };

      const b2Reg = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'ledger-buyer-2@example.com',
          password: 'BuyerPassword123!',
          fullName: 'Buyer Two',
          accountType: 'BUYER',
        }),
      });
      expect(b2Reg.status).toBe(201);
      const b2Cookie = extractSessionCookie(b2Reg);
      const b2Data = (await b2Reg.json()) as { csrfToken: string };

      // Short Idempotency-Key rejected with 400
      const shortKeyRes = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: b1Cookie,
          'X-CSRF-Token': b1Data.csrfToken,
          'Idempotency-Key': 'short',
        },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: prod.productId, quantity: 1 }),
      });
      expect(shortKeyRes.status).toBe(400);

      // Valid Idempotency-Key creates once and replays cleanly without duplicate DB rows
      const idemKey = 'order-idem-key-worker-0001';
      const order1Res = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: b1Cookie,
          'X-CSRF-Token': b1Data.csrfToken,
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: prod.productId, quantity: 1 }),
      });
      expect(order1Res.status).toBe(201);
      const order1 = ((await order1Res.json()) as { order: { id: string; orderReference: string } }).order;

      const order1Replay = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: b1Cookie,
          'X-CSRF-Token': b1Data.csrfToken,
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: prod.productId, quantity: 1 }),
      });
      expect(order1Replay.status).toBe(201);
      expect(order1Replay.headers.get('X-Idempotent-Replay')).toBe('true');
      const order1ReplayJson = ((await order1Replay.json()) as { order: { id: string; orderReference: string } }).order;
      expect(order1ReplayJson.id).toBe(order1.id);
      expect(order1ReplayJson.orderReference).toBe(order1.orderReference);

      // Different buyer reusing same Idempotency-Key gets their own isolated order
      const order2Res = await call('/api/v1/commerce/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: b2Cookie,
          'X-CSRF-Token': b2Data.csrfToken,
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: prod.productId, quantity: 1 }),
      });
      expect(order2Res.status).toBe(201);
      const order2 = ((await order2Res.json()) as { order: { id: string } }).order;
      expect(order2.id).not.toBe(order1.id);

      // 3. Complete payment on order1 (create -> approve -> complete)
      const piPaymentId = 'pi_pay_master_worker_0001';
      const buyerTxid = 'testnet_tx_master_worker_abcdef1234567890';
      const b1Headers = {
        'Content-Type': 'application/json',
        Cookie: b1Cookie,
        'X-CSRF-Token': b1Data.csrfToken,
      };
      expect(
        (
          await call('/api/v1/payments/create', {
            method: 'POST',
            headers: b1Headers,
            body: JSON.stringify({ orderId: order1.id, piPaymentId }),
          })
        ).status
      ).toBe(201);
      expect(
        (
          await call('/api/v1/payments/approve', {
            method: 'POST',
            headers: b1Headers,
            body: JSON.stringify({ piPaymentId }),
          })
        ).status
      ).toBe(200);
      const compRes = await call('/api/v1/payments/complete', {
        method: 'POST',
        headers: b1Headers,
        body: JSON.stringify({ piPaymentId, txid: buyerTxid }),
      });
      expect(compRes.status).toBe(200);
      const compJson = (await compRes.json()) as {
        receipt: { grossPi: string; feePi: string; netSellerPi: string; piDirection?: string };
      };
      expect(Number(compJson.receipt.grossPi)).toBe(10);
      expect(Number(compJson.receipt.feePi)).toBeGreaterThan(0);
      expect(Number(compJson.receipt.netSellerPi)).toBeLessThan(10);

      // 4. Verify seller_payouts ledger row exists with NULL payout_txid and accurate metrics
      const payoutsRes = await call('/api/v1/merchants/payouts', {
        headers: { Cookie: mCookie },
      });
      expect(payoutsRes.status).toBe(200);
      const payoutsJson = (await payoutsRes.json()) as {
        custodialA2uEnabled: boolean;
        accruedNetPi: string;
        verifiedPayoutsPi: string;
        unpaidSellerBalancePi: string;
        payouts: Array<{
          id: string;
          order_id: string;
          status: string;
          payout_txid: string | null;
          buyer_pi_txid: string | null;
        }>;
      };
      expect(payoutsJson.custodialA2uEnabled).toBe(false);
      expect(payoutsJson.payouts).toHaveLength(1);
      const payoutRow = payoutsJson.payouts[0];
      expect(payoutRow.order_id).toBe(order1.id);
      expect(payoutRow.status).toBe('UNPAID_LEDGER_ACCRUED');
      expect(payoutRow.payout_txid).toBeNull();
      expect(payoutRow.buyer_pi_txid).toBe(buyerTxid);
      expect(payoutsJson.verifiedPayoutsPi).toBe('0');
      expect(payoutsJson.unpaidSellerBalancePi).toBe(compJson.receipt.netSellerPi);

      // 5. Payout controls: block AUTO_A2U (403), require wallet (400), then queue MANUAL_REVIEW idempotently
      const autoBlock = await call(`/api/v1/merchants/payouts/${payoutRow.id}/request`, {
        method: 'POST',
        headers: mHeaders,
        body: JSON.stringify({ mode: 'AUTO_A2U' }),
      });
      expect(autoBlock.status).toBe(403);
      expect(((await autoBlock.json()) as { error: string }).error).toBe(
        'CUSTODIAL_A2U_PAYOUTS_DISABLED'
      );

      const noWalletRes = await call(`/api/v1/merchants/payouts/${payoutRow.id}/request`, {
        method: 'POST',
        headers: mHeaders,
        body: JSON.stringify({ mode: 'MANUAL_REVIEW' }),
      });
      expect(noWalletRes.status).toBe(400);
      expect(((await noWalletRes.json()) as { error: string }).error).toBe('PAYOUT_WALLET_REQUIRED');

      // Save public merchant wallet
      const profRes = await call('/api/v1/merchants/profile', {
        method: 'PATCH',
        headers: mHeaders,
        body: JSON.stringify({
          piAppWalletPublic: 'GBTESTMERCHANTPUBLICWALLETADDRESS1234567890ABCDEF',
        }),
      });
      expect(profRes.status).toBe(200);

      const manualReq1 = await call(`/api/v1/merchants/payouts/${payoutRow.id}/request`, {
        method: 'POST',
        headers: mHeaders,
        body: JSON.stringify({ mode: 'MANUAL_REVIEW', notes: 'Ready for manual settlement' }),
      });
      expect(manualReq1.status).toBe(200);
      const manualReq1Json = (await manualReq1.json()) as { status: string; payoutTxid: string | null };
      expect(manualReq1Json.status).toBe('MANUAL_REVIEW');
      expect(manualReq1Json.payoutTxid).toBeNull();

      // Re-requesting is idempotent
      const manualReq2 = await call(`/api/v1/merchants/payouts/${payoutRow.id}/request`, {
        method: 'POST',
        headers: mHeaders,
        body: JSON.stringify({ mode: 'MANUAL_REVIEW' }),
      });
      expect(manualReq2.status).toBe(200);
      expect(((await manualReq2.json()) as { idempotent?: boolean }).idempotent).toBe(true);

      // 6. BUG-12: Buyer requests refund & merchant confirms settled refund -> commissions & unpaid ledger zero out
      const refReq = await call('/api/v1/payments/refunds', {
        method: 'POST',
        headers: b1Headers,
        body: JSON.stringify({ orderId: order1.id, reason: 'Testing refund reversal accounting' }),
      });
      expect(refReq.status).toBe(201);
      const refId = ((await refReq.json()) as { refundId: string }).refundId;

      const refResolve = await call(`/api/v1/merchants/refunds/${refId}/resolve`, {
        method: 'POST',
        headers: mHeaders,
        body: JSON.stringify({
          action: 'CONFIRM_SETTLED',
          refundTxid: 'testnet_refund_tx_1234567890abcdef',
          notes: 'Refund verified on Testnet',
        }),
      });
      expect(refResolve.status).toBe(200);

      const dashAfterRefund = await call('/api/v1/merchants/dashboard', {
        headers: { Cookie: mCookie },
      });
      expect(dashAfterRefund.status).toBe(200);
      const dashJson = (await dashAfterRefund.json()) as {
        metrics: {
          grossPi: string;
          feesPi: string;
          netSellerPi: string;
          refundedPi: string;
          unpaidSellerBalancePi: string;
          verifiedPayoutsPi: string;
        };
        sellerPayouts: Array<{ id: string; status: string; payout_txid: string | null }>;
      };
      expect(dashJson.metrics.grossPi).toBe('0');
      expect(dashJson.metrics.feesPi).toBe('0');
      expect(dashJson.metrics.netSellerPi).toBe('0');
      expect(dashJson.metrics.unpaidSellerBalancePi).toBe('0');
      expect(dashJson.metrics.verifiedPayoutsPi).toBe('0');
      expect(dashJson.metrics.refundedPi).toBe('10');
      expect(dashJson.sellerPayouts[0].status).toBe('REVERSED_REFUND');
      expect(dashJson.sellerPayouts[0].payout_txid).toBeNull();

      // Reversed payout cannot be requested again
      const blockedAfterRefund = await call(`/api/v1/merchants/payouts/${payoutRow.id}/request`, {
        method: 'POST',
        headers: mHeaders,
        body: JSON.stringify({ mode: 'MANUAL_REVIEW' }),
      });
      expect(blockedAfterRefund.status).toBe(409);
    } finally {
      sqlite.close();
    }
  });

  it('maintains Express API parity for BUG-12, BUG-13, and BUG-14', async () => {
    const db = openConfiguredDatabase(':memory:');
    const { app } = createApiApp({ db });

    try {
      await withExpressServer(app, async (baseUrl) => {
        const mReg = await fetch(`${baseUrl}/api/v1/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'express-ledger-merchant@example.com',
            password: 'MerchantPassword123!',
            fullName: 'Express Merchant',
            accountType: 'MERCHANT',
            businessName: 'Express Ledger Store',
            country: 'US',
            supportEmail: 'express-ledger-merchant@example.com',
          }),
        });
        expect(mReg.status).toBe(201);
        const mCookie = extractSessionCookie(mReg);
        const mCsrf = ((await mReg.json()) as { csrfToken: string }).csrfToken;
        const mHeaders = {
          'Content-Type': 'application/json',
          Cookie: mCookie,
          'X-CSRF-Token': mCsrf,
        };

        const cats = (
          (await (await fetch(`${baseUrl}/api/v1/commerce/categories`)).json()) as {
            categories: Array<{ id: string }>;
          }
        ).categories;

        const prod = (await (
          await fetch(`${baseUrl}/api/v1/merchants/products`, {
            method: 'POST',
            headers: mHeaders,
            body: JSON.stringify({
              sku: 'SKU-EXPRESS-001',
              categoryId: cats[0].id,
              title: 'Express Parity Item',
              description: 'Express API parity test item for order idempotency and payouts.',
              pricePi: '12',
              stock: 4,
            }),
          })
        ).json()) as { productId: string };

        const bReg = await fetch(`${baseUrl}/api/v1/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'express-ledger-buyer@example.com',
            password: 'BuyerPassword123!',
            fullName: 'Express Buyer',
            accountType: 'BUYER',
          }),
        });
        expect(bReg.status).toBe(201);
        const bCookie = extractSessionCookie(bReg);
        const bCsrf = ((await bReg.json()) as { csrfToken: string }).csrfToken;
        const bHeaders = {
          'Content-Type': 'application/json',
          Cookie: bCookie,
          'X-CSRF-Token': bCsrf,
        };

        // BUG-13 idempotency replay
        const idemKey = 'express-order-idem-0001';
        const o1 = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
          method: 'POST',
          headers: { ...bHeaders, 'Idempotency-Key': idemKey },
          body: JSON.stringify({ listingType: 'PRODUCT', listingId: prod.productId, quantity: 1 }),
        });
        expect(o1.status).toBe(201);
        const o1Json = ((await o1.json()) as { order: { id: string } }).order;

        const o1Replay = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
          method: 'POST',
          headers: { ...bHeaders, 'Idempotency-Key': idemKey },
          body: JSON.stringify({ listingType: 'PRODUCT', listingId: prod.productId, quantity: 1 }),
        });
        expect(o1Replay.status).toBe(201);
        expect(o1Replay.headers.get('x-idempotent-replay')).toBe('true');
        expect(((await o1Replay.json()) as { order: { id: string } }).order.id).toBe(o1Json.id);

        // Complete payment -> seller_payouts accrued -> refund reverses commission & payout
        const piPaymentId = 'pi_pay_express_master_0001';
        expect(
          (
            await fetch(`${baseUrl}/api/v1/payments/create`, {
              method: 'POST',
              headers: bHeaders,
              body: JSON.stringify({ orderId: o1Json.id, piPaymentId }),
            })
          ).status
        ).toBe(201);
        expect(
          (
            await fetch(`${baseUrl}/api/v1/payments/approve`, {
              method: 'POST',
              headers: bHeaders,
              body: JSON.stringify({ piPaymentId }),
            })
          ).status
        ).toBe(200);
        expect(
          (
            await fetch(`${baseUrl}/api/v1/payments/complete`, {
              method: 'POST',
              headers: bHeaders,
              body: JSON.stringify({
                piPaymentId,
                txid: 'testnet_tx_express_master_1234567890abcdef',
              }),
            })
          ).status
        ).toBe(200);

        const payoutsRes = await fetch(`${baseUrl}/api/v1/merchants/payouts`, {
          headers: { Cookie: mCookie },
        });
        expect(payoutsRes.status).toBe(200);
        const payoutsData = (await payoutsRes.json()) as {
          payouts: Array<{ id: string; status: string; payout_txid: string | null }>;
        };
        expect(payoutsData.payouts).toHaveLength(1);
        expect(payoutsData.payouts[0].status).toBe('UNPAID_LEDGER_ACCRUED');
        expect(payoutsData.payouts[0].payout_txid).toBeNull();

        const blockAuto = await fetch(
          `${baseUrl}/api/v1/merchants/payouts/${payoutsData.payouts[0].id}/request`,
          {
            method: 'POST',
            headers: mHeaders,
            body: JSON.stringify({ mode: 'AUTO_A2U' }),
          }
        );
        expect(blockAuto.status).toBe(403);

        // Refund & confirm settled -> feesPi & unpaidSellerBalancePi reset to 0
        const refReq = await fetch(`${baseUrl}/api/v1/payments/refunds`, {
          method: 'POST',
          headers: bHeaders,
          body: JSON.stringify({ orderId: o1Json.id, reason: 'Express refund reversal test' }),
        });
        const refId = ((await refReq.json()) as { refundId: string }).refundId;
        expect(
          (
            await fetch(`${baseUrl}/api/v1/merchants/refunds/${refId}/resolve`, {
              method: 'POST',
              headers: mHeaders,
              body: JSON.stringify({
                action: 'CONFIRM_SETTLED',
                refundTxid: 'testnet_refund_express_1234567890abcdef',
              }),
            })
          ).status
        ).toBe(200);

        const dashJson = (await (
          await fetch(`${baseUrl}/api/v1/merchants/dashboard`, { headers: { Cookie: mCookie } })
        ).json()) as {
          metrics: { grossPi: string; feesPi: string; netSellerPi: string; refundedPi: string };
        };
        expect(dashJson.metrics.grossPi).toBe('0');
        expect(dashJson.metrics.feesPi).toBe('0');
        expect(dashJson.metrics.netSellerPi).toBe('0');
        expect(dashJson.metrics.refundedPi).toBe('12');
      });
    } finally {
      db.close();
    }
  });

  it('degrades gracefully on pre-0012 live D1 databases (migrations 0001-0011 only) without 500 errors', async () => {
    const { sqlite, d1 } = createWorkerD1(11);
    const env = makeWorkerEnv(d1);
    const call = (p: string, init: RequestInit = {}) =>
      workerEntry.fetch(
        new Request(`https://testnet.pi-trade-connect.site${p}`, init),
        env,
        {} as ExecutionContext
      );

    try {
      const mReg = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'pre0012-merchant@example.com',
          password: 'MerchantPassword123!',
          fullName: 'Pre0012 Merchant',
          accountType: 'MERCHANT',
          businessName: 'Pre0012 Store',
          country: 'US',
          supportEmail: 'pre0012-merchant@example.com',
        }),
      });
      expect(mReg.status).toBe(201);
      const mCookie = extractSessionCookie(mReg);
      const mCsrf = ((await mReg.json()) as { csrfToken: string }).csrfToken;

      const cats = (
        (await (await call('/api/v1/commerce/categories')).json()) as {
          categories: Array<{ id: string }>;
        }
      ).categories;
      const prod = (await (
        await call('/api/v1/merchants/products', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: mCookie,
            'X-CSRF-Token': mCsrf,
          },
          body: JSON.stringify({
            sku: 'SKU-PRE0012-001',
            categoryId: cats[0].id,
            title: 'Pre-0012 Compatibility Item',
            description: 'Ensures Worker remains 100% online before migration 0012 is applied.',
            pricePi: '5',
            stock: 3,
          }),
        })
      ).json()) as { productId: string };

      const bReg = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'pre0012-buyer@example.com',
          password: 'BuyerPassword123!',
          fullName: 'Pre0012 Buyer',
          accountType: 'BUYER',
        }),
      });
      expect(bReg.status).toBe(201);
      const bCookie = extractSessionCookie(bReg);
      const bCsrf = ((await bReg.json()) as { csrfToken: string }).csrfToken;
      const bHeaders = {
        'Content-Type': 'application/json',
        Cookie: bCookie,
        'X-CSRF-Token': bCsrf,
      };

      const order = (
        (await (
          await call('/api/v1/commerce/orders', {
            method: 'POST',
            headers: bHeaders,
            body: JSON.stringify({ listingType: 'PRODUCT', listingId: prod.productId, quantity: 1 }),
          })
        ).json()) as { order: { id: string } }
      ).order;

      const piPaymentId = 'pi_pay_pre0012_0001';
      expect(
        (
          await call('/api/v1/payments/create', {
            method: 'POST',
            headers: bHeaders,
            body: JSON.stringify({ orderId: order.id, piPaymentId }),
          })
        ).status
      ).toBe(201);
      expect(
        (
          await call('/api/v1/payments/approve', {
            method: 'POST',
            headers: bHeaders,
            body: JSON.stringify({ piPaymentId }),
          })
        ).status
      ).toBe(200);
      expect(
        (
          await call('/api/v1/payments/complete', {
            method: 'POST',
            headers: bHeaders,
            body: JSON.stringify({
              piPaymentId,
              txid: 'testnet_tx_pre0012_abcdef1234567890',
            }),
          })
        ).status
      ).toBe(200);

      // All read endpoints succeed cleanly even without migration 0012 tables/columns
      const historyRes = await call('/api/v1/payments/history/me', {
        headers: { Cookie: bCookie },
      });
      expect(historyRes.status).toBe(200);
      const historyJson = (await historyRes.json()) as { payments: unknown[] };
      expect(historyJson.payments).toHaveLength(1);

      const orderDetailRes = await call(`/api/v1/commerce/orders/${order.id}`, {
        headers: { Cookie: bCookie },
      });
      expect(orderDetailRes.status).toBe(200);

      const dashRes = await call('/api/v1/merchants/dashboard', {
        headers: { Cookie: mCookie },
      });
      expect(dashRes.status).toBe(200);
      const dashJson = (await dashRes.json()) as {
        metrics: { grossPi: string; unpaidSellerBalancePi: string; verifiedPayoutsPi: string };
      };
      expect(dashJson.metrics.grossPi).toBe('5');
      expect(Number(dashJson.metrics.unpaidSellerBalancePi)).toBeGreaterThan(0);
      expect(dashJson.metrics.verifiedPayoutsPi).toBe('0');

      const payoutsRes = await call('/api/v1/merchants/payouts', {
        headers: { Cookie: mCookie },
      });
      expect(payoutsRes.status).toBe(200);
      const payoutsJson = (await payoutsRes.json()) as { migrationRequired?: boolean };
      expect(payoutsJson.migrationRequired).toBe(true);
    } finally {
      sqlite.close();
    }
  });
});
