import { Hono } from 'hono';
import { z } from 'zod';
import { calculateCommission } from '../../../../packages/payment-core/src/commission-engine.ts';
import { piToStroops, stroopsToPi } from '../../../../packages/payment-core/src/decimal-money.ts';
import { assertValidPaymentTransition } from '../../../../packages/payment-core/src/state-machine.ts';
import { SUBSCRIPTION_PLANS } from '../../../../packages/shared/src/pi-constants.ts';
import {
  ConnectorSourceType,
  ConnectorType,
  OrderLifecycleStage,
  PaymentStatus,
  PlanTier,
  UserRole,
} from '../../../../packages/shared/src/types.ts';
import {
  createMerchantConnector,
  deriveAvailabilityStatus,
  isAllowedConnectorTargetUrl,
  parseCsvCatalogItems,
  type CanonicalCatalogItem,
} from '../../../../packages/shared/src/merchant-connector.ts';
import {
  STAGE_LABELS,
  mapLifecycleStageToLegacyOrderStatus,
  normalizeLifecycleStage,
  validateLifecycleTransition,
} from '../../../../packages/shared/src/order-lifecycle.ts';
import {
  executeWorkerTestnetA2uPayout,
  sanitizeWorkerA2uError,
  WorkerA2uError,
} from '../a2u-delegation.ts';
import { resolveEffectivePiMode, type WorkerRuntimeConfig } from '../config.ts';
import {
  decryptSecretAsync,
  encryptSecretAsync,
  generateApiKeyPairAsync,
  generateId,
  generateOpaqueToken,
  isSafeHttpUrl,
  isSafeWebhookUrl,
  sha256HexAsync,
  verifyHmacSignatureAsync,
} from '../crypto.ts';
import { WorkerPiNetworkClient } from '../pi-client.ts';
import {
  buildAuditInsertStatement,
  checkHighValueWebAuthnRequirement,
  getClientIp,
  requireAuth,
  requireRole,
} from '../security.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';
import { dispatchMerchantWebhook } from '../webhook-dispatcher.ts';

function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table|no such column|has no column named/i.test(msg);
}

function computeNextBillingIso(interval: string): string {
  const now = new Date();
  switch (interval) {
    case 'WEEKLY':
      now.setUTCDate(now.getUTCDate() + 7);
      break;
    case 'QUARTERLY':
      now.setUTCMonth(now.getUTCMonth() + 3);
      break;
    case 'YEARLY':
      now.setUTCFullYear(now.getUTCFullYear() + 1);
      break;
    case 'MONTHLY':
    default:
      now.setUTCMonth(now.getUTCMonth() + 1);
      break;
  }
  return now.toISOString().replace('T', ' ').slice(0, 19);
}

export function createMerchantsRoutes(
  getPiClient?: (c: { env: WorkerEnv; get: (k: 'runtimeConfig') => WorkerRuntimeConfig }) => WorkerPiNetworkClient,
  a2uFetch: typeof fetch = globalThis.fetch
) {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();
  const resolvePiClient = (c: { env: WorkerEnv; get: (k: 'runtimeConfig') => WorkerRuntimeConfig }): WorkerPiNetworkClient => {
    if (getPiClient) return getPiClient(c);
    const cfg = c.get('runtimeConfig');
    return new WorkerPiNetworkClient({
      mode: cfg.piNetworkMode,
      apiBaseUrl: cfg.piApiBaseUrl,
      apiKey: cfg.piApiKey,
    });
  };

  async function upsertSyncedCatalogItems(params: {
    db: D1Database;
    merchantId: string;
    storeId: string | null;
    items: CanonicalCatalogItem[];
    deactivatedExternalIds?: string[];
    conflictMode: 'UPDATE' | 'SKIP';
    syncType: 'FULL_IMPORT' | 'INVENTORY_SYNC' | 'PRICE_SYNC' | 'CSV_IMPORT' | 'WEBHOOK_DELTA';
  }) {
    const { db, merchantId, storeId, items, deactivatedExternalIds = [], conflictMode, syncType } = params;
    const catRes = await db.prepare('SELECT id, slug FROM categories').all<{ id: string; slug: string }>();
    const categories = catRes.results || [];
    const catBySlug = new Map(categories.map((cat) => [cat.slug.toLowerCase(), cat.id]));
    const fallbackCategoryId = categories[0]?.id || 'cat_digital';

    let itemsCreated = 0;
    let itemsUpdated = 0;
    let itemsSkipped = 0;
    let itemsFailed = 0;
    const errors: string[] = [];

    for (const item of items) {
      try {
        const categoryId = catBySlug.get(item.categorySlug.toLowerCase()) || fallbackCategoryId;
        const priceStroops = piToStroops(item.pricePi);
        const regionsJson = JSON.stringify(item.deliveryRegions.length > 0 ? item.deliveryRegions : ['GLOBAL']);
        const variantsJson = JSON.stringify(item.variants || []);
        const attributesJson = JSON.stringify(item.attributes || {});
        const availabilityStatus = deriveAvailabilityStatus(item.stockQuantity, item.isActive);

        let existing: { id: string; sku: string } | null = null;
        if (storeId && item.externalProductId) {
          existing = await db
            .prepare(
              `SELECT id, sku FROM products
               WHERE merchant_id = ? AND external_store_id = ? AND external_product_id = ?
               LIMIT 1`
            )
            .bind(merchantId, storeId, item.externalProductId)
            .first<{ id: string; sku: string }>();
        }
        if (!existing) {
          existing = await db
            .prepare('SELECT id, sku FROM products WHERE merchant_id = ? AND UPPER(sku) = UPPER(?) LIMIT 1')
            .bind(merchantId, item.sku)
            .first<{ id: string; sku: string }>();
        }

        if (existing) {
          if (conflictMode === 'SKIP') {
            itemsSkipped += 1;
            continue;
          }

          if (syncType === 'INVENTORY_SYNC') {
            await db.batch([
              db
                .prepare(
                  `UPDATE products
                   SET availability_status = ?, is_active = ?, last_synced_at = datetime('now'), updated_at = datetime('now')
                   WHERE id = ? AND merchant_id = ?`
                )
                .bind(availabilityStatus, item.isActive ? 1 : 0, existing.id, merchantId),
              db
                .prepare("UPDATE inventory SET quantity_available = ?, updated_at = datetime('now') WHERE product_id = ?")
                .bind(item.stockQuantity, existing.id),
            ]);
          } else if (syncType === 'PRICE_SYNC') {
            await db
              .prepare(
                `UPDATE products
                 SET price_stroops = ?, discount_bps = ?, last_synced_at = datetime('now'), updated_at = datetime('now')
                 WHERE id = ? AND merchant_id = ?`
              )
              .bind(priceStroops, item.discountBps, existing.id, merchantId)
              .run();
          } else {
            await db.batch([
              db
                .prepare(
                  `UPDATE products
                   SET category_id = ?, title = ?, description = ?, price_stroops = ?, discount_bps = ?,
                       delivery_regions_json = ?, image_url = COALESCE(?, image_url),
                       is_active = ?, variants_json = COALESCE(?, variants_json), attributes_json = COALESCE(?, attributes_json), availability_status = ?,
                       source_type = ?, external_product_id = COALESCE(?, external_product_id),
                       external_store_id = COALESCE(?, external_store_id),
                       last_synced_at = datetime('now'), updated_at = datetime('now')
                   WHERE id = ? AND merchant_id = ?`
                )
                .bind(
                  categoryId,
                  item.title,
                  item.description,
                  priceStroops,
                  item.discountBps,
                  regionsJson,
                  item.imageUrl || null,
                  item.isActive ? 1 : 0,
                  item.variants && item.variants.length > 0 ? variantsJson : null,
                  item.attributes && Object.keys(item.attributes).length > 0 ? attributesJson : null,
                  availabilityStatus,
                  item.sourceType,
                  item.externalProductId || null,
                  storeId,
                  existing.id,
                  merchantId
                ),
              db
                .prepare("UPDATE inventory SET quantity_available = ?, updated_at = datetime('now') WHERE product_id = ?")
                .bind(item.stockQuantity, existing.id),
            ]);
          }
          itemsUpdated += 1;
        } else {
          const productId = generateId('prd');
          const invId = generateId('inv');
          await db.batch([
            db
              .prepare(
                `INSERT INTO products (
                   id, merchant_id, category_id, sku, title, description, price_stroops, discount_bps,
                   delivery_regions_json, image_url, is_active, variants_json, attributes_json,
                   availability_status, source_type, external_product_id, external_store_id, last_synced_at
                 )
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
              )
              .bind(
                productId,
                merchantId,
                categoryId,
                item.sku,
                item.title,
                item.description,
                priceStroops,
                item.discountBps,
                regionsJson,
                item.imageUrl || null,
                item.isActive ? 1 : 0,
                variantsJson,
                attributesJson,
                availabilityStatus,
                item.sourceType,
                item.externalProductId || null,
                storeId
              ),
            db
              .prepare(
                `INSERT INTO inventory (id, product_id, quantity_available, reserved_quantity)
                 VALUES (?, ?, ?, 0)`
              )
              .bind(invId, productId, item.stockQuantity),
          ]);
          itemsCreated += 1;
        }
      } catch (err) {
        itemsFailed += 1;
        errors.push(`${item.sku}: ${err instanceof Error ? err.message : 'Sync row error'}`);
      }
    }

    for (const extId of deactivatedExternalIds) {
      if (!storeId || !extId) continue;
      const res = await db
        .prepare(
          `UPDATE products
           SET is_active = 0, availability_status = 'DISCONTINUED', last_synced_at = datetime('now'), updated_at = datetime('now')
           WHERE merchant_id = ? AND external_store_id = ? AND external_product_id = ?`
        )
        .bind(merchantId, storeId, extId)
        .run();
      if ((res.meta.changes || 0) > 0) itemsUpdated += 1;
    }

    return { itemsCreated, itemsUpdated, itemsSkipped, itemsFailed, errors };
  }

  // Signed inbound connector webhook endpoint (cryptographically verified with stored HMAC secret)
  app.post('/stores/:id/connector-webhook', async (c) => {
    const storeId = c.req.param('id');
    const rawBody = await c.req.text();
    if (!rawBody || rawBody.length > 512_000) {
      return c.json({ error: 'INVALID_WEBHOOK_PAYLOAD' }, 400);
    }

    const db = c.env.DB;
    const connectorRow = await db
      .prepare('SELECT * FROM merchant_store_connectors WHERE store_id = ?')
      .bind(storeId)
      .first<Record<string, unknown>>()
      .catch((err) => {
        if (isMissingSchemaError(err)) return null;
        throw err;
      });

    if (!connectorRow || !connectorRow.webhook_secret_enc) {
      return c.json({ error: 'CONNECTOR_WEBHOOK_NOT_CONFIGURED' }, 404);
    }

    const webhookSecret = await decryptSecretAsync(
      String(connectorRow.webhook_secret_enc),
      c.env as unknown as Record<string, unknown>
    );
    if (!webhookSecret) {
      return c.json({ error: 'WEBHOOK_SECRET_DECRYPT_FAILED' }, 500);
    }

    const sigCheck = await verifyHmacSignatureAsync(
      webhookSecret,
      c.req.header('x-ptc-timestamp'),
      c.req.header('x-ptc-signature'),
      rawBody
    );
    if (!sigCheck.valid) {
      return c.json({ error: 'INVALID_WEBHOOK_SIGNATURE', message: sigCheck.reason }, 401);
    }

    let payload: unknown = {};
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }

    const connector = createMerchantConnector(String(connectorRow.connector_type));
    const delta = await connector.handleWebhook(
      {
        'x-shopify-topic': c.req.header('x-shopify-topic'),
        'x-wc-webhook-topic': c.req.header('x-wc-webhook-topic'),
      },
      payload
    );

    const jobId = generateId('sync');
    await db
      .prepare(
        `INSERT INTO synchronization_jobs (
           id, merchant_id, store_id, job_type, trigger_source, status, items_total, payload_snapshot_json
         )
         VALUES (?, ?, ?, 'WEBHOOK_DELTA', 'WEBHOOK', 'RUNNING', ?, ?)`
      )
      .bind(
        jobId,
        String(connectorRow.merchant_id),
        storeId,
        delta.items.length + delta.deactivatedExternalIds.length,
        JSON.stringify({ items: delta.items, deactivatedExternalIds: delta.deactivatedExternalIds }).slice(0, 64_000)
      )
      .run();

    const summary = await upsertSyncedCatalogItems({
      db,
      merchantId: String(connectorRow.merchant_id),
      storeId,
      items: delta.items,
      deactivatedExternalIds: delta.deactivatedExternalIds,
      conflictMode: 'UPDATE',
      syncType: 'WEBHOOK_DELTA',
    });

    const jobStatus = summary.itemsFailed > 0 ? (summary.itemsCreated + summary.itemsUpdated > 0 ? 'PARTIAL' : 'FAILED') : 'SUCCEEDED';
    await db.batch([
      db
        .prepare(
          `UPDATE synchronization_jobs
           SET status = ?, items_created = ?, items_updated = ?, items_skipped = ?, items_failed = ?,
               error_summary = ?, error_details_json = ?, completed_at = datetime('now')
           WHERE id = ?`
        )
        .bind(
          jobStatus,
          summary.itemsCreated,
          summary.itemsUpdated,
          summary.itemsSkipped,
          summary.itemsFailed,
          summary.errors[0] || null,
          JSON.stringify(summary.errors.slice(0, 50)),
          jobId
        ),
      db
        .prepare(
          `UPDATE merchant_store_connectors
           SET sync_status = ?, last_synced_at = datetime('now'), last_sync_error = ?, updated_at = datetime('now')
           WHERE store_id = ?`
        )
        .bind(jobStatus === 'FAILED' ? 'ERROR' : 'HEALTHY', summary.errors[0] || null, storeId),
    ]);

    return c.json({
      processed: true,
      jobId,
      eventType: delta.eventType,
      status: jobStatus,
      ...summary,
    });
  });

  app.use('*', requireAuth, requireRole(UserRole.MERCHANT, UserRole.ADMIN, UserRole.SUPER_ADMIN));

  app.get('/dashboard', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const db = c.env.DB;
    const cfg = c.get('runtimeConfig');

    const queryRecentOrders = async () => {
      try {
        return await db
          .prepare(
            `SELECT o.*, p.id as payment_id, p.status as payment_status, p.pi_payment_id, p.pi_txid,
                    p.network_environment, p.local_settlement_status, p.verified_by_pi_api,
                    p.sender_address, p.receiver_address, p.pi_direction,
                    p.completed_at as payment_completed_at, p.pi_completed_at,
                    sp.status as seller_payout_status, sp.payout_txid as seller_payout_txid
             FROM orders o
             LEFT JOIN payments p ON p.order_id = o.id
             LEFT JOIN seller_payouts sp ON sp.payment_id = p.id
             WHERE o.merchant_id = ?
             ORDER BY o.created_at DESC
             LIMIT 25`
          )
          .bind(merchantId)
          .all<Record<string, unknown>>();
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        return await db
          .prepare(
            `SELECT o.*, p.id as payment_id, p.status as payment_status, p.pi_payment_id, p.pi_txid,
                    p.network_environment, p.local_settlement_status, p.verified_by_pi_api,
                    p.completed_at as payment_completed_at, p.pi_completed_at
             FROM orders o
             LEFT JOIN payments p ON p.order_id = o.id
             WHERE o.merchant_id = ?
             ORDER BY o.created_at DESC
             LIMIT 25`
          )
          .bind(merchantId)
          .all<Record<string, unknown>>();
      }
    };

    const querySellerPayouts = async () => {
      try {
        return await db
          .prepare(
            `SELECT sp.*, o.order_reference, p.pi_payment_id as buyer_pi_payment_id, p.pi_txid as buyer_pi_txid
             FROM seller_payouts sp
             JOIN orders o ON o.id = sp.order_id
             JOIN payments p ON p.id = sp.payment_id
             WHERE sp.merchant_id = ?
             ORDER BY sp.created_at DESC
             LIMIT 50`
          )
          .bind(merchantId)
          .all<Record<string, unknown>>();
      } catch (err) {
        if (isMissingSchemaError(err)) return { results: [] as Array<Record<string, unknown>> };
        throw err;
      }
    };

    const queryPayoutTotals = async () => {
      try {
        return await db
          .prepare(
            `SELECT
               COALESCE(SUM(CASE WHEN status = 'SETTLED' AND payout_txid IS NOT NULL THEN net_payout_stroops ELSE 0 END), 0) as settled_stroops,
               COALESCE(SUM(CASE WHEN status IN ('UNPAID_LEDGER_ACCRUED', 'MANUAL_REVIEW', 'READY_FOR_PAYOUT', 'PROCESSING', 'FAILED') THEN net_payout_stroops ELSE 0 END), 0) as unpaid_stroops
             FROM seller_payouts WHERE merchant_id = ?`
          )
          .bind(merchantId)
          .first<{ settled_stroops: number; unpaid_stroops: number }>();
      } catch (err) {
        if (isMissingSchemaError(err)) return { settled_stroops: 0, unpaid_stroops: 0 };
        throw err;
      }
    };

    const [
      merchant,
      storesRes,
      apiKeysRes,
      webhooksRes,
      webhookLogsRes,
      stats,
      feeTotals,
      refundTotals,
      payoutTotals,
      sellerPayoutsRes,
      recentOrdersRes,
      refundsRes,
      disputesRes,
      notificationsRes,
      recurringPlansRes,
      customerSubsRes,
      recurringInvoicesRes,
      favoriteWalletsRes,
      quickSendsRes,
      custodialSetting,
      userSec,
      activityLogsRes,
    ] = await Promise.all([
      db.prepare('SELECT * FROM merchants WHERE id = ?').bind(merchantId).first<Record<string, unknown>>(),
      db.prepare('SELECT * FROM merchant_stores WHERE merchant_id = ? ORDER BY created_at DESC').bind(merchantId).all(),
      db
        .prepare(
          'SELECT id, label, key_prefix, environment, is_active, last_used_at, created_at FROM api_credentials WHERE merchant_id = ? ORDER BY created_at DESC'
        )
        .bind(merchantId)
        .all(),
      db
        .prepare(
          'SELECT id, url, signing_secret_preview, events_json, is_active, created_at FROM webhook_endpoints WHERE merchant_id = ? ORDER BY created_at DESC'
        )
        .bind(merchantId)
        .all(),
      db
        .prepare(
          `SELECT we.id, we.event_type, we.delivery_status, we.http_status, we.attempts, we.last_error, we.created_at
           FROM webhook_events we
           JOIN webhook_endpoints wp ON wp.id = we.webhook_endpoint_id
           WHERE wp.merchant_id = ?
           ORDER BY we.created_at DESC
           LIMIT 25`
        )
        .bind(merchantId)
        .all(),
      db
        .prepare(
          `SELECT
             COUNT(*) as total_orders,
             SUM(CASE WHEN status = 'PAID' OR status = 'FULFILLED' THEN 1 ELSE 0 END) as paid_orders,
             COALESCE(SUM(CASE WHEN status IN ('PAID','FULFILLED') THEN total_stroops ELSE 0 END), 0) as gross_stroops
           FROM orders WHERE merchant_id = ?`
        )
        .bind(merchantId)
        .first<{ total_orders: number; paid_orders: number; gross_stroops: number }>(),
      db
        .prepare(
          `SELECT COALESCE(SUM(c.fee_stroops), 0) as total_fees, COALESCE(SUM(c.net_seller_stroops), 0) as total_net
           FROM commissions c
           JOIN transactions t ON t.id = c.transaction_id
           JOIN orders o ON o.id = t.order_id
           WHERE c.merchant_id = ? AND o.status IN ('PAID', 'FULFILLED')`
        )
        .bind(merchantId)
        .first<{ total_fees: number; total_net: number }>(),
      db
        .prepare(
          `SELECT COALESCE(SUM(amount_stroops), 0) as total_refunded
           FROM refunds WHERE merchant_id = ? AND status = 'REFUNDED'`
        )
        .bind(merchantId)
        .first<{ total_refunded: number }>(),
      queryPayoutTotals(),
      querySellerPayouts(),
      queryRecentOrders(),
      db
        .prepare(
          `SELECT r.*, o.order_reference, o.buyer_email, p.pi_payment_id, p.pi_txid as original_pi_txid, p.network_environment
           FROM refunds r
           JOIN orders o ON o.id = r.order_id
           JOIN payments p ON p.id = r.payment_id
           WHERE r.merchant_id = ?
           ORDER BY r.created_at DESC
           LIMIT 25`
        )
        .bind(merchantId)
        .all<Record<string, unknown>>(),
      db
        .prepare(
          `SELECT d.*, o.order_reference, o.buyer_email, p.pi_payment_id, p.amount_stroops
           FROM disputes d
           JOIN orders o ON o.id = d.order_id
           JOIN payments p ON p.id = d.payment_id
           WHERE d.merchant_id = ?
           ORDER BY d.created_at DESC
           LIMIT 25`
        )
        .bind(merchantId)
        .all<Record<string, unknown>>(),
      db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 25').bind(auth.userId).all(),
      db
        .prepare('SELECT * FROM merchant_recurring_plans WHERE merchant_id = ? ORDER BY created_at DESC')
        .bind(merchantId)
        .all<Record<string, unknown>>(),
      db
        .prepare(
          `SELECT s.*, p.plan_name, p.interval, p.amount_stroops,
                  o.order_reference as last_order_reference, o.status as last_order_status
           FROM merchant_recurring_subscriptions s
           JOIN merchant_recurring_plans p ON p.id = s.plan_id
           LEFT JOIN orders o ON o.id = s.last_order_id
           WHERE s.merchant_id = ?
           ORDER BY s.created_at DESC`
        )
        .bind(merchantId)
        .all<Record<string, unknown>>(),
      db
        .prepare(
          `SELECT o.*, p.status as payment_status, p.pi_payment_id, p.pi_txid,
                  (SELECT oi.title FROM order_items oi WHERE oi.order_id = o.id LIMIT 1) as item_title
           FROM orders o
           LEFT JOIN payments p ON p.order_id = o.id
           WHERE o.merchant_id = ? AND o.source_platform = 'RECURRING_SUBSCRIPTION'
           ORDER BY o.created_at DESC
           LIMIT 30`
        )
        .bind(merchantId)
        .all<Record<string, unknown>>(),
      db
        .prepare(
          `SELECT id, wallet_address, label, merchant_id, business_name, created_at
           FROM favorite_wallets
           WHERE user_id = ?
           ORDER BY created_at DESC`
        )
        .bind(auth.userId)
        .all(),
      db
        .prepare(
          `SELECT q.*, o.order_reference, o.status as order_status
           FROM quick_send_requests q
           LEFT JOIN orders o ON o.id = q.order_id
           WHERE q.merchant_id = ?
           ORDER BY q.created_at DESC
           LIMIT 25`
        )
        .bind(merchantId)
        .all<Record<string, unknown>>(),
      db
        .prepare("SELECT value FROM system_settings WHERE key = 'custodial_a2u_payouts_enabled'")
        .first<{ value: string }>(),
      db.prepare('SELECT mfa_enabled FROM users WHERE id = ?').bind(auth.userId).first<{ mfa_enabled: number }>(),
      db
        .prepare(
          `SELECT id, actor_user_id, actor_role, action, entity_type, entity_id, nature_of_change, metadata_json, prev_hash, entry_hash, ip_address, created_at
           FROM audit_logs
           WHERE actor_user_id = ? OR entity_id = ?
           ORDER BY rowid DESC
           LIMIT 50`
        )
        .bind(auth.userId, merchantId)
        .all(),
    ]);

    const custodialA2uEnabled =
      custodialSetting?.value ? custodialSetting.value === 'true' : cfg.enableCustodialA2uPayouts;
    const mfaEnabled = Boolean(userSec?.mfa_enabled);
    const mfaSetupRequired = auth.role === UserRole.MERCHANT && !mfaEnabled;
    const accruedNetStroops = Number(feeTotals?.total_net || 0);
    const verifiedPayoutsStroops = Number(payoutTotals?.settled_stroops || 0);
    const unpaidSellerBalanceStroops = Math.max(0, accruedNetStroops - verifiedPayoutsStroops);

    return c.json({
      merchant,
      mfaEnabled,
      mfaSetupRequired,
      stores: storesRes.results || [],
      apiKeys: apiKeysRes.results || [],
      webhooks: webhooksRes.results || [],
      webhookLogs: webhookLogsRes.results || [],
      metrics: {
        totalOrders: stats?.total_orders || 0,
        paidOrders: stats?.paid_orders || 0,
        grossPi: stroopsToPi(stats?.gross_stroops || 0),
        feesPi: stroopsToPi(feeTotals?.total_fees || 0),
        netSellerPi: stroopsToPi(accruedNetStroops),
        accruedNetPi: stroopsToPi(accruedNetStroops),
        refundedPi: stroopsToPi(refundTotals?.total_refunded || 0),
        verifiedPayoutsPi: stroopsToPi(verifiedPayoutsStroops),
        unpaidSellerBalancePi: stroopsToPi(unpaidSellerBalanceStroops),
      },
      sellerPayouts: (sellerPayoutsRes.results || []).map((sp) => ({
        ...sp,
        grossPi: stroopsToPi(Number(sp.gross_stroops || 0)),
        commissionPi: stroopsToPi(Number(sp.commission_stroops || 0)),
        netPayoutPi: stroopsToPi(Number(sp.net_payout_stroops || 0)),
      })),
      recentOrders: recentOrdersRes.results || [],
      refunds: (refundsRes.results || []).map((r) => ({
        ...r,
        amountPi: stroopsToPi(Number(r.amount_stroops || 0)),
      })),
      disputes: (disputesRes.results || []).map((d) => ({
        ...d,
        amountPi: stroopsToPi(Number(d.amount_stroops || 0)),
      })),
      notifications: notificationsRes.results || [],
      recurringPlans: (recurringPlansRes.results || []).map((pl) => ({
        ...pl,
        amountPi: stroopsToPi(Number(pl.amount_stroops)),
      })),
      customerSubscriptions: (customerSubsRes.results || []).map((sub) => ({
        ...sub,
        amountPi: stroopsToPi(Number(sub.amount_stroops)),
      })),
      recurringInvoices: (recurringInvoicesRes.results || []).map((inv) => ({
        ...inv,
        totalPi: stroopsToPi(Number(inv.total_stroops)),
        serviceFeePi: stroopsToPi(Number(inv.service_fee_stroops)),
      })),
      favoriteWallets: favoriteWalletsRes.results || [],
      quickSends: (quickSendsRes.results || []).map((q) => ({
        ...q,
        amountPi: stroopsToPi(Number(q.amount_stroops)),
      })),
      custodialA2uEnabled,
      activityLogs: activityLogsRes.results || [],
    });
  });

  app.get('/audit-logs', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const action = (c.req.query('action') || '').trim();
    const q = (c.req.query('q') || '').trim().toLowerCase();
    const res = await c.env.DB
      .prepare(
        `SELECT id, actor_user_id, actor_role, action, entity_type, entity_id, nature_of_change, metadata_json, prev_hash, entry_hash, ip_address, created_at
         FROM audit_logs
         WHERE actor_user_id = ? OR entity_id = ?
         ORDER BY rowid DESC
         LIMIT 200`
      )
      .bind(auth.userId, merchantId)
      .all<Record<string, unknown>>();

    let logs = res.results || [];
    if (action) logs = logs.filter((l) => String(l.action) === action);
    if (q) {
      logs = logs.filter((l) =>
        `${l.action} ${l.entity_type} ${l.entity_id} ${l.nature_of_change} ${l.ip_address} ${l.actor_user_id}`
          .toLowerCase()
          .includes(q)
      );
    }

    return c.json({ logs });
  });

  app.patch('/profile', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        businessName: z.string().min(2).max(150).optional(),
        supportEmail: z.string().email().optional(),
        websiteUrl: z.string().url().optional().or(z.literal('')),
        country: z.string().min(2).max(80).optional(),
        piAppWalletPublic: z.string().max(120).optional(),
        registrationNumber: z.string().max(80).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const d = parsed.data;
    if (d.websiteUrl && d.websiteUrl.trim()) {
      const urlCheck = isSafeHttpUrl(d.websiteUrl);
      if (!urlCheck.valid) {
        return c.json({ error: 'INVALID_WEBSITE_URL', message: urlCheck.reason }, 400);
      }
    }
    const db = c.env.DB;
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'MERCHANT_PROFILE_UPDATED',
      entityType: 'merchant',
      entityId: merchantId,
      natureOfChange: 'Updated merchant business profile & public Pi settlement wallet details',
      metadata: { updatedFields: Object.keys(d) },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `UPDATE merchants
           SET business_name = COALESCE(?, business_name),
               support_email = COALESCE(?, support_email),
               website_url = COALESCE(?, website_url),
               country = COALESCE(?, country),
               pi_app_wallet_public = COALESCE(?, pi_app_wallet_public),
               registration_number = COALESCE(?, registration_number),
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(
          d.businessName ?? null,
          d.supportEmail ?? null,
          d.websiteUrl === '' ? null : (d.websiteUrl ?? null),
          d.country ?? null,
          d.piAppWalletPublic ?? null,
          d.registrationNumber ?? null,
          merchantId
        ),
      auditStmt.statement,
    ]);

    return c.json({ updated: true });
  });

  app.post('/verification', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        submissionType: z.enum(['INDIVIDUAL_KYC', 'BUSINESS_KYB']),
        documentReference: z.string().min(4).max(160),
        jurisdiction: z.string().min(2).max(80),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);
    if (parsed.data.submissionType !== 'BUSINESS_KYB') {
      return c.json({
        error: 'IDENTITY_PROVIDER_NOT_CONFIGURED',
        message: 'Individual identity verification is unavailable until an approved provider and signed callback integration are configured. Do not submit personal ID numbers, scans, selfies, or document URLs.',
      }, 503);
    }
    const reference = parsed.data.documentReference.trim();
    if (/^(?:https?:|data:|blob:|file:|javascript:)/i.test(reference) || reference.includes('://')) {
      return c.json({
        error: 'DOCUMENT_UPLOAD_NOT_SUPPORTED',
        message: 'Submit only a business registry reference. Do not submit document images, personal identity numbers, signed URLs, or file links.',
      }, 400);
    }

    const db = c.env.DB;
    let encryptedDocumentReference: string;
    try {
      encryptedDocumentReference = await encryptSecretAsync(parsed.data.documentReference.trim(), c.env as Record<string, unknown>);
    } catch {
      return c.json({ error: 'VERIFICATION_STORAGE_UNAVAILABLE' }, 503);
    }
    const verId = generateId('ver');
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'MERCHANT_KYB_SUBMITTED',
      entityType: 'merchant_verification',
      entityId: verId,
      natureOfChange: `Submitted ${parsed.data.submissionType} KYB verification dossier (${parsed.data.jurisdiction})`,
      metadata: { submissionType: parsed.data.submissionType, jurisdiction: parsed.data.jurisdiction },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO merchant_verifications (id, merchant_id, submission_type, document_reference, jurisdiction, status)
           VALUES (?, ?, ?, ?, ?, 'PENDING_REVIEW')`
        )
        .bind(verId, merchantId, parsed.data.submissionType, encryptedDocumentReference, parsed.data.jurisdiction),
      db
        .prepare("UPDATE merchants SET verification_status = 'PENDING_REVIEW', updated_at = datetime('now') WHERE id = ?")
        .bind(merchantId),
      auditStmt.statement,
    ]);

    return c.json({ verificationId: verId, status: 'PENDING_REVIEW' }, 201);
  });

  app.post('/stores', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        storeName: z.string().min(2).max(120),
        platform: z.enum([
          'WOOCOMMERCE',
          'SHOPIFY',
          'OPENCART',
          'MAGENTO',
          'CUSTOM_JS',
          'CUSTOM_PHP',
          'DIGITAL_STORE',
          'FREELANCE_SERVICE',
          'BOOKING',
          'B2B_WHOLESALE',
        ]),
        storeUrl: z.string().url(),
        environment: z.enum(['TESTNET', 'MAINNET']).default('TESTNET'),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const storeUrlCheck = isSafeHttpUrl(parsed.data.storeUrl);
    if (!storeUrlCheck.valid) {
      return c.json({ error: 'INVALID_STORE_URL', message: storeUrlCheck.reason }, 400);
    }

    const db = c.env.DB;
    if (parsed.data.environment === 'MAINNET') {
      const userMfa = await db.prepare('SELECT mfa_enabled FROM users WHERE id = ?').bind(auth.userId).first<{ mfa_enabled: number }>();
      if (!userMfa?.mfa_enabled) {
        return c.json(
          {
            error: 'MFA_SETUP_REQUIRED',
            message: 'Mandatory TOTP Two-Factor Authentication must be enabled before connecting Mainnet stores.',
          },
          403
        );
      }
      const m = await db
        .prepare('SELECT verification_status FROM merchants WHERE id = ?')
        .bind(merchantId)
        .first<{ verification_status: string }>();
      if (m?.verification_status !== 'VERIFIED') {
        return c.json(
          {
            error: 'KYB_REQUIRED_FOR_MAINNET',
            message: 'Mainnet store connections require verified KYB status and Pi Developer Portal Mainnet approval.',
          },
          403
        );
      }
    }

    const storeId = generateId('str');
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'STORE_CONNECTED',
      entityType: 'merchant_store',
      entityId: storeId,
      natureOfChange: `Connected ${parsed.data.platform} storefront (${parsed.data.environment})`,
      metadata: { platform: parsed.data.platform, environment: parsed.data.environment },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO merchant_stores (id, merchant_id, store_name, platform, store_url, environment, integration_status, plugin_version)
           VALUES (?, ?, ?, ?, ?, ?, 'CONNECTED', '1.0.1')`
        )
        .bind(storeId, merchantId, parsed.data.storeName, parsed.data.platform, parsed.data.storeUrl, parsed.data.environment),
      auditStmt.statement,
    ]);

    return c.json({ storeId, integrationStatus: 'CONNECTED' }, 201);
  });

  app.patch('/stores/:id', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const storeId = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        storeName: z.string().trim().min(2).max(120).optional(),
        platform: z
          .enum([
            'WOOCOMMERCE',
            'SHOPIFY',
            'OPENCART',
            'MAGENTO',
            'CUSTOM_JS',
            'CUSTOM_PHP',
            'DIGITAL_STORE',
            'FREELANCE_SERVICE',
            'BOOKING',
            'B2B_WHOLESALE',
          ])
          .optional(),
        storeUrl: z.string().url().optional(),
        integrationStatus: z.enum(['CONNECTED', 'PAUSED']).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    if (parsed.data.storeUrl) {
      const storeUrlCheck = isSafeHttpUrl(parsed.data.storeUrl);
      if (!storeUrlCheck.valid) {
        return c.json({ error: 'INVALID_STORE_URL', message: storeUrlCheck.reason }, 400);
      }
    }

    const db = c.env.DB;
    const existing = await db
      .prepare('SELECT * FROM merchant_stores WHERE id = ? AND merchant_id = ?')
      .bind(storeId, merchantId)
      .first<Record<string, unknown>>();
    if (!existing) return c.json({ error: 'STORE_NOT_FOUND' }, 404);

    const nextName = parsed.data.storeName ?? String(existing.store_name);
    const nextPlatform = parsed.data.platform ?? String(existing.platform);
    const nextUrl = parsed.data.storeUrl ?? String(existing.store_url);
    const nextStatus = parsed.data.integrationStatus ?? String(existing.integration_status || 'CONNECTED');

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'STORE_UPDATED',
      entityType: 'merchant_store',
      entityId: storeId,
      natureOfChange: `Updated storefront "${nextName}" (${nextPlatform}, status=${nextStatus})`,
      metadata: { platform: nextPlatform, integrationStatus: nextStatus },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `UPDATE merchant_stores
           SET store_name = ?, platform = ?, store_url = ?, integration_status = ?, updated_at = datetime('now')
           WHERE id = ? AND merchant_id = ?`
        )
        .bind(nextName, nextPlatform, nextUrl, nextStatus, storeId, merchantId),
      auditStmt.statement,
    ]);

    return c.json({
      updated: true,
      storeId,
      storeName: nextName,
      platform: nextPlatform,
      storeUrl: nextUrl,
      integrationStatus: nextStatus,
    });
  });

  app.post('/api-keys', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        label: z.string().min(2).max(80),
        environment: z.enum(['TESTNET', 'MAINNET']).default('TESTNET'),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    if (parsed.data.environment === 'MAINNET') {
      const userMfa = await db.prepare('SELECT mfa_enabled FROM users WHERE id = ?').bind(auth.userId).first<{ mfa_enabled: number }>();
      if (!userMfa?.mfa_enabled) {
        return c.json(
          {
            error: 'MFA_SETUP_REQUIRED',
            message: 'Mandatory TOTP Two-Factor Authentication must be enabled before issuing Mainnet API keys.',
          },
          403
        );
      }
    }

    const generated = await generateApiKeyPairAsync(parsed.data.environment === 'MAINNET' ? 'live' : 'test');
    const credId = generateId('key');
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'API_KEY_CREATED',
      entityType: 'api_credential',
      entityId: credId,
      natureOfChange: `Issued ${parsed.data.environment} API credential (${parsed.data.label})`,
      metadata: { keyPrefix: generated.keyPrefix, environment: parsed.data.environment },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO api_credentials (id, merchant_id, label, key_prefix, key_hash, environment)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(credId, merchantId, parsed.data.label, generated.keyPrefix, generated.keyHash, parsed.data.environment),
      auditStmt.statement,
    ]);

    return c.json(
      {
        id: credId,
        label: parsed.data.label,
        keyPrefix: generated.keyPrefix,
        apiKey: generated.plaintextKey,
        environment: parsed.data.environment,
      },
      201
    );
  });

  app.delete('/api-keys/:id', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const keyId = c.req.param('id');
    const db = c.env.DB;
    const info = await db
      .prepare('UPDATE api_credentials SET is_active = 0 WHERE id = ? AND merchant_id = ?')
      .bind(keyId, merchantId)
      .run();

    if ((info.meta.changes || 0) === 0) return c.json({ error: 'KEY_NOT_FOUND' }, 404);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'API_KEY_REVOKED',
      entityType: 'api_credential',
      entityId: keyId,
      natureOfChange: 'Revoked merchant API credential immediately',
      ipAddress: getClientIp(c.req.raw.headers),
    });
    await auditStmt.statement.run();

    return c.json({ revoked: true });
  });

  app.post('/webhooks', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        url: z.string().url(),
        events: z.array(z.string()).min(1).default(['payment.completed', 'payment.failed', 'order.disputed']),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const cfg = c.get('runtimeConfig');
    const urlCheck = isSafeWebhookUrl(parsed.data.url, !cfg.isProduction);
    if (!urlCheck.valid) {
      return c.json({ error: 'INVALID_WEBHOOK_URL', message: urlCheck.reason }, 400);
    }

    const db = c.env.DB;
    const secret = `whsec_${generateOpaqueToken(20)}`;
    const [secretHash, encryptedSecret] = await Promise.all([
      sha256HexAsync(secret),
      encryptSecretAsync(secret, c.env as Record<string, unknown>),
    ]);
    const id = generateId('wh');

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'WEBHOOK_CREATED',
      entityType: 'webhook_endpoint',
      entityId: id,
      natureOfChange: `Registered HMAC-SHA256 webhook endpoint (${parsed.data.url})`,
      metadata: { url: parsed.data.url, events: parsed.data.events },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO webhook_endpoints (id, merchant_id, url, signing_secret_hash, signing_secret_enc, signing_secret_preview, events_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(id, merchantId, parsed.data.url, secretHash, encryptedSecret, secret.slice(0, 14), JSON.stringify(parsed.data.events)),
      auditStmt.statement,
    ]);

    return c.json({ id, url: parsed.data.url, signingSecret: secret }, 201);
  });

  app.delete('/webhooks/:id', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const db = c.env.DB;
    const whId = c.req.param('id');
    const info = await db
      .prepare('DELETE FROM webhook_endpoints WHERE id = ? AND merchant_id = ?')
      .bind(whId, merchantId)
      .run();

    if ((info.meta.changes || 0) === 0) return c.json({ error: 'WEBHOOK_NOT_FOUND' }, 404);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'WEBHOOK_DELETED',
      entityType: 'webhook_endpoint',
      entityId: whId,
      natureOfChange: 'Deleted outbound webhook endpoint subscription',
      ipAddress: getClientIp(c.req.raw.headers),
    });
    await auditStmt.statement.run();

    return c.json({ deleted: true });
  });

  app.post('/webhooks/:id/test', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const db = c.env.DB;
    const whId = c.req.param('id');
    const endpoint = await db
      .prepare('SELECT id, url FROM webhook_endpoints WHERE id = ? AND merchant_id = ? AND is_active = 1')
      .bind(whId, merchantId)
      .first<{ id: string; url: string }>();

    if (!endpoint) return c.json({ error: 'WEBHOOK_NOT_FOUND' }, 404);

    const deliveries = await dispatchMerchantWebhook(
      c.env,
      c.get('runtimeConfig'),
      merchantId,
      'webhook.test',
      {
        test: true,
        merchantId,
        endpointId: endpoint.id,
        triggeredBy: auth.email || (auth.piUsername ? `@${auth.piUsername}` : auth.fullName),
        timestamp: new Date().toISOString(),
      },
      { endpointIdFilter: endpoint.id, preferQueue: false }
    );

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'WEBHOOK_TEST_TRIGGERED',
      entityType: 'webhook_endpoint',
      entityId: endpoint.id,
      natureOfChange: `Dispatched signed webhook.test delivery to ${endpoint.url}`,
      metadata: { delivery: deliveries[0] ?? null },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    await auditStmt.statement.run();

    return c.json({ tested: true, delivery: deliveries[0] ?? null });
  });

  app.post('/products', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        sku: z.string().min(2).max(60),
        title: z.string().min(3).max(160),
        description: z.string().min(10).max(2000),
        categoryId: z.string().min(2),
        pricePi: z.union([z.string(), z.number()]),
        stock: z.number().int().min(0).max(1_000_000),
        discountBps: z.number().int().min(0).max(5000).default(0),
        deliveryRegions: z.array(z.string()).min(1).default(['GLOBAL']),
        imageUrl: z.string().max(300).optional(),
        variants: z
          .array(
            z.object({
              sku: z.string().min(1).max(60),
              label: z.string().min(1).max(80),
              pricePi: z.union([z.string(), z.number()]).optional(),
              stock: z.number().int().min(0).optional(),
            })
          )
          .max(40)
          .optional(),
        attributes: z.record(z.string().max(60), z.string().max(240)).optional(),
        availabilityStatus: z.enum(['IN_STOCK', 'LOW_STOCK', 'OUT_OF_STOCK', 'DISCONTINUED']).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    if (parsed.data.imageUrl && parsed.data.imageUrl.trim()) {
      const imgCheck = isSafeHttpUrl(parsed.data.imageUrl);
      if (!imgCheck.valid) {
        return c.json({ error: 'INVALID_IMAGE_URL', message: imgCheck.reason }, 400);
      }
    }

    let priceStroops: number;
    try {
      priceStroops = piToStroops(parsed.data.pricePi);
    } catch (e) {
      return c.json({ error: 'INVALID_PI_PRICE', message: (e as Error).message }, 400);
    }

    const db = c.env.DB;
    const productId = generateId('prd');
    const invId = generateId('inv');

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'PRODUCT_PUBLISHED',
      entityType: 'product',
      entityId: productId,
      natureOfChange: `Published product "${parsed.data.title}" (${parsed.data.sku}) at ${stroopsToPi(priceStroops)} Pi`,
      metadata: { sku: parsed.data.sku, priceStroops, stock: parsed.data.stock },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO products (id, merchant_id, category_id, sku, title, description, price_stroops, discount_bps, delivery_regions_json, image_url)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          productId,
          merchantId,
          parsed.data.categoryId,
          parsed.data.sku,
          parsed.data.title,
          parsed.data.description,
          priceStroops,
          parsed.data.discountBps,
          JSON.stringify(parsed.data.deliveryRegions),
          parsed.data.imageUrl || null
        ),
      db
        .prepare(
          `INSERT INTO inventory (id, product_id, quantity_available, reserved_quantity)
           VALUES (?, ?, ?, 0)`
        )
        .bind(invId, productId, parsed.data.stock),
      auditStmt.statement,
    ]);

    const derivedAvail = parsed.data.availabilityStatus || deriveAvailabilityStatus(parsed.data.stock, true);
    try {
      await db
        .prepare(
          `UPDATE products
           SET variants_json = ?, attributes_json = ?, availability_status = ?, source_type = 'MANUAL'
           WHERE id = ?`
        )
        .bind(
          JSON.stringify(parsed.data.variants || []),
          JSON.stringify(parsed.data.attributes || {}),
          derivedAvail,
          productId
        )
        .run();
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    return c.json({ productId, priceStroops, availabilityStatus: derivedAvail }, 201);
  });

  app.post('/services', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        serviceCode: z.string().min(2).max(60),
        title: z.string().min(3).max(160),
        description: z.string().min(10).max(2000),
        categoryId: z.string().min(2),
        ratePi: z.union([z.string(), z.number()]),
        billingUnit: z.enum(['FIXED', 'HOURLY', 'MILESTONE']).default('FIXED'),
        deliveryDays: z.number().int().min(1).max(365).default(7),
        deliveryRegions: z.array(z.string()).min(1).default(['GLOBAL']),
        imageUrl: z.string().max(300).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    if (parsed.data.imageUrl && parsed.data.imageUrl.trim()) {
      const imgCheck = isSafeHttpUrl(parsed.data.imageUrl);
      if (!imgCheck.valid) {
        return c.json({ error: 'INVALID_IMAGE_URL', message: imgCheck.reason }, 400);
      }
    }

    let rateStroops: number;
    try {
      rateStroops = piToStroops(parsed.data.ratePi);
    } catch (e) {
      return c.json({ error: 'INVALID_PI_RATE', message: (e as Error).message }, 400);
    }

    const db = c.env.DB;
    const serviceId = generateId('srv');
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'SERVICE_PUBLISHED',
      entityType: 'service',
      entityId: serviceId,
      natureOfChange: `Published service "${parsed.data.title}" (${parsed.data.serviceCode}) at ${stroopsToPi(rateStroops)} Pi`,
      metadata: { serviceCode: parsed.data.serviceCode, rateStroops },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO services (id, merchant_id, category_id, service_code, title, description, rate_stroops, billing_unit, delivery_days, delivery_regions_json, image_url)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          serviceId,
          merchantId,
          parsed.data.categoryId,
          parsed.data.serviceCode,
          parsed.data.title,
          parsed.data.description,
          rateStroops,
          parsed.data.billingUnit,
          parsed.data.deliveryDays,
          JSON.stringify(parsed.data.deliveryRegions),
          parsed.data.imageUrl || null
        ),
      auditStmt.statement,
    ]);

    return c.json({ serviceId, rateStroops }, 201);
  });

  app.get('/catalog', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const db = c.env.DB;
    const [productsRes, servicesRes] = await Promise.all([
      db
        .prepare(
          `SELECT p.*, i.quantity_available, c.name as category_name
           FROM products p
           LEFT JOIN inventory i ON i.product_id = p.id
           LEFT JOIN categories c ON c.id = p.category_id
           WHERE p.merchant_id = ?
           ORDER BY p.created_at DESC`
        )
        .bind(merchantId)
        .all<Record<string, unknown>>(),
      db
        .prepare(
          `SELECT s.*, c.name as category_name
           FROM services s
           LEFT JOIN categories c ON c.id = s.category_id
           WHERE s.merchant_id = ?
           ORDER BY s.created_at DESC`
        )
        .bind(merchantId)
        .all<Record<string, unknown>>(),
    ]);

    return c.json({
      products: (productsRes.results || []).map((p) => ({
        ...p,
        listingType: 'PRODUCT',
        pricePi: stroopsToPi(Number(p.price_stroops || 0)),
      })),
      services: (servicesRes.results || []).map((s) => ({
        ...s,
        listingType: 'SERVICE',
        pricePi: stroopsToPi(Number(s.rate_stroops || 0)),
      })),
    });
  });

  app.patch('/products/:id', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const productId = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        title: z.string().trim().min(3).max(160).optional(),
        description: z.string().trim().min(10).max(2000).optional(),
        categoryId: z.string().min(2).optional(),
        pricePi: z.union([z.string(), z.number()]).optional(),
        stock: z.number().int().min(0).max(1_000_000).optional(),
        discountBps: z.number().int().min(0).max(5000).optional(),
        deliveryRegions: z.array(z.string().min(1)).min(1).optional(),
        imageUrl: z.string().max(300).optional(),
        isActive: z.boolean().optional(),
        variants: z
          .array(
            z.object({
              sku: z.string().min(1).max(60),
              label: z.string().min(1).max(80),
              pricePi: z.union([z.string(), z.number()]).optional(),
              stock: z.number().int().min(0).optional(),
            })
          )
          .max(40)
          .optional(),
        attributes: z.record(z.string().max(60), z.string().max(240)).optional(),
        availabilityStatus: z.enum(['IN_STOCK', 'LOW_STOCK', 'OUT_OF_STOCK', 'DISCONTINUED']).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    if (parsed.data.imageUrl && parsed.data.imageUrl.trim()) {
      const imgCheck = isSafeHttpUrl(parsed.data.imageUrl);
      if (!imgCheck.valid) {
        return c.json({ error: 'INVALID_IMAGE_URL', message: imgCheck.reason }, 400);
      }
    }

    const db = c.env.DB;
    const existing = await db
      .prepare(
        `SELECT p.*, i.quantity_available
         FROM products p
         LEFT JOIN inventory i ON i.product_id = p.id
         WHERE p.id = ? AND p.merchant_id = ?`
      )
      .bind(productId, merchantId)
      .first<Record<string, unknown>>();
    if (!existing) return c.json({ error: 'PRODUCT_NOT_FOUND' }, 404);

    let nextPriceStroops = Number(existing.price_stroops);
    if (parsed.data.pricePi !== undefined) {
      try {
        nextPriceStroops = piToStroops(parsed.data.pricePi);
        if (nextPriceStroops <= 0) throw new Error('Product price must be greater than zero.');
      } catch (e) {
        return c.json({ error: 'INVALID_PI_PRICE', message: (e as Error).message }, 400);
      }
    }

    const nextTitle = parsed.data.title ?? String(existing.title);
    const nextDesc = parsed.data.description ?? String(existing.description);
    const nextCat = parsed.data.categoryId ?? String(existing.category_id);
    const nextDiscountBps = parsed.data.discountBps ?? Number(existing.discount_bps || 0);
    const nextRegions = parsed.data.deliveryRegions
      ? JSON.stringify(parsed.data.deliveryRegions)
      : String(existing.delivery_regions_json || '["GLOBAL"]');
    const nextImage =
      parsed.data.imageUrl !== undefined ? parsed.data.imageUrl.trim() || null : (existing.image_url ?? null);
    const nextActive = parsed.data.isActive !== undefined ? (parsed.data.isActive ? 1 : 0) : Number(existing.is_active ?? 1);
    const nextStock = parsed.data.stock ?? Number(existing.quantity_available ?? 0);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'PRODUCT_UPDATED',
      entityType: 'product',
      entityId: productId,
      natureOfChange: `Updated product "${nextTitle}" (${stroopsToPi(nextPriceStroops)} Pi, stock=${nextStock}, active=${nextActive === 1})`,
      metadata: { priceStroops: nextPriceStroops, stock: nextStock, isActive: nextActive === 1 },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          `UPDATE products
           SET title = ?, description = ?, category_id = ?, price_stroops = ?, discount_bps = ?,
               delivery_regions_json = ?, image_url = ?, is_active = ?, updated_at = datetime('now')
           WHERE id = ? AND merchant_id = ?`
        )
        .bind(nextTitle, nextDesc, nextCat, nextPriceStroops, nextDiscountBps, nextRegions, nextImage, nextActive, productId, merchantId),
      auditStmt.statement,
    ];
    if (parsed.data.stock !== undefined) {
      stmts.push(
        db
          .prepare("UPDATE inventory SET quantity_available = ?, updated_at = datetime('now') WHERE product_id = ?")
          .bind(nextStock, productId)
      );
    }

    await db.batch(stmts);

    const nextAvail = parsed.data.availabilityStatus || deriveAvailabilityStatus(nextStock, nextActive === 1);
    try {
      await db
        .prepare(
          `UPDATE products
           SET variants_json = COALESCE(?, variants_json),
               attributes_json = COALESCE(?, attributes_json),
               availability_status = ?
           WHERE id = ? AND merchant_id = ?`
        )
        .bind(
          parsed.data.variants ? JSON.stringify(parsed.data.variants) : null,
          parsed.data.attributes ? JSON.stringify(parsed.data.attributes) : null,
          nextAvail,
          productId,
          merchantId
        )
        .run();
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    return c.json({
      updated: true,
      productId,
      pricePi: stroopsToPi(nextPriceStroops),
      stock: nextStock,
      isActive: nextActive === 1,
      availabilityStatus: nextAvail,
    });
  });

  app.patch('/services/:id', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const serviceId = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        title: z.string().trim().min(3).max(160).optional(),
        description: z.string().trim().min(10).max(2000).optional(),
        categoryId: z.string().min(2).optional(),
        ratePi: z.union([z.string(), z.number()]).optional(),
        billingUnit: z.enum(['FIXED', 'HOURLY', 'MILESTONE']).optional(),
        deliveryDays: z.number().int().min(1).max(365).optional(),
        deliveryRegions: z.array(z.string().min(1)).min(1).optional(),
        imageUrl: z.string().max(300).optional(),
        isActive: z.boolean().optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    if (parsed.data.imageUrl && parsed.data.imageUrl.trim()) {
      const imgCheck = isSafeHttpUrl(parsed.data.imageUrl);
      if (!imgCheck.valid) {
        return c.json({ error: 'INVALID_IMAGE_URL', message: imgCheck.reason }, 400);
      }
    }

    const db = c.env.DB;
    const existing = await db
      .prepare('SELECT * FROM services WHERE id = ? AND merchant_id = ?')
      .bind(serviceId, merchantId)
      .first<Record<string, unknown>>();
    if (!existing) return c.json({ error: 'SERVICE_NOT_FOUND' }, 404);

    let nextRateStroops = Number(existing.rate_stroops);
    if (parsed.data.ratePi !== undefined) {
      try {
        nextRateStroops = piToStroops(parsed.data.ratePi);
        if (nextRateStroops <= 0) throw new Error('Service rate must be greater than zero.');
      } catch (e) {
        return c.json({ error: 'INVALID_PI_RATE', message: (e as Error).message }, 400);
      }
    }

    const nextTitle = parsed.data.title ?? String(existing.title);
    const nextDesc = parsed.data.description ?? String(existing.description);
    const nextCat = parsed.data.categoryId ?? String(existing.category_id);
    const nextUnit = parsed.data.billingUnit ?? String(existing.billing_unit || 'FIXED');
    const nextDays = parsed.data.deliveryDays ?? Number(existing.delivery_days || 7);
    const nextRegions = parsed.data.deliveryRegions
      ? JSON.stringify(parsed.data.deliveryRegions)
      : String(existing.delivery_regions_json || '["GLOBAL"]');
    const nextImage =
      parsed.data.imageUrl !== undefined ? parsed.data.imageUrl.trim() || null : (existing.image_url ?? null);
    const nextActive = parsed.data.isActive !== undefined ? (parsed.data.isActive ? 1 : 0) : Number(existing.is_active ?? 1);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'SERVICE_UPDATED',
      entityType: 'service',
      entityId: serviceId,
      natureOfChange: `Updated service "${nextTitle}" (${stroopsToPi(nextRateStroops)} Pi, active=${nextActive === 1})`,
      metadata: { rateStroops: nextRateStroops, billingUnit: nextUnit, isActive: nextActive === 1 },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `UPDATE services
           SET title = ?, description = ?, category_id = ?, rate_stroops = ?, billing_unit = ?,
               delivery_days = ?, delivery_regions_json = ?, image_url = ?, is_active = ?, updated_at = datetime('now')
           WHERE id = ? AND merchant_id = ?`
        )
        .bind(nextTitle, nextDesc, nextCat, nextRateStroops, nextUnit, nextDays, nextRegions, nextImage, nextActive, serviceId, merchantId),
      auditStmt.statement,
    ]);

    return c.json({
      updated: true,
      serviceId,
      pricePi: stroopsToPi(nextRateStroops),
      isActive: nextActive === 1,
    });
  });

  app.delete('/products/:id', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const productId = c.req.param('id');
    const db = c.env.DB;
    const existing = await db
      .prepare('SELECT id, title, sku FROM products WHERE id = ? AND merchant_id = ?')
      .bind(productId, merchantId)
      .first<{ id: string; title: string; sku: string }>();
    if (!existing) return c.json({ error: 'PRODUCT_NOT_FOUND' }, 404);

    const refRow = await db
      .prepare("SELECT COUNT(*) as cnt FROM order_items WHERE item_type = 'PRODUCT' AND item_id = ?")
      .bind(productId)
      .first<{ cnt: number }>();

    if (Number(refRow?.cnt || 0) > 0) {
      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'PRODUCT_ARCHIVED',
        entityType: 'product',
        entityId: productId,
        natureOfChange: `Archived product "${existing.title}" (${existing.sku}) because historical orders exist`,
        metadata: { referencedOrders: Number(refRow?.cnt || 0) },
        ipAddress: getClientIp(c.req.raw.headers),
      });
      await db.batch([
        db
          .prepare("UPDATE products SET is_active = 0, updated_at = datetime('now') WHERE id = ? AND merchant_id = ?")
          .bind(productId, merchantId),
        auditStmt.statement,
      ]);
      return c.json({
        deleted: false,
        archived: true,
        productId,
        message: 'Listing has historical orders and was archived (hidden from the public marketplace) to preserve receipt records.',
      });
    }

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'PRODUCT_DELETED',
      entityType: 'product',
      entityId: productId,
      natureOfChange: `Deleted product "${existing.title}" (${existing.sku})`,
      metadata: { sku: existing.sku },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    await db.batch([
      db.prepare('DELETE FROM inventory WHERE product_id = ?').bind(productId),
      db.prepare('DELETE FROM products WHERE id = ? AND merchant_id = ?').bind(productId, merchantId),
      auditStmt.statement,
    ]);
    return c.json({ deleted: true, archived: false, productId });
  });

  app.delete('/services/:id', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const serviceId = c.req.param('id');
    const db = c.env.DB;
    const existing = await db
      .prepare('SELECT id, title, service_code FROM services WHERE id = ? AND merchant_id = ?')
      .bind(serviceId, merchantId)
      .first<{ id: string; title: string; service_code: string }>();
    if (!existing) return c.json({ error: 'SERVICE_NOT_FOUND' }, 404);

    const refRow = await db
      .prepare("SELECT COUNT(*) as cnt FROM order_items WHERE item_type = 'SERVICE' AND item_id = ?")
      .bind(serviceId)
      .first<{ cnt: number }>();

    if (Number(refRow?.cnt || 0) > 0) {
      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'SERVICE_ARCHIVED',
        entityType: 'service',
        entityId: serviceId,
        natureOfChange: `Archived service "${existing.title}" (${existing.service_code}) because historical orders exist`,
        metadata: { referencedOrders: Number(refRow?.cnt || 0) },
        ipAddress: getClientIp(c.req.raw.headers),
      });
      await db.batch([
        db
          .prepare("UPDATE services SET is_active = 0, updated_at = datetime('now') WHERE id = ? AND merchant_id = ?")
          .bind(serviceId, merchantId),
        auditStmt.statement,
      ]);
      return c.json({
        deleted: false,
        archived: true,
        serviceId,
        message: 'Service has historical orders and was archived (hidden from the public marketplace) to preserve receipt records.',
      });
    }

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'SERVICE_DELETED',
      entityType: 'service',
      entityId: serviceId,
      natureOfChange: `Deleted service "${existing.title}" (${existing.service_code})`,
      metadata: { serviceCode: existing.service_code },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    await db.batch([
      db.prepare('DELETE FROM services WHERE id = ? AND merchant_id = ?').bind(serviceId, merchantId),
      auditStmt.statement,
    ]);
    return c.json({ deleted: true, archived: false, serviceId });
  });

  app.patch('/orders/:orderId/fulfill', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const orderId = c.req.param('orderId');
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        fulfillmentNote: z.string().trim().max(400).optional(),
        trackingReference: z.string().trim().max(120).optional(),
      })
      .safeParse(body ?? {});
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const db = c.env.DB;
    const order = await db
      .prepare('SELECT id, order_reference, status, buyer_user_id, buyer_email FROM orders WHERE id = ? AND merchant_id = ?')
      .bind(orderId, merchantId)
      .first<{ id: string; order_reference: string; status: string; buyer_user_id: string | null; buyer_email: string }>();
    if (!order) return c.json({ error: 'ORDER_NOT_FOUND' }, 404);

    if (order.status === 'FULFILLED') {
      return c.json({ fulfilled: true, idempotent: true, orderId, status: 'FULFILLED' });
    }
    if (order.status !== 'PAID') {
      return c.json(
        { error: 'ORDER_NOT_PAID', message: 'Only server-verified PAID orders can be marked as fulfilled.' },
        409
      );
    }

    const note = parsed.data.fulfillmentNote || '';
    const tracking = parsed.data.trackingReference || '';
    const summaryParts = [
      `Order ${order.order_reference} marked fulfilled by merchant`,
      tracking ? `Tracking: ${tracking}` : '',
      note ? `Note: ${note}` : '',
    ].filter(Boolean);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ORDER_FULFILLED',
      entityType: 'order',
      entityId: orderId,
      natureOfChange: summaryParts.join(' · '),
      metadata: {
        orderReference: order.order_reference,
        trackingReference: tracking || null,
        fulfillmentNote: note || null,
      },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    const stmts: D1PreparedStatement[] = [
      db
        .prepare("UPDATE orders SET status = 'FULFILLED', updated_at = datetime('now') WHERE id = ? AND merchant_id = ?")
        .bind(orderId, merchantId),
      auditStmt.statement,
    ];

    if (order.buyer_user_id) {
      const notifBody = [
        `Your order ${order.order_reference} has been marked as fulfilled by the merchant.`,
        tracking ? `Tracking reference: ${tracking}.` : '',
        note ? `Seller note: ${note}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      stmts.push(
        db
          .prepare("INSERT INTO notifications (id, user_id, category, title, body) VALUES (?, ?, 'ORDER', ?, ?)")
          .bind(generateId('ntf'), order.buyer_user_id, `Order Fulfilled — ${order.order_reference}`, notifBody)
      );
    }

    await db.batch(stmts);

    try {
      const stage = tracking ? OrderLifecycleStage.SHIPPED : OrderLifecycleStage.DELIVERED;
      const lifecycleBatch: D1PreparedStatement[] = [
        db
          .prepare(
            `UPDATE orders
             SET lifecycle_stage = ?,
                 shipped_at = CASE WHEN ? = 'SHIPPED' THEN COALESCE(shipped_at, datetime('now')) ELSE shipped_at END,
                 delivered_at = CASE WHEN ? = 'DELIVERED' THEN COALESCE(delivered_at, datetime('now')) ELSE delivered_at END
             WHERE id = ? AND merchant_id = ?`
          )
          .bind(stage, stage, stage, orderId, merchantId),
        db
          .prepare(
            `INSERT INTO order_timeline_events (id, order_id, stage, actor_type, actor_user_id, title, description)
             VALUES (?, ?, ?, 'MERCHANT', ?, ?, ?)`
          )
          .bind(
            generateId('ote'),
            orderId,
            stage,
            auth.userId,
            STAGE_LABELS[stage],
            summaryParts.join(' · ')
          ),
      ];
      if (tracking) {
        lifecycleBatch.push(
          db
            .prepare(
              `INSERT INTO order_shipments (id, order_id, merchant_id, tracking_number, shipped_at, notes)
               VALUES (?, ?, ?, ?, datetime('now'), ?)
               ON CONFLICT(order_id) DO UPDATE SET
                 tracking_number = excluded.tracking_number,
                 shipped_at = COALESCE(order_shipments.shipped_at, datetime('now')),
                 notes = COALESCE(excluded.notes, order_shipments.notes),
                 updated_at = datetime('now')`
            )
            .bind(generateId('shp'), orderId, merchantId, tracking, note || null)
        );
      }
      await db.batch(lifecycleBatch);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    return c.json({
      fulfilled: true,
      orderId,
      orderReference: order.order_reference,
      status: 'FULFILLED',
    });
  });

  app.post('/subscription', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ planTier: z.nativeEnum(PlanTier) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const plan = SUBSCRIPTION_PLANS[parsed.data.planTier];
    const subId = generateId('sub');

    const statements: D1PreparedStatement[] = [
      db
        .prepare("UPDATE subscriptions SET status = 'CANCELLED' WHERE merchant_id = ? AND status = 'ACTIVE'")
        .bind(merchantId),
      db
        .prepare(
          `INSERT INTO subscriptions (id, merchant_id, plan_tier, status, monthly_fee_usd_cents, current_period_start, current_period_end)
           VALUES (?, ?, ?, 'ACTIVE', ?, datetime('now'), datetime('now', '+30 days'))`
        )
        .bind(subId, merchantId, plan.planTier, plan.monthlyFeeUsdCents),
      db.prepare("UPDATE merchants SET plan_tier = ?, updated_at = datetime('now') WHERE id = ?").bind(plan.planTier, merchantId),
    ];

    if (plan.monthlyFeeUsdCents > 0) {
      statements.push(
        db
          .prepare(
            `INSERT INTO invoices (id, merchant_id, subscription_id, invoice_number, amount_usd_cents, status, due_at)
             VALUES (?, ?, ?, ?, ?, 'OPEN', datetime('now', '+14 days'))`
          )
          .bind(generateId('inv'), merchantId, subId, `PTC-${Date.now()}`, plan.monthlyFeeUsdCents)
      );
    }

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'MERCHANT_PLAN_CHANGED',
      entityType: 'merchant',
      entityId: merchantId,
      natureOfChange: `Changed merchant subscription tier to ${plan.planTier}`,
      metadata: { planTier: plan.planTier, subscriptionId: subId },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    statements.push(auditStmt.statement);

    await db.batch(statements);
    return c.json({ planTier: plan.planTier, subscriptionId: subId });
  });

  app.post('/notifications/:id/read', async (c) => {
    const auth = c.get('auth')!;
    const info = await c.env.DB
      .prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?')
      .bind(c.req.param('id'), auth.userId)
      .run();
    return c.json({ updated: (info.meta.changes || 0) > 0 });
  });

  app.post('/disputes/:disputeId/respond', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ response: z.string().trim().min(5).max(2000) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues }, 400);

    const db = c.env.DB;
    const disputeId = c.req.param('disputeId');
    const dispute = await db
      .prepare(
        `SELECT d.*, o.order_reference
         FROM disputes d
         JOIN orders o ON o.id = d.order_id
         WHERE d.id = ? AND d.merchant_id = ?`
      )
      .bind(disputeId, merchantId)
      .first<Record<string, unknown>>();

    if (!dispute) return c.json({ error: 'DISPUTE_NOT_FOUND' }, 404);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'MERCHANT_DISPUTE_RESPONDED',
      entityType: 'dispute',
      entityId: String(dispute.id),
      natureOfChange: `Submitted merchant dispute evidence response for order ${String(dispute.order_reference)}`,
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `UPDATE disputes
           SET merchant_response = ?,
               status = CASE WHEN status = 'OPEN' THEN 'MERCHANT_RESPONDED' ELSE status END,
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(parsed.data.response, String(dispute.id)),
      db
        .prepare(
          `INSERT INTO notifications (id, user_id, category, title, body, is_read)
           VALUES (?, ?, 'DISPUTE_RESPONSE', ?, ?, 0)`
        )
        .bind(
          generateId('ntf'),
          String(dispute.buyer_user_id),
          `Merchant Responded to Dispute (${String(dispute.order_reference)})`,
          parsed.data.response.slice(0, 200)
        ),
      auditStmt.statement,
    ]);

    return c.json({ responded: true, disputeId: String(dispute.id), status: 'MERCHANT_RESPONDED' });
  });

  async function prepareSubscriptionInvoiceStatements(opts: {
    db: D1Database;
    merchantId: string;
    planName: string;
    planId: string;
    interval: string;
    amountStroops: number;
    customerEmail: string;
    cycleNumber: number;
    actorUserId: string;
    actorRole: string;
    ipAddress: string;
  }) {
    const merch = await opts.db
      .prepare('SELECT plan_tier, custom_fee_bps, business_name FROM merchants WHERE id = ?')
      .bind(opts.merchantId)
      .first<{ plan_tier: PlanTier; custom_fee_bps: number | null; business_name: string }>();

    const commission = calculateCommission({
      grossStroops: opts.amountStroops,
      planTier: merch!.plan_tier,
      merchantOverride: merch!.custom_fee_bps !== null ? { feePercentageBps: merch!.custom_fee_bps } : undefined,
    });

    const buyerUser = await opts.db
      .prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)')
      .bind(opts.customerEmail)
      .first<{ id: string }>();

    const orderId = generateId('ord');
    const randSuffix = generateOpaqueToken(2).toUpperCase();
    const orderReference = `SUB-${Date.now().toString(36).toUpperCase()}-${randSuffix}`;
    const itemTitle = `${opts.planName} (${opts.interval} Invoice #${opts.cycleNumber})`;

    const statements: D1PreparedStatement[] = [
      opts.db
        .prepare(
          `INSERT INTO orders (id, order_reference, merchant_id, buyer_user_id, buyer_email, subtotal_stroops, discount_stroops, service_fee_stroops, total_stroops, status, source_platform)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'AWAITING_PAYMENT', 'RECURRING_SUBSCRIPTION')`
        )
        .bind(
          orderId,
          orderReference,
          opts.merchantId,
          buyerUser?.id ?? null,
          opts.customerEmail.toLowerCase(),
          opts.amountStroops,
          commission.feeStroops,
          opts.amountStroops
        ),
      opts.db
        .prepare(
          `INSERT INTO order_items (id, order_id, item_type, item_id, title, quantity, unit_price_stroops, line_total_stroops)
           VALUES (?, ?, 'SERVICE', ?, ?, 1, ?, ?)`
        )
        .bind(generateId('oit'), orderId, opts.planId, itemTitle, opts.amountStroops, opts.amountStroops),
    ];

    if (buyerUser) {
      statements.push(
        opts.db
          .prepare(
            `INSERT INTO notifications (id, user_id, category, title, body, is_read)
             VALUES (?, ?, 'SUBSCRIPTION_INVOICE', ?, ?, 0)`
          )
          .bind(
            generateId('ntf'),
            buyerUser.id,
            `New Recurring Invoice ${orderReference} from ${merch!.business_name}`,
            `${itemTitle} · ${stroopsToPi(opts.amountStroops)} Pi due via Pi Payment Checkout.`
          )
      );
    }

    const auditStmt = await buildAuditInsertStatement(opts.db, {
      actorUserId: opts.actorUserId,
      actorRole: opts.actorRole,
      action: 'RECURRING_INVOICE_ISSUED',
      entityType: 'order',
      entityId: orderId,
      natureOfChange: `Issued cycle #${opts.cycleNumber} recurring invoice (${orderReference} · ${stroopsToPi(opts.amountStroops)} Pi)`,
      metadata: { planId: opts.planId, orderReference, amountStroops: opts.amountStroops, cycleNumber: opts.cycleNumber },
      ipAddress: opts.ipAddress,
    });
    statements.push(auditStmt.statement);

    return {
      statements,
      invoiceOrder: {
        id: orderId,
        orderReference,
        itemTitle,
        totalPi: stroopsToPi(opts.amountStroops),
        serviceFeePi: commission.feePi,
        status: 'AWAITING_PAYMENT',
      },
    };
  }

  app.post('/recurring-plans', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        planName: z.string().trim().min(2).max(120),
        description: z.string().trim().max(500).default(''),
        interval: z.enum(['WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY']),
        amountPi: z.union([z.string(), z.number()]),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues }, 400);

    let amountStroops: number;
    try {
      amountStroops = piToStroops(parsed.data.amountPi);
    } catch (e) {
      return c.json({ error: 'INVALID_PI_AMOUNT', message: (e as Error).message }, 400);
    }
    if (amountStroops <= 0) {
      return c.json({ error: 'INVALID_PI_AMOUNT', message: 'Amount must be greater than zero' }, 400);
    }

    const db = c.env.DB;
    const planId = generateId('rpl');
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'RECURRING_PLAN_CREATED',
      entityType: 'merchant_recurring_plan',
      entityId: planId,
      natureOfChange: `Created recurring plan "${parsed.data.planName}" (${stroopsToPi(amountStroops)} Pi / ${parsed.data.interval})`,
      metadata: { interval: parsed.data.interval, amountStroops },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO merchant_recurring_plans (id, merchant_id, plan_name, description, interval, amount_stroops, is_active)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        )
        .bind(planId, merchantId, parsed.data.planName, parsed.data.description, parsed.data.interval, amountStroops),
      auditStmt.statement,
    ]);

    const created = await db
      .prepare('SELECT * FROM merchant_recurring_plans WHERE id = ?')
      .bind(planId)
      .first<Record<string, unknown>>();
    return c.json({ plan: { ...created, amountPi: stroopsToPi(amountStroops) } }, 201);
  });

  app.patch('/recurring-plans/:planId', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ isActive: z.boolean() }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const planId = c.req.param('planId');
    const info = await db
      .prepare("UPDATE merchant_recurring_plans SET is_active = ?, updated_at = datetime('now') WHERE id = ? AND merchant_id = ?")
      .bind(parsed.data.isActive ? 1 : 0, planId, merchantId)
      .run();

    if ((info.meta.changes || 0) === 0) return c.json({ error: 'PLAN_NOT_FOUND' }, 404);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'RECURRING_PLAN_UPDATED',
      entityType: 'merchant_recurring_plan',
      entityId: planId,
      natureOfChange: `Set recurring plan active state to ${parsed.data.isActive ? 'ACTIVE' : 'PAUSED'}`,
      ipAddress: getClientIp(c.req.raw.headers),
    });
    await auditStmt.statement.run();

    return c.json({ updated: true, isActive: parsed.data.isActive });
  });

  app.post('/recurring-subscriptions', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        planId: z.string().min(4),
        customerEmail: z.string().trim().email(),
        customerWalletAddress: z.string().trim().max(160).optional(),
        issueInitialInvoice: z.boolean().default(true),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues }, 400);

    const db = c.env.DB;
    const plan = await db
      .prepare('SELECT * FROM merchant_recurring_plans WHERE id = ? AND merchant_id = ?')
      .bind(parsed.data.planId, merchantId)
      .first<Record<string, unknown>>();
    if (!plan) return c.json({ error: 'PLAN_NOT_FOUND' }, 404);
    if (!plan.is_active) return c.json({ error: 'PLAN_INACTIVE' }, 400);

    const subId = generateId('rsub');
    const nextBillingAt = computeNextBillingIso(String(plan.interval));
    const statements: D1PreparedStatement[] = [];
    let invoiceOrder: Record<string, unknown> | null = null;

    if (parsed.data.issueInitialInvoice) {
      const invPrep = await prepareSubscriptionInvoiceStatements({
        db,
        merchantId,
        planName: String(plan.plan_name),
        planId: String(plan.id),
        interval: String(plan.interval),
        amountStroops: Number(plan.amount_stroops),
        customerEmail: parsed.data.customerEmail,
        cycleNumber: 1,
        actorUserId: auth.userId,
        actorRole: auth.role,
        ipAddress: getClientIp(c.req.raw.headers),
      });
      statements.push(...invPrep.statements);
      invoiceOrder = invPrep.invoiceOrder;
    }

    statements.push(
      db
        .prepare(
          `INSERT INTO merchant_recurring_subscriptions
             (id, plan_id, merchant_id, customer_email, customer_wallet_address, status, next_billing_at, last_billed_at, last_order_id, cycles_billed)
           VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`
        )
        .bind(
          subId,
          String(plan.id),
          merchantId,
          parsed.data.customerEmail.toLowerCase(),
          parsed.data.customerWalletAddress || null,
          nextBillingAt,
          invoiceOrder ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null,
          invoiceOrder ? String(invoiceOrder.id) : null,
          invoiceOrder ? 1 : 0
        )
    );

    await db.batch(statements);

    const created = await db
      .prepare(
        `SELECT s.*, p.plan_name, p.interval, p.amount_stroops
         FROM merchant_recurring_subscriptions s
         JOIN merchant_recurring_plans p ON p.id = s.plan_id
         WHERE s.id = ?`
      )
      .bind(subId)
      .first<Record<string, unknown>>();

    return c.json(
      {
        subscription: { ...created, amountPi: stroopsToPi(Number(created?.amount_stroops || 0)) },
        invoiceOrder,
      },
      201
    );
  });

  app.post('/recurring-subscriptions/:subscriptionId/invoice', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const db = c.env.DB;
    const subId = c.req.param('subscriptionId');
    const sub = await db
      .prepare(
        `SELECT s.*, p.plan_name, p.interval, p.amount_stroops
         FROM merchant_recurring_subscriptions s
         JOIN merchant_recurring_plans p ON p.id = s.plan_id
         WHERE s.id = ? AND s.merchant_id = ?`
      )
      .bind(subId, merchantId)
      .first<Record<string, unknown>>();

    if (!sub) return c.json({ error: 'SUBSCRIPTION_NOT_FOUND' }, 404);
    if (sub.status !== 'ACTIVE') {
      return c.json(
        { error: 'SUBSCRIPTION_NOT_ACTIVE', message: 'Only ACTIVE subscriptions can generate billing invoices.' },
        400
      );
    }

    const nextCycle = Number(sub.cycles_billed || 0) + 1;
    const nextBillingAt = computeNextBillingIso(String(sub.interval));

    const invPrep = await prepareSubscriptionInvoiceStatements({
      db,
      merchantId,
      planName: String(sub.plan_name),
      planId: String(sub.plan_id),
      interval: String(sub.interval),
      amountStroops: Number(sub.amount_stroops),
      customerEmail: String(sub.customer_email),
      cycleNumber: nextCycle,
      actorUserId: auth.userId,
      actorRole: auth.role,
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      ...invPrep.statements,
      db
        .prepare(
          `UPDATE merchant_recurring_subscriptions
           SET cycles_billed = ?,
               last_billed_at = datetime('now'),
               next_billing_at = ?,
               last_order_id = ?,
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(nextCycle, nextBillingAt, invPrep.invoiceOrder.id, String(sub.id)),
    ]);

    return c.json({ invoiceOrder: invPrep.invoiceOrder, cyclesBilled: nextCycle }, 201);
  });

  app.patch('/recurring-subscriptions/:subscriptionId', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ status: z.enum(['ACTIVE', 'PAUSED', 'CANCELLED']) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const subId = c.req.param('subscriptionId');
    const info = await db
      .prepare("UPDATE merchant_recurring_subscriptions SET status = ?, updated_at = datetime('now') WHERE id = ? AND merchant_id = ?")
      .bind(parsed.data.status, subId, merchantId)
      .run();

    if ((info.meta.changes || 0) === 0) return c.json({ error: 'SUBSCRIPTION_NOT_FOUND' }, 404);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'RECURRING_SUBSCRIPTION_UPDATED',
      entityType: 'merchant_recurring_subscription',
      entityId: subId,
      natureOfChange: `Updated customer subscription status to ${parsed.data.status}`,
      ipAddress: getClientIp(c.req.raw.headers),
    });
    await auditStmt.statement.run();

    return c.json({ updated: true, status: parsed.data.status });
  });

  app.post('/quick-send', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        recipientAddress: z.string().trim().min(3).max(160),
        recipientLabel: z.string().trim().max(80).default(''),
        recipientEmail: z.string().trim().email().optional().or(z.literal('')),
        amountPi: z.union([z.string(), z.number()]),
        memo: z.string().trim().max(240).default('Quick Send Pi Settlement'),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues }, 400);

    let amountStroops: number;
    try {
      amountStroops = piToStroops(parsed.data.amountPi);
    } catch (e) {
      return c.json({ error: 'INVALID_PI_AMOUNT', message: (e as Error).message }, 400);
    }
    if (amountStroops <= 0) {
      return c.json({ error: 'INVALID_PI_AMOUNT', message: 'Amount must be greater than zero' }, 400);
    }

    const db = c.env.DB;
    const webauthnCheck = await checkHighValueWebAuthnRequirement(db, auth, amountStroops);
    if (webauthnCheck.required && !webauthnCheck.satisfied) {
      return c.json(
        {
          error: 'WEBAUTHN_STEP_UP_REQUIRED',
          requiresWebAuthnStepUp: true,
          message: 'High-value transfer (>= 100 Pi) requires biometric TouchID/FaceID WebAuthn verification.',
        },
        403
      );
    }

    const merch = await db
      .prepare('SELECT plan_tier, custom_fee_bps, business_name, support_email FROM merchants WHERE id = ?')
      .bind(merchantId)
      .first<{
        plan_tier: PlanTier;
        custom_fee_bps: number | null;
        business_name: string;
        support_email: string;
      }>();

    const custodialSetting = await db
      .prepare("SELECT value FROM system_settings WHERE key = 'custodial_a2u_payouts_enabled'")
      .first<{ value: string }>();
    const cfg = c.get('runtimeConfig');
    const custodialA2uEnabled = custodialSetting?.value
      ? custodialSetting.value === 'true'
      : cfg.enableCustodialA2uPayouts;

    const mode = custodialA2uEnabled ? 'A2U_QUEUED' : 'PAYMENT_REQUEST';
    const commission = calculateCommission({
      grossStroops: amountStroops,
      planTier: merch!.plan_tier,
      merchantOverride: merch!.custom_fee_bps !== null ? { feePercentageBps: merch!.custom_fee_bps } : undefined,
    });

    const buyerEmail =
      parsed.data.recipientEmail && parsed.data.recipientEmail.length > 0
        ? parsed.data.recipientEmail.toLowerCase()
        : parsed.data.recipientAddress.includes('@')
          ? parsed.data.recipientAddress.toLowerCase()
          : merch!.support_email.toLowerCase();

    const matchedBuyer = await db
      .prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)')
      .bind(buyerEmail)
      .first<{ id: string }>();

    const orderId = generateId('ord');
    const orderReference = `QKS-${Date.now().toString(36).toUpperCase()}-${generateOpaqueToken(2).toUpperCase()}`;
    const quickSendId = generateId('qks');

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'MERCHANT_QUICK_SEND_CREATED',
      entityType: 'quick_send_request',
      entityId: quickSendId,
      natureOfChange: `Dispatched Quick Send ${stroopsToPi(amountStroops)} Pi request to ${parsed.data.recipientAddress}`,
      metadata: {
        recipientAddress: parsed.data.recipientAddress,
        amountStroops,
        mode,
        orderReference,
      },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO orders (id, order_reference, merchant_id, buyer_user_id, buyer_email, subtotal_stroops, discount_stroops, service_fee_stroops, total_stroops, status, source_platform)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'AWAITING_PAYMENT', 'MERCHANT_QUICK_SEND')`
        )
        .bind(
          orderId,
          orderReference,
          merchantId,
          matchedBuyer?.id ?? null,
          buyerEmail,
          amountStroops,
          commission.feeStroops,
          amountStroops
        ),
      db
        .prepare(
          `INSERT INTO order_items (id, order_id, item_type, item_id, title, quantity, unit_price_stroops, line_total_stroops)
           VALUES (?, ?, 'SERVICE', ?, ?, 1, ?, ?)`
        )
        .bind(
          generateId('oit'),
          orderId,
          quickSendId,
          `${parsed.data.memo || 'Quick Send Pi Request'} (${parsed.data.recipientLabel || parsed.data.recipientAddress.slice(0, 18)})`,
          amountStroops,
          amountStroops
        ),
      db
        .prepare(
          `INSERT INTO quick_send_requests (id, merchant_id, created_by_user_id, recipient_address, recipient_label, amount_stroops, memo, mode, order_id, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          quickSendId,
          merchantId,
          auth.userId,
          parsed.data.recipientAddress,
          parsed.data.recipientLabel || '',
          amountStroops,
          parsed.data.memo || '',
          mode,
          orderId,
          custodialA2uEnabled ? 'QUEUED_FOR_A2U' : 'AWAITING_PI_CHECKOUT'
        ),
      auditStmt.statement,
    ]);

    return c.json(
      {
        quickSend: {
          id: quickSendId,
          orderId,
          orderReference,
          recipientAddress: parsed.data.recipientAddress,
          recipientLabel: parsed.data.recipientLabel,
          amountPi: stroopsToPi(amountStroops),
          memo: parsed.data.memo,
          mode,
          status: custodialA2uEnabled ? 'QUEUED_FOR_A2U' : 'AWAITING_PI_CHECKOUT',
        },
        custodialA2uEnabled,
      },
      201
    );
  });

  app.post('/refunds/:refundId/resolve', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        action: z.enum(['APPROVE_FOR_SETTLEMENT', 'CONFIRM_SETTLED', 'REJECT']),
        notes: z.string().trim().max(500).optional(),
        refundTxid: z.string().trim().max(160).optional(),
        refundPiPaymentId: z.string().trim().max(160).optional(),
      })
      .safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const db = c.env.DB;
    const cfg = c.get('runtimeConfig');
    const refundId = c.req.param('refundId');

    const refund = await db
      .prepare(
        `SELECT r.*, o.order_reference, o.buyer_user_id, o.buyer_email, o.status as order_status,
                p.status as payment_status, p.pi_payment_id, p.pi_txid as original_pi_txid,
                p.network_environment, p.amount_stroops as payment_amount_stroops
         FROM refunds r
         JOIN orders o ON o.id = r.order_id
         JOIN payments p ON p.id = r.payment_id
         WHERE r.id = ? AND r.merchant_id = ?`
      )
      .bind(refundId, merchantId)
      .first<Record<string, unknown>>();

    if (!refund) {
      return c.json({ error: 'REFUND_NOT_FOUND', message: 'Refund request not found for this merchant.' }, 404);
    }

    const currentRefundStatus = String(refund.status);
    const currentPaymentStatus = String(refund.payment_status) as PaymentStatus;
    const { action, notes, refundTxid, refundPiPaymentId } = parsed.data;

    if (action === 'APPROVE_FOR_SETTLEMENT') {
      if (currentRefundStatus !== 'REFUND_PENDING' || currentPaymentStatus !== PaymentStatus.REFUND_PENDING) {
        return c.json(
          {
            error: 'INVALID_REFUND_STATE',
            message: `Cannot approve refund from status "${currentRefundStatus}" (payment "${currentPaymentStatus}").`,
          },
          409
        );
      }

      const approvalNote =
        notes ||
        'Approved by merchant for manual Pi refund settlement. Payment remains REFUND_PENDING until blockchain txid is verified.';
      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'REFUND_APPROVED_FOR_SETTLEMENT',
        entityType: 'refund',
        entityId: refundId,
        natureOfChange: `Approved refund ${refundId} for settlement (awaiting verified Pi txid)`,
        metadata: { orderId: refund.order_id, paymentId: refund.payment_id, notes: approvalNote },
        ipAddress: getClientIp(c.req.raw.headers),
      });

      const batchStmts: D1PreparedStatement[] = [
        db
          .prepare(
            "UPDATE refunds SET status = 'APPROVED_FOR_MANUAL_EXECUTION', notes = ?, updated_at = datetime('now') WHERE id = ? AND status = 'REFUND_PENDING'"
          )
          .bind(approvalNote, refundId),
        db
          .prepare(
            `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
             VALUES (?, ?, 'REFUND_PENDING', 'REFUND_PENDING', 'MERCHANT_REFUND_APPROVED_FOR_SETTLEMENT', ?)`
          )
          .bind(
            generateId('pev'),
            String(refund.payment_id),
            JSON.stringify({ refundId, notes: approvalNote })
          ),
        auditStmt.statement,
      ];

      if (refund.buyer_user_id) {
        batchStmts.push(
          db
            .prepare(
              `INSERT INTO notifications (id, user_id, category, title, body)
               VALUES (?, ?, 'REFUND_APPROVED', ?, ?)`
            )
            .bind(
              generateId('ntf'),
              String(refund.buyer_user_id),
              `Refund Approved for Settlement (${String(refund.order_reference)})`,
              'The merchant approved your refund request for Pi settlement. Final REFUNDED confirmation will post after the refund transaction is verified on the Pi network.'
            )
        );
      }

      await db.batch(batchStmts);
      return c.json({
        refundId,
        status: 'APPROVED_FOR_MANUAL_EXECUTION',
        paymentStatus: PaymentStatus.REFUND_PENDING,
        orderStatus: String(refund.order_status),
        settled: false,
        message:
          'Refund approved for Pi settlement. Payment and order remain REFUND_PENDING until a verified Pi refund transaction ID is submitted.',
      });
    }

    if (action === 'REJECT') {
      if (
        !['REFUND_PENDING', 'APPROVED_FOR_MANUAL_EXECUTION'].includes(currentRefundStatus) ||
        currentPaymentStatus !== PaymentStatus.REFUND_PENDING
      ) {
        return c.json(
          {
            error: 'INVALID_REFUND_STATE',
            message: `Cannot reject refund from status "${currentRefundStatus}" (payment "${currentPaymentStatus}").`,
          },
          409
        );
      }
      if (!notes || notes.length < 5) {
        return c.json(
          {
            error: 'VALIDATION_ERROR',
            message: 'A clear rejection reason (at least 5 characters) is required.',
          },
          400
        );
      }

      assertValidPaymentTransition(currentPaymentStatus, PaymentStatus.COMPLETED);

      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'REFUND_REJECTED',
        entityType: 'refund',
        entityId: refundId,
        natureOfChange: `Rejected refund ${refundId} and restored payment to COMPLETED`,
        metadata: { orderId: refund.order_id, paymentId: refund.payment_id, notes },
        ipAddress: getClientIp(c.req.raw.headers),
      });

      const batchStmts: D1PreparedStatement[] = [
        db
          .prepare(
            "UPDATE refunds SET status = 'REJECTED', notes = ?, updated_at = datetime('now') WHERE id = ? AND status IN ('REFUND_PENDING', 'APPROVED_FOR_MANUAL_EXECUTION')"
          )
          .bind(notes, refundId),
        db
          .prepare("UPDATE payments SET status = 'COMPLETED', updated_at = datetime('now') WHERE id = ? AND status = 'REFUND_PENDING'")
          .bind(String(refund.payment_id)),
        db
          .prepare("UPDATE orders SET status = 'PAID', updated_at = datetime('now') WHERE id = ?")
          .bind(String(refund.order_id)),
        db
          .prepare(
            `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
             VALUES (?, ?, 'REFUND_PENDING', 'COMPLETED', 'MERCHANT_REFUND_REJECTED', ?)`
          )
          .bind(generateId('pev'), String(refund.payment_id), JSON.stringify({ refundId, notes })),
        auditStmt.statement,
      ];

      if (refund.buyer_user_id) {
        batchStmts.push(
          db
            .prepare(
              `INSERT INTO notifications (id, user_id, category, title, body)
               VALUES (?, ?, 'REFUND_REJECTED', ?, ?)`
            )
            .bind(
              generateId('ntf'),
              String(refund.buyer_user_id),
              `Refund Request Rejected (${String(refund.order_reference)})`,
              `Merchant note: ${notes}`
            )
        );
      }

      await db.batch(batchStmts);
      return c.json({
        refundId,
        status: 'REJECTED',
        paymentStatus: PaymentStatus.COMPLETED,
        orderStatus: 'PAID',
        notes,
      });
    }

    // action === 'CONFIRM_SETTLED'
    if (
      !['REFUND_PENDING', 'APPROVED_FOR_MANUAL_EXECUTION'].includes(currentRefundStatus) ||
      currentPaymentStatus !== PaymentStatus.REFUND_PENDING
    ) {
      return c.json(
        {
          error: 'INVALID_REFUND_STATE',
          message: `Cannot confirm refund settlement from status "${currentRefundStatus}" (payment "${currentPaymentStatus}").`,
        },
        409
      );
    }

    if (!refundTxid || refundTxid.length < 16) {
      return c.json(
        {
          error: 'REFUND_TXID_REQUIRED',
          message: 'A verified Pi blockchain refund transaction ID (minimum 16 characters) is required before confirming REFUNDED.',
        },
        400
      );
    }

    if (refund.original_pi_txid && String(refund.original_pi_txid) === refundTxid) {
      return c.json(
        {
          error: 'DUPLICATE_REFUND_TXID',
          message: 'Refund txid cannot reuse the original payment capture transaction ID.',
        },
        409
      );
    }

    const [existingPaymentTx, existingRefundTx] = await Promise.all([
      db.prepare('SELECT id FROM payments WHERE pi_txid = ?').bind(refundTxid).first(),
      db.prepare('SELECT id FROM refunds WHERE a2u_txid = ? AND id != ?').bind(refundTxid, refundId).first(),
    ]);
    if (existingPaymentTx || existingRefundTx) {
      return c.json(
        {
          error: 'DUPLICATE_REFUND_TXID',
          message: 'This blockchain transaction ID is already recorded on another payment or refund.',
        },
        409
      );
    }

    assertValidPaymentTransition(currentPaymentStatus, PaymentStatus.REFUNDED);

    const piClient = resolvePiClient(c);
    let verification;
    try {
      verification = await piClient.verifyRefundTransaction({
        refundTxid,
        refundPiPaymentId,
        expectedAmountStroops: Number(refund.amount_stroops),
        expectedNetwork: refund.network_environment === 'MAINNET' ? 'MAINNET' : 'TESTNET',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Refund transaction verification failed.';
      await db
        .prepare(
          `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
           VALUES (?, ?, 'REFUND_PENDING', 'REFUND_PENDING', 'REFUND_VERIFICATION_FAILED', ?)`
        )
        .bind(
          generateId('pev'),
          String(refund.payment_id),
          JSON.stringify({ refundId, refundTxid, error: msg })
        )
        .run();
      return c.json(
        {
          error: 'REFUND_TX_VERIFICATION_FAILED',
          message: msg,
        },
        400
      );
    }

    const settlementNote =
      notes || `Verified on ${verification.network} via ${verification.source} (txid: ${refundTxid}).`;
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'REFUND_SETTLED_VERIFIED',
      entityType: 'refund',
      entityId: refundId,
      natureOfChange: `Confirmed verified Pi refund ${stroopsToPi(Number(refund.amount_stroops))} Pi (txid ${refundTxid})`,
      metadata: {
        orderId: refund.order_id,
        paymentId: refund.payment_id,
        refundTxid,
        refundPiPaymentId: refundPiPaymentId || null,
        verification,
      },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    const amountStroops = Number(refund.amount_stroops);
    const batchStmts: D1PreparedStatement[] = [
      db
        .prepare(
          "UPDATE refunds SET status = 'REFUNDED', a2u_txid = ?, notes = ?, updated_at = datetime('now') WHERE id = ? AND status IN ('REFUND_PENDING', 'APPROVED_FOR_MANUAL_EXECUTION')"
        )
        .bind(refundTxid, settlementNote, refundId),
      db
        .prepare("UPDATE payments SET status = 'REFUNDED', updated_at = datetime('now') WHERE id = ? AND status = 'REFUND_PENDING'")
        .bind(String(refund.payment_id)),
      db
        .prepare("UPDATE orders SET status = 'REFUNDED', updated_at = datetime('now') WHERE id = ?")
        .bind(String(refund.order_id)),
      db
        .prepare(
          `INSERT INTO transactions (id, payment_id, order_id, merchant_id, tx_type, gross_stroops, fee_stroops, net_stroops, blockchain_txid, settlement_mode)
           VALUES (?, ?, ?, ?, 'REFUND_REVERSAL', ?, 0, ?, ?, 'DIRECT_MERCHANT_APP')`
        )
        .bind(
          generateId('tx'),
          String(refund.payment_id),
          String(refund.order_id),
          merchantId,
          -amountStroops,
          -amountStroops,
          refundTxid
        ),
      db
        .prepare(
          `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
           VALUES (?, ?, 'REFUND_PENDING', 'REFUNDED', 'MERCHANT_VERIFIED_REFUND', ?)`
        )
        .bind(
          generateId('pev'),
          String(refund.payment_id),
          JSON.stringify({ refundId, refundTxid, verification })
        ),
      auditStmt.statement,
    ];

    if (refund.buyer_user_id) {
      batchStmts.push(
        db
          .prepare(
            `INSERT INTO notifications (id, user_id, category, title, body)
             VALUES (?, ?, 'REFUND_SETTLED', ?, ?)`
          )
          .bind(
            generateId('ntf'),
            String(refund.buyer_user_id),
            `Refund Verified & Completed (${String(refund.order_reference)})`,
            `Your refund of ${stroopsToPi(amountStroops)} Pi has been verified on ${verification.network} (TXID: ${refundTxid}).`
          )
      );
    }

    await db.batch(batchStmts);

    try {
      await db
        .prepare(
          `UPDATE seller_payouts
           SET status = 'REVERSED_REFUND',
               notes = ?,
               updated_at = datetime('now')
           WHERE payment_id = ? AND status != 'SETTLED'`
        )
        .bind(`Reversed due to verified refund ${refundId} (txid: ${refundTxid}).`, String(refund.payment_id))
        .run();
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    try {
      await dispatchMerchantWebhook(
        c.env,
        cfg,
        merchantId,
        'payment.refunded',
        {
          refundId,
          orderId: refund.order_id,
          orderReference: refund.order_reference,
          paymentId: refund.payment_id,
          piPaymentId: refund.pi_payment_id,
          refundTxid,
          amountPi: stroopsToPi(amountStroops),
          verification,
        }
      );
    } catch {
      // Non-blocking webhook dispatch
    }

    return c.json({
      refundId,
      status: 'REFUNDED',
      paymentStatus: PaymentStatus.REFUNDED,
      orderStatus: 'REFUNDED',
      refundTxid,
      amountPi: stroopsToPi(amountStroops),
      verification,
    });
  });

  app.get('/payouts', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const db = c.env.DB;
    const cfg = c.get('runtimeConfig');
    const [custodialSetting, feeTotals] = await Promise.all([
      db.prepare("SELECT value FROM system_settings WHERE key = 'custodial_a2u_payouts_enabled'").first<{ value: string }>(),
      db
        .prepare(
          `SELECT COALESCE(SUM(c.net_seller_stroops), 0) as total_net
           FROM commissions c
           JOIN transactions t ON t.id = c.transaction_id
           JOIN orders o ON o.id = t.order_id
           WHERE c.merchant_id = ? AND o.status IN ('PAID', 'FULFILLED')`
        )
        .bind(merchantId)
        .first<{ total_net: number }>(),
    ]);
    const custodialA2uEnabled =
      custodialSetting?.value ? custodialSetting.value === 'true' : cfg.enableCustodialA2uPayouts;
    const accruedNetStroops = Number(feeTotals?.total_net || 0);

    try {
      const [payoutsRes, totals] = await Promise.all([
        db
          .prepare(
            `SELECT sp.*, o.order_reference, p.pi_payment_id as buyer_pi_payment_id, p.pi_txid as buyer_pi_txid
             FROM seller_payouts sp
             JOIN orders o ON o.id = sp.order_id
             JOIN payments p ON p.id = sp.payment_id
             WHERE sp.merchant_id = ?
             ORDER BY sp.created_at DESC
             LIMIT 100`
          )
          .bind(merchantId)
          .all<Record<string, unknown>>(),
        db
          .prepare(
            `SELECT COALESCE(SUM(CASE WHEN status = 'SETTLED' AND payout_txid IS NOT NULL THEN net_payout_stroops ELSE 0 END), 0) as settled_stroops
             FROM seller_payouts WHERE merchant_id = ?`
          )
          .bind(merchantId)
          .first<{ settled_stroops: number }>(),
      ]);

      const verifiedPayoutsStroops = Number(totals?.settled_stroops || 0);
      const unpaidSellerBalanceStroops = Math.max(0, accruedNetStroops - verifiedPayoutsStroops);
      return c.json({
        custodialA2uEnabled,
        migrationRequired: false,
        accruedNetPi: stroopsToPi(accruedNetStroops),
        verifiedPayoutsPi: stroopsToPi(verifiedPayoutsStroops),
        unpaidSellerBalancePi: stroopsToPi(unpaidSellerBalanceStroops),
        payouts: (payoutsRes.results || []).map((sp) => ({
          ...sp,
          grossPi: stroopsToPi(Number(sp.gross_stroops || 0)),
          commissionPi: stroopsToPi(Number(sp.commission_stroops || 0)),
          netPayoutPi: stroopsToPi(Number(sp.net_payout_stroops || 0)),
        })),
      });
    } catch (err) {
      if (isMissingSchemaError(err)) {
        return c.json({
          custodialA2uEnabled,
          migrationRequired: true,
          accruedNetPi: stroopsToPi(accruedNetStroops),
          verifiedPayoutsPi: '0',
          unpaidSellerBalancePi: stroopsToPi(accruedNetStroops),
          payouts: [],
        });
      }
      throw err;
    }
  });

  app.post('/payouts/:payoutId/request', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        mode: z.enum(['MANUAL_REVIEW', 'AUTO_A2U']).default('MANUAL_REVIEW'),
        notes: z.string().trim().max(400).optional(),
      })
      .safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const db = c.env.DB;
    const cfg = c.get('runtimeConfig');
    const custodialSetting = await db
      .prepare("SELECT value FROM system_settings WHERE key = 'custodial_a2u_payouts_enabled'")
      .first<{ value: string }>();
    const custodialA2uEnabled =
      custodialSetting?.value ? custodialSetting.value === 'true' : cfg.enableCustodialA2uPayouts;

    const payoutId = c.req.param('payoutId');

    if (parsed.data.mode === 'AUTO_A2U') {
      const { effectiveMode } = await resolveEffectivePiMode(cfg, db);
      if (effectiveMode === 'mainnet') {
        return c.json(
          {
            error: 'MAINNET_A2U_FORBIDDEN',
            message: 'Automated Pi App-to-User (A2U) payouts are strictly disabled on Mainnet.',
          },
          403
        );
      }
      if (!custodialA2uEnabled) {
        return c.json(
          {
            error: 'CUSTODIAL_A2U_PAYOUTS_DISABLED',
            message:
              'Automated Pi App-to-User (A2U) seller payouts are disabled by default until official Pi KYB, A2U eligibility, and owner approval are confirmed.',
          },
          403
        );
      }

      let autoPayout: Record<string, unknown> | null;
      try {
        autoPayout = await db
          .prepare(
            `SELECT sp.*, o.status as order_status, o.order_reference,
                    m.user_id as merchant_user_id, m.pi_app_wallet_public,
                    u.pi_uid as merchant_pi_uid, u.pi_username as merchant_pi_username
             FROM seller_payouts sp
             JOIN orders o ON o.id = sp.order_id
             JOIN merchants m ON m.id = sp.merchant_id
             JOIN users u ON u.id = m.user_id
             WHERE sp.id = ? AND sp.merchant_id = ?`
          )
          .bind(payoutId, merchantId)
          .first<Record<string, unknown>>();
      } catch (err) {
        if (isMissingSchemaError(err)) {
          return c.json(
            {
              error: 'DATABASE_MIGRATION_REQUIRED',
              message: 'Seller payout & Testnet A2U ledger migrations (0012, 0014) are required.',
            },
            503
          );
        }
        throw err;
      }

      if (!autoPayout) {
        return c.json({ error: 'PAYOUT_NOT_FOUND', message: 'Seller payout ledger record not found.' }, 404);
      }
      const orderStatus = String(autoPayout.order_status || '');
      if (['REFUNDED', 'REFUND_PENDING', 'DISPUTED', 'CANCELLED'].includes(orderStatus)) {
        return c.json(
          {
            error: 'PAYOUT_BLOCKED_BY_ORDER_STATE',
            message: `Cannot disburse seller payout while order status is "${orderStatus}".`,
          },
          409
        );
      }
      const currentStatus = String(autoPayout.status || '');
      if (currentStatus === 'SETTLED' || currentStatus === 'REVERSED_REFUND') {
        return c.json(
          {
            error: 'PAYOUT_ALREADY_FINALIZED',
            message: `Seller payout is already finalized with status "${currentStatus}".`,
          },
          409
        );
      }

      const netStroops = Number(autoPayout.net_payout_stroops || 0);
      try {
        const result = await executeWorkerTestnetA2uPayout(
          db,
          cfg,
          {
            recipientUserId: String(autoPayout.merchant_user_id),
            amountStroops: netStroops,
            memo: (
              parsed.data.notes ||
              `TRADE CONNECT PI Testnet settlement for order ${String(autoPayout.order_reference)}`
            ).slice(0, 120),
            purpose: 'TESTNET_SELLER_PAYOUT',
            metadata: {
              sellerPayoutId: payoutId,
              orderId: autoPayout.order_id,
              orderReference: autoPayout.order_reference,
            },
            idempotencyKey: `seller_a2u_${payoutId}`,
            sellerPayoutId: payoutId,
            initiatedByUserId: auth.userId,
          },
          a2uFetch
        );

        const settledWallet =
          result.payout.to_address ||
          String(autoPayout.pi_app_wallet_public || '').trim() ||
          result.payout.recipient_wallet_address ||
          '';

        const auditStmt = await buildAuditInsertStatement(db, {
          actorUserId: auth.userId,
          actorRole: auth.role,
          action: 'SELLER_PAYOUT_AUTO_A2U_SETTLED',
          entityType: 'seller_payout',
          entityId: payoutId,
          natureOfChange: `Settled Testnet seller payout of ${result.payout.amountPi} Pi via official Pi A2U SDK`,
          metadata: {
            a2uPayoutId: result.payout.id,
            piPaymentId: result.payout.pi_a2u_payment_id,
            txid: result.payout.txid,
          },
          ipAddress: getClientIp(c.req.raw.headers),
        });

        await db.batch([
          db
            .prepare(
              `UPDATE seller_payouts
               SET status = 'SETTLED',
                   payout_method = 'PI_A2U_OFFICIAL',
                   destination_wallet = ?,
                   pi_a2u_payment_id = ?,
                   payout_txid = ?,
                   last_error = NULL,
                   notes = ?,
                   verified_at = datetime('now'),
                   updated_at = datetime('now')
               WHERE id = ? AND merchant_id = ? AND status != 'SETTLED'`
            )
            .bind(
              settledWallet || null,
              result.payout.pi_a2u_payment_id,
              result.payout.txid,
              `Verified Pi Testnet A2U settlement (${result.payout.pi_a2u_payment_id})`,
              payoutId,
              merchantId
            ),
          auditStmt.statement,
        ]);

        return c.json({
          payoutId,
          status: 'SETTLED',
          payoutMethod: 'PI_A2U_OFFICIAL',
          destinationWallet: settledWallet || null,
          piA2uPaymentId: result.payout.pi_a2u_payment_id,
          payoutTxid: result.payout.txid,
          idempotent: result.idempotent,
        });
      } catch (err) {
        if (err instanceof WorkerA2uError) {
          if (err.code !== 'NODE_A2U_EXECUTOR_REQUIRED' && err.payoutId) {
            await db
              .prepare(
                `UPDATE seller_payouts
                 SET status = 'FAILED',
                     pi_a2u_payment_id = COALESCE(?, pi_a2u_payment_id),
                     payout_txid = NULL,
                     last_error = ?,
                     retry_count = retry_count + 1,
                     updated_at = datetime('now')
                 WHERE id = ? AND merchant_id = ? AND status != 'SETTLED'`
              )
              .bind(
                err.piPaymentId ?? null,
                sanitizeWorkerA2uError(err.message),
                payoutId,
                merchantId
              )
              .run();
          }
          return c.json(
            {
              error: err.code,
              message: err.message,
              piPaymentId: err.piPaymentId ?? null,
              txid: err.txid ?? null,
            },
            err.httpStatus as 400
          );
        }
        throw err;
      }
    }

    let payout: Record<string, unknown> | null;
    try {
      payout = await db
        .prepare(
          `SELECT sp.*, o.status as order_status, o.order_reference, m.pi_app_wallet_public
           FROM seller_payouts sp
           JOIN orders o ON o.id = sp.order_id
           JOIN merchants m ON m.id = sp.merchant_id
           WHERE sp.id = ? AND sp.merchant_id = ?`
        )
        .bind(payoutId, merchantId)
        .first<Record<string, unknown>>();
    } catch (err) {
      if (isMissingSchemaError(err)) {
        return c.json(
          {
            error: 'DATABASE_MIGRATION_REQUIRED',
            message: 'Seller payout ledger migration (0012) must be applied before requesting payout review.',
          },
          503
        );
      }
      throw err;
    }

    if (!payout) {
      return c.json({ error: 'PAYOUT_NOT_FOUND', message: 'Seller payout ledger record not found.' }, 404);
    }

    const wallet = String(payout.pi_app_wallet_public || '').trim();
    if (wallet.length < 8) {
      return c.json(
        {
          error: 'PAYOUT_WALLET_REQUIRED',
          message: 'Configure your public Pi settlement wallet address in Merchant Profile before requesting payout review.',
        },
        400
      );
    }

    const orderStatus = String(payout.order_status || '');
    if (['REFUNDED', 'REFUND_PENDING', 'DISPUTED', 'CANCELLED'].includes(orderStatus)) {
      return c.json(
        {
          error: 'PAYOUT_BLOCKED_BY_ORDER_STATE',
          message: `Cannot request seller payout while order status is "${orderStatus}".`,
        },
        409
      );
    }

    const currentStatus = String(payout.status || '');
    if (currentStatus === 'SETTLED' || currentStatus === 'REVERSED_REFUND') {
      return c.json(
        {
          error: 'PAYOUT_ALREADY_FINALIZED',
          message: `Seller payout is already finalized with status "${currentStatus}".`,
        },
        409
      );
    }

    if (currentStatus === 'MANUAL_REVIEW') {
      return c.json({
        payoutId,
        status: 'MANUAL_REVIEW',
        payoutMethod: 'MANUAL_REVIEW',
        destinationWallet: wallet,
        payoutTxid: null,
        idempotent: true,
        message: 'Payout is already queued for manual settlement review. No Pi transfer has been executed yet.',
      });
    }

    const reviewNote =
      parsed.data.notes ||
      `Queued for manual seller settlement review to public wallet ${wallet}. No on-chain payout TXID exists until transfer is verified.`;

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'SELLER_PAYOUT_MANUAL_REVIEW_REQUESTED',
      entityType: 'seller_payout',
      entityId: payoutId,
      natureOfChange: `Requested manual payout review of ${stroopsToPi(Number(payout.net_payout_stroops || 0))} Pi for order ${String(payout.order_reference)}`,
      metadata: {
        orderId: payout.order_id,
        paymentId: payout.payment_id,
        destinationWallet: wallet,
        previousStatus: currentStatus,
      },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `UPDATE seller_payouts
           SET status = 'MANUAL_REVIEW',
               payout_method = 'MANUAL_REVIEW',
               destination_wallet = ?,
               retry_count = CASE WHEN status = 'FAILED' THEN retry_count + 1 ELSE retry_count END,
               notes = ?,
               updated_at = datetime('now')
           WHERE id = ? AND merchant_id = ? AND status IN ('UNPAID_LEDGER_ACCRUED', 'FAILED')`
        )
        .bind(wallet, reviewNote, payoutId, merchantId),
      auditStmt.statement,
    ]);

    return c.json({
      payoutId,
      status: 'MANUAL_REVIEW',
      payoutMethod: 'MANUAL_REVIEW',
      destinationWallet: wallet,
      payoutTxid: null,
      idempotent: false,
      message: 'Seller payout queued for manual settlement review. On-chain TXID will remain empty until a verified payout completes.',
    });
  });

  // =========================================================================
  // MODULAR STOREFRONT CONNECTORS, INVENTORY SYNC JOBS, ORDER LIFECYCLE & RETURNS
  // =========================================================================

  app.get('/stores/:id/connector', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);
    const storeId = c.req.param('id');
    const db = c.env.DB;

    const store = await db
      .prepare('SELECT * FROM merchant_stores WHERE id = ? AND merchant_id = ?')
      .bind(storeId, merchantId)
      .first<Record<string, unknown>>();
    if (!store) return c.json({ error: 'STORE_NOT_FOUND' }, 404);

    try {
      const [connectorRow, jobsRes] = await Promise.all([
        db
          .prepare('SELECT * FROM merchant_store_connectors WHERE store_id = ? AND merchant_id = ?')
          .bind(storeId, merchantId)
          .first<Record<string, unknown>>(),
        db
          .prepare(
            `SELECT id, job_type, trigger_source, status, items_total, items_created, items_updated,
                    items_skipped, items_failed, retry_count, max_retries, error_summary, started_at, completed_at
             FROM synchronization_jobs
             WHERE merchant_id = ? AND store_id = ?
             ORDER BY created_at DESC
             LIMIT 15`
          )
          .bind(merchantId, storeId)
          .all<Record<string, unknown>>(),
      ]);

      let credFlags = { hasApiKey: false, hasApiSecret: false, hasAccessToken: false };
      if (connectorRow?.credentials_enc) {
        const plain = await decryptSecretAsync(
          String(connectorRow.credentials_enc),
          c.env as unknown as Record<string, unknown>
        );
        if (plain) {
          try {
            const parsedCreds = JSON.parse(plain) as Record<string, unknown>;
            credFlags = {
              hasApiKey: Boolean(parsedCreds.apiKey),
              hasApiSecret: Boolean(parsedCreds.apiSecret),
              hasAccessToken: Boolean(parsedCreds.accessToken),
            };
          } catch {
            // ignore
          }
        }
      }

      return c.json({
        connector: connectorRow
          ? {
              id: connectorRow.id,
              storeId: connectorRow.store_id,
              connectorType: connectorRow.connector_type,
              syncMode: connectorRow.sync_mode,
              syncStatus: connectorRow.sync_status,
              apiBaseUrl: connectorRow.api_base_url,
              settings: JSON.parse(String(connectorRow.settings_json || '{}')),
              lastSyncedAt: connectorRow.last_synced_at,
              lastSyncError: connectorRow.last_sync_error,
              hasWebhookSecret: Boolean(connectorRow.webhook_secret_enc),
              ...credFlags,
            }
          : null,
        jobs: jobsRes.results || [],
      });
    } catch (err) {
      if (isMissingSchemaError(err)) {
        return c.json({ connector: null, jobs: [], migrationRequired: true });
      }
      throw err;
    }
  });

  app.put('/stores/:id/connector', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);
    const storeId = c.req.param('id');
    const db = c.env.DB;
    const cfg = c.get('runtimeConfig');

    const store = await db
      .prepare('SELECT id, platform FROM merchant_stores WHERE id = ? AND merchant_id = ?')
      .bind(storeId, merchantId)
      .first<Record<string, unknown>>();
    if (!store) return c.json({ error: 'STORE_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        connectorType: z.nativeEnum(ConnectorType),
        syncMode: z.enum(['MANUAL', 'WEBHOOK', 'SCHEDULED']).default('MANUAL'),
        apiBaseUrl: z.string().trim().max(300).optional().or(z.literal('')),
        apiKey: z.string().trim().max(300).optional(),
        apiSecret: z.string().trim().max(300).optional(),
        accessToken: z.string().trim().max(500).optional(),
        rotateWebhookSecret: z.boolean().default(false),
        settings: z.record(z.string(), z.unknown()).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const d = parsed.data;
    if (d.apiBaseUrl && d.apiBaseUrl.trim()) {
      const targetCheck = isAllowedConnectorTargetUrl(d.apiBaseUrl, !cfg.isProduction);
      if (!targetCheck.valid) {
        return c.json({ error: 'INVALID_CONNECTOR_URL', message: targetCheck.reason }, 400);
      }
    }

    const existing = await db
      .prepare('SELECT * FROM merchant_store_connectors WHERE store_id = ? AND merchant_id = ?')
      .bind(storeId, merchantId)
      .first<Record<string, unknown>>();

    let prevCreds: Record<string, unknown> = {};
    if (existing?.credentials_enc) {
      const plain = await decryptSecretAsync(
        String(existing.credentials_enc),
        c.env as unknown as Record<string, unknown>
      );
      if (plain) {
        try {
          prevCreds = JSON.parse(plain) as Record<string, unknown>;
        } catch {
          prevCreds = {};
        }
      }
    }

    const mergedCreds = {
      apiKey: d.apiKey !== undefined ? d.apiKey : prevCreds.apiKey,
      apiSecret: d.apiSecret !== undefined ? d.apiSecret : prevCreds.apiSecret,
      accessToken: d.accessToken !== undefined ? d.accessToken : prevCreds.accessToken,
    };
    const credentialsEnc = await encryptSecretAsync(
      JSON.stringify(mergedCreds),
      c.env as unknown as Record<string, unknown>
    );

    let generatedWebhookSecret: string | null = null;
    let webhookSecretHash = existing?.webhook_secret_hash ? String(existing.webhook_secret_hash) : null;
    let webhookSecretEnc = existing?.webhook_secret_enc ? String(existing.webhook_secret_enc) : null;
    if (!webhookSecretEnc || d.rotateWebhookSecret) {
      generatedWebhookSecret = `cwh_${generateOpaqueToken(20)}`;
      [webhookSecretHash, webhookSecretEnc] = await Promise.all([
        sha256HexAsync(generatedWebhookSecret),
        encryptSecretAsync(generatedWebhookSecret, c.env as unknown as Record<string, unknown>),
      ]);
    }

    const connectorId = existing ? String(existing.id) : generateId('conn');
    const settingsJson = JSON.stringify(d.settings || (existing ? JSON.parse(String(existing.settings_json || '{}')) : {}));

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'STORE_CONNECTOR_CONFIGURED',
      entityType: 'merchant_store_connector',
      entityId: connectorId,
      natureOfChange: `Configured ${d.connectorType} connector (${d.syncMode}) for store ${storeId}`,
      metadata: { storeId, connectorType: d.connectorType, syncMode: d.syncMode },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO merchant_store_connectors (
             id, store_id, merchant_id, connector_type, sync_mode, sync_status,
             api_base_url, credentials_enc, webhook_secret_hash, webhook_secret_enc, settings_json
           )
           VALUES (?, ?, ?, ?, ?, 'CONFIGURED', ?, ?, ?, ?, ?)
           ON CONFLICT(store_id) DO UPDATE SET
             connector_type = excluded.connector_type,
             sync_mode = excluded.sync_mode,
             api_base_url = excluded.api_base_url,
             credentials_enc = excluded.credentials_enc,
             webhook_secret_hash = COALESCE(excluded.webhook_secret_hash, merchant_store_connectors.webhook_secret_hash),
             webhook_secret_enc = COALESCE(excluded.webhook_secret_enc, merchant_store_connectors.webhook_secret_enc),
             settings_json = excluded.settings_json,
             updated_at = datetime('now')`
        )
        .bind(
          connectorId,
          storeId,
          merchantId,
          d.connectorType,
          d.syncMode,
          d.apiBaseUrl ? d.apiBaseUrl.trim() : null,
          credentialsEnc,
          webhookSecretHash,
          webhookSecretEnc,
          settingsJson
        ),
      auditStmt.statement,
    ]);

    return c.json({
      configured: true,
      connectorId,
      storeId,
      connectorType: d.connectorType,
      syncMode: d.syncMode,
      webhookEndpointPath: `/api/v1/merchants/stores/${storeId}/connector-webhook`,
      webhookSecret: generatedWebhookSecret,
    });
  });

  app.post('/stores/:id/authenticate', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);
    const storeId = c.req.param('id');
    const db = c.env.DB;
    const cfg = c.get('runtimeConfig');

    const connRow = await db
      .prepare('SELECT * FROM merchant_store_connectors WHERE store_id = ? AND merchant_id = ?')
      .bind(storeId, merchantId)
      .first<Record<string, unknown>>();
    if (!connRow) {
      return c.json({ error: 'CONNECTOR_NOT_CONFIGURED', message: 'Save connector settings before testing authentication.' }, 404);
    }

    if (connRow.api_base_url) {
      const targetCheck = isAllowedConnectorTargetUrl(String(connRow.api_base_url), !cfg.isProduction);
      if (!targetCheck.valid) {
        return c.json({ error: 'INVALID_CONNECTOR_URL', message: targetCheck.reason }, 400);
      }
    }

    let creds: Record<string, string | undefined> = {};
    if (connRow.credentials_enc) {
      const plain = await decryptSecretAsync(String(connRow.credentials_enc), c.env as unknown as Record<string, unknown>);
      if (plain) creds = JSON.parse(plain) as Record<string, string | undefined>;
    }

    const connector = createMerchantConnector(String(connRow.connector_type));
    let authResult;
    try {
      authResult = await connector.authenticate({
        connectorType: String(connRow.connector_type) as ConnectorType,
        apiBaseUrl: connRow.api_base_url ? String(connRow.api_base_url) : null,
        apiKey: creds.apiKey,
        apiSecret: creds.apiSecret,
        accessToken: creds.accessToken,
      });
    } catch (err) {
      authResult = {
        authenticated: false,
        connectorType: String(connRow.connector_type) as ConnectorType,
        message: err instanceof Error ? err.message : 'Connector authentication probe failed',
      };
    }

    await db
      .prepare(
        `UPDATE merchant_store_connectors
         SET sync_status = ?, last_sync_error = ?, updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(authResult.authenticated ? 'AUTHENTICATED' : 'ERROR', authResult.authenticated ? null : authResult.message, String(connRow.id))
      .run();

    return c.json(authResult, authResult.authenticated ? 200 : 400);
  });

  app.post('/stores/:id/import-csv', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);
    const storeId = c.req.param('id');
    const db = c.env.DB;

    const store = await db
      .prepare('SELECT id, store_name FROM merchant_stores WHERE id = ? AND merchant_id = ?')
      .bind(storeId, merchantId)
      .first<Record<string, unknown>>();
    if (!store) return c.json({ error: 'STORE_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        csvContent: z.string().min(10).max(500_000).optional(),
        items: z.array(z.record(z.string(), z.unknown())).max(500).optional(),
        conflictMode: z.enum(['UPDATE', 'SKIP']).default('UPDATE'),
        dryRun: z.boolean().default(false),
      })
      .safeParse(body);
    if (!parsed.success || (!parsed.data.csvContent && (!parsed.data.items || parsed.data.items.length === 0))) {
      return c.json({ error: 'VALIDATION_ERROR', message: 'Provide csvContent or a non-empty items array.' }, 400);
    }

    let fetchResult;
    try {
      if (parsed.data.csvContent) {
        fetchResult = parseCsvCatalogItems(parsed.data.csvContent, ConnectorSourceType.CSV);
      } else {
        const connector = createMerchantConnector(ConnectorType.CUSTOM_API);
        fetchResult = await connector.importProducts(
          { connectorType: ConnectorType.CUSTOM_API },
          { items: parsed.data.items }
        );
      }
    } catch (err) {
      return c.json({ error: 'CATALOG_PARSE_FAILED', message: err instanceof Error ? err.message : 'Unable to parse catalog feed' }, 400);
    }

    if (parsed.data.dryRun) {
      return c.json({
        dryRun: true,
        totalValid: fetchResult.items.length,
        preview: fetchResult.items.slice(0, 50),
        warnings: fetchResult.warnings,
      });
    }

    const jobId = generateId('sync');
    const snapshot = JSON.stringify({
      conflictMode: parsed.data.conflictMode,
      items: fetchResult.items,
    }).slice(0, 64_000);

    await db
      .prepare(
        `INSERT INTO synchronization_jobs (
           id, merchant_id, store_id, job_type, trigger_source, status, items_total, payload_snapshot_json
         )
         VALUES (?, ?, ?, 'CSV_IMPORT', 'MERCHANT_MANUAL', 'RUNNING', ?, ?)`
      )
      .bind(jobId, merchantId, storeId, fetchResult.items.length, snapshot)
      .run();

    const summary = await upsertSyncedCatalogItems({
      db,
      merchantId,
      storeId,
      items: fetchResult.items,
      conflictMode: parsed.data.conflictMode,
      syncType: 'CSV_IMPORT',
    });

    const allErrors = [...fetchResult.warnings, ...summary.errors];
    const finalStatus =
      summary.itemsFailed > 0
        ? summary.itemsCreated + summary.itemsUpdated > 0
          ? 'PARTIAL'
          : 'FAILED'
        : fetchResult.warnings.length > 0 && fetchResult.items.length === 0
          ? 'FAILED'
          : 'SUCCEEDED';

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'CATALOG_CSV_IMPORTED',
      entityType: 'synchronization_job',
      entityId: jobId,
      natureOfChange: `Imported ${summary.itemsCreated} created / ${summary.itemsUpdated} updated products to store "${String(store.store_name)}"`,
      metadata: { storeId, jobId, ...summary },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `UPDATE synchronization_jobs
           SET status = ?, items_created = ?, items_updated = ?, items_skipped = ?, items_failed = ?,
               error_summary = ?, error_details_json = ?, completed_at = datetime('now')
           WHERE id = ?`
        )
        .bind(
          finalStatus,
          summary.itemsCreated,
          summary.itemsUpdated,
          summary.itemsSkipped,
          summary.itemsFailed,
          allErrors[0] || null,
          JSON.stringify(allErrors.slice(0, 50)),
          jobId
        ),
      auditStmt.statement,
    ]);

    return c.json({
      jobId,
      status: finalStatus,
      total: fetchResult.items.length,
      warnings: fetchResult.warnings,
      ...summary,
    });
  });

  app.post('/stores/:id/sync', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);
    const storeId = c.req.param('id');
    const db = c.env.DB;
    const cfg = c.get('runtimeConfig');

    const store = await db
      .prepare('SELECT id, store_name, platform FROM merchant_stores WHERE id = ? AND merchant_id = ?')
      .bind(storeId, merchantId)
      .first<Record<string, unknown>>();
    if (!store) return c.json({ error: 'STORE_NOT_FOUND' }, 404);

    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        syncType: z.enum(['FULL_IMPORT', 'INVENTORY_SYNC', 'PRICE_SYNC']).default('FULL_IMPORT'),
        conflictMode: z.enum(['UPDATE', 'SKIP']).default('UPDATE'),
        items: z.array(z.record(z.string(), z.unknown())).max(500).optional(),
        csvContent: z.string().max(500_000).optional(),
      })
      .safeParse(body ?? {});
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const connRow = await db
      .prepare('SELECT * FROM merchant_store_connectors WHERE store_id = ? AND merchant_id = ?')
      .bind(storeId, merchantId)
      .first<Record<string, unknown>>();

    const connectorType = connRow
      ? (String(connRow.connector_type) as ConnectorType)
      : store.platform === 'WOOCOMMERCE'
        ? ConnectorType.WOOCOMMERCE
        : store.platform === 'SHOPIFY'
          ? ConnectorType.SHOPIFY
          : ConnectorType.CUSTOM_API;

    if (connRow?.api_base_url) {
      const targetCheck = isAllowedConnectorTargetUrl(String(connRow.api_base_url), !cfg.isProduction);
      if (!targetCheck.valid) {
        return c.json({ error: 'INVALID_CONNECTOR_URL', message: targetCheck.reason }, 400);
      }
    }

    let creds: Record<string, string | undefined> = {};
    if (connRow?.credentials_enc) {
      const plain = await decryptSecretAsync(String(connRow.credentials_enc), c.env as unknown as Record<string, unknown>);
      if (plain) creds = JSON.parse(plain) as Record<string, string | undefined>;
    }

    const jobId = generateId('sync');
    await db
      .prepare(
        `INSERT INTO synchronization_jobs (id, merchant_id, store_id, job_type, trigger_source, status)
         VALUES (?, ?, ?, ?, 'MERCHANT_MANUAL', 'RUNNING')`
      )
      .bind(jobId, merchantId, storeId, parsed.data.syncType)
      .run();

    const connector = createMerchantConnector(connectorType);
    const connConfig = {
      connectorType,
      apiBaseUrl: connRow?.api_base_url ? String(connRow.api_base_url) : null,
      apiKey: creds.apiKey,
      apiSecret: creds.apiSecret,
      accessToken: creds.accessToken,
    };
    const payload = { items: parsed.data.items, csvContent: parsed.data.csvContent };

    try {
      const fetchResult =
        parsed.data.syncType === 'INVENTORY_SYNC'
          ? await connector.synchronizeInventory(connConfig, payload)
          : parsed.data.syncType === 'PRICE_SYNC'
            ? await connector.synchronizePrices(connConfig, payload)
            : await connector.importProducts(connConfig, payload);

      const snapshot = JSON.stringify({
        syncType: parsed.data.syncType,
        conflictMode: parsed.data.conflictMode,
        items: fetchResult.items,
      }).slice(0, 64_000);

      const summary = await upsertSyncedCatalogItems({
        db,
        merchantId,
        storeId,
        items: fetchResult.items,
        conflictMode: parsed.data.conflictMode,
        syncType: parsed.data.syncType,
      });

      const finalStatus =
        summary.itemsFailed > 0 ? (summary.itemsCreated + summary.itemsUpdated > 0 ? 'PARTIAL' : 'FAILED') : 'SUCCEEDED';
      const allErrors = [...fetchResult.warnings, ...summary.errors];

      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'STORE_CATALOG_SYNCED',
        entityType: 'synchronization_job',
        entityId: jobId,
        natureOfChange: `Completed ${parsed.data.syncType} via ${connectorType} (${summary.itemsCreated} created, ${summary.itemsUpdated} updated)`,
        metadata: { storeId, connectorType, ...summary },
        ipAddress: getClientIp(c.req.raw.headers),
      });

      const batchStmts: D1PreparedStatement[] = [
        db
          .prepare(
            `UPDATE synchronization_jobs
             SET status = ?, items_total = ?, items_created = ?, items_updated = ?, items_skipped = ?,
                 items_failed = ?, error_summary = ?, error_details_json = ?, payload_snapshot_json = ?,
                 completed_at = datetime('now')
             WHERE id = ?`
          )
          .bind(
            finalStatus,
            fetchResult.items.length,
            summary.itemsCreated,
            summary.itemsUpdated,
            summary.itemsSkipped,
            summary.itemsFailed,
            allErrors[0] || null,
            JSON.stringify(allErrors.slice(0, 50)),
            snapshot,
            jobId
          ),
        auditStmt.statement,
      ];
      if (connRow) {
        batchStmts.push(
          db
            .prepare(
              `UPDATE merchant_store_connectors
               SET sync_status = ?, last_synced_at = datetime('now'), last_sync_error = ?, updated_at = datetime('now')
               WHERE id = ?`
            )
            .bind(finalStatus === 'FAILED' ? 'ERROR' : 'HEALTHY', allErrors[0] || null, String(connRow.id))
        );
      }
      await db.batch(batchStmts);

      return c.json({
        jobId,
        status: finalStatus,
        connectorType,
        total: fetchResult.items.length,
        warnings: fetchResult.warnings,
        ...summary,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Storefront connector synchronization error';
      await db
        .prepare(
          `UPDATE synchronization_jobs
           SET status = 'FAILED', error_summary = ?, error_details_json = ?, completed_at = datetime('now')
           WHERE id = ?`
        )
        .bind(msg.slice(0, 400), JSON.stringify([msg]), jobId)
        .run();
      if (connRow) {
        await db
          .prepare(
            `UPDATE merchant_store_connectors
             SET sync_status = 'ERROR', last_sync_error = ?, updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(msg.slice(0, 400), String(connRow.id))
          .run();
      }
      return c.json({ error: 'STORE_SYNC_FAILED', jobId, message: msg }, 400);
    }
  });

  app.get('/sync-jobs', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    try {
      const res = await c.env.DB
        .prepare(
          `SELECT sj.*, ms.store_name, ms.platform
           FROM synchronization_jobs sj
           LEFT JOIN merchant_stores ms ON ms.id = sj.store_id
           WHERE sj.merchant_id = ?
           ORDER BY sj.created_at DESC
           LIMIT 50`
        )
        .bind(merchantId)
        .all<Record<string, unknown>>();
      return c.json({ jobs: res.results || [] });
    } catch (err) {
      if (isMissingSchemaError(err)) return c.json({ jobs: [] });
      throw err;
    }
  });

  app.post('/sync-jobs/:jobId/retry', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);
    const jobId = c.req.param('jobId');
    const db = c.env.DB;
    const cfg = c.get('runtimeConfig');

    const job = await db
      .prepare('SELECT * FROM synchronization_jobs WHERE id = ? AND merchant_id = ?')
      .bind(jobId, merchantId)
      .first<Record<string, unknown>>();
    if (!job) return c.json({ error: 'SYNC_JOB_NOT_FOUND' }, 404);

    const retryCount = Number(job.retry_count || 0);
    const maxRetries = Number(job.max_retries || 3);
    if (retryCount >= maxRetries) {
      return c.json(
        { error: 'RETRY_LIMIT_REACHED', message: `Bounded retry limit (${maxRetries}) reached for this sync job.` },
        409
      );
    }

    const nextRetryCount = retryCount + 1;
    let items: CanonicalCatalogItem[] = [];
    let conflictMode: 'UPDATE' | 'SKIP' = 'UPDATE';
    if (job.payload_snapshot_json) {
      try {
        const snap = JSON.parse(String(job.payload_snapshot_json)) as {
          items?: CanonicalCatalogItem[];
          conflictMode?: 'UPDATE' | 'SKIP';
        };
        if (Array.isArray(snap.items)) items = snap.items;
        if (snap.conflictMode === 'SKIP') conflictMode = 'SKIP';
      } catch {
        items = [];
      }
    }

    if (items.length === 0 && job.store_id) {
      const connRow = await db
        .prepare('SELECT * FROM merchant_store_connectors WHERE store_id = ? AND merchant_id = ?')
        .bind(String(job.store_id), merchantId)
        .first<Record<string, unknown>>();
      if (!connRow || !connRow.api_base_url) {
        return c.json({ error: 'NO_RETRY_SOURCE', message: 'No saved feed snapshot or remote connector URL available to retry.' }, 400);
      }
      const targetCheck = isAllowedConnectorTargetUrl(String(connRow.api_base_url), !cfg.isProduction);
      if (!targetCheck.valid) {
        return c.json({ error: 'INVALID_CONNECTOR_URL', message: targetCheck.reason }, 400);
      }
      let creds: Record<string, string | undefined> = {};
      if (connRow.credentials_enc) {
        const plain = await decryptSecretAsync(String(connRow.credentials_enc), c.env as unknown as Record<string, unknown>);
        if (plain) creds = JSON.parse(plain) as Record<string, string | undefined>;
      }
      const connector = createMerchantConnector(String(connRow.connector_type));
      const fetched = await connector.importProducts({
        connectorType: String(connRow.connector_type) as ConnectorType,
        apiBaseUrl: String(connRow.api_base_url),
        apiKey: creds.apiKey,
        apiSecret: creds.apiSecret,
        accessToken: creds.accessToken,
      });
      items = fetched.items;
    }

    const syncType = String(job.job_type) as 'FULL_IMPORT' | 'INVENTORY_SYNC' | 'PRICE_SYNC' | 'CSV_IMPORT' | 'WEBHOOK_DELTA';
    const summary = await upsertSyncedCatalogItems({
      db,
      merchantId,
      storeId: job.store_id ? String(job.store_id) : null,
      items,
      conflictMode,
      syncType,
    });

    const finalStatus = summary.itemsFailed > 0 ? (summary.itemsCreated + summary.itemsUpdated > 0 ? 'PARTIAL' : 'FAILED') : 'SUCCEEDED';
    await db
      .prepare(
        `UPDATE synchronization_jobs
         SET status = ?, retry_count = ?, items_created = ?, items_updated = ?, items_skipped = ?,
             items_failed = ?, error_summary = ?, error_details_json = ?, completed_at = datetime('now')
         WHERE id = ?`
      )
      .bind(
        finalStatus,
        nextRetryCount,
        summary.itemsCreated,
        summary.itemsUpdated,
        summary.itemsSkipped,
        summary.itemsFailed,
        summary.errors[0] || null,
        JSON.stringify(summary.errors.slice(0, 50)),
        jobId
      )
      .run();

    return c.json({ retried: true, jobId, retryCount: nextRetryCount, status: finalStatus, ...summary });
  });

  app.patch('/orders/:orderId/lifecycle', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const orderId = c.req.param('orderId');
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        lifecycleStage: z.nativeEnum(OrderLifecycleStage),
        carrier: z.string().trim().max(80).optional(),
        trackingNumber: z.string().trim().max(120).optional(),
        trackingUrl: z.string().trim().max(300).optional(),
        shippingMethod: z.string().trim().max(80).optional(),
        estimatedDeliveryAt: z.string().trim().max(64).optional(),
        notes: z.string().trim().max(500).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    if (parsed.data.trackingUrl) {
      const check = isSafeHttpUrl(parsed.data.trackingUrl);
      if (!check.valid) return c.json({ error: 'INVALID_TRACKING_URL', message: check.reason }, 400);
    }

    const db = c.env.DB;
    const order = await db
      .prepare('SELECT * FROM orders WHERE id = ? AND merchant_id = ?')
      .bind(orderId, merchantId)
      .first<Record<string, unknown>>();
    if (!order) return c.json({ error: 'ORDER_NOT_FOUND' }, 404);

    const currentStage = normalizeLifecycleStage(
      order.lifecycle_stage ? String(order.lifecycle_stage) : null,
      String(order.status)
    );
    const nextStage = parsed.data.lifecycleStage;
    const transition = validateLifecycleTransition(currentStage, nextStage, UserRole.MERCHANT);
    if (!transition.valid) {
      return c.json({ error: 'INVALID_LIFECYCLE_TRANSITION', message: transition.reason }, 409);
    }

    // Never let a seller self-certify delivery without attaching buyer-reviewable evidence.
    // Pi payment completion is not proof that goods or services were delivered.
    if (nextStage === OrderLifecycleStage.SHIPPED || nextStage === OrderLifecycleStage.IN_TRANSIT) {
      const itemKinds = await db.prepare(
        'SELECT DISTINCT item_type FROM order_items WHERE order_id = ?'
      ).bind(orderId).all<{ item_type: string }>();
      const containsPhysicalProduct = (itemKinds.results || []).some((row) => String(row.item_type).toUpperCase() === 'PRODUCT');
      if (containsPhysicalProduct) {
        const existingShipment = await db.prepare(
          'SELECT carrier, tracking_number FROM order_shipments WHERE order_id = ?'
        ).bind(orderId).first<{ carrier: string | null; tracking_number: string | null }>().catch((err) => {
          const message = err instanceof Error ? err.message : String(err ?? '');
          if (/no such table|no such column/i.test(message)) return null;
          throw err;
        });
        const tracking = parsed.data.trackingNumber || existingShipment?.tracking_number || '';
        const carrier = parsed.data.carrier || existingShipment?.carrier || '';
        if (!tracking || !carrier) {
          return c.json({
            error: 'SHIPMENT_TRACKING_REQUIRED',
            message: 'Physical product orders require a carrier and tracking number before they can be marked shipped.',
          }, 409);
        }
      }
    }

    if (nextStage === OrderLifecycleStage.DELIVERED) {
      const itemKinds = await db.prepare(
        'SELECT DISTINCT item_type FROM order_items WHERE order_id = ?'
      ).bind(orderId).all<{ item_type: string }>();
      const kinds = new Set((itemKinds.results || []).map((row) => String(row.item_type).toUpperCase()));
      const requiredEvidenceTypes = [
        ...(kinds.has('PRODUCT') ? ['DELIVERY_PROOF', 'DIGITAL_DELIVERY'] : []),
        ...(kinds.has('SERVICE') ? ['SERVICE_DELIVERABLE'] : []),
      ];
      const evidence = requiredEvidenceTypes.length
        ? await db.prepare(
            `SELECT evidence_type FROM order_fulfillment_evidence
             WHERE order_id = ? AND evidence_type IN (${requiredEvidenceTypes.map(() => '?').join(', ')})
             LIMIT 1`
          ).bind(orderId, ...requiredEvidenceTypes).first<{ evidence_type: string }>().catch((err) => {
            const message = err instanceof Error ? err.message : String(err ?? '');
            if (/no such table|no such column/i.test(message)) return null;
            throw err;
          })
        : null;
      if (!evidence) {
        return c.json({
          error: 'DELIVERY_EVIDENCE_REQUIRED',
          message: 'Attach a delivery proof for products or a service deliverable for services before marking this order delivered.',
        }, 409);
      }
    }

    const legacyStatus = mapLifecycleStageToLegacyOrderStatus(nextStage);
    const stageLabel = STAGE_LABELS[nextStage];
    const hasShipmentDetails = Boolean(
      parsed.data.carrier ||
        parsed.data.trackingNumber ||
        parsed.data.trackingUrl ||
        parsed.data.shippingMethod ||
        parsed.data.estimatedDeliveryAt
    );

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ORDER_LIFECYCLE_UPDATED',
      entityType: 'order',
      entityId: orderId,
      natureOfChange: `Updated order ${String(order.order_reference)} from ${currentStage} to ${nextStage}`,
      metadata: {
        previousStage: currentStage,
        nextStage,
        carrier: parsed.data.carrier || null,
        trackingNumber: parsed.data.trackingNumber || null,
      },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          `UPDATE orders
           SET status = ?,
               lifecycle_stage = ?,
               estimated_delivery_at = COALESCE(?, estimated_delivery_at),
               confirmed_at = CASE WHEN ? IN ('CONFIRMED', 'PROCESSING') THEN COALESCE(confirmed_at, datetime('now')) ELSE confirmed_at END,
               shipped_at = CASE WHEN ? IN ('SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY') THEN COALESCE(shipped_at, datetime('now')) ELSE shipped_at END,
               delivered_at = CASE WHEN ? = 'DELIVERED' THEN COALESCE(delivered_at, datetime('now')) ELSE delivered_at END,
               updated_at = datetime('now')
           WHERE id = ? AND merchant_id = ?`
        )
        .bind(
          legacyStatus,
          nextStage,
          parsed.data.estimatedDeliveryAt || null,
          nextStage,
          nextStage,
          nextStage,
          orderId,
          merchantId
        ),
      db
        .prepare(
          `INSERT INTO order_timeline_events (id, order_id, stage, actor_type, actor_user_id, title, description, metadata_json)
           VALUES (?, ?, ?, 'MERCHANT', ?, ?, ?, ?)`
        )
        .bind(
          generateId('ote'),
          orderId,
          nextStage,
          auth.userId,
          stageLabel,
          parsed.data.notes ||
            (parsed.data.trackingNumber
              ? `${parsed.data.carrier ? `${parsed.data.carrier} · ` : ''}Tracking: ${parsed.data.trackingNumber}`
              : `Order moved to ${stageLabel}`),
          JSON.stringify({
            carrier: parsed.data.carrier || null,
            trackingNumber: parsed.data.trackingNumber || null,
            trackingUrl: parsed.data.trackingUrl || null,
            estimatedDeliveryAt: parsed.data.estimatedDeliveryAt || null,
          })
        ),
      auditStmt.statement,
    ];

    if (hasShipmentDetails) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO order_shipments (
               id, order_id, merchant_id, carrier, tracking_number, tracking_url,
               shipping_method, estimated_delivery_at, shipped_at, delivered_at, notes
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(order_id) DO UPDATE SET
               carrier = COALESCE(excluded.carrier, order_shipments.carrier),
               tracking_number = COALESCE(excluded.tracking_number, order_shipments.tracking_number),
               tracking_url = COALESCE(excluded.tracking_url, order_shipments.tracking_url),
               shipping_method = COALESCE(excluded.shipping_method, order_shipments.shipping_method),
               estimated_delivery_at = COALESCE(excluded.estimated_delivery_at, order_shipments.estimated_delivery_at),
               shipped_at = COALESCE(excluded.shipped_at, order_shipments.shipped_at),
               delivered_at = COALESCE(excluded.delivered_at, order_shipments.delivered_at),
               notes = COALESCE(excluded.notes, order_shipments.notes),
               updated_at = datetime('now')`
          )
          .bind(
            generateId('shp'),
            orderId,
            merchantId,
            parsed.data.carrier || null,
            parsed.data.trackingNumber || null,
            parsed.data.trackingUrl || null,
            parsed.data.shippingMethod || null,
            parsed.data.estimatedDeliveryAt || null,
            ['SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'].includes(nextStage) ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null,
            nextStage === OrderLifecycleStage.DELIVERED ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null,
            parsed.data.notes || null
          )
      );
    }

    if (order.buyer_user_id) {
      stmts.push(
        db
          .prepare("INSERT INTO notifications (id, user_id, category, title, body) VALUES (?, ?, 'ORDER_LIFECYCLE', ?, ?)")
          .bind(
            generateId('ntf'),
            String(order.buyer_user_id),
            `Order ${String(order.order_reference)} — ${stageLabel}`,
            [
              `Status updated to ${stageLabel}.`,
              parsed.data.carrier ? `Carrier: ${parsed.data.carrier}.` : '',
              parsed.data.trackingNumber ? `Tracking #: ${parsed.data.trackingNumber}.` : '',
              parsed.data.notes || '',
            ]
              .filter(Boolean)
              .join(' ')
          )
      );
    }

    await db.batch(stmts);

    const cfg = c.get('runtimeConfig');
    dispatchMerchantWebhook(c.env, cfg, merchantId, 'order.lifecycle_updated', {
      orderId,
      orderReference: order.order_reference,
      lifecycleStage: nextStage,
      legacyStatus,
      carrier: parsed.data.carrier || null,
      trackingNumber: parsed.data.trackingNumber || null,
    }).catch(() => {});

    return c.json({
      updated: true,
      orderId,
      orderReference: order.order_reference,
      lifecycleStage: nextStage,
      lifecycleLabel: stageLabel,
      status: legacyStatus,
    });
  });

  app.get('/returns', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    try {
      const res = await c.env.DB
        .prepare(
          `SELECT rr.*, o.order_reference, o.total_stroops, o.lifecycle_stage, o.buyer_email,
                  p.pi_payment_id, p.status as payment_status, ref.status as refund_status
           FROM return_requests rr
           JOIN orders o ON o.id = rr.order_id
           LEFT JOIN payments p ON p.id = rr.payment_id
           LEFT JOIN refunds ref ON ref.id = rr.refund_id
           WHERE rr.merchant_id = ?
           ORDER BY rr.created_at DESC
           LIMIT 50`
        )
        .bind(merchantId)
        .all<Record<string, unknown>>();

      return c.json({
        returns: (res.results || []).map((r) => ({
          ...r,
          orderTotalPi: stroopsToPi(Number(r.total_stroops || 0)),
        })),
      });
    } catch (err) {
      if (isMissingSchemaError(err)) return c.json({ returns: [] });
      throw err;
    }
  });

  app.post('/returns/:returnId/decision', async (c) => {
    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const returnId = c.req.param('returnId');
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        decision: z.enum(['APPROVE', 'REJECT', 'MARK_RETURNED', 'LINK_REFUND']),
        notes: z.string().trim().max(500).optional(),
        returnCarrier: z.string().trim().max(80).optional(),
        returnTrackingNumber: z.string().trim().max(120).optional(),
        createRefundRequest: z.boolean().default(false),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const db = c.env.DB;
    const cfg = c.get('runtimeConfig');
    const rr = await db
      .prepare(
        `SELECT rr.*, o.order_reference, o.status as order_status, o.lifecycle_stage,
                p.id as pay_id, p.status as payment_status, p.amount_stroops as payment_amount_stroops
         FROM return_requests rr
         JOIN orders o ON o.id = rr.order_id
         LEFT JOIN payments p ON p.order_id = rr.order_id
         WHERE rr.id = ? AND rr.merchant_id = ?
         ORDER BY p.created_at DESC
         LIMIT 1`
      )
      .bind(returnId, merchantId)
      .first<Record<string, unknown>>();
    if (!rr) return c.json({ error: 'RETURN_REQUEST_NOT_FOUND' }, 404);

    const currentStatus = String(rr.status);
    const d = parsed.data;
    if (d.decision === 'REJECT' && (!d.notes || d.notes.length < 5)) {
      return c.json({ error: 'VALIDATION_ERROR', message: 'Provide a clear rejection explanation (min 5 characters).' }, 400);
    }

    let nextReturnStatus = currentStatus;
    let nextLifecycleStage = String(rr.lifecycle_stage || 'RETURN_REQUESTED');
    if (d.decision === 'APPROVE') {
      if (currentStatus !== 'REQUESTED') {
        return c.json({ error: 'INVALID_RETURN_STATE', message: `Cannot approve return from status ${currentStatus}.` }, 409);
      }
      nextReturnStatus = 'APPROVED';
      nextLifecycleStage = OrderLifecycleStage.RETURN_APPROVED;
    } else if (d.decision === 'REJECT') {
      if (currentStatus !== 'REQUESTED') {
        return c.json({ error: 'INVALID_RETURN_STATE', message: `Cannot reject return from status ${currentStatus}.` }, 409);
      }
      nextReturnStatus = 'REJECTED';
      nextLifecycleStage = OrderLifecycleStage.RETURN_REJECTED;
    } else if (d.decision === 'MARK_RETURNED') {
      if (!['REQUESTED', 'APPROVED'].includes(currentStatus)) {
        return c.json({ error: 'INVALID_RETURN_STATE', message: `Cannot mark returned from status ${currentStatus}.` }, 409);
      }
      nextReturnStatus = 'RETURNED';
      nextLifecycleStage = OrderLifecycleStage.RETURNED;
    } else if (d.decision === 'LINK_REFUND') {
      if (!['APPROVED', 'RETURNED', 'REQUESTED'].includes(currentStatus)) {
        return c.json({ error: 'INVALID_RETURN_STATE', message: `Cannot link Pi refund from status ${currentStatus}.` }, 409);
      }
    }

    let linkedRefundId: string | null = rr.refund_id ? String(rr.refund_id) : null;
    const shouldLinkRefund = d.decision === 'LINK_REFUND' || (d.createRefundRequest && ['APPROVE', 'MARK_RETURNED'].includes(d.decision));
    const batchStmts: D1PreparedStatement[] = [];

    if (shouldLinkRefund) {
      if (!rr.pay_id || String(rr.payment_status) !== 'COMPLETED') {
        const existingRef = await db
          .prepare('SELECT id FROM refunds WHERE order_id = ? LIMIT 1')
          .bind(String(rr.order_id))
          .first<{ id: string }>();
        if (!existingRef) {
          return c.json(
            {
              error: 'REFUND_REQUIRES_COMPLETED_PAYMENT',
              message: 'A verified COMPLETED payment is required before linking a pending Pi refund settlement.',
            },
            409
          );
        }
        linkedRefundId = existingRef.id;
      } else {
        const existingRef = await db
          .prepare('SELECT id FROM refunds WHERE payment_id = ? LIMIT 1')
          .bind(String(rr.pay_id))
          .first<{ id: string }>();
        if (existingRef) {
          linkedRefundId = existingRef.id;
        } else {
          linkedRefundId = generateId('ref');
          const custodial = await db
            .prepare("SELECT value FROM system_settings WHERE key = 'custodial_a2u_payouts_enabled'")
            .first<{ value: string }>();
          const a2uEnabled = custodial?.value ? custodial.value === 'true' : cfg.enableCustodialA2uPayouts;
          const refNote = a2uEnabled
            ? `Linked from return request ${returnId}`
            : `Linked from return request ${returnId} — Merchant direct-refund settlement review required (no automated A2U tx executed)`;
          batchStmts.push(
            db
              .prepare(
                `INSERT INTO refunds (id, payment_id, order_id, merchant_id, requested_by_user_id, amount_stroops, reason, status, notes)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'REFUND_PENDING', ?)`
              )
              .bind(
                linkedRefundId,
                String(rr.pay_id),
                String(rr.order_id),
                merchantId,
                String(rr.buyer_user_id),
                Number(rr.payment_amount_stroops || 0),
                `Return ${returnId}: ${String(rr.reason_category)} — ${String(rr.description).slice(0, 200)}`,
                refNote
              ),
            db.prepare("UPDATE payments SET status = 'REFUND_PENDING', updated_at = datetime('now') WHERE id = ?").bind(String(rr.pay_id)),
            db.prepare("UPDATE orders SET status = 'REFUND_PENDING', updated_at = datetime('now') WHERE id = ?").bind(String(rr.order_id))
          );
        }
      }
      nextReturnStatus = 'REFUND_LINKED';
      nextLifecycleStage = OrderLifecycleStage.REFUND_PENDING;
    }

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'RETURN_REQUEST_DECIDED',
      entityType: 'return_request',
      entityId: returnId,
      natureOfChange: `Merchant decision ${d.decision} on return ${returnId} (status -> ${nextReturnStatus})`,
      metadata: { orderId: rr.order_id, decision: d.decision, nextReturnStatus, linkedRefundId },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    batchStmts.push(
      db
        .prepare(
          `UPDATE return_requests
           SET status = ?,
               merchant_notes = COALESCE(?, merchant_notes),
               return_carrier = COALESCE(?, return_carrier),
               return_tracking_number = COALESCE(?, return_tracking_number),
               refund_id = COALESCE(?, refund_id),
               reviewed_by_user_id = ?,
               reviewed_at = COALESCE(reviewed_at, datetime('now')),
               returned_at = CASE WHEN ? IN ('RETURNED', 'REFUND_LINKED') THEN COALESCE(returned_at, datetime('now')) ELSE returned_at END,
               updated_at = datetime('now')
           WHERE id = ? AND merchant_id = ?`
        )
        .bind(
          nextReturnStatus,
          d.notes || null,
          d.returnCarrier || null,
          d.returnTrackingNumber || null,
          linkedRefundId,
          auth.userId,
          nextReturnStatus,
          returnId,
          merchantId
        ),
      db
        .prepare("UPDATE orders SET lifecycle_stage = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(nextLifecycleStage, String(rr.order_id)),
      db
        .prepare(
          `INSERT INTO order_timeline_events (id, order_id, stage, actor_type, actor_user_id, title, description)
           VALUES (?, ?, ?, 'MERCHANT', ?, ?, ?)`
        )
        .bind(
          generateId('ote'),
          String(rr.order_id),
          nextLifecycleStage,
          auth.userId,
          `Return ${nextReturnStatus.replace('_', ' ')}`,
          d.notes || `Merchant updated return request (${d.decision})`
        ),
      db
        .prepare("INSERT INTO notifications (id, user_id, category, title, body) VALUES (?, ?, 'RETURN', ?, ?)")
        .bind(
          generateId('ntf'),
          String(rr.buyer_user_id),
          `Return Update (${String(rr.order_reference)})`,
          `Return request ${returnId} updated to ${nextReturnStatus}${linkedRefundId ? ' and linked to Pi Refund Settlement ledger (REFUND_PENDING).' : '.'}`
        ),
      auditStmt.statement
    );

    await db.batch(batchStmts);

    return c.json({
      returnId,
      status: nextReturnStatus,
      lifecycleStage: nextLifecycleStage,
      refundId: linkedRefundId,
    });
  });

  return app;
}
