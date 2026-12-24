import { Hono } from 'hono';
import { z } from 'zod';
import { calculateCommission } from '../../../../packages/payment-core/src/commission-engine.ts';
import { stroopsToPi } from '../../../../packages/payment-core/src/decimal-money.ts';
import { assertValidPaymentTransition } from '../../../../packages/payment-core/src/state-machine.ts';
import { evaluateTransactionRisk } from '../../../../packages/security/src/risk-engine.ts';
import {
  MerchantVerificationStatus,
  PaymentStatus,
  PlanTier,
} from '../../../../packages/shared/src/types.ts';
import type { WorkerRuntimeConfig } from '../config.ts';
import {
  generateId,
  hmacSha256HexAsync,
  inspectAndVerifyGuestCheckoutTokenAsync,
  isSafeEvidenceRefOrUrl,
  timingSafeStringEqualAsync,
  verifyGuestCheckoutTokenAsync,
} from '../crypto.ts';
import type { WorkerPiNetworkClient } from '../pi-client.ts';
import {
  buildAuditInsertStatement,
  checkHighValueWebAuthnRequirement,
  getClientIp,
  requireAuth,
} from '../security.ts';
import type { AppContext, AuthenticatedContext, WorkerEnv, WorkerVariables } from '../types.ts';
import { dispatchMerchantWebhook } from '../webhook-dispatcher.ts';

function runInBackground(
  c: { executionCtx?: { waitUntil: (promise: Promise<unknown>) => void } },
  promise: Promise<unknown>
) {
  try {
    c.executionCtx?.waitUntil(promise.catch(() => {}));
  } catch {
    void promise.catch(() => {});
  }
}

function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table|no such column|has no column named/i.test(msg);
}

export function createPaymentsRoutes(
  getPiClient: (c: { env: WorkerEnv; get: (k: 'runtimeConfig') => WorkerRuntimeConfig }) => WorkerPiNetworkClient
) {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();

  async function persistPaymentBlockchainMetadata(
    db: D1Database,
    paymentId: string,
    piDto: { from_address?: string | null; to_address?: string | null; direction?: string | null } | null | undefined
  ) {
    if (!piDto) return;
    const senderAddress = piDto.from_address ? String(piDto.from_address).trim() || null : null;
    const receiverAddress = piDto.to_address ? String(piDto.to_address).trim() || null : null;
    const piDirection = piDto.direction ? String(piDto.direction).trim() || 'user_to_app' : 'user_to_app';
    try {
      await db
        .prepare(
          `UPDATE payments
           SET sender_address = COALESCE(?, sender_address),
               receiver_address = COALESCE(?, receiver_address),
               pi_direction = COALESCE(?, pi_direction),
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(senderAddress, receiverAddress, piDirection, paymentId)
        .run();
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
  }

  async function ensureSellerPayoutLedgerRow(params: {
    db: D1Database;
    merchant: Record<string, unknown>;
    payment: Record<string, unknown>;
    order: Record<string, unknown>;
    commission: { grossStroops: number; feeStroops: number; netSellerStroops: number };
  }) {
    const { db, merchant, payment, order, commission } = params;
    const paymentId = String(payment.id);
    const networkEnv = payment.network_environment === 'MAINNET' ? 'MAINNET' : 'TESTNET';
    const destWallet = merchant.pi_app_wallet_public ? String(merchant.pi_app_wallet_public).trim() || null : null;
    try {
      await db
        .prepare(
          `INSERT OR IGNORE INTO seller_payouts (
             id, merchant_id, order_id, payment_id, network_environment,
             gross_stroops, commission_stroops, net_payout_stroops,
             destination_wallet, payout_method, status, idempotency_key, notes
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'A2U_DISABLED_PENDING_ELIGIBILITY', 'UNPAID_LEDGER_ACCRUED', ?, ?)`
        )
        .bind(
          generateId('payo'),
          String(merchant.id),
          String(order.id),
          paymentId,
          networkEnv,
          commission.grossStroops,
          commission.feeStroops,
          commission.netSellerStroops,
          destWallet,
          `payout_${paymentId}`,
          'Accrued net seller earnings recorded from verified buyer U2A payment. Automated Pi A2U payout is disabled pending Pi KYB, A2U eligibility, and owner approval.'
        )
        .run();
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
  }

  async function getComplianceSettings(db: D1Database, cfg: WorkerRuntimeConfig, piClient: WorkerPiNetworkClient) {
    const res = await db.prepare('SELECT key, value FROM system_settings').all<{ key: string; value: string }>();
    const map = new Map((res.results || []).map((r) => [r.key, r.value]));
    return {
      highValueEnabled: (map.get('high_value_payments_enabled') || String(cfg.enableHighValuePayments)) === 'true',
      highValueThresholdStroops: Number(map.get('high_value_threshold_stroops') || cfg.highValueThresholdStroops),
      singleTxMaxStroops: cfg.singleTxMaxStroops,
      manualReviewThresholdStroops: cfg.requireManualReviewAboveStroops,
      custodialA2uEnabled:
        (map.get('custodial_a2u_payouts_enabled') || String(cfg.enableCustodialA2uPayouts)) === 'true',
      networkMode:
        piClient.getMode() !== 'testnet_sandbox'
          ? piClient.getMode()
          : (map.get('pi_network_mode') || cfg.piNetworkMode),
    };
  }

  function hasApiKeyMerchantMismatch(auth: AuthenticatedContext | undefined, targetMerchantId: string): boolean {
    return Boolean(auth && auth.authType === 'API_KEY' && auth.merchantId && auth.merchantId !== targetMerchantId);
  }

  function matchesAuthBuyerEmail(orderBuyerEmail: unknown, authEmail: string | null | undefined): boolean {
    const orderEmail = String(orderBuyerEmail || '').trim().toLowerCase();
    const userEmail = String(authEmail || '').trim().toLowerCase();
    return Boolean(orderEmail && userEmail && orderEmail === userEmail);
  }

  function getActorLabel(auth: AuthenticatedContext | undefined): string {
    if (!auth) return 'Buyer';
    if (auth.email) return auth.email;
    if (auth.piUsername) return `@${auth.piUsername}`;
    return auth.userId;
  }

  function hasBuyerSessionOrderMismatch(auth: AuthenticatedContext | undefined, order: Record<string, unknown>): boolean {
    if (!auth || auth.authType !== 'SESSION' || auth.role !== 'BUYER') return false;
    if (order.buyer_user_id && String(order.buyer_user_id) !== auth.userId) return true;
    if (!order.buyer_user_id && order.buyer_email && !matchesAuthBuyerEmail(order.buyer_email, auth.email)) {
      return true;
    }
    return false;
  }

  function extractGuestCheckoutToken(c: AppContext): string {
    return (
      c.req.header('x-guest-checkout-token')?.trim() ||
      c.req.query('guestCheckoutToken')?.trim() ||
      ''
    );
  }

  async function precheckOrderOrPaymentCredentials(
    c: AppContext,
    options: { requireCsrfOnSession?: boolean } = {}
  ): Promise<
    | { ok: true; via: 'GUEST_TOKEN' | 'AUTH'; tokenOrderId?: string }
    | { ok: false; status: 401 | 403 | 503; error: string; message: string }
  > {
    const auth = c.get('auth');
    const sessionAuthError = c.get('sessionAuthError');
    const rawGuestToken = extractGuestCheckoutToken(c);

    if (rawGuestToken) {
      const inspected = await inspectAndVerifyGuestCheckoutTokenAsync(
        rawGuestToken,
        c.get('runtimeConfig').sessionSecret
      );
      if (inspected.valid && inspected.orderId) {
        return { ok: true, via: 'GUEST_TOKEN', tokenOrderId: inspected.orderId };
      }
      if (!auth) {
        return {
          ok: false,
          status: 401,
          error: 'INVALID_CHECKOUT_TOKEN',
          message: 'Guest checkout token is invalid or expired.',
        };
      }
    }

    if (!auth) {
      if (sessionAuthError === 'AUTH_SERVICE_UNAVAILABLE') {
        return {
          ok: false,
          status: 503,
          error: 'AUTH_SERVICE_UNAVAILABLE',
          message: 'Unable to verify session right now. Please retry shortly.',
        };
      }
      if (sessionAuthError === 'SESSION_IDLE_EXPIRED') {
        return {
          ok: false,
          status: 401,
          error: 'SESSION_IDLE_EXPIRED',
          message: 'Your session expired due to inactivity. Please sign in again.',
        };
      }
      return {
        ok: false,
        status: 401,
        error: 'AUTHENTICATION_OR_CHECKOUT_TOKEN_REQUIRED',
        message: 'Authentication or a valid checkout token is required for this order.',
      };
    }

    if (options.requireCsrfOnSession && auth.authType === 'SESSION') {
      const csrfHeader = c.req.header('x-csrf-token') || '';
      if (!csrfHeader || !auth.csrfToken || !(await timingSafeStringEqualAsync(csrfHeader, auth.csrfToken))) {
        return {
          ok: false,
          status: 403,
          error: 'CSRF_VALIDATION_FAILED',
          message: 'Invalid or missing X-CSRF-Token header',
        };
      }
      if (auth.sessionId && csrfHeader.includes('.')) {
        const [nonce, sig] = csrfHeader.split('.');
        const expectedSig = (
          await hmacSha256HexAsync(c.get('runtimeConfig').sessionSecret, `${auth.sessionId}.${nonce}`)
        ).slice(0, 32);
        if (!sig || !(await timingSafeStringEqualAsync(sig, expectedSig))) {
          return {
            ok: false,
            status: 403,
            error: 'CSRF_VALIDATION_FAILED',
            message: 'Session CSRF signature verification failed',
          };
        }
      }
    }

    return { ok: true, via: 'AUTH' };
  }

  function respondMissingProtectedResource(
    c: AppContext,
    adminErrorCode: 'ORDER_NOT_FOUND' | 'PAYMENT_NOT_FOUND'
  ) {
    const auth = c.get('auth');
    if (!auth) {
      return c.json(
        {
          error: 'INVALID_CHECKOUT_TOKEN',
          message: 'Guest checkout token is invalid or does not match this order.',
        },
        401
      );
    }
    if (auth.role === 'ADMIN' || auth.role === 'SUPER_ADMIN') {
      return c.json({ error: adminErrorCode }, 404);
    }
    return c.json(
      {
        error: 'FORBIDDEN',
        message: 'Order or payment belongs to another buyer or merchant account.',
      },
      403
    );
  }

  async function authorizeOrderAccess(
    c: AppContext,
    order: Record<string, unknown>,
    options: { requireCsrfOnSession?: boolean } = {}
  ): Promise<
    | { authorized: true; via: 'GUEST_TOKEN' | 'AUTH' }
    | { authorized: false; status: 401 | 403; error: string; message: string }
  > {
    const auth = c.get('auth');
    if (hasApiKeyMerchantMismatch(auth, String(order.merchant_id))) {
      return {
        authorized: false,
        status: 403,
        error: 'MERCHANT_SCOPE_MISMATCH',
        message: 'API key is not authorized for another merchant order.',
      };
    }

    const rawGuestToken = extractGuestCheckoutToken(c);
    if (rawGuestToken) {
      const tokenCheck = await verifyGuestCheckoutTokenAsync(
        rawGuestToken,
        String(order.id),
        c.get('runtimeConfig').sessionSecret
      );
      if (tokenCheck.valid) {
        return { authorized: true, via: 'GUEST_TOKEN' };
      }
    }

    if (!auth) {
      if (rawGuestToken) {
        return {
          authorized: false,
          status: 401,
          error: 'INVALID_CHECKOUT_TOKEN',
          message: 'Guest checkout token is invalid or expired.',
        };
      }
      return {
        authorized: false,
        status: 401,
        error: 'AUTHENTICATION_OR_CHECKOUT_TOKEN_REQUIRED',
        message: 'Authentication or a valid checkout token is required for this order.',
      };
    }

    if (options.requireCsrfOnSession && auth.authType === 'SESSION') {
      const csrfHeader = c.req.header('x-csrf-token') || '';
      if (!csrfHeader || !auth.csrfToken || !(await timingSafeStringEqualAsync(csrfHeader, auth.csrfToken))) {
        return {
          authorized: false,
          status: 403,
          error: 'CSRF_VALIDATION_FAILED',
          message: 'Invalid or missing X-CSRF-Token header',
        };
      }
      if (auth.sessionId && csrfHeader.includes('.')) {
        const [nonce, sig] = csrfHeader.split('.');
        const expectedSig = (
          await hmacSha256HexAsync(c.get('runtimeConfig').sessionSecret, `${auth.sessionId}.${nonce}`)
        ).slice(0, 32);
        if (!sig || !(await timingSafeStringEqualAsync(sig, expectedSig))) {
          return {
            authorized: false,
            status: 403,
            error: 'CSRF_VALIDATION_FAILED',
            message: 'Session CSRF signature verification failed',
          };
        }
      }
    }

    const isOwner =
      auth.role === 'ADMIN' ||
      auth.role === 'SUPER_ADMIN' ||
      (auth.merchantId && auth.merchantId === String(order.merchant_id)) ||
      (order.buyer_user_id && String(order.buyer_user_id) === auth.userId) ||
      (!order.buyer_user_id && order.buyer_email && matchesAuthBuyerEmail(order.buyer_email, auth.email));

    if (!isOwner || hasBuyerSessionOrderMismatch(auth, order)) {
      return {
        authorized: false,
        status: 403,
        error: 'FORBIDDEN',
        message: 'Order belongs to another buyer or merchant account.',
      };
    }

    return { authorized: true, via: 'AUTH' };
  }

  function validateLivePiPaymentDto(
    piClient: WorkerPiNetworkClient,
    piDto: {
      identifier?: string;
      user_uid?: string;
      amount?: number;
      metadata?: Record<string, unknown> | null;
      network?: string;
      transaction?: { txid?: string; verified?: boolean } | null;
    },
    expectedPaymentId: string,
    expectedAmountStroops: number,
    expectedPayerPiUid: string,
    expectedOrderId: string,
    expectedTxid?: string
  ) {
    if (piClient.isSandboxHarnessActive()) return;
    if (!expectedPayerPiUid || !expectedOrderId) {
      throw new Error('PAYMENT_IDENTITY_CONTEXT_MISSING: payer Pi UID and order ID are required for live payment verification.');
    }
    if (!piDto.identifier || piDto.identifier !== expectedPaymentId) {
      throw new Error('PI_PAYMENT_IDENTIFIER_MISMATCH');
    }
    if (!piDto.user_uid || piDto.user_uid !== expectedPayerPiUid) {
      throw new Error('PI_PAYMENT_PAYER_MISMATCH');
    }
    if (!piDto.metadata || String(piDto.metadata.orderId || '') !== expectedOrderId) {
      throw new Error('PI_PAYMENT_ORDER_METADATA_MISMATCH');
    }
    if (typeof piDto.amount !== 'number' || !Number.isFinite(piDto.amount) || piDto.amount <= 0) {
      throw new Error('PI_PAYMENT_AMOUNT_MISSING_OR_INVALID');
    }
    const expectedPi = Number(stroopsToPi(expectedAmountStroops));
    if (Math.abs(piDto.amount - expectedPi) > 0.0000001) {
      throw new Error(`Pi amount mismatch: expected ${expectedPi}, got ${piDto.amount}`);
    }
    const mode = piClient.getMode();
    const expectedNetwork = mode === 'mainnet' ? 'Pi Network' : 'Pi Testnet';
    if (piDto.network !== expectedNetwork) {
      throw new Error(`Pi network mismatch: expected "${expectedNetwork}", got "${String(piDto.network || '')}"`);
    }
    if (expectedTxid && (!piDto.transaction?.txid || piDto.transaction.txid !== expectedTxid)) {
      throw new Error('PI_PAYMENT_TXID_MISMATCH');
    }
  }
  async function settleCompletedPaymentLocally(params: {
    db: D1Database;
    cfg: WorkerRuntimeConfig;
    piClient: WorkerPiNetworkClient;
    payment: Record<string, unknown>;
    order: Record<string, unknown>;
    txid: string;
    actorUserId?: string;
    actorRole?: string;
    ipAddress?: string;
    eventSource: 'PI_SERVER_COMPLETE' | 'PI_RECONCILE_RECOVERY';
    auditAction: 'PAYMENT_COMPLETED' | 'PAYMENT_RECONCILED_COMPLETED';
  }) {
    const { db, cfg, piClient, payment, order, txid, actorUserId, actorRole, ipAddress, eventSource, auditAction } = params;
    const [merchant, monthlyVolRow, settings, itemsRes, existingCaptureTx] = await Promise.all([
      db.prepare('SELECT * FROM merchants WHERE id = ?').bind(String(payment.merchant_id)).first<Record<string, unknown>>(),
      db
        .prepare(
          `SELECT COALESCE(SUM(amount_stroops), 0) as vol
           FROM payments
           WHERE merchant_id = ? AND status = 'COMPLETED' AND completed_at >= datetime('now', '-30 days')`
        )
        .bind(String(payment.merchant_id))
        .first<{ vol: number }>(),
      getComplianceSettings(db, cfg, piClient),
      db
        .prepare(
          `SELECT oi.item_id, oi.quantity, i.quantity_available
           FROM order_items oi
           LEFT JOIN inventory i ON i.product_id = oi.item_id
           WHERE oi.order_id = ? AND oi.item_type = 'PRODUCT'`
        )
        .bind(String(payment.order_id))
        .all<{ item_id: string | null; quantity: number; quantity_available: number | null }>(),
      db
        .prepare("SELECT id FROM transactions WHERE payment_id = ? AND tx_type = 'PAYMENT_CAPTURE' LIMIT 1")
        .bind(String(payment.id))
        .first<{ id: string }>(),
    ]);

    if (!merchant) {
      throw new Error('MERCHANT_NOT_FOUND: Merchant account not found for payment.');
    }

    let activeReservations: Array<{ product_id: string; quantity: number }> = [];
    try {
      const resRows = await db
        .prepare("SELECT product_id, quantity FROM inventory_reservations WHERE order_id = ? AND status = 'RESERVED'")
        .bind(String(payment.order_id))
        .all<{ product_id: string; quantity: number }>();
      activeReservations = resRows.results || [];
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    const reservedByProduct = new Map<string, number>();
    for (const r of activeReservations) {
      reservedByProduct.set(r.product_id, (reservedByProduct.get(r.product_id) || 0) + Number(r.quantity || 0));
    }

    if (!existingCaptureTx) {
      for (const item of itemsRes.results || []) {
        if (item.item_id) {
          const heldQty = reservedByProduct.get(item.item_id) || 0;
          if (Number(item.quantity_available ?? -1) + heldQty < Number(item.quantity)) {
            throw new Error('INSUFFICIENT_INVENTORY: Insufficient product inventory to complete this order.');
          }
        }
      }
    }

    const commission = calculateCommission({
      grossStroops: Number(payment.amount_stroops),
      planTier: String(merchant.plan_tier) as PlanTier,
      merchantMonthlyVolumeStroops: monthlyVolRow?.vol ?? 0,
      merchantOverride: merchant.custom_fee_bps ? { feePercentageBps: Number(merchant.custom_fee_bps) } : undefined,
    });

    const txId = existingCaptureTx?.id || generateId('txn');
    const commId = generateId('com');
    const settlementMode = settings.custodialA2uEnabled ? 'FACILITATED_LEDGER_PENDING_KYB' : 'DIRECT_MERCHANT_APP';
    const paymentId = String(payment.id);
    const orderId = String(order.id);
    const previousStatus = String(payment.status);

    const eligiblePaymentPredicate = `EXISTS (
      SELECT 1 FROM payments p_guard
      WHERE p_guard.id = ?
        AND (
          p_guard.status IN ('PENDING', 'APPROVED')
          OR (p_guard.status = 'COMPLETED' AND COALESCE(p_guard.local_settlement_status, 'NONE') != 'SETTLED')
        )
    )`;

    const auditStmt = await buildAuditInsertStatement(
      db,
      {
        actorUserId,
        actorRole,
        action: auditAction,
        entityType: 'payment',
        entityId: paymentId,
        natureOfChange:
          auditAction === 'PAYMENT_RECONCILED_COMPLETED'
            ? `Reconciled & settled completed Pi payment (${stroopsToPi(Number(payment.amount_stroops))} Pi) for order ${String(order.order_reference)}`
            : `Completed Pi payment (${stroopsToPi(Number(payment.amount_stroops))} Pi) for order ${String(order.order_reference)}`,
        metadata: { orderId, txid, amountStroops: payment.amount_stroops, eventSource },
        ipAddress,
      },
      undefined,
      { clause: eligiblePaymentPredicate, bindings: [paymentId] }
    );

    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `UPDATE orders
           SET status = CASE WHEN status = 'FULFILLED' THEN 'FULFILLED' ELSE 'PAID' END,
               updated_at = datetime('now')
           WHERE id = ? AND ${eligiblePaymentPredicate}`
        )
        .bind(orderId, paymentId),
    ];

    if (!existingCaptureTx) {
      for (const item of itemsRes.results || []) {
        if (item.item_id) {
          const heldQty = reservedByProduct.get(item.item_id) || 0;
          const unreservedQty = Math.max(0, Number(item.quantity) - heldQty);
          const releaseReserved = Math.min(Number(item.quantity), heldQty);
          if (heldQty > 0) {
            statements.push(
              db
                .prepare(
                  `UPDATE inventory
                   SET quantity_available = CASE WHEN quantity_available >= ? THEN quantity_available - ? ELSE -1 END,
                       reserved_quantity = MAX(0, reserved_quantity - ?),
                       updated_at = datetime('now')
                   WHERE product_id = ? AND ${eligiblePaymentPredicate}`
                )
                .bind(unreservedQty, unreservedQty, releaseReserved, item.item_id, paymentId)
            );
          } else {
            statements.push(
              db
                .prepare(
                  `UPDATE inventory
                   SET quantity_available = CASE WHEN quantity_available >= ? THEN quantity_available - ? ELSE -1 END,
                       updated_at = datetime('now')
                   WHERE product_id = ? AND ${eligiblePaymentPredicate}`
                )
                .bind(item.quantity, item.quantity, item.item_id, paymentId)
            );
          }
        }
      }

      statements.push(
        db
          .prepare(
            `UPDATE merchants
             SET completed_order_count = completed_order_count + 1, updated_at = datetime('now')
             WHERE id = ? AND ${eligiblePaymentPredicate}`
          )
          .bind(String(merchant.id), paymentId),
        db
          .prepare(
            `INSERT INTO transactions (id, payment_id, order_id, merchant_id, tx_type, gross_stroops, fee_stroops, net_stroops, blockchain_txid, settlement_mode)
             SELECT ?, ?, ?, ?, 'PAYMENT_CAPTURE', ?, ?, ?, ?, ?
             WHERE ${eligiblePaymentPredicate}`
          )
          .bind(
            txId,
            paymentId,
            orderId,
            String(merchant.id),
            commission.grossStroops,
            commission.feeStroops,
            commission.netSellerStroops,
            txid,
            settlementMode,
            paymentId
          ),
        db
          .prepare(
            `INSERT INTO commissions (id, transaction_id, merchant_id, plan_tier, rule_applied, gross_stroops, fee_stroops, net_seller_stroops, effective_rate_bps)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE ${eligiblePaymentPredicate}`
          )
          .bind(
            commId,
            txId,
            String(merchant.id),
            String(merchant.plan_tier),
            commission.ruleApplied,
            commission.grossStroops,
            commission.feeStroops,
            commission.netSellerStroops,
            commission.effectiveRateBps,
            paymentId
          )
      );
    }

    statements.push(
      db
        .prepare(
          `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
           SELECT ?, ?, ?, 'COMPLETED', ?, ?
           WHERE ${eligiblePaymentPredicate}`
        )
        .bind(
          generateId('pev'),
          paymentId,
          previousStatus,
          eventSource,
          JSON.stringify({ txid, settlementMode, feeStroops: commission.feeStroops }),
          paymentId
        ),
      auditStmt.statement,
      db
        .prepare(
          `UPDATE payments
           SET status = 'COMPLETED',
               pi_txid = ?,
               verified_by_pi_api = 1,
               approved_at = COALESCE(approved_at, datetime('now')),
               completed_at = COALESCE(completed_at, datetime('now')),
               pi_completed_at = COALESCE(pi_completed_at, datetime('now')),
               local_settlement_status = 'SETTLED',
               last_recovery_error = NULL,
               updated_at = datetime('now')
           WHERE id = ?
             AND (
               status IN ('PENDING', 'APPROVED')
               OR (status = 'COMPLETED' AND COALESCE(local_settlement_status, 'NONE') != 'SETTLED')
             )`
        )
        .bind(txid, paymentId)
    );

    const batchResults = await db.batch(statements);
    const paymentUpdateResult = batchResults[batchResults.length - 1];
    if ((paymentUpdateResult?.meta?.changes || 0) === 0) {
      const latest = await db
        .prepare('SELECT status, pi_txid, local_settlement_status FROM payments WHERE id = ?')
        .bind(paymentId)
        .first<{ status: string; pi_txid: string | null; local_settlement_status: string | null }>();
      if (latest?.status === PaymentStatus.COMPLETED && latest.pi_txid === txid && latest.local_settlement_status === 'SETTLED') {
        await ensureSellerPayoutLedgerRow({ db, merchant, payment, order, commission });
        return { merchant, commission, settlementMode, alreadySettled: true };
      }
      throw new Error('Race condition prevented: payment status changed concurrently');
    }

    try {
      const postStmts: D1PreparedStatement[] = [
        db
          .prepare(
            `UPDATE orders
             SET lifecycle_stage = CASE
                   WHEN lifecycle_stage IN ('PROCESSING', 'PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED') THEN lifecycle_stage
                   ELSE 'PAID'
                 END,
                 confirmed_at = COALESCE(confirmed_at, datetime('now')),
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(orderId),
        db
          .prepare(
            `INSERT INTO order_timeline_events (id, order_id, stage, title, description, actor_type)
             SELECT ?, ?, 'PAID', 'Pi Payment Verified & Confirmed', ?, 'SYSTEM'
             WHERE NOT EXISTS (SELECT 1 FROM order_timeline_events WHERE order_id = ? AND stage = 'PAID')`
          )
          .bind(
            generateId('ote'),
            orderId,
            `Blockchain tx ${txid.slice(0, 16)} verified via Pi Platform`,
            orderId
          ),
      ];
      if (activeReservations.length > 0) {
        postStmts.push(
          db
            .prepare(
              `UPDATE inventory_reservations
               SET status = 'COMMITTED', updated_at = datetime('now')
               WHERE order_id = ? AND status = 'RESERVED'`
            )
            .bind(orderId)
        );
      }
      await db.batch(postStmts);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    await ensureSellerPayoutLedgerRow({ db, merchant, payment, order, commission });
    return { merchant, commission, settlementMode, alreadySettled: false };
  }

  app.post('/create', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        orderId: z.string().min(4),
        piPaymentId: z.string().min(6).max(160),
        payerPiUid: z.string().max(120).optional(),
        idempotencyKey: z.string().min(8).max(128).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const { orderId, piPaymentId, payerPiUid } = parsed.data;
    const precheck = await precheckOrderOrPaymentCredentials(c, { requireCsrfOnSession: true });
    if (!precheck.ok) {
      return c.json({ error: precheck.error, message: precheck.message }, precheck.status);
    }

    const piClient = getPiClient(c);
    const db = c.env.DB;
    const auth = c.get('auth');
    const cfg = c.get('runtimeConfig');

    if (piClient.getMode() !== 'testnet_sandbox') {
      if (piPaymentId.startsWith('pi_sandbox_') || (payerPiUid && payerPiUid.startsWith('testnet_sandbox_'))) {
        return c.json(
          {
            error: 'SANDBOX_PAYLOAD_REJECTED_IN_LIVE_MODE',
            message: `Sandbox payment IDs and simulated payer UIDs are disabled when PI_NETWORK_MODE="${piClient.getMode()}".`,
          },
          400
        );
      }
      if (!piClient.hasApiKeyConfigured()) {
        return c.json(
          {
            error: 'PI_API_KEY_NOT_CONFIGURED',
            message: `PI_API_KEY must be configured on the Worker before creating ${piClient.getMode()} payments.`,
          },
          503
        );
      }
      if (!payerPiUid || !payerPiUid.trim()) {
        return c.json({ error: 'PAYER_PI_UID_REQUIRED', message: 'Pi Browser payer identity is required before creating a live Pi payment.' }, 400);
      }
    }

    const idempotencyKey =
      parsed.data.idempotencyKey || c.req.header('idempotency-key') || `idem_${orderId}_${piPaymentId}`;

    const order = await db
      .prepare(
        `SELECT o.*, m.verification_status, m.created_at as merchant_created_at
         FROM orders o
         JOIN merchants m ON m.id = o.merchant_id
         WHERE o.id = ? OR o.order_reference = ?`
      )
      .bind(orderId, orderId)
      .first<Record<string, unknown>>();

    if (!order) return respondMissingProtectedResource(c, 'ORDER_NOT_FOUND');
    const authz = await authorizeOrderAccess(c, order, { requireCsrfOnSession: true });
    if (!authz.authorized) {
      return c.json({ error: authz.error, message: authz.message }, authz.status);
    }

    const trimmedPayerPiUid = (payerPiUid || '').trim();
    if (
      auth?.authType === 'SESSION' &&
      trimmedPayerPiUid &&
      (auth.role === 'BUYER' || (order.buyer_user_id && String(order.buyer_user_id) === auth.userId))
    ) {
      const payerAccount = await db
        .prepare('SELECT pi_uid FROM users WHERE id = ?')
        .bind(auth.userId)
        .first<{ pi_uid: string | null }>();
      const linkedPiUid = String(payerAccount?.pi_uid || '').trim();
      if (linkedPiUid && linkedPiUid !== trimmedPayerPiUid) {
        return c.json(
          {
            error: 'PAYER_PI_UID_MISMATCH',
            message: 'Signed-in account Pi identity does not match the Pi Browser wallet payer UID.',
          },
          403
        );
      }
    }

    const existingIdem = await db
      .prepare('SELECT response_status, response_body_json FROM idempotency_keys WHERE idempotency_key = ?')
      .bind(idempotencyKey)
      .first<{ response_status: number; response_body_json: string }>();
    if (existingIdem) {
      return c.json(JSON.parse(existingIdem.response_body_json) as Record<string, unknown>, existingIdem.response_status as 201);
    }

    if (order.status === 'PAID' || order.status === 'FULFILLED') {
      return c.json({ error: 'ORDER_ALREADY_PAID', message: 'Order has already been paid' }, 409);
    }
    if (!['AWAITING_PAYMENT', 'PENDING'].includes(String(order.status))) {
      return c.json({ error: 'ORDER_NOT_PAYABLE', message: `Order status "${String(order.status)}" is not payable.` }, 409);
    }

    const duplicatePayment = await db.prepare('SELECT id FROM payments WHERE pi_payment_id = ?').bind(piPaymentId).first();
    if (duplicatePayment) return c.json({ error: 'DUPLICATE_PI_PAYMENT_ID' }, 409);

    const activeOrderPayment = await db
      .prepare(
        `SELECT id, status FROM payments
         WHERE order_id = ?
           AND ((status = 'PENDING' AND expires_at > datetime('now')) OR status IN ('APPROVED', 'COMPLETED'))
         LIMIT 1`
      )
      .bind(String(order.id))
      .first<{ id: string; status: string }>();
    if (activeOrderPayment) {
      return c.json(
        { error: 'ACTIVE_PAYMENT_EXISTS', message: 'An active or completed payment already exists for this order.' },
        409
      );
    }

    const orderProductItems = await db
      .prepare(
        `SELECT oi.item_id, oi.quantity, i.quantity_available
         FROM order_items oi
         LEFT JOIN inventory i ON i.product_id = oi.item_id
         WHERE oi.order_id = ? AND oi.item_type = 'PRODUCT'`
      )
      .bind(String(order.id))
      .all<{ item_id: string | null; quantity: number; quantity_available: number | null }>();

    const reservedByItem = new Map<string, number>();
    try {
      const held = await db
        .prepare("SELECT product_id, quantity FROM inventory_reservations WHERE order_id = ? AND status = 'RESERVED'")
        .bind(String(order.id))
        .all<{ product_id: string; quantity: number }>();
      for (const r of held.results || []) {
        reservedByItem.set(r.product_id, (reservedByItem.get(r.product_id) || 0) + Number(r.quantity || 0));
      }
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    for (const item of orderProductItems.results || []) {
      const heldQty = item.item_id ? reservedByItem.get(item.item_id) || 0 : 0;
      if (item.item_id && Number(item.quantity_available ?? -1) + heldQty < Number(item.quantity)) {
        return c.json(
          { error: 'INSUFFICIENT_INVENTORY', message: 'Requested quantity exceeds available inventory' },
          409
        );
      }
    }

    const webauthnCheck = await checkHighValueWebAuthnRequirement(db, auth, Number(order.total_stroops));
    if (webauthnCheck.required && !webauthnCheck.satisfied) {
      return c.json(
        {
          error: 'WEBAUTHN_STEP_UP_REQUIRED',
          requiresWebAuthnStepUp: true,
          message: 'High-value transaction (>= 100 Pi) requires biometric WebAuthn verification.',
        },
        403
      );
    }

    const [settings, recentTxRow, recentFailedRow] = await Promise.all([
      getComplianceSettings(db, cfg, piClient),
      db
        .prepare("SELECT COUNT(*) as cnt FROM payments WHERE merchant_id = ? AND created_at > datetime('now', '-1 hour')")
        .bind(String(order.merchant_id))
        .first<{ cnt: number }>(),
      db
        .prepare(
          "SELECT COUNT(*) as cnt FROM payments WHERE merchant_id = ? AND status = 'FAILED' AND created_at > datetime('now', '-1 hour')"
        )
        .bind(String(order.merchant_id))
        .first<{ cnt: number }>(),
    ]);

    const ageHours = Math.max(0, (Date.now() - new Date(String(order.merchant_created_at)).getTime()) / (1000 * 60 * 60));
    const risk = evaluateTransactionRisk({
      amountStroops: Number(order.total_stroops),
      merchantVerificationStatus: String(order.verification_status) as MerchantVerificationStatus,
      merchantAccountAgeHours: ageHours,
      recentTxCountLastHour: recentTxRow?.cnt || 0,
      recentFailedCountLastHour: recentFailedRow?.cnt || 0,
      duplicateIdempotencyAttempt: false,
      highValueEnabled: settings.highValueEnabled,
      highValueThresholdStroops: settings.highValueThresholdStroops,
      singleTxMaxStroops: settings.singleTxMaxStroops,
      manualReviewThresholdStroops: settings.manualReviewThresholdStroops,
    });

    if (!risk.allowed) {
      await db
        .prepare(
          `INSERT INTO risk_events (id, merchant_id, risk_score, risk_level, reasons_json)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(generateId('rsk'), String(order.merchant_id), risk.score, risk.level, JSON.stringify(risk.reasons))
        .run();

      return c.json(
        {
          error: 'RISK_OR_COMPLIANCE_BLOCKED',
          riskLevel: risk.level,
          riskScore: risk.score,
          reasons: risk.reasons,
        },
        403
      );
    }

    const paymentId = generateId('pay');
    const networkEnv = settings.networkMode === 'mainnet' ? 'MAINNET' : 'TESTNET';

    const responseBody = {
      payment: {
        id: paymentId,
        orderId: order.id,
        piPaymentId,
        amountStroops: Number(order.total_stroops),
        amountPi: stroopsToPi(Number(order.total_stroops)),
        status: PaymentStatus.PENDING,
        networkEnvironment: networkEnv,
        riskLevel: risk.level,
      },
    };

    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO payments (id, order_id, merchant_id, pi_payment_id, network_environment, amount_stroops, status, payer_pi_uid, idempotency_key, risk_score, risk_level, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, datetime('now', '+30 minutes'))`
        )
        .bind(
          paymentId,
          String(order.id),
          String(order.merchant_id),
          piPaymentId,
          networkEnv,
          Number(order.total_stroops),
          payerPiUid ?? null,
          idempotencyKey,
          risk.score,
          risk.level
        ),
      db
        .prepare(
          `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
           VALUES (?, ?, NULL, 'PENDING', 'SERVER_CREATE', ?)`
        )
        .bind(generateId('pev'), paymentId, JSON.stringify({ orderId: order.id, piPaymentId, riskScore: risk.score })),
      db
        .prepare(
          `INSERT INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
           VALUES (?, 'payment.create', 201, ?)`
        )
        .bind(idempotencyKey, JSON.stringify(responseBody)),
    ];

    if (risk.requiresManualReview || risk.score >= 30) {
      statements.push(
        db
          .prepare(
            `INSERT INTO risk_events (id, merchant_id, payment_id, risk_score, risk_level, reasons_json)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .bind(
            generateId('rsk'),
            String(order.merchant_id),
            paymentId,
            risk.score,
            risk.level,
            JSON.stringify(risk.reasons)
          )
      );
    }

    await db.batch(statements);
    return c.json(responseBody, 201);
  });

  app.post('/approve', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ piPaymentId: z.string().min(6) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const precheck = await precheckOrderOrPaymentCredentials(c, { requireCsrfOnSession: true });
    if (!precheck.ok) {
      return c.json({ error: precheck.error, message: precheck.message }, precheck.status);
    }

    const db = c.env.DB;
    const auth = c.get('auth');
    const piClient = getPiClient(c);

    const payment = await db
      .prepare('SELECT * FROM payments WHERE pi_payment_id = ?')
      .bind(parsed.data.piPaymentId)
      .first<Record<string, unknown>>();

    if (!payment) return respondMissingProtectedResource(c, 'PAYMENT_NOT_FOUND');
    const order = await db
      .prepare('SELECT * FROM orders WHERE id = ?')
      .bind(String(payment.order_id))
      .first<Record<string, unknown>>();
    if (!order) return respondMissingProtectedResource(c, 'ORDER_NOT_FOUND');

    const authz = await authorizeOrderAccess(c, order, { requireCsrfOnSession: true });
    if (!authz.authorized) {
      return c.json({ error: authz.error, message: authz.message }, authz.status);
    }

    if (payment.status === PaymentStatus.APPROVED) {
      return c.json({ status: PaymentStatus.APPROVED, piPaymentId: payment.pi_payment_id, idempotent: true });
    }

    if (new Date(String(payment.expires_at)).getTime() < Date.now()) {
      await db
        .prepare("UPDATE payments SET status = 'EXPIRED', updated_at = datetime('now') WHERE id = ?")
        .bind(String(payment.id))
        .run();
      return c.json({ error: 'PAYMENT_EXPIRED' }, 410);
    }

    try {
      assertValidPaymentTransition(payment.status as PaymentStatus, PaymentStatus.APPROVED);
      const piDto = await piClient.approvePayment(String(payment.pi_payment_id));
      validateLivePiPaymentDto(piClient, piDto, String(payment.pi_payment_id), Number(payment.amount_stroops), String(payment.payer_pi_uid || ''), String(payment.order_id));

      const updateRes = await db
        .prepare(
          "UPDATE payments SET status = 'APPROVED', approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND status = 'PENDING'"
        )
        .bind(String(payment.id))
        .run();

      if ((updateRes.meta?.changes || 0) === 0) {
        return c.json(
          {
            error: 'PAYMENT_STATE_CONFLICT',
            message: 'Payment status changed concurrently before approval could be committed.',
          },
          409
        );
      }

      await persistPaymentBlockchainMetadata(db, String(payment.id), piDto);

      await db
        .prepare(
          `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
           VALUES (?, ?, 'PENDING', 'APPROVED', 'PI_SERVER_APPROVE', ?)`
        )
        .bind(
          generateId('pev'),
          String(payment.id),
          JSON.stringify({ piNetwork: piDto.network, developerApproved: piDto.status.developer_approved })
        )
        .run();

      return c.json({
        approved: true,
        status: PaymentStatus.APPROVED,
        piPaymentId: payment.pi_payment_id,
        network: piDto.network,
        senderAddress: piDto.from_address || null,
        receiverAddress: piDto.to_address || null,
      });
    } catch (err) {
      await db
        .prepare(
          `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
           VALUES (?, ?, ?, 'FAILED', 'PI_APPROVE_ERROR', ?)`
        )
        .bind(
          generateId('pev'),
          String(payment.id),
          String(payment.status),
          JSON.stringify({ error: err instanceof Error ? err.message : 'Approve failed' })
        )
        .run();

      return c.json(
        {
          error: 'PAYMENT_APPROVAL_FAILED',
          message: err instanceof Error ? err.message : 'Approval error',
        },
        400
      );
    }
  });

  app.post('/complete', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        piPaymentId: z.string().min(6),
        txid: z.string().min(12).max(160),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const precheck = await precheckOrderOrPaymentCredentials(c, { requireCsrfOnSession: true });
    if (!precheck.ok) {
      return c.json({ error: precheck.error, message: precheck.message }, precheck.status);
    }

    const { piPaymentId, txid } = parsed.data;
    const db = c.env.DB;
    const auth = c.get('auth');
    const cfg = c.get('runtimeConfig');
    const piClient = getPiClient(c);

    const payment = await db
      .prepare('SELECT * FROM payments WHERE pi_payment_id = ?')
      .bind(piPaymentId)
      .first<Record<string, unknown>>();

    if (!payment) return respondMissingProtectedResource(c, 'PAYMENT_NOT_FOUND');

    const order = await db
      .prepare('SELECT * FROM orders WHERE id = ?')
      .bind(String(payment.order_id))
      .first<Record<string, unknown>>();
    if (!order) return respondMissingProtectedResource(c, 'ORDER_NOT_FOUND');

    const authz = await authorizeOrderAccess(c, order, { requireCsrfOnSession: true });
    if (!authz.authorized) {
      return c.json({ error: authz.error, message: authz.message }, authz.status);
    }

    const existingTxid = await db
      .prepare('SELECT id, pi_payment_id FROM payments WHERE pi_txid = ? AND id != ?')
      .bind(txid, String(payment.id))
      .first();
    if (existingTxid) {
      return c.json(
        { error: 'DUPLICATE_TXID_BLOCKED', message: 'Blockchain transaction ID already bound to another payment' },
        409
      );
    }

    const settlementState = String(payment.local_settlement_status || 'NONE');
    const needsRecovery = settlementState === 'PI_COMPLETE_CONFIRMED' || settlementState === 'RECOVERY_REQUIRED';

    if (payment.status === PaymentStatus.COMPLETED && payment.pi_txid === txid && !needsRecovery) {
      return c.json({
        completed: true,
        status: PaymentStatus.COMPLETED,
        orderStatus: String(order.status || 'PAID'),
        piPaymentId,
        txid,
        idempotent: true,
      });
    }

    if (payment.pi_completed_at && payment.pi_txid && String(payment.pi_txid) !== txid) {
      return c.json(
        {
          error: 'TXID_MISMATCH_ON_RECOVERY',
          message: 'Payment was already confirmed on Pi Platform with a different txid.',
        },
        409
      );
    }

    let piConfirmedOnPlatform = Boolean(payment.pi_completed_at);
    let piNetworkName: string = payment.network_environment === 'MAINNET' ? 'Pi Network' : 'Pi Testnet';
    let senderAddress: string | null = payment.sender_address ? String(payment.sender_address) : null;
    let receiverAddress: string | null = payment.receiver_address ? String(payment.receiver_address) : null;
    let piDirection: string = payment.pi_direction ? String(payment.pi_direction) : 'user_to_app';

    try {
      if (!piConfirmedOnPlatform) {
        assertValidPaymentTransition(payment.status as PaymentStatus, PaymentStatus.COMPLETED);

        const [merchantCheck, itemsRes] = await Promise.all([
          db.prepare('SELECT id FROM merchants WHERE id = ?').bind(String(payment.merchant_id)).first<{ id: string }>(),
          db
            .prepare(
              `SELECT oi.item_id, oi.quantity, i.quantity_available
               FROM order_items oi
               LEFT JOIN inventory i ON i.product_id = oi.item_id
               WHERE oi.order_id = ? AND oi.item_type = 'PRODUCT'`
            )
            .bind(String(payment.order_id))
            .all<{ item_id: string | null; quantity: number; quantity_available: number | null }>(),
        ]);

        if (!merchantCheck) {
          return c.json({ error: 'MERCHANT_NOT_FOUND', message: 'Merchant account not found for payment.' }, 404);
        }

        const heldByProduct = new Map<string, number>();
        try {
          const holdsRes = await db
            .prepare("SELECT product_id, quantity FROM inventory_reservations WHERE order_id = ? AND status = 'RESERVED'")
            .bind(String(payment.order_id))
            .all<{ product_id: string; quantity: number }>();
          for (const h of holdsRes.results || []) {
            heldByProduct.set(h.product_id, (heldByProduct.get(h.product_id) || 0) + Number(h.quantity || 0));
          }
        } catch (err) {
          if (!isMissingSchemaError(err)) throw err;
        }

        for (const item of itemsRes.results || []) {
          const heldQty = item.item_id ? heldByProduct.get(item.item_id) || 0 : 0;
          if (item.item_id && Number(item.quantity_available ?? -1) + heldQty < Number(item.quantity)) {
            return c.json(
              {
                error: 'INSUFFICIENT_INVENTORY',
                message: 'Insufficient product inventory to complete this order.',
              },
              409
            );
          }
        }

        let piDto;
        try {
          piDto = await piClient.completePayment(piPaymentId, txid);
        } catch (completeErr) {
          // If Pi Platform already completed externally before a local checkpoint was saved, verify authoritatively via getPayment
          const checkDto = await piClient.getPayment(piPaymentId).catch(() => null);
          if (
            checkDto &&
            checkDto.status?.developer_completed &&
            checkDto.status?.transaction_verified &&
            checkDto.transaction?.txid === txid
          ) {
            piDto = checkDto;
          } else {
            throw completeErr;
          }
        }
        validateLivePiPaymentDto(piClient, piDto, piPaymentId, Number(payment.amount_stroops), String(payment.payer_pi_uid || ''), String(payment.order_id), txid);

        if (!piDto.status.developer_completed || !piDto.status.transaction_verified) {
          throw new Error('Pi Platform did not verify completion and blockchain transaction');
        }
        piNetworkName = piDto.network || piNetworkName;
        if (piDto.from_address) senderAddress = String(piDto.from_address).trim() || senderAddress;
        if (piDto.to_address) receiverAddress = String(piDto.to_address).trim() || receiverAddress;
        if (piDto.direction) piDirection = String(piDto.direction).trim() || piDirection;

        // Durable Pi-completion checkpoint BEFORE local ledger settlement
        await db
          .prepare(
            `UPDATE payments
             SET pi_txid = ?,
                 verified_by_pi_api = 1,
                 pi_completed_at = COALESCE(pi_completed_at, datetime('now')),
                 local_settlement_status = CASE
                   WHEN status = 'COMPLETED' AND local_settlement_status = 'SETTLED' THEN 'SETTLED'
                   ELSE 'PI_COMPLETE_CONFIRMED'
                 END,
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(txid, String(payment.id))
          .run();
        await persistPaymentBlockchainMetadata(db, String(payment.id), piDto);
        piConfirmedOnPlatform = true;
      }

      const settled = await settleCompletedPaymentLocally({
        db,
        cfg,
        piClient,
        payment,
        order,
        txid,
        actorUserId: auth?.userId,
        actorRole: auth?.role,
        ipAddress: getClientIp(c.req.raw.headers),
        eventSource: needsRecovery ? 'PI_RECONCILE_RECOVERY' : 'PI_SERVER_COMPLETE',
        auditAction: needsRecovery ? 'PAYMENT_RECONCILED_COMPLETED' : 'PAYMENT_COMPLETED',
      });

      if (!settled.alreadySettled) {
        runInBackground(
          c,
          dispatchMerchantWebhook(
            c.env,
            cfg,
            String(settled.merchant.id),
            'payment.completed',
            {
              paymentId: payment.id,
              piPaymentId,
              txid,
              orderId: order.id,
              orderReference: order.order_reference,
              externalOrderId: order.external_order_id,
              amountPi: stroopsToPi(Number(payment.amount_stroops)),
              status: PaymentStatus.COMPLETED,
            },
            { preferQueue: Boolean(c.env.WEBHOOK_QUEUE) }
          )
        );
      }

      return c.json({
        completed: true,
        status: PaymentStatus.COMPLETED,
        localSettlementStatus: 'SETTLED',
        orderStatus: 'PAID',
        paymentId: payment.id,
        piPaymentId,
        txid,
        orderId: order.id,
        orderReference: order.order_reference,
        recovered: needsRecovery,
        idempotent: settled.alreadySettled,
        receipt: {
          grossPi: settled.commission.grossPi,
          feePi: settled.commission.feePi,
          netSellerPi: settled.commission.netSellerPi,
          network: piNetworkName,
          verifiedByPiApi: true,
          senderAddress,
          receiverAddress,
          piDirection,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Completion error';
      const isInventoryConflict = msg.includes('CHECK constraint failed') || msg.includes('INSUFFICIENT_INVENTORY');
      const isConflict = isInventoryConflict || msg.includes('UNIQUE constraint failed') || msg.includes('Race condition prevented');

      if (piConfirmedOnPlatform) {
        await db
          .prepare(
            `UPDATE payments
             SET local_settlement_status = 'RECOVERY_REQUIRED',
                 recovery_attempts = recovery_attempts + 1,
                 last_recovery_error = ?,
                 updated_at = datetime('now')
             WHERE id = ? AND local_settlement_status != 'SETTLED'`
          )
          .bind(msg.slice(0, 500), String(payment.id))
          .run();

        return c.json(
          {
            error: isInventoryConflict ? 'INSUFFICIENT_INVENTORY' : 'LOCAL_SETTLEMENT_RECOVERY_REQUIRED',
            recoveryRequired: true,
            piCompleted: true,
            message: isInventoryConflict
              ? 'Pi payment was confirmed, but local inventory could not be reserved. Reconciliation or merchant review is required.'
              : `Pi payment succeeded on Pi Platform, but local ledger settlement requires recovery: ${msg}`,
          },
          isInventoryConflict ? 409 : 503
        );
      }

      return c.json(
        {
          error: isInventoryConflict ? 'INSUFFICIENT_INVENTORY' : 'PAYMENT_COMPLETION_FAILED',
          message: isInventoryConflict ? 'Insufficient product inventory to complete this order.' : msg,
        },
        isConflict ? 409 : 400
      );
    }
  });

  app.post('/cancel', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ piPaymentId: z.string().min(6), reason: z.string().max(200).optional() }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const precheck = await precheckOrderOrPaymentCredentials(c, { requireCsrfOnSession: true });
    if (!precheck.ok) {
      return c.json({ error: precheck.error, message: precheck.message }, precheck.status);
    }

    const db = c.env.DB;
    const auth = c.get('auth');
    const piClient = getPiClient(c);

    const payment = await db
      .prepare('SELECT * FROM payments WHERE pi_payment_id = ?')
      .bind(parsed.data.piPaymentId)
      .first<Record<string, unknown>>();
    if (!payment) return respondMissingProtectedResource(c, 'PAYMENT_NOT_FOUND');

    const order = await db
      .prepare('SELECT * FROM orders WHERE id = ?')
      .bind(String(payment.order_id))
      .first<Record<string, unknown>>();
    if (!order) return respondMissingProtectedResource(c, 'ORDER_NOT_FOUND');

    const authz = await authorizeOrderAccess(c, order, { requireCsrfOnSession: true });
    if (!authz.authorized) {
      return c.json({ error: authz.error, message: authz.message }, authz.status);
    }

    if (payment.status === PaymentStatus.CANCELLED) {
      return c.json({ cancelled: true, status: PaymentStatus.CANCELLED, idempotent: true });
    }

    try {
      assertValidPaymentTransition(payment.status as PaymentStatus, PaymentStatus.CANCELLED);
      try {
        await piClient.cancelPayment(parsed.data.piPaymentId);
      } catch (cancelErr) {
        // When a buyer taps Cancel inside Pi Wallet, Pi Platform may already mark user_cancelled=true before our /cancel runs.
        const checkDto = await piClient.getPayment(parsed.data.piPaymentId).catch(() => null);
        if (!checkDto || (!checkDto.status?.cancelled && !checkDto.status?.user_cancelled)) {
          throw cancelErr;
        }
      }

      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: auth?.userId,
        actorRole: auth?.role,
        action: 'PAYMENT_CANCELLED',
        entityType: 'payment',
        entityId: String(payment.id),
        natureOfChange: `Cancelled Pi payment ${parsed.data.piPaymentId}`,
        metadata: { reason: parsed.data.reason || 'Cancelled' },
        ipAddress: getClientIp(c.req.raw.headers),
      });

      await db.batch([
        db.prepare("UPDATE payments SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?").bind(String(payment.id)),
        db.prepare("UPDATE orders SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?").bind(String(payment.order_id)),
        db
          .prepare(
            `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
             VALUES (?, ?, ?, 'CANCELLED', 'CLIENT_OR_MERCHANT_CANCEL', ?)`
          )
          .bind(generateId('pev'), String(payment.id), String(payment.status), JSON.stringify({ reason: parsed.data.reason || 'Cancelled' })),
        auditStmt.statement,
      ]);

      try {
        const heldRows = await db
          .prepare("SELECT id, product_id, quantity FROM inventory_reservations WHERE order_id = ? AND status = 'RESERVED'")
          .bind(String(payment.order_id))
          .all<{ id: string; product_id: string; quantity: number }>();
        const releaseBatch: D1PreparedStatement[] = [
          db
            .prepare("UPDATE orders SET lifecycle_stage = 'CANCELLED', cancelled_reason = ?, updated_at = datetime('now') WHERE id = ?")
            .bind(parsed.data.reason || 'Payment cancelled', String(payment.order_id)),
          db
            .prepare(
              `INSERT INTO order_timeline_events (id, order_id, stage, title, description, actor_type)
               VALUES (?, ?, 'CANCELLED', 'Order Cancelled', ?, 'BUYER')`
            )
            .bind(generateId('ote'), String(payment.order_id), parsed.data.reason || 'Pi payment cancelled'),
        ];
        for (const hr of heldRows.results || []) {
          releaseBatch.push(
            db
              .prepare("UPDATE inventory_reservations SET status = 'RELEASED', updated_at = datetime('now') WHERE id = ? AND status = 'RESERVED'")
              .bind(hr.id),
            db
              .prepare(
                `UPDATE inventory
                 SET quantity_available = quantity_available + ?,
                     reserved_quantity = MAX(0, reserved_quantity - ?),
                     updated_at = datetime('now')
                 WHERE product_id = ?`
              )
              .bind(hr.quantity, hr.quantity, hr.product_id)
          );
        }
        await db.batch(releaseBatch);
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
      }

      return c.json({ cancelled: true, status: PaymentStatus.CANCELLED });
    } catch (err) {
      return c.json({ error: 'CANCEL_FAILED', message: err instanceof Error ? err.message : 'Cannot cancel' }, 400);
    }
  });

  app.post('/:piPaymentId/reconcile', async (c) => {
    const precheck = await precheckOrderOrPaymentCredentials(c, { requireCsrfOnSession: true });
    if (!precheck.ok) {
      return c.json({ error: precheck.error, message: precheck.message }, precheck.status);
    }

    const body = await c.req.json().catch(() => ({}));
    const bodyTxid =
      body && typeof body === 'object' && typeof (body as Record<string, unknown>).txid === 'string'
        ? String((body as Record<string, unknown>).txid).trim()
        : '';

    const db = c.env.DB;
    const auth = c.get('auth');
    const cfg = c.get('runtimeConfig');
    const piClient = getPiClient(c);
    const paymentKey = c.req.param('piPaymentId');

    const payment = await db
      .prepare('SELECT * FROM payments WHERE pi_payment_id = ? OR id = ?')
      .bind(paymentKey, paymentKey)
      .first<Record<string, unknown>>();
    if (!payment) return respondMissingProtectedResource(c, 'PAYMENT_NOT_FOUND');

    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(String(payment.order_id)).first<Record<string, unknown>>();
    if (!order) return respondMissingProtectedResource(c, 'ORDER_NOT_FOUND');

    const authz = await authorizeOrderAccess(c, order, { requireCsrfOnSession: true });
    if (!authz.authorized) {
      return c.json({ error: authz.error, message: authz.message }, authz.status);
    }

    try {
      let piDto = await piClient.getPayment(String(payment.pi_payment_id));
      validateLivePiPaymentDto(piClient, piDto, String(payment.pi_payment_id), Number(payment.amount_stroops), String(payment.payer_pi_uid || ''), String(payment.order_id));
      await persistPaymentBlockchainMetadata(db, String(payment.id), piDto);

      let reconciledStatus = String(payment.status);
      let localSettlementStatus = String(payment.local_settlement_status || 'NONE');
      let actionTaken = 'NO_CHANGE';

      const settlementIncomplete =
        localSettlementStatus === 'PI_COMPLETE_CONFIRMED' || localSettlementStatus === 'RECOVERY_REQUIRED';

      // Interrupted payment recovery: blockchain tx is verified on Pi Platform, but server /complete was interrupted before finishing.
      const needsServerCompletion =
        piDto.status.transaction_verified &&
        !piDto.status.developer_completed &&
        !piDto.status.cancelled &&
        !piDto.status.user_cancelled &&
        payment.status !== PaymentStatus.CANCELLED;

      if (needsServerCompletion) {
        const candidateTxid = String(piDto.transaction?.txid || bodyTxid || payment.pi_txid || '').trim();
        if (candidateTxid.length >= 12) {
          try {
            piDto = await piClient.completePayment(String(payment.pi_payment_id), candidateTxid);
          } catch (completeErr) {
            const recheckDto = await piClient.getPayment(String(payment.pi_payment_id)).catch(() => null);
            if (
              recheckDto &&
              recheckDto.status?.developer_completed &&
              recheckDto.status?.transaction_verified &&
              recheckDto.transaction?.txid === candidateTxid
            ) {
              piDto = recheckDto;
            } else {
              throw completeErr;
            }
          }
          validateLivePiPaymentDto(
            piClient,
            piDto,
            String(payment.pi_payment_id),
            Number(payment.amount_stroops),
            String(payment.payer_pi_uid || ''),
            String(payment.order_id),
            candidateTxid
          );
        }
      }

      if (
        piDto.status.developer_completed &&
        piDto.status.transaction_verified &&
        (payment.status !== PaymentStatus.COMPLETED || settlementIncomplete)
      ) {
        const resolvedTxid = String(piDto.transaction?.txid || bodyTxid || payment.pi_txid || '').trim();
        if (!resolvedTxid) {
          throw new Error('Pi API verified completion without a blockchain transaction ID.');
        }

        const existingTxid = await db
          .prepare('SELECT id FROM payments WHERE pi_txid = ? AND id != ?')
          .bind(resolvedTxid, String(payment.id))
          .first();
        if (existingTxid) {
          return c.json(
            { error: 'DUPLICATE_TXID_BLOCKED', message: 'Blockchain transaction ID already bound to another payment' },
            409
          );
        }

        await db
          .prepare(
            `UPDATE payments
             SET pi_txid = ?,
                 verified_by_pi_api = 1,
                 pi_completed_at = COALESCE(pi_completed_at, datetime('now')),
                 local_settlement_status = CASE
                   WHEN local_settlement_status = 'RECOVERY_REQUIRED' THEN 'RECOVERY_REQUIRED'
                   ELSE 'PI_COMPLETE_CONFIRMED'
                 END,
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(resolvedTxid, String(payment.id))
          .run();

        try {
          const settled = await settleCompletedPaymentLocally({
            db,
            cfg,
            piClient,
            payment,
            order,
            txid: resolvedTxid,
            actorUserId: auth?.userId,
            actorRole: auth?.role,
            ipAddress: getClientIp(c.req.raw.headers),
            eventSource: 'PI_RECONCILE_RECOVERY',
            auditAction: 'PAYMENT_RECONCILED_COMPLETED',
          });

          if (!settled.alreadySettled) {
            runInBackground(
              c,
              dispatchMerchantWebhook(
                c.env,
                cfg,
                String(settled.merchant.id),
                'payment.completed',
                {
                  paymentId: payment.id,
                  piPaymentId: String(payment.pi_payment_id),
                  txid: resolvedTxid,
                  orderId: order.id,
                  orderReference: order.order_reference,
                  externalOrderId: order.external_order_id,
                  amountPi: stroopsToPi(Number(payment.amount_stroops)),
                  status: PaymentStatus.COMPLETED,
                },
                { preferQueue: Boolean(c.env.WEBHOOK_QUEUE) }
              )
            );
          }

          reconciledStatus = PaymentStatus.COMPLETED;
          localSettlementStatus = 'SETTLED';
          actionTaken = needsServerCompletion ? 'COMPLETED_AND_RECOVERED' : 'RECOVERED_COMPLETED';
        } catch (settleErr) {
          const settleMsg = settleErr instanceof Error ? settleErr.message : 'Recovery settlement error';
          await db
            .prepare(
              `UPDATE payments
               SET local_settlement_status = 'RECOVERY_REQUIRED',
                   recovery_attempts = recovery_attempts + 1,
                   last_recovery_error = ?,
                   updated_at = datetime('now')
               WHERE id = ? AND local_settlement_status != 'SETTLED'`
            )
            .bind(settleMsg.slice(0, 500), String(payment.id))
            .run();

          const isInventoryConflict =
            settleMsg.includes('CHECK constraint failed') || settleMsg.includes('INSUFFICIENT_INVENTORY');
          return c.json(
            {
              error: isInventoryConflict ? 'INSUFFICIENT_INVENTORY' : 'LOCAL_SETTLEMENT_RECOVERY_REQUIRED',
              recoveryRequired: true,
              message: settleMsg,
            },
            isInventoryConflict ? 409 : 503
          );
        }
      } else if (
        (piDto.status.cancelled || piDto.status.user_cancelled) &&
        (payment.status === PaymentStatus.PENDING || payment.status === PaymentStatus.APPROVED)
      ) {
        const auditStmt = await buildAuditInsertStatement(db, {
          actorUserId: auth?.userId,
          actorRole: auth?.role,
          action: 'PAYMENT_RECONCILED_CANCELLED',
          entityType: 'payment',
          entityId: String(payment.id),
          natureOfChange: `Reconciled payment ${String(payment.pi_payment_id)} as CANCELLED from Pi API`,
          ipAddress: getClientIp(c.req.raw.headers),
        });
        await db.batch([
          db.prepare("UPDATE payments SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?").bind(String(payment.id)),
          db.prepare("UPDATE orders SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?").bind(String(payment.order_id)),
          db
            .prepare(
              `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
               VALUES (?, ?, ?, 'CANCELLED', 'PI_RECONCILE', ?)`
            )
            .bind(
              generateId('pev'),
              String(payment.id),
              String(payment.status),
              JSON.stringify({ userCancelled: piDto.status.user_cancelled, cancelled: piDto.status.cancelled })
            ),
          auditStmt.statement,
        ]);
        try {
          const heldRows = await db
            .prepare("SELECT id, product_id, quantity FROM inventory_reservations WHERE order_id = ? AND status = 'RESERVED'")
            .bind(String(payment.order_id))
            .all<{ id: string; product_id: string; quantity: number }>();
          const releaseBatch: D1PreparedStatement[] = [
            db
              .prepare("UPDATE orders SET lifecycle_stage = 'CANCELLED', cancelled_reason = 'Cancelled during Pi reconciliation', updated_at = datetime('now') WHERE id = ?")
              .bind(String(payment.order_id)),
            db
              .prepare(
                `INSERT INTO order_timeline_events (id, order_id, stage, title, description, actor_type)
                 VALUES (?, ?, 'CANCELLED', 'Order Cancelled', 'Payment was cancelled in Pi Wallet and reconciled.', 'SYSTEM')`
              )
              .bind(generateId('ote'), String(payment.order_id)),
          ];
          for (const hr of heldRows.results || []) {
            releaseBatch.push(
              db
                .prepare("UPDATE inventory_reservations SET status = 'RELEASED', updated_at = datetime('now') WHERE id = ? AND status = 'RESERVED'")
                .bind(hr.id),
              db
                .prepare(
                  `UPDATE inventory
                   SET quantity_available = quantity_available + ?,
                       reserved_quantity = MAX(0, reserved_quantity - ?),
                       updated_at = datetime('now')
                   WHERE product_id = ?`
                )
                .bind(hr.quantity, hr.quantity, hr.product_id)
            );
          }
          await db.batch(releaseBatch);
        } catch (err) {
          if (!isMissingSchemaError(err)) throw err;
        }
        reconciledStatus = PaymentStatus.CANCELLED;
        actionTaken = 'MARKED_CANCELLED';
      } else if (piDto.status.developer_approved && payment.status === PaymentStatus.PENDING) {
        const auditStmt = await buildAuditInsertStatement(db, {
          actorUserId: auth?.userId,
          actorRole: auth?.role,
          action: 'PAYMENT_RECONCILED_APPROVED',
          entityType: 'payment',
          entityId: String(payment.id),
          natureOfChange: `Reconciled payment ${String(payment.pi_payment_id)} as APPROVED from Pi API`,
          ipAddress: getClientIp(c.req.raw.headers),
        });
        await db.batch([
          db
            .prepare("UPDATE payments SET status = 'APPROVED', approved_at = COALESCE(approved_at, datetime('now')), updated_at = datetime('now') WHERE id = ?")
            .bind(String(payment.id)),
          db
            .prepare(
              `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
               VALUES (?, ?, 'PENDING', 'APPROVED', 'PI_RECONCILE', ?)`
            )
            .bind(generateId('pev'), String(payment.id), JSON.stringify({ developerApproved: true })),
          auditStmt.statement,
        ]);
        reconciledStatus = PaymentStatus.APPROVED;
        actionTaken = 'MARKED_APPROVED';
      }

      await persistPaymentBlockchainMetadata(db, String(payment.id), piDto);

      return c.json({
        reconciled: true,
        actionTaken,
        localStatus: reconciledStatus,
        localSettlementStatus,
        piStatus: piDto.status,
        txid: piDto.transaction?.txid ?? payment.pi_txid ?? null,
        transactionVerified: Boolean(piDto.status.transaction_verified),
        senderAddress: piDto.from_address ?? payment.sender_address ?? null,
        receiverAddress: piDto.to_address ?? payment.receiver_address ?? null,
        piDirection: piDto.direction ?? payment.pi_direction ?? 'user_to_app',
      });
    } catch (err) {
      return c.json(
        { error: 'RECONCILE_FAILED', message: err instanceof Error ? err.message : 'Unable to reconcile with Pi API' },
        400
      );
    }
  });

  app.get('/history/me', requireAuth, async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const runPaymentsQuery = async () => {
      try {
        return await db
          .prepare(
            `SELECT p.*, o.order_reference, o.status as order_status,
                    o.lifecycle_stage as order_lifecycle_stage,
                    o.estimated_delivery_at as order_estimated_delivery_at,
                    m.business_name,
                    m.pi_app_wallet_public as recipient_address,
                    m.support_email as merchant_support_email,
                    (SELECT t.id FROM transactions t WHERE t.payment_id = p.id AND t.tx_type = 'PAYMENT_CAPTURE' LIMIT 1) as transaction_id,
                    COALESCE(tn.label, '') as private_label,
                    COALESCE(tn.note, '') as private_note,
                    d.id as dispute_id,
                    d.status as dispute_status,
                    d.reason_category as dispute_reason_category,
                    d.description as dispute_description,
                    d.evidence_json as dispute_evidence_json,
                    d.merchant_response as dispute_merchant_response,
                    d.updated_at as dispute_updated_at,
                    sp.status as seller_payout_status,
                    sp.payout_txid as seller_payout_txid,
                    sp.verified_at as seller_payout_verified_at,
                    os.carrier as shipment_carrier,
                    os.tracking_number as shipment_tracking_number,
                    os.tracking_url as shipment_tracking_url,
                    os.estimated_delivery_at as shipment_eta,
                    rr.id as return_id,
                    rr.status as return_status,
                    rr.eligibility_status as return_eligibility_status,
                    ref.id as refund_id,
                    ref.status as refund_status
             FROM payments p
             JOIN orders o ON o.id = p.order_id
             JOIN merchants m ON m.id = p.merchant_id
             LEFT JOIN transaction_notes tn ON tn.payment_id = p.id AND tn.user_id = ?
             LEFT JOIN disputes d ON d.payment_id = p.id
             LEFT JOIN seller_payouts sp ON sp.payment_id = p.id
             LEFT JOIN order_shipments os ON os.order_id = o.id
             LEFT JOIN return_requests rr ON rr.order_id = o.id
             LEFT JOIN refunds ref ON ref.payment_id = p.id
             WHERE o.buyer_user_id = ? OR (? != '' AND LOWER(o.buyer_email) = LOWER(?))
             ORDER BY p.created_at DESC
             LIMIT 50`
          )
          .bind(auth.userId, auth.userId, auth.email || '', auth.email || '')
          .all<Record<string, unknown>>();
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        return await db
          .prepare(
            `SELECT p.*, o.order_reference, o.status as order_status, m.business_name,
                    m.pi_app_wallet_public as recipient_address,
                    m.support_email as merchant_support_email,
                    (SELECT t.id FROM transactions t WHERE t.payment_id = p.id AND t.tx_type = 'PAYMENT_CAPTURE' LIMIT 1) as transaction_id,
                    COALESCE(tn.label, '') as private_label,
                    COALESCE(tn.note, '') as private_note,
                    d.id as dispute_id,
                    d.status as dispute_status,
                    d.reason_category as dispute_reason_category,
                    d.description as dispute_description,
                    d.evidence_json as dispute_evidence_json,
                    d.merchant_response as dispute_merchant_response,
                    d.updated_at as dispute_updated_at
             FROM payments p
             JOIN orders o ON o.id = p.order_id
             JOIN merchants m ON m.id = p.merchant_id
             LEFT JOIN transaction_notes tn ON tn.payment_id = p.id AND tn.user_id = ?
             LEFT JOIN disputes d ON d.payment_id = p.id
             WHERE o.buyer_user_id = ? OR (? != '' AND LOWER(o.buyer_email) = LOWER(?))
             ORDER BY p.created_at DESC
             LIMIT 50`
          )
          .bind(auth.userId, auth.userId, auth.email || '', auth.email || '')
          .all<Record<string, unknown>>();
      }
    };

    const [paymentsRes, favoritesRes] = await Promise.all([
      runPaymentsQuery(),
      db
        .prepare(
          `SELECT id, wallet_address, label, merchant_id, business_name, created_at
           FROM favorite_wallets
           WHERE user_id = ?
           ORDER BY created_at DESC`
        )
        .bind(auth.userId)
        .all<Record<string, unknown>>(),
    ]);

    const favorites = favoritesRes.results || [];
    const favoriteSet = new Set(favorites.map((f) => String(f.wallet_address).toLowerCase()));

    return c.json({
      payments: (paymentsRes.results || []).map((r) => {
        const addr = String(r.recipient_address || r.merchant_support_email || '');
        return {
          ...r,
          amountPi: stroopsToPi(Number(r.amount_stroops)),
          is_favorite_wallet: addr ? favoriteSet.has(addr.toLowerCase()) : false,
        };
      }),
      favorites,
    });
  });

  app.get('/favorites', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const res = await c.env.DB
      .prepare(
        `SELECT id, wallet_address, label, merchant_id, business_name, created_at
         FROM favorite_wallets
         WHERE user_id = ?
         ORDER BY created_at DESC`
      )
      .bind(auth.userId)
      .all();
    return c.json({ favorites: res.results || [] });
  });

  app.post('/favorites', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        walletAddress: z.string().trim().min(3).max(160),
        label: z.string().trim().max(80).default(''),
        merchantId: z.string().trim().max(80).optional(),
        businessName: z.string().trim().max(150).default(''),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const { walletAddress, label, merchantId, businessName } = parsed.data;
    const existing = await db
      .prepare('SELECT id FROM favorite_wallets WHERE user_id = ? AND LOWER(wallet_address) = LOWER(?)')
      .bind(auth.userId, walletAddress)
      .first<{ id: string }>();

    if (existing) {
      await db
        .prepare(
          `UPDATE favorite_wallets
           SET label = COALESCE(NULLIF(?, ''), label),
               business_name = COALESCE(NULLIF(?, ''), business_name)
           WHERE id = ?`
        )
        .bind(label, businessName, existing.id)
        .run();
      const updated = await db.prepare('SELECT * FROM favorite_wallets WHERE id = ?').bind(existing.id).first();
      return c.json({ favorite: updated, favorited: true });
    }

    const id = generateId('fav');
    await db
      .prepare(
        `INSERT INTO favorite_wallets (id, user_id, wallet_address, label, merchant_id, business_name)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(id, auth.userId, walletAddress, label || businessName || 'Saved Wallet', merchantId || null, businessName)
      .run();

    const created = await db.prepare('SELECT * FROM favorite_wallets WHERE id = ?').bind(id).first();
    return c.json({ favorite: created, favorited: true }, 201);
  });

  app.post('/favorites/toggle', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        walletAddress: z.string().trim().min(3).max(160),
        label: z.string().trim().max(80).default(''),
        merchantId: z.string().trim().max(80).optional(),
        businessName: z.string().trim().max(150).default(''),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const { walletAddress, label, merchantId, businessName } = parsed.data;
    const existing = await db
      .prepare('SELECT id FROM favorite_wallets WHERE user_id = ? AND LOWER(wallet_address) = LOWER(?)')
      .bind(auth.userId, walletAddress)
      .first<{ id: string }>();

    if (existing) {
      await db.prepare('DELETE FROM favorite_wallets WHERE id = ?').bind(existing.id).run();
      return c.json({ favorited: false, walletAddress });
    }

    const id = generateId('fav');
    await db
      .prepare(
        `INSERT INTO favorite_wallets (id, user_id, wallet_address, label, merchant_id, business_name)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(id, auth.userId, walletAddress, label || businessName || 'Saved Wallet', merchantId || null, businessName)
      .run();
    const created = await db.prepare('SELECT * FROM favorite_wallets WHERE id = ?').bind(id).first();
    return c.json({ favorited: true, favorite: created, walletAddress }, 201);
  });

  app.delete('/favorites/:walletAddress', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const walletAddress = decodeURIComponent(c.req.param('walletAddress') || '').trim();
    if (!walletAddress) return c.json({ error: 'VALIDATION_ERROR' }, 400);
    const info = await c.env.DB
      .prepare('DELETE FROM favorite_wallets WHERE user_id = ? AND LOWER(wallet_address) = LOWER(?)')
      .bind(auth.userId, walletAddress)
      .run();
    return c.json({ removed: (info.meta.changes || 0) > 0, walletAddress });
  });

  app.put('/:paymentId/note', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        label: z.string().trim().max(60).default(''),
        note: z.string().trim().max(500).default(''),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const owned = await db
      .prepare(
        `SELECT p.id
         FROM payments p
         JOIN orders o ON o.id = p.order_id
         WHERE p.id = ? AND (o.buyer_user_id = ? OR (? != '' AND LOWER(o.buyer_email) = LOWER(?)))`
      )
      .bind(c.req.param('paymentId'), auth.userId, auth.email || '', auth.email || '')
      .first<{ id: string }>();

    if (!owned) {
      return c.json({ error: 'PAYMENT_NOT_FOUND', message: 'Transaction not found for this account.' }, 404);
    }

    const { label, note } = parsed.data;
    if (!label && !note) {
      await db.prepare('DELETE FROM transaction_notes WHERE user_id = ? AND payment_id = ?').bind(auth.userId, owned.id).run();
      return c.json({ paymentId: owned.id, privateLabel: '', privateNote: '' });
    }

    const existing = await db
      .prepare('SELECT id FROM transaction_notes WHERE user_id = ? AND payment_id = ?')
      .bind(auth.userId, owned.id)
      .first<{ id: string }>();

    if (existing) {
      await db
        .prepare("UPDATE transaction_notes SET label = ?, note = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(label, note, existing.id)
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO transaction_notes (id, user_id, payment_id, label, note)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(generateId('tnote'), auth.userId, owned.id, label, note)
        .run();
    }

    return c.json({ paymentId: owned.id, privateLabel: label, privateNote: note });
  });

  app.get('/:piPaymentId', async (c) => {
    const precheck = await precheckOrderOrPaymentCredentials(c);
    if (!precheck.ok) {
      return c.json({ error: precheck.error, message: precheck.message }, precheck.status);
    }

    const db = c.env.DB;
    const auth = c.get('auth');
    const idOrPiId = c.req.param('piPaymentId');

    const payment = await db
      .prepare(
        `SELECT p.*, o.order_reference, o.external_order_id, o.status as order_status, o.buyer_user_id, o.buyer_email, m.business_name
         FROM payments p
         JOIN orders o ON o.id = p.order_id
         JOIN merchants m ON m.id = p.merchant_id
         WHERE p.pi_payment_id = ? OR p.id = ?`
      )
      .bind(idOrPiId, idOrPiId)
      .first<Record<string, unknown>>();

    if (!payment) return respondMissingProtectedResource(c, 'PAYMENT_NOT_FOUND');

    const authz = await authorizeOrderAccess(c, {
      id: payment.order_id,
      merchant_id: payment.merchant_id,
      buyer_user_id: payment.buyer_user_id,
      buyer_email: payment.buyer_email,
    });
    if (!authz.authorized) {
      return c.json({ error: authz.error, message: authz.message }, authz.status);
    }

    const [eventsRes, sellerPayout] = await Promise.all([
      db
        .prepare('SELECT * FROM payment_events WHERE payment_id = ? ORDER BY created_at ASC')
        .bind(String(payment.id))
        .all(),
      db
        .prepare('SELECT * FROM seller_payouts WHERE payment_id = ? LIMIT 1')
        .bind(String(payment.id))
        .first<Record<string, unknown>>()
        .catch((err) => {
          if (isMissingSchemaError(err)) return null;
          throw err;
        }),
    ]);

    const isPrivilegedViewer =
      Boolean(auth) &&
      (auth!.role === 'ADMIN' ||
        auth!.role === 'SUPER_ADMIN' ||
        (auth!.merchantId && auth!.merchantId === String(payment.merchant_id)) ||
        (payment.buyer_user_id && auth!.userId === String(payment.buyer_user_id)) ||
        matchesAuthBuyerEmail(payment.buyer_email, auth!.email));

    const safePayment = { ...payment };
    delete safePayment.buyer_user_id;
    delete safePayment.buyer_email;
    if (!isPrivilegedViewer) {
      delete safePayment.payer_pi_uid;
    }

    return c.json({
      payment: {
        ...safePayment,
        amountPi: stroopsToPi(Number(payment.amount_stroops)),
      },
      events: eventsRes.results || [],
      sellerPayout: sellerPayout
        ? {
            ...sellerPayout,
            grossPi: stroopsToPi(Number(sellerPayout.gross_stroops || 0)),
            commissionPi: stroopsToPi(Number(sellerPayout.commission_stroops || 0)),
            netPayoutPi: stroopsToPi(Number(sellerPayout.net_payout_stroops || 0)),
          }
        : null,
    });
  });

  app.post('/refunds', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ orderId: z.string().min(4), reason: z.string().trim().min(5).max(500) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const cfg = c.get('runtimeConfig');
    const piClient = getPiClient(c);

    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(parsed.data.orderId).first<Record<string, unknown>>();
    if (!order) return c.json({ error: 'ORDER_NOT_FOUND' }, 404);

    const isOwner =
      (order.buyer_user_id && String(order.buyer_user_id) === auth.userId) ||
      matchesAuthBuyerEmail(order.buyer_email, auth.email) ||
      (auth.merchantId && String(order.merchant_id) === auth.merchantId);

    if (!isOwner && auth.role !== 'ADMIN' && auth.role !== 'SUPER_ADMIN') {
      return c.json({ error: 'FORBIDDEN', message: 'Only the buyer or merchant on this order may request a refund.' }, 403);
    }

    const payment = await db
      .prepare("SELECT * FROM payments WHERE order_id = ? AND status = 'COMPLETED'")
      .bind(String(order.id))
      .first<Record<string, unknown>>();
    if (!payment) {
      return c.json(
        { error: 'NO_COMPLETED_PAYMENT', message: 'Refunds can only be requested on verified completed payments' },
        400
      );
    }

    const existingRefund = await db.prepare('SELECT id FROM refunds WHERE payment_id = ?').bind(String(payment.id)).first();
    if (existingRefund) {
      return c.json({ error: 'REFUND_ALREADY_REQUESTED', message: 'A refund request already exists for this payment.' }, 409);
    }

    const [merchant, settings] = await Promise.all([
      db.prepare('SELECT user_id FROM merchants WHERE id = ?').bind(String(order.merchant_id)).first<{ user_id: string }>(),
      getComplianceSettings(db, cfg, piClient),
    ]);

    const refundId = generateId('ref');
    const note = settings.custodialA2uEnabled
      ? 'Queued for Pi App-to-User (A2U) refund settlement'
      : 'Merchant direct-refund review required (automated custodial A2U payouts disabled pending KYB/Mainnet approval)';

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'REFUND_REQUESTED',
      entityType: 'refund',
      entityId: refundId,
      natureOfChange: `Requested refund of ${stroopsToPi(Number(payment.amount_stroops))} Pi for order ${String(order.order_reference)}`,
      metadata: {
        orderId: String(order.id),
        orderReference: String(order.order_reference),
        amountStroops: Number(payment.amount_stroops),
      },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO refunds (id, payment_id, order_id, merchant_id, requested_by_user_id, amount_stroops, reason, status, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'REFUND_PENDING', ?)`
        )
        .bind(refundId, String(payment.id), String(order.id), String(order.merchant_id), auth.userId, Number(payment.amount_stroops), parsed.data.reason, note),
      db.prepare("UPDATE payments SET status = 'REFUND_PENDING', updated_at = datetime('now') WHERE id = ?").bind(String(payment.id)),
      db.prepare("UPDATE orders SET status = 'REFUND_PENDING', updated_at = datetime('now') WHERE id = ?").bind(String(order.id)),
    ];

    if (merchant) {
      statements.push(
        db
          .prepare(
            `INSERT INTO notifications (id, user_id, category, title, body, is_read)
             VALUES (?, ?, 'REFUND', ?, ?, 0)`
          )
          .bind(
            generateId('ntf'),
            merchant.user_id,
            `Refund Requested: Order ${String(order.order_reference)}`,
            `${getActorLabel(auth)} requested a refund of ${stroopsToPi(Number(payment.amount_stroops))} Pi. Reason: ${parsed.data.reason.slice(0, 140)}`
          )
      );
    }
    statements.push(auditStmt.statement);

    await db.batch(statements);

    return c.json(
      {
        refundId,
        status: 'REFUND_PENDING',
        automatedA2uEnabled: settings.custodialA2uEnabled,
        note,
      },
      201
    );
  });

  app.post('/disputes', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        orderId: z.string().min(4),
        reasonCategory: z.enum([
          'NON_DELIVERY',
          'SIGNIFICANTLY_NOT_AS_DESCRIBED',
          'UNAUTHORIZED_CHARGE',
          'SERVICE_INCOMPLETE',
        ]),
        description: z.string().trim().min(10).max(2000),
        evidence: z.string().trim().max(4000).optional(),
        evidenceUrls: z.array(z.string().trim().max(500)).max(5).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const cfg = c.get('runtimeConfig');

    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(parsed.data.orderId).first<Record<string, unknown>>();
    if (!order) return c.json({ error: 'ORDER_NOT_FOUND' }, 404);

    const isBuyerOwner =
      (order.buyer_user_id && String(order.buyer_user_id) === auth.userId) ||
      matchesAuthBuyerEmail(order.buyer_email, auth.email);
    if (!isBuyerOwner) {
      return c.json({ error: 'FORBIDDEN', message: 'Only the buyer on this order can open a dispute.' }, 403);
    }

    const payment = await db.prepare('SELECT * FROM payments WHERE order_id = ?').bind(String(order.id)).first<Record<string, unknown>>();
    if (!payment || payment.status !== 'COMPLETED') {
      return c.json({ error: 'DISPUTE_REQUIRES_COMPLETED_PAYMENT' }, 400);
    }

    const existingDispute = await db.prepare('SELECT id FROM disputes WHERE payment_id = ?').bind(String(payment.id)).first();
    if (existingDispute) {
      return c.json(
        { error: 'DISPUTE_ALREADY_EXISTS', message: 'A dispute has already been submitted for this transaction.' },
        409
      );
    }

    const evidenceItems: Array<{ type: string; content: string; submittedAt: string }> = [];
    const nowIso = new Date().toISOString();
    if (parsed.data.evidence && parsed.data.evidence.length > 0) {
      evidenceItems.push({ type: 'BUYER_STATEMENT_EVIDENCE', content: parsed.data.evidence, submittedAt: nowIso });
    }
    for (const ref of parsed.data.evidenceUrls || []) {
      const trimmed = ref.trim();
      if (trimmed) {
        const urlCheck = isSafeEvidenceRefOrUrl(trimmed);
        if (!urlCheck.valid) {
          return c.json({ error: 'INVALID_EVIDENCE_URL', message: urlCheck.reason }, 400);
        }
        evidenceItems.push({ type: 'SUPPORTING_REFERENCE', content: trimmed, submittedAt: nowIso });
      }
    }

    const merchant = await db
      .prepare('SELECT id, user_id, business_name FROM merchants WHERE id = ?')
      .bind(String(order.merchant_id))
      .first<{ id: string; user_id: string; business_name: string }>();

    const disputeId = generateId('dsp');
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ORDER_DISPUTED',
      entityType: 'dispute',
      entityId: disputeId,
      natureOfChange: `Buyer disputed order ${String(order.order_reference)} (${parsed.data.reasonCategory})`,
      metadata: {
        orderId: String(order.id),
        orderReference: String(order.order_reference),
        reasonCategory: parsed.data.reasonCategory,
        evidenceCount: evidenceItems.length,
      },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO disputes (id, order_id, payment_id, buyer_user_id, merchant_id, reason_category, description, evidence_json, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')`
        )
        .bind(
          disputeId,
          String(order.id),
          String(payment.id),
          auth.userId,
          String(order.merchant_id),
          parsed.data.reasonCategory,
          parsed.data.description,
          JSON.stringify(evidenceItems)
        ),
      db.prepare("UPDATE payments SET status = 'DISPUTED', updated_at = datetime('now') WHERE id = ?").bind(String(payment.id)),
      db.prepare("UPDATE orders SET status = 'DISPUTED', updated_at = datetime('now') WHERE id = ?").bind(String(order.id)),
    ];

    if (merchant) {
      statements.push(
        db
          .prepare(
            `INSERT INTO notifications (id, user_id, category, title, body, is_read)
             VALUES (?, ?, 'DISPUTE', ?, ?, 0)`
          )
          .bind(
            generateId('ntf'),
            merchant.user_id,
            `Dispute Opened: Order ${String(order.order_reference)}`,
            `Buyer ${getActorLabel(auth)} marked payment (${stroopsToPi(Number(payment.amount_stroops))} Pi) as DISPUTED (${parsed.data.reasonCategory}). ${parsed.data.evidence ? `Evidence provided: ${parsed.data.evidence.slice(0, 160)}` : parsed.data.description.slice(0, 160)}`
          )
      );
    }
    statements.push(auditStmt.statement);

    await db.batch(statements);

    runInBackground(
      c,
      dispatchMerchantWebhook(
        c.env,
        cfg,
        String(order.merchant_id),
        'order.disputed',
        {
          disputeId,
          orderId: String(order.id),
          orderReference: String(order.order_reference),
          paymentId: String(payment.id),
          reasonCategory: parsed.data.reasonCategory,
          description: parsed.data.description,
          evidence: evidenceItems,
        },
        { preferQueue: Boolean(c.env.WEBHOOK_QUEUE) }
      )
    );

    return c.json(
      {
        disputeId,
        status: 'OPEN',
        paymentStatus: 'DISPUTED',
        merchantNotified: Boolean(merchant),
        evidenceCount: evidenceItems.length,
      },
      201
    );
  });

  app.post('/reviews', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        orderId: z.string().min(4),
        rating: z.number().int().min(1).max(5),
        comment: z.string().min(5).max(1000),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const order = await db
      .prepare("SELECT * FROM orders WHERE id = ? AND status IN ('PAID', 'FULFILLED')")
      .bind(parsed.data.orderId)
      .first<Record<string, unknown>>();

    if (!order) {
      return c.json(
        { error: 'VERIFIED_PURCHASE_REQUIRED', message: 'Reviews can only be submitted for verified paid orders.' },
        403
      );
    }

    const isOrderBuyer =
      (order.buyer_user_id && String(order.buyer_user_id) === auth.userId) ||
      matchesAuthBuyerEmail(order.buyer_email, auth.email);
    if (!isOrderBuyer) {
      return c.json(
        { error: 'FORBIDDEN', message: 'Only the verified buyer on this order may submit a review.' },
        403
      );
    }

    const existingReview = await db.prepare('SELECT id FROM reviews WHERE order_id = ?').bind(String(order.id)).first();
    if (existingReview) {
      return c.json(
        { error: 'REVIEW_ALREADY_SUBMITTED', message: 'A verified review has already been recorded for this order.' },
        409
      );
    }

    const reviewId = generateId('rev');
    await db
      .prepare(
        `INSERT INTO reviews (id, order_id, merchant_id, buyer_user_id, rating, comment, verified_purchase)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      )
      .bind(reviewId, String(order.id), String(order.merchant_id), auth.userId, parsed.data.rating, parsed.data.comment)
      .run();

    const avg = await db
      .prepare('SELECT AVG(rating) as avg_rating FROM reviews WHERE merchant_id = ?')
      .bind(String(order.merchant_id))
      .first<{ avg_rating: number }>();

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'VERIFIED_REVIEW_CREATED',
      entityType: 'review',
      entityId: reviewId,
      natureOfChange: `Verified buyer submitted ${parsed.data.rating}/5 review for merchant ${String(order.merchant_id)}`,
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare('UPDATE merchants SET reputation_avg_x100 = ? WHERE id = ?')
        .bind(Math.round((avg?.avg_rating || 0) * 100), String(order.merchant_id)),
      auditStmt.statement,
    ]);

    return c.json({ reviewId, verifiedPurchase: true }, 201);
  });

  return app;
}
