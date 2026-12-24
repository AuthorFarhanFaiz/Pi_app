import { Router, type Request } from 'express';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { PiNetworkClient } from '../../../../packages/payment-core/src/pi-network-client.ts';
import { assertValidPaymentTransition } from '../../../../packages/payment-core/src/state-machine.ts';
import { calculateCommission } from '../../../../packages/payment-core/src/commission-engine.ts';
import { stroopsToPi } from '../../../../packages/payment-core/src/decimal-money.ts';
import { evaluateTransactionRisk } from '../../../../packages/security/src/risk-engine.ts';
import {
  hmacSha256Hex,
  inspectAndVerifyGuestCheckoutToken,
  isSafeEvidenceRefOrUrl,
  timingSafeStringEqual,
  verifyGuestCheckoutToken,
} from '../../../../packages/security/src/crypto.ts';
import {
  MerchantVerificationStatus,
  PaymentStatus,
  PlanTier,
} from '../../../../packages/shared/src/types.ts';
import { getSessionSecret } from '../config/env.ts';
import {
  checkHighValueWebAuthnRequirement,
  requireAuth,
  writeAuditLog,
} from '../middleware/security.ts';
import { dispatchMerchantWebhook } from '../services/webhook-dispatcher.ts';

function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table|no such column|has no column named/i.test(msg);
}

export function createPaymentsRouter(
  db: Database.Database,
  piClient: PiNetworkClient = new PiNetworkClient()
): Router {
  const router = Router();

  function persistPaymentBlockchainMetadata(
    paymentId: string,
    piDto: { from_address?: string | null; to_address?: string | null; direction?: string | null } | null | undefined
  ) {
    if (!piDto) return;
    const senderAddress = piDto.from_address ? String(piDto.from_address).trim() || null : null;
    const receiverAddress = piDto.to_address ? String(piDto.to_address).trim() || null : null;
    const piDirection = piDto.direction ? String(piDto.direction).trim() || 'user_to_app' : 'user_to_app';
    try {
      db.prepare(
        `UPDATE payments
         SET sender_address = COALESCE(?, sender_address),
             receiver_address = COALESCE(?, receiver_address),
             pi_direction = COALESCE(?, pi_direction),
             updated_at = datetime('now')
         WHERE id = ?`
      ).run(senderAddress, receiverAddress, piDirection, paymentId);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
  }

  function ensureSellerPayoutLedgerRow(params: {
    merchant: Record<string, unknown>;
    payment: Record<string, unknown>;
    order: Record<string, unknown>;
    commission: { grossStroops: number; feeStroops: number; netSellerStroops: number };
  }) {
    const { merchant, payment, order, commission } = params;
    const paymentId = String(payment.id);
    const networkEnv = payment.network_environment === 'MAINNET' ? 'MAINNET' : 'TESTNET';
    const destWallet = merchant.pi_app_wallet_public ? String(merchant.pi_app_wallet_public).trim() || null : null;
    try {
      db.prepare(
        `INSERT OR IGNORE INTO seller_payouts (
           id, merchant_id, order_id, payment_id, network_environment,
           gross_stroops, commission_stroops, net_payout_stroops,
           destination_wallet, payout_method, status, idempotency_key, notes
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'A2U_DISABLED_PENDING_ELIGIBILITY', 'UNPAID_LEDGER_ACCRUED', ?, ?)`
      ).run(
        `payo_${crypto.randomUUID().replace(/-/g, '')}`,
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
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
  }

  function getComplianceSettings() {
    const rows = db.prepare('SELECT key, value FROM system_settings').all() as Array<{ key: string; value: string }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    return {
      highValueEnabled: (map.get('high_value_payments_enabled') || process.env.ENABLE_HIGH_VALUE_PAYMENTS) === 'true',
      highValueThresholdStroops: Number(map.get('high_value_threshold_stroops') || process.env.HIGH_VALUE_THRESHOLD_STROOPS || 10_000_000_000),
      singleTxMaxStroops: Number(process.env.SINGLE_TX_MAX_STROOPS || 50_000_000_000),
      manualReviewThresholdStroops: Number(process.env.REQUIRE_MANUAL_REVIEW_ABOVE_STROOPS || 5_000_000_000),
      custodialA2uEnabled: (map.get('custodial_a2u_payouts_enabled') || process.env.ENABLE_CUSTODIAL_A2U_PAYOUTS) === 'true',
      networkMode:
        piClient.getMode() !== 'testnet_sandbox'
          ? piClient.getMode()
          : (map.get('pi_network_mode') || process.env.PI_NETWORK_MODE || 'testnet_sandbox'),
    };
  }

  function hasApiKeyMerchantMismatch(req: Request, targetMerchantId: string): boolean {
    return (
      Boolean(req.auth) &&
      req.auth!.authType === 'API_KEY' &&
      Boolean(req.auth!.merchantId) &&
      req.auth!.merchantId !== targetMerchantId
    );
  }

  function matchesAuthBuyerEmail(orderBuyerEmail: unknown, authEmail: string | null | undefined): boolean {
    const orderEmail = String(orderBuyerEmail || '').trim().toLowerCase();
    const userEmail = String(authEmail || '').trim().toLowerCase();
    return Boolean(orderEmail && userEmail && orderEmail === userEmail);
  }

  function getActorLabel(req: Request): string {
    if (!req.auth) return 'Buyer';
    if (req.auth.email) return req.auth.email;
    if (req.auth.piUsername) return `@${req.auth.piUsername}`;
    return req.auth.userId;
  }

  function hasBuyerSessionOrderMismatch(req: Request, order: Record<string, unknown>): boolean {
    if (!req.auth || req.auth.authType !== 'SESSION' || req.auth.role !== 'BUYER') {
      return false;
    }
    if (order.buyer_user_id && String(order.buyer_user_id) !== req.auth.userId) {
      return true;
    }
    if (!order.buyer_user_id && order.buyer_email && !matchesAuthBuyerEmail(order.buyer_email, req.auth.email)) {
      return true;
    }
    return false;
  }

  function extractGuestCheckoutToken(req: Request): string {
    return (
      (typeof req.headers['x-guest-checkout-token'] === 'string'
        ? req.headers['x-guest-checkout-token'].trim()
        : '') ||
      (typeof req.query.guestCheckoutToken === 'string' ? req.query.guestCheckoutToken.trim() : '')
    );
  }

  function precheckOrderOrPaymentCredentials(
    req: Request,
    options: { requireCsrfOnSession?: boolean } = {}
  ):
    | { ok: true; via: 'GUEST_TOKEN' | 'AUTH'; tokenOrderId?: string }
    | { ok: false; status: 401 | 403 | 503; error: string; message: string } {
    const rawGuestToken = extractGuestCheckoutToken(req);

    if (rawGuestToken) {
      const inspected = inspectAndVerifyGuestCheckoutToken(rawGuestToken, getSessionSecret());
      if (inspected.valid && inspected.orderId) {
        return { ok: true, via: 'GUEST_TOKEN', tokenOrderId: inspected.orderId };
      }
      if (!req.auth) {
        return {
          ok: false,
          status: 401,
          error: 'INVALID_CHECKOUT_TOKEN',
          message: 'Guest checkout token is invalid or expired.',
        };
      }
    }

    if (!req.auth) {
      if (req.sessionAuthError === 'AUTH_SERVICE_UNAVAILABLE') {
        return {
          ok: false,
          status: 503,
          error: 'AUTH_SERVICE_UNAVAILABLE',
          message: 'Unable to verify session right now. Please retry shortly.',
        };
      }
      if (req.sessionAuthError === 'SESSION_IDLE_EXPIRED') {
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

    if (options.requireCsrfOnSession && req.auth.authType === 'SESSION') {
      const csrfHeader = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '';
      if (!csrfHeader || !req.auth.csrfToken || !timingSafeStringEqual(csrfHeader, req.auth.csrfToken)) {
        return {
          ok: false,
          status: 403,
          error: 'CSRF_VALIDATION_FAILED',
          message: 'Invalid or missing X-CSRF-Token header',
        };
      }
      if (req.auth.sessionId && csrfHeader.includes('.')) {
        const [nonce, sig] = csrfHeader.split('.');
        const expectedSig = hmacSha256Hex(getSessionSecret(), `${req.auth.sessionId}.${nonce}`).slice(0, 32);
        if (!sig || !timingSafeStringEqual(sig, expectedSig)) {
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
    req: Request,
    res: import('express').Response,
    adminErrorCode: 'ORDER_NOT_FOUND' | 'PAYMENT_NOT_FOUND'
  ) {
    if (!req.auth) {
      return res.status(401).json({
        error: 'INVALID_CHECKOUT_TOKEN',
        message: 'Guest checkout token is invalid or does not match this order.',
      });
    }
    if (req.auth.role === 'ADMIN' || req.auth.role === 'SUPER_ADMIN') {
      return res.status(404).json({ error: adminErrorCode });
    }
    return res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Order or payment belongs to another buyer or merchant account.',
    });
  }

  function authorizeOrderAccess(
    req: Request,
    order: Record<string, unknown>,
    options: { requireCsrfOnSession?: boolean } = {}
  ):
    | { authorized: true; via: 'GUEST_TOKEN' | 'AUTH' }
    | { authorized: false; status: 401 | 403; error: string; message: string } {
    if (hasApiKeyMerchantMismatch(req, String(order.merchant_id))) {
      return {
        authorized: false,
        status: 403,
        error: 'MERCHANT_SCOPE_MISMATCH',
        message: 'API key is not authorized for another merchant order.',
      };
    }

    const rawGuestToken = extractGuestCheckoutToken(req);
    if (rawGuestToken) {
      const tokenCheck = verifyGuestCheckoutToken(rawGuestToken, String(order.id), getSessionSecret());
      if (tokenCheck.valid) {
        return { authorized: true, via: 'GUEST_TOKEN' };
      }
    }

    if (!req.auth) {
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

    if (options.requireCsrfOnSession && req.auth.authType === 'SESSION') {
      const csrfHeader = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '';
      if (!csrfHeader || !req.auth.csrfToken || !timingSafeStringEqual(csrfHeader, req.auth.csrfToken)) {
        return {
          authorized: false,
          status: 403,
          error: 'CSRF_VALIDATION_FAILED',
          message: 'Invalid or missing X-CSRF-Token header',
        };
      }
      if (req.auth.sessionId && csrfHeader.includes('.')) {
        const [nonce, sig] = csrfHeader.split('.');
        const expectedSig = hmacSha256Hex(getSessionSecret(), `${req.auth.sessionId}.${nonce}`).slice(0, 32);
        if (!sig || !timingSafeStringEqual(sig, expectedSig)) {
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
      req.auth.role === 'ADMIN' ||
      req.auth.role === 'SUPER_ADMIN' ||
      (req.auth.merchantId && req.auth.merchantId === String(order.merchant_id)) ||
      (order.buyer_user_id && String(order.buyer_user_id) === req.auth.userId) ||
      (!order.buyer_user_id && order.buyer_email && matchesAuthBuyerEmail(order.buyer_email, req.auth.email));

    if (!isOwner || hasBuyerSessionOrderMismatch(req, order)) {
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
  class PaymentStateConflictError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'PaymentStateConflictError';
    }
  }

  function settleCompletedPaymentLocally(params: {
    payment: Record<string, unknown>;
    order: Record<string, unknown>;
    txid: string;
    actorUserId?: string;
    actorRole?: string;
    ipAddress?: string;
    eventSource: 'PI_SERVER_COMPLETE' | 'PI_RECONCILE_RECOVERY';
    auditAction: 'PAYMENT_COMPLETED' | 'PAYMENT_RECONCILED_COMPLETED';
  }) {
    const { payment, order, txid, actorUserId, actorRole, ipAddress, eventSource, auditAction } = params;
    const merchant = db
      .prepare('SELECT * FROM merchants WHERE id = ?')
      .get(String(payment.merchant_id)) as Record<string, unknown> | undefined;
    if (!merchant) {
      throw new Error('MERCHANT_NOT_FOUND: Merchant account not found for payment.');
    }

    const monthlyVolRow = db
      .prepare(
        `SELECT COALESCE(SUM(amount_stroops), 0) as vol
         FROM payments
         WHERE merchant_id = ? AND status = 'COMPLETED' AND completed_at >= datetime('now', '-30 days')`
      )
      .get(String(merchant.id)) as { vol: number };

    const settings = getComplianceSettings();
    const commission = calculateCommission({
      grossStroops: Number(payment.amount_stroops),
      planTier: String(merchant.plan_tier) as PlanTier,
      merchantMonthlyVolumeStroops: monthlyVolRow?.vol ?? 0,
      merchantOverride: merchant.custom_fee_bps
        ? { feePercentageBps: Number(merchant.custom_fee_bps) }
        : undefined,
    });

    const settlementMode = settings.custodialA2uEnabled ? 'FACILITATED_LEDGER_PENDING_KYB' : 'DIRECT_MERCHANT_APP';
    const paymentId = String(payment.id);
    const orderId = String(order.id);
    const previousStatus = String(payment.status);

    const dbTx = db.transaction(() => {
      const existingCaptureTx = db
        .prepare("SELECT id FROM transactions WHERE payment_id = ? AND tx_type = 'PAYMENT_CAPTURE' LIMIT 1")
        .get(paymentId) as { id: string } | undefined;

      const updatePayment = db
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
        .run(txid, paymentId);

      if (updatePayment.changes === 0) {
        const latest = db
          .prepare('SELECT status, pi_txid, local_settlement_status FROM payments WHERE id = ?')
          .get(paymentId) as { status: string; pi_txid: string | null; local_settlement_status: string | null } | undefined;
        if (latest?.status === PaymentStatus.COMPLETED && latest.pi_txid === txid && latest.local_settlement_status === 'SETTLED') {
          return { alreadySettled: true };
        }
        throw new Error('Race condition prevented: payment status changed concurrently');
      }

      db.prepare(
        `UPDATE orders
         SET status = CASE WHEN status = 'FULFILLED' THEN 'FULFILLED' ELSE 'PAID' END,
             updated_at = datetime('now')
         WHERE id = ?`
      ).run(orderId);

      if (!existingCaptureTx) {
        let activeReservations: Array<{ product_id: string; quantity: number }> = [];
        try {
          activeReservations = db
            .prepare("SELECT product_id, quantity FROM inventory_reservations WHERE order_id = ? AND status = 'RESERVED'")
            .all(orderId) as Array<{ product_id: string; quantity: number }>;
        } catch (err) {
          if (!isMissingSchemaError(err)) throw err;
        }
        const reservedByProduct = new Map<string, number>();
        for (const r of activeReservations) {
          reservedByProduct.set(r.product_id, (reservedByProduct.get(r.product_id) || 0) + Number(r.quantity || 0));
        }

        const items = db
          .prepare("SELECT item_id, quantity FROM order_items WHERE order_id = ? AND item_type = 'PRODUCT'")
          .all(orderId) as Array<{ item_id: string | null; quantity: number }>;
        for (const item of items) {
          if (item.item_id) {
            const heldQty = reservedByProduct.get(item.item_id) || 0;
            const unreservedQty = Math.max(0, Number(item.quantity) - heldQty);
            const releaseReserved = Math.min(Number(item.quantity), heldQty);
            if (heldQty > 0) {
              const invRes = db
                .prepare(
                  "UPDATE inventory SET quantity_available = quantity_available - ?, reserved_quantity = MAX(0, reserved_quantity - ?), updated_at = datetime('now') WHERE product_id = ? AND quantity_available >= ?"
                )
                .run(unreservedQty, releaseReserved, item.item_id, unreservedQty);
              if (invRes.changes === 0) {
                throw new Error('INSUFFICIENT_INVENTORY: Insufficient product inventory to complete this order.');
              }
            } else {
              const invRes = db
                .prepare(
                  "UPDATE inventory SET quantity_available = quantity_available - ?, updated_at = datetime('now') WHERE product_id = ? AND quantity_available >= ?"
                )
                .run(item.quantity, item.item_id, item.quantity);
              if (invRes.changes === 0) {
                throw new Error('INSUFFICIENT_INVENTORY: Insufficient product inventory to complete this order.');
              }
            }
          }
        }
        if (activeReservations.length > 0) {
          try {
            db.prepare(
              "UPDATE inventory_reservations SET status = 'COMMITTED', updated_at = datetime('now') WHERE order_id = ? AND status = 'RESERVED'"
            ).run(orderId);
          } catch (err) {
            if (!isMissingSchemaError(err)) throw err;
          }
        }

        db.prepare("UPDATE merchants SET completed_order_count = completed_order_count + 1, updated_at = datetime('now') WHERE id = ?").run(
          String(merchant.id)
        );

        const txId = `txn_${crypto.randomUUID().replace(/-/g, '')}`;
        const commId = `com_${crypto.randomUUID().replace(/-/g, '')}`;

        db.prepare(
          `INSERT INTO transactions (id, payment_id, order_id, merchant_id, tx_type, gross_stroops, fee_stroops, net_stroops, blockchain_txid, settlement_mode)
           VALUES (?, ?, ?, ?, 'PAYMENT_CAPTURE', ?, ?, ?, ?, ?)`
        ).run(
          txId,
          paymentId,
          orderId,
          String(merchant.id),
          commission.grossStroops,
          commission.feeStroops,
          commission.netSellerStroops,
          txid,
          settlementMode
        );

        db.prepare(
          `INSERT INTO commissions (id, transaction_id, merchant_id, plan_tier, rule_applied, gross_stroops, fee_stroops, net_seller_stroops, effective_rate_bps)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          commId,
          txId,
          String(merchant.id),
          String(merchant.plan_tier),
          commission.ruleApplied,
          commission.grossStroops,
          commission.feeStroops,
          commission.netSellerStroops,
          commission.effectiveRateBps
        );
      }

      db.prepare(
        `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
         VALUES (?, ?, ?, 'COMPLETED', ?, ?)`
      ).run(
        `pev_${crypto.randomUUID().replace(/-/g, '')}`,
        paymentId,
        previousStatus,
        eventSource,
        JSON.stringify({ txid, settlementMode, feeStroops: commission.feeStroops })
      );

      writeAuditLog(db, {
        actorUserId,
        actorRole,
        action: auditAction,
        entityType: 'payment',
        entityId: paymentId,
        natureOfChange:
          auditAction === 'PAYMENT_RECONCILED_COMPLETED'
            ? `Reconciled & settled completed Pi payment (${stroopsToPi(Number(payment.amount_stroops))} Pi) for order ${String(order.order_reference)}`
            : `Completed Pi payment (${stroopsToPi(Number(payment.amount_stroops))} Pi) for order ${String(order.order_reference)}`,
        metadata: { orderId: order.id, txid, amountStroops: payment.amount_stroops, eventSource },
        ipAddress,
      });

      try {
        db.prepare(
          `UPDATE orders
           SET lifecycle_stage = CASE
                 WHEN lifecycle_stage IN ('PROCESSING', 'PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED') THEN lifecycle_stage
                 ELSE 'PAID'
               END,
               confirmed_at = COALESCE(confirmed_at, datetime('now')),
               updated_at = datetime('now')
           WHERE id = ?`
        ).run(orderId);
        db.prepare(
          `INSERT INTO order_timeline_events (id, order_id, stage, title, description, actor_type)
           SELECT ?, ?, 'PAID', 'Pi Payment Verified & Confirmed', ?, 'SYSTEM'
           WHERE NOT EXISTS (SELECT 1 FROM order_timeline_events WHERE order_id = ? AND stage = 'PAID')`
        ).run(
          `ote_${crypto.randomUUID().replace(/-/g, '')}`,
          orderId,
          `Blockchain tx ${txid.slice(0, 16)} verified via Pi Platform`,
          orderId
        );
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
      }

      return { alreadySettled: false };
    });

    const txResult = dbTx();
    ensureSellerPayoutLedgerRow({ merchant, payment, order, commission });
    return { merchant, commission, settlementMode, alreadySettled: txResult.alreadySettled };
  }

  /**
   * Step 1: Create/register a Pi payment attempt bound to a server-verified order.
   * Never trusts browser-supplied amount.
   */
  router.post('/create', (req, res) => {
    const schema = z.object({
      orderId: z.string().min(4),
      piPaymentId: z.string().min(6).max(160),
      payerPiUid: z.string().max(120).optional(),
      idempotencyKey: z.string().min(8).max(128).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });

    const { orderId, piPaymentId, payerPiUid } = parsed.data;
    const precheck = precheckOrderOrPaymentCredentials(req, { requireCsrfOnSession: true });
    if (!precheck.ok) {
      return res.status(precheck.status).json({ error: precheck.error, message: precheck.message });
    }

    if (piClient.getMode() !== 'testnet_sandbox') {
      if (piPaymentId.startsWith('pi_sandbox_') || (payerPiUid && payerPiUid.startsWith('testnet_sandbox_'))) {
        return res.status(400).json({
          error: 'SANDBOX_PAYLOAD_REJECTED_IN_LIVE_MODE',
          message: `Sandbox payment IDs and simulated payer UIDs are disabled when PI_NETWORK_MODE="${piClient.getMode()}".`,
        });
      }
      if (!piClient.hasApiKeyConfigured()) {
        return res.status(503).json({
          error: 'PI_API_KEY_NOT_CONFIGURED',
          message: `PI_API_KEY must be configured on the backend before creating ${piClient.getMode()} payments.`,
        });
      }
      if (!payerPiUid || !payerPiUid.trim()) {
        return res.status(400).json({
          error: 'PAYER_PI_UID_REQUIRED',
          message: 'Pi Browser payer identity is required before creating a live Pi payment.',
        });
      }
    }

    const idempotencyKey =
      parsed.data.idempotencyKey ||
      (typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : '') ||
      `idem_${orderId}_${piPaymentId}`;

    const order = db
      .prepare(
        `SELECT o.*, m.verification_status, m.created_at as merchant_created_at
         FROM orders o
         JOIN merchants m ON m.id = o.merchant_id
         WHERE o.id = ? OR o.order_reference = ?`
      )
      .get(orderId, orderId) as Record<string, unknown> | undefined;

    if (!order) return respondMissingProtectedResource(req, res, 'ORDER_NOT_FOUND');
    const authz = authorizeOrderAccess(req, order, { requireCsrfOnSession: true });
    if (!authz.authorized) {
      return res.status(authz.status).json({ error: authz.error, message: authz.message });
    }

    const trimmedPayerPiUid = (payerPiUid || '').trim();
    if (
      req.auth?.authType === 'SESSION' &&
      trimmedPayerPiUid &&
      (req.auth.role === 'BUYER' || (order.buyer_user_id && String(order.buyer_user_id) === req.auth.userId))
    ) {
      const payerAccount = db
        .prepare('SELECT pi_uid FROM users WHERE id = ?')
        .get(req.auth.userId) as { pi_uid: string | null } | undefined;
      const linkedPiUid = String(payerAccount?.pi_uid || '').trim();
      if (linkedPiUid && linkedPiUid !== trimmedPayerPiUid) {
        return res.status(403).json({
          error: 'PAYER_PI_UID_MISMATCH',
          message: 'Signed-in account Pi identity does not match the Pi Browser wallet payer UID.',
        });
      }
    }

    // Idempotency return if already processed (strictly after order authorization)
    const existingIdem = db
      .prepare('SELECT response_status, response_body_json FROM idempotency_keys WHERE idempotency_key = ?')
      .get(idempotencyKey) as { response_status: number; response_body_json: string } | undefined;
    if (existingIdem) {
      return res.status(existingIdem.response_status).json(JSON.parse(existingIdem.response_body_json));
    }

    if (order.status === 'PAID' || order.status === 'FULFILLED') {
      return res.status(409).json({ error: 'ORDER_ALREADY_PAID', message: 'Order has already been paid' });
    }
    if (!['AWAITING_PAYMENT', 'PENDING'].includes(String(order.status))) {
      return res.status(409).json({
        error: 'ORDER_NOT_PAYABLE',
        message: `Order status "${String(order.status)}" is not payable.`,
      });
    }

    const duplicatePayment = db
      .prepare('SELECT id FROM payments WHERE pi_payment_id = ?')
      .get(piPaymentId);
    if (duplicatePayment) {
      return res.status(409).json({ error: 'DUPLICATE_PI_PAYMENT_ID' });
    }

    const activeOrderPayment = db
      .prepare(
        `SELECT id, status FROM payments
         WHERE order_id = ?
           AND ((status = 'PENDING' AND expires_at > datetime('now')) OR status IN ('APPROVED', 'COMPLETED'))
         LIMIT 1`
      )
      .get(String(order.id)) as { id: string; status: string } | undefined;
    if (activeOrderPayment) {
      return res.status(409).json({
        error: 'ACTIVE_PAYMENT_EXISTS',
        message: 'An active or completed payment already exists for this order.',
      });
    }

    const orderProductItems = db
      .prepare(
        `SELECT oi.item_id, oi.quantity, i.quantity_available
         FROM order_items oi
         LEFT JOIN inventory i ON i.product_id = oi.item_id
         WHERE oi.order_id = ? AND oi.item_type = 'PRODUCT'`
      )
      .all(String(order.id)) as Array<{ item_id: string | null; quantity: number; quantity_available: number | null }>;

    const reservedByItem = new Map<string, number>();
    try {
      const held = db
        .prepare("SELECT product_id, quantity FROM inventory_reservations WHERE order_id = ? AND status = 'RESERVED'")
        .all(String(order.id)) as Array<{ product_id: string; quantity: number }>;
      for (const r of held) {
        reservedByItem.set(r.product_id, (reservedByItem.get(r.product_id) || 0) + Number(r.quantity || 0));
      }
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    for (const item of orderProductItems) {
      const heldQty = item.item_id ? reservedByItem.get(item.item_id) || 0 : 0;
      if (item.item_id && Number(item.quantity_available ?? -1) + heldQty < Number(item.quantity)) {
        return res.status(409).json({
          error: 'INSUFFICIENT_INVENTORY',
          message: 'Requested quantity exceeds available inventory',
        });
      }
    }

    const webauthnCheck = checkHighValueWebAuthnRequirement(db, req.auth, Number(order.total_stroops));
    if (webauthnCheck.required && !webauthnCheck.satisfied) {
      return res.status(403).json({
        error: 'WEBAUTHN_STEP_UP_REQUIRED',
        requiresWebAuthnStepUp: true,
        message: 'High-value transaction (>= 100 Pi) requires biometric WebAuthn verification.',
      });
    }

    const settings = getComplianceSettings();
    const recentTxCount = (
      db
        .prepare("SELECT COUNT(*) as cnt FROM payments WHERE merchant_id = ? AND created_at > datetime('now', '-1 hour')")
        .get(String(order.merchant_id)) as { cnt: number }
    ).cnt;
    const recentFailed = (
      db
        .prepare("SELECT COUNT(*) as cnt FROM payments WHERE merchant_id = ? AND status = 'FAILED' AND created_at > datetime('now', '-1 hour')")
        .get(String(order.merchant_id)) as { cnt: number }
    ).cnt;

    const ageHours = Math.max(
      0,
      (Date.now() - new Date(String(order.merchant_created_at)).getTime()) / (1000 * 60 * 60)
    );

    const risk = evaluateTransactionRisk({
      amountStroops: Number(order.total_stroops),
      merchantVerificationStatus: String(order.verification_status) as MerchantVerificationStatus,
      merchantAccountAgeHours: ageHours,
      recentTxCountLastHour: recentTxCount,
      recentFailedCountLastHour: recentFailed,
      duplicateIdempotencyAttempt: false,
      highValueEnabled: settings.highValueEnabled,
      highValueThresholdStroops: settings.highValueThresholdStroops,
      singleTxMaxStroops: settings.singleTxMaxStroops,
      manualReviewThresholdStroops: settings.manualReviewThresholdStroops,
    });

    if (!risk.allowed) {
      db.prepare(
        `INSERT INTO risk_events (id, merchant_id, risk_score, risk_level, reasons_json)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        `rsk_${crypto.randomUUID().replace(/-/g, '')}`,
        String(order.merchant_id),
        risk.score,
        risk.level,
        JSON.stringify(risk.reasons)
      );

      return res.status(403).json({
        error: 'RISK_OR_COMPLIANCE_BLOCKED',
        riskLevel: risk.level,
        riskScore: risk.score,
        reasons: risk.reasons,
      });
    }

    const paymentId = `pay_${crypto.randomUUID().replace(/-/g, '')}`;
    const networkEnv = settings.networkMode === 'mainnet' ? 'MAINNET' : 'TESTNET';

    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO payments (id, order_id, merchant_id, pi_payment_id, network_environment, amount_stroops, status, payer_pi_uid, idempotency_key, risk_score, risk_level, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, datetime('now', '+30 minutes'))`
      ).run(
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
      );

      db.prepare(
        `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
         VALUES (?, ?, NULL, 'PENDING', 'SERVER_CREATE', ?)`
      ).run(
        `pev_${crypto.randomUUID().replace(/-/g, '')}`,
        paymentId,
        JSON.stringify({ orderId: order.id, piPaymentId, riskScore: risk.score })
      );

      if (risk.requiresManualReview || risk.score >= 30) {
        db.prepare(
          `INSERT INTO risk_events (id, merchant_id, payment_id, risk_score, risk_level, reasons_json)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(
          `rsk_${crypto.randomUUID().replace(/-/g, '')}`,
          String(order.merchant_id),
          paymentId,
          risk.score,
          risk.level,
          JSON.stringify(risk.reasons)
        );
      }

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

      db.prepare(
        `INSERT INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
         VALUES (?, 'payment.create', 201, ?)`
      ).run(idempotencyKey, JSON.stringify(responseBody));

      return responseBody;
    });

    const body = tx();
    return res.status(201).json(body);
  });

  /**
   * Step 2: Backend payment approval (triggered by Pi SDK onReadyForServerApproval).
   * Calls Pi Platform API POST /v2/payments/{pi_payment_id}/approve.
   */
  router.post('/approve', async (req, res) => {
    const schema = z.object({
      piPaymentId: z.string().min(6),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const precheck = precheckOrderOrPaymentCredentials(req, { requireCsrfOnSession: true });
    if (!precheck.ok) {
      return res.status(precheck.status).json({ error: precheck.error, message: precheck.message });
    }

    const payment = db
      .prepare('SELECT * FROM payments WHERE pi_payment_id = ?')
      .get(parsed.data.piPaymentId) as Record<string, unknown> | undefined;

    if (!payment) return respondMissingProtectedResource(req, res, 'PAYMENT_NOT_FOUND');
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(String(payment.order_id)) as Record<string, unknown> | undefined;
    if (!order) return respondMissingProtectedResource(req, res, 'ORDER_NOT_FOUND');

    const authz = authorizeOrderAccess(req, order, { requireCsrfOnSession: true });
    if (!authz.authorized) {
      return res.status(authz.status).json({ error: authz.error, message: authz.message });
    }

    // Idempotent if already approved
    if (payment.status === PaymentStatus.APPROVED) {
      return res.json({ status: PaymentStatus.APPROVED, piPaymentId: payment.pi_payment_id, idempotent: true });
    }

    if (new Date(String(payment.expires_at)).getTime() < Date.now()) {
      db.prepare("UPDATE payments SET status = 'EXPIRED', updated_at = datetime('now') WHERE id = ?").run(String(payment.id));
      return res.status(410).json({ error: 'PAYMENT_EXPIRED' });
    }

    try {
      assertValidPaymentTransition(payment.status as PaymentStatus, PaymentStatus.APPROVED);
      const piDto = await piClient.approvePayment(String(payment.pi_payment_id));
      validateLivePiPaymentDto(piDto, String(payment.pi_payment_id), Number(payment.amount_stroops), String(payment.payer_pi_uid || ''), String(payment.order_id));

      const tx = db.transaction(() => {
        const upd = db
          .prepare(
            "UPDATE payments SET status = 'APPROVED', approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND status = 'PENDING'"
          )
          .run(String(payment.id));

        if (upd.changes === 0) {
          throw new PaymentStateConflictError('Payment status changed concurrently before approval could be committed.');
        }

        db.prepare(
          `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
           VALUES (?, ?, 'PENDING', 'APPROVED', 'PI_SERVER_APPROVE', ?)`
        ).run(
          `pev_${crypto.randomUUID().replace(/-/g, '')}`,
          String(payment.id),
          JSON.stringify({ piNetwork: piDto.network, developerApproved: piDto.status.developer_approved })
        );
      });
      tx();
      persistPaymentBlockchainMetadata(String(payment.id), piDto);

      return res.json({
        approved: true,
        status: PaymentStatus.APPROVED,
        piPaymentId: payment.pi_payment_id,
        network: piDto.network,
        senderAddress: piDto.from_address || null,
        receiverAddress: piDto.to_address || null,
      });
    } catch (err) {
      if (err instanceof PaymentStateConflictError) {
        return res.status(409).json({
          error: 'PAYMENT_STATE_CONFLICT',
          message: err.message,
        });
      }

      db.prepare(
        `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
         VALUES (?, ?, ?, 'FAILED', 'PI_APPROVE_ERROR', ?)`
      ).run(
        `pev_${crypto.randomUUID().replace(/-/g, '')}`,
        String(payment.id),
        String(payment.status),
        JSON.stringify({ error: err instanceof Error ? err.message : 'Approve failed' })
      );

      return res.status(400).json({
        error: 'PAYMENT_APPROVAL_FAILED',
        message: err instanceof Error ? err.message : 'Approval error',
      });
    }
  });

  /**
   * Step 3: Backend payment completion (triggered by Pi SDK onReadyForServerCompletion).
   * Calls Pi Platform API POST /v2/payments/{pi_payment_id}/complete with { txid }.
   * Only verified completion marks the order as PAID and records commission/transaction ledger.
   */
  router.post('/complete', async (req, res) => {
    const schema = z.object({
      piPaymentId: z.string().min(6),
      txid: z.string().min(12).max(160),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });

    const precheck = precheckOrderOrPaymentCredentials(req, { requireCsrfOnSession: true });
    if (!precheck.ok) {
      return res.status(precheck.status).json({ error: precheck.error, message: precheck.message });
    }

    const { piPaymentId, txid } = parsed.data;

    const payment = db
      .prepare('SELECT * FROM payments WHERE pi_payment_id = ?')
      .get(piPaymentId) as Record<string, unknown> | undefined;

    if (!payment) return respondMissingProtectedResource(req, res, 'PAYMENT_NOT_FOUND');
    const order = db
      .prepare('SELECT * FROM orders WHERE id = ?')
      .get(String(payment.order_id)) as Record<string, unknown> | undefined;
    if (!order) return respondMissingProtectedResource(req, res, 'ORDER_NOT_FOUND');

    const authz = authorizeOrderAccess(req, order, { requireCsrfOnSession: true });
    if (!authz.authorized) {
      return res.status(authz.status).json({ error: authz.error, message: authz.message });
    }

    // Prevent txid substitution / reuse across different payments
    const existingTxid = db
      .prepare('SELECT id, pi_payment_id FROM payments WHERE pi_txid = ? AND id != ?')
      .get(txid, String(payment.id));
    if (existingTxid) {
      return res.status(409).json({
        error: 'DUPLICATE_TXID_BLOCKED',
        message: 'Blockchain transaction ID already bound to another payment',
      });
    }

    const settlementState = String(payment.local_settlement_status || 'NONE');
    const needsRecovery = settlementState === 'PI_COMPLETE_CONFIRMED' || settlementState === 'RECOVERY_REQUIRED';

    // Idempotent if already completed and settled with same txid
    if (payment.status === PaymentStatus.COMPLETED && payment.pi_txid === txid && !needsRecovery) {
      return res.json({
        completed: true,
        status: PaymentStatus.COMPLETED,
        orderStatus: String(order.status || 'PAID'),
        piPaymentId,
        txid,
        idempotent: true,
      });
    }

    if (payment.pi_completed_at && payment.pi_txid && String(payment.pi_txid) !== txid) {
      return res.status(409).json({
        error: 'TXID_MISMATCH_ON_RECOVERY',
        message: 'Payment was already confirmed on Pi Platform with a different txid.',
      });
    }

    let piConfirmedOnPlatform = Boolean(payment.pi_completed_at);
    let piNetworkName: string = payment.network_environment === 'MAINNET' ? 'Pi Network' : 'Pi Testnet';
    let senderAddress: string | null = payment.sender_address ? String(payment.sender_address) : null;
    let receiverAddress: string | null = payment.receiver_address ? String(payment.receiver_address) : null;
    let piDirection: string = payment.pi_direction ? String(payment.pi_direction) : 'user_to_app';

    try {
      if (!piConfirmedOnPlatform) {
        assertValidPaymentTransition(payment.status as PaymentStatus, PaymentStatus.COMPLETED);

        const merchant = db
          .prepare('SELECT id FROM merchants WHERE id = ?')
          .get(String(payment.merchant_id)) as { id: string } | undefined;
        if (!merchant) {
          return res.status(404).json({ error: 'MERCHANT_NOT_FOUND', message: 'Merchant account not found for payment.' });
        }

        const productItems = db
          .prepare(
            `SELECT oi.item_id, oi.quantity, i.quantity_available
             FROM order_items oi
             LEFT JOIN inventory i ON i.product_id = oi.item_id
             WHERE oi.order_id = ? AND oi.item_type = 'PRODUCT'`
          )
          .all(String(order.id)) as Array<{ item_id: string | null; quantity: number; quantity_available: number | null }>;
        const heldByProduct = new Map<string, number>();
        try {
          const holds = db
            .prepare("SELECT product_id, quantity FROM inventory_reservations WHERE order_id = ? AND status = 'RESERVED'")
            .all(String(order.id)) as Array<{ product_id: string; quantity: number }>;
          for (const h of holds) {
            heldByProduct.set(h.product_id, (heldByProduct.get(h.product_id) || 0) + Number(h.quantity || 0));
          }
        } catch (err) {
          if (!isMissingSchemaError(err)) throw err;
        }

        for (const item of productItems) {
          const heldQty = item.item_id ? heldByProduct.get(item.item_id) || 0 : 0;
          if (item.item_id && Number(item.quantity_available ?? -1) + heldQty < Number(item.quantity)) {
            return res.status(409).json({
              error: 'INSUFFICIENT_INVENTORY',
              message: 'Insufficient product inventory to complete this order.',
            });
          }
        }

        let piDto;
        try {
          piDto = await piClient.completePayment(piPaymentId, txid);
        } catch (completeErr) {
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
        validateLivePiPaymentDto(piDto, piPaymentId, Number(payment.amount_stroops), String(payment.payer_pi_uid || ''), String(payment.order_id), txid);

        if (!piDto.status.developer_completed || !piDto.status.transaction_verified) {
          throw new Error('Pi Platform did not verify completion and blockchain transaction');
        }
        piNetworkName = piDto.network || piNetworkName;
        if (piDto.from_address) senderAddress = String(piDto.from_address).trim() || senderAddress;
        if (piDto.to_address) receiverAddress = String(piDto.to_address).trim() || receiverAddress;
        if (piDto.direction) piDirection = String(piDto.direction).trim() || piDirection;

        db.prepare(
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
        ).run(txid, String(payment.id));
        persistPaymentBlockchainMetadata(String(payment.id), piDto);
        piConfirmedOnPlatform = true;
      }

      const settled = settleCompletedPaymentLocally({
        payment,
        order,
        txid,
        actorUserId: req.auth?.userId,
        actorRole: req.auth?.role,
        ipAddress: req.ip,
        eventSource: needsRecovery ? 'PI_RECONCILE_RECOVERY' : 'PI_SERVER_COMPLETE',
        auditAction: needsRecovery ? 'PAYMENT_RECONCILED_COMPLETED' : 'PAYMENT_COMPLETED',
      });

      if (!settled.alreadySettled) {
        // Dispatch signed webhook to merchant stores (e.g. WooCommerce)
        void dispatchMerchantWebhook(db, String(settled.merchant.id), 'payment.completed', {
          paymentId: payment.id,
          piPaymentId,
          txid,
          orderId: order.id,
          orderReference: order.order_reference,
          externalOrderId: order.external_order_id,
          amountPi: stroopsToPi(Number(payment.amount_stroops)),
          status: PaymentStatus.COMPLETED,
        });
      }

      return res.json({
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
      const isConflict =
        isInventoryConflict || msg.includes('UNIQUE constraint failed') || msg.includes('Race condition prevented');

      if (piConfirmedOnPlatform) {
        db.prepare(
          `UPDATE payments
           SET local_settlement_status = 'RECOVERY_REQUIRED',
               recovery_attempts = recovery_attempts + 1,
               last_recovery_error = ?,
               updated_at = datetime('now')
           WHERE id = ? AND local_settlement_status != 'SETTLED'`
        ).run(msg.slice(0, 500), String(payment.id));

        return res.status(isInventoryConflict ? 409 : 503).json({
          error: isInventoryConflict ? 'INSUFFICIENT_INVENTORY' : 'LOCAL_SETTLEMENT_RECOVERY_REQUIRED',
          recoveryRequired: true,
          piCompleted: true,
          message: isInventoryConflict
            ? 'Pi payment was confirmed, but local inventory could not be reserved. Reconciliation or merchant review is required.'
            : `Pi payment succeeded on Pi Platform, but local ledger settlement requires recovery: ${msg}`,
        });
      }

      return res.status(isConflict ? 409 : 400).json({
        error: isInventoryConflict ? 'INSUFFICIENT_INVENTORY' : 'PAYMENT_COMPLETION_FAILED',
        message: isInventoryConflict ? 'Insufficient product inventory to complete this order.' : msg,
      });
    }
  });

  router.post('/cancel', async (req, res) => {
    const schema = z.object({ piPaymentId: z.string().min(6), reason: z.string().max(200).optional() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const precheck = precheckOrderOrPaymentCredentials(req, { requireCsrfOnSession: true });
    if (!precheck.ok) {
      return res.status(precheck.status).json({ error: precheck.error, message: precheck.message });
    }

    const payment = db.prepare('SELECT * FROM payments WHERE pi_payment_id = ?').get(parsed.data.piPaymentId) as Record<string, unknown> | undefined;
    if (!payment) return respondMissingProtectedResource(req, res, 'PAYMENT_NOT_FOUND');

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(String(payment.order_id)) as Record<string, unknown> | undefined;
    if (!order) return respondMissingProtectedResource(req, res, 'ORDER_NOT_FOUND');

    const authz = authorizeOrderAccess(req, order, { requireCsrfOnSession: true });
    if (!authz.authorized) {
      return res.status(authz.status).json({ error: authz.error, message: authz.message });
    }

    if (payment.status === PaymentStatus.CANCELLED) {
      return res.json({ cancelled: true, status: PaymentStatus.CANCELLED, idempotent: true });
    }

    try {
      assertValidPaymentTransition(payment.status as PaymentStatus, PaymentStatus.CANCELLED);
      try {
        await piClient.cancelPayment(parsed.data.piPaymentId);
      } catch (cancelErr) {
        const checkDto = await piClient.getPayment(parsed.data.piPaymentId).catch(() => null);
        if (!checkDto || (!checkDto.status?.cancelled && !checkDto.status?.user_cancelled)) {
          throw cancelErr;
        }
      }

      db.transaction(() => {
        db.prepare("UPDATE payments SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?").run(String(payment.id));
        db.prepare("UPDATE orders SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?").run(String(payment.order_id));
        db.prepare(
          `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
           VALUES (?, ?, ?, 'CANCELLED', 'CLIENT_OR_MERCHANT_CANCEL', ?)`
        ).run(`pev_${crypto.randomUUID().replace(/-/g, '')}`, String(payment.id), String(payment.status), JSON.stringify({ reason: parsed.data.reason || 'Cancelled' }));

        writeAuditLog(db, {
          actorUserId: req.auth?.userId,
          actorRole: req.auth?.role,
          action: 'PAYMENT_CANCELLED',
          entityType: 'payment',
          entityId: String(payment.id),
          natureOfChange: `Cancelled Pi payment ${parsed.data.piPaymentId}`,
          metadata: { reason: parsed.data.reason || 'Cancelled' },
          ipAddress: req.ip,
        });

        try {
          const heldRows = db
            .prepare("SELECT id, product_id, quantity FROM inventory_reservations WHERE order_id = ? AND status = 'RESERVED'")
            .all(String(payment.order_id)) as Array<{ id: string; product_id: string; quantity: number }>;
          for (const hr of heldRows) {
            db.prepare("UPDATE inventory_reservations SET status = 'RELEASED', updated_at = datetime('now') WHERE id = ? AND status = 'RESERVED'").run(hr.id);
            db.prepare(
              `UPDATE inventory
               SET quantity_available = quantity_available + ?,
                   reserved_quantity = MAX(0, reserved_quantity - ?),
                   updated_at = datetime('now')
               WHERE product_id = ?`
            ).run(hr.quantity, hr.quantity, hr.product_id);
          }
          db.prepare("UPDATE orders SET lifecycle_stage = 'CANCELLED', cancelled_reason = ?, updated_at = datetime('now') WHERE id = ?").run(
            parsed.data.reason || 'Payment cancelled',
            String(payment.order_id)
          );
          db.prepare(
            `INSERT INTO order_timeline_events (id, order_id, stage, title, description, actor_type)
             VALUES (?, ?, 'CANCELLED', 'Order Cancelled', ?, 'BUYER')`
          ).run(
            `ote_${crypto.randomUUID().replace(/-/g, '')}`,
            String(payment.order_id),
            parsed.data.reason || 'Pi payment cancelled'
          );
        } catch (err) {
          if (!isMissingSchemaError(err)) throw err;
        }
      })();

      return res.json({ cancelled: true, status: PaymentStatus.CANCELLED });
    } catch (err) {
      return res.status(400).json({ error: 'CANCEL_FAILED', message: err instanceof Error ? err.message : 'Cannot cancel' });
    }
  });

  /**
   * Reconciles a stalled PENDING/APPROVED Pi payment directly against Pi Platform GET /v2/payments/{id}.
   */
  router.post('/:piPaymentId/reconcile', async (req, res) => {
    const precheck = precheckOrderOrPaymentCredentials(req, { requireCsrfOnSession: true });
    if (!precheck.ok) {
      return res.status(precheck.status).json({ error: precheck.error, message: precheck.message });
    }

    const bodyTxid =
      req.body && typeof req.body === 'object' && typeof (req.body as Record<string, unknown>).txid === 'string'
        ? String((req.body as Record<string, unknown>).txid).trim()
        : '';

    const payment = db
      .prepare('SELECT * FROM payments WHERE pi_payment_id = ? OR id = ?')
      .get(req.params.piPaymentId, req.params.piPaymentId) as Record<string, unknown> | undefined;

    if (!payment) return respondMissingProtectedResource(req, res, 'PAYMENT_NOT_FOUND');

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(String(payment.order_id)) as Record<string, unknown> | undefined;
    if (!order) return respondMissingProtectedResource(req, res, 'ORDER_NOT_FOUND');

    const authz = authorizeOrderAccess(req, order, { requireCsrfOnSession: true });
    if (!authz.authorized) {
      return res.status(authz.status).json({ error: authz.error, message: authz.message });
    }

    try {
      let piDto = await piClient.getPayment(String(payment.pi_payment_id));
      validateLivePiPaymentDto(piDto, String(payment.pi_payment_id), Number(payment.amount_stroops), String(payment.payer_pi_uid || ''), String(payment.order_id));
      persistPaymentBlockchainMetadata(String(payment.id), piDto);

      let reconciledStatus = String(payment.status);
      let localSettlementStatus = String(payment.local_settlement_status || 'NONE');
      let actionTaken = 'NO_CHANGE';

      const settlementIncomplete =
        localSettlementStatus === 'PI_COMPLETE_CONFIRMED' || localSettlementStatus === 'RECOVERY_REQUIRED';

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
          validateLivePiPaymentDto(piDto, String(payment.pi_payment_id), Number(payment.amount_stroops), String(payment.payer_pi_uid || ''), String(payment.order_id), candidateTxid);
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

        const existingTxid = db
          .prepare('SELECT id FROM payments WHERE pi_txid = ? AND id != ?')
          .get(resolvedTxid, String(payment.id));
        if (existingTxid) {
          return res.status(409).json({
            error: 'DUPLICATE_TXID_BLOCKED',
            message: 'Blockchain transaction ID already bound to another payment',
          });
        }

        db.prepare(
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
        ).run(resolvedTxid, String(payment.id));

        try {
          const settled = settleCompletedPaymentLocally({
            payment,
            order,
            txid: resolvedTxid,
            actorUserId: req.auth?.userId,
            actorRole: req.auth?.role,
            ipAddress: req.ip,
            eventSource: 'PI_RECONCILE_RECOVERY',
            auditAction: 'PAYMENT_RECONCILED_COMPLETED',
          });

          if (!settled.alreadySettled) {
            void dispatchMerchantWebhook(db, String(settled.merchant.id), 'payment.completed', {
              paymentId: payment.id,
              piPaymentId: String(payment.pi_payment_id),
              txid: resolvedTxid,
              orderId: order.id,
              orderReference: order.order_reference,
              externalOrderId: order.external_order_id,
              amountPi: stroopsToPi(Number(payment.amount_stroops)),
              status: PaymentStatus.COMPLETED,
            });
          }

          reconciledStatus = PaymentStatus.COMPLETED;
          localSettlementStatus = 'SETTLED';
          actionTaken = needsServerCompletion ? 'COMPLETED_AND_RECOVERED' : 'RECOVERED_COMPLETED';
        } catch (settleErr) {
          const settleMsg = settleErr instanceof Error ? settleErr.message : 'Recovery settlement error';
          db.prepare(
            `UPDATE payments
             SET local_settlement_status = 'RECOVERY_REQUIRED',
                 recovery_attempts = recovery_attempts + 1,
                 last_recovery_error = ?,
                 updated_at = datetime('now')
             WHERE id = ? AND local_settlement_status != 'SETTLED'`
          ).run(settleMsg.slice(0, 500), String(payment.id));

          const isInventoryConflict =
            settleMsg.includes('CHECK constraint failed') || settleMsg.includes('INSUFFICIENT_INVENTORY');
          return res.status(isInventoryConflict ? 409 : 503).json({
            error: isInventoryConflict ? 'INSUFFICIENT_INVENTORY' : 'LOCAL_SETTLEMENT_RECOVERY_REQUIRED',
            recoveryRequired: true,
            message: settleMsg,
          });
        }
      } else if (
        (piDto.status.cancelled || piDto.status.user_cancelled) &&
        (payment.status === PaymentStatus.PENDING || payment.status === PaymentStatus.APPROVED)
      ) {
        db.transaction(() => {
          db.prepare("UPDATE payments SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?").run(String(payment.id));
          db.prepare("UPDATE orders SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?").run(String(payment.order_id));
          db.prepare(
            `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
             VALUES (?, ?, ?, 'CANCELLED', 'PI_RECONCILE', ?)`
          ).run(
            `pev_${crypto.randomUUID().replace(/-/g, '')}`,
            String(payment.id),
            String(payment.status),
            JSON.stringify({ userCancelled: piDto.status.user_cancelled, cancelled: piDto.status.cancelled })
          );
          writeAuditLog(db, {
            actorUserId: req.auth?.userId,
            actorRole: req.auth?.role,
            action: 'PAYMENT_RECONCILED_CANCELLED',
            entityType: 'payment',
            entityId: String(payment.id),
            natureOfChange: `Reconciled payment ${String(payment.pi_payment_id)} as CANCELLED from Pi API`,
            ipAddress: req.ip,
          });
          try {
            const heldRows = db
              .prepare("SELECT id, product_id, quantity FROM inventory_reservations WHERE order_id = ? AND status = 'RESERVED'")
              .all(String(payment.order_id)) as Array<{ id: string; product_id: string; quantity: number }>;
            for (const hr of heldRows) {
              db.prepare("UPDATE inventory_reservations SET status = 'RELEASED', updated_at = datetime('now') WHERE id = ? AND status = 'RESERVED'").run(hr.id);
              db.prepare(
                `UPDATE inventory
                 SET quantity_available = quantity_available + ?,
                     reserved_quantity = MAX(0, reserved_quantity - ?),
                     updated_at = datetime('now')
                 WHERE product_id = ?`
              ).run(hr.quantity, hr.quantity, hr.product_id);
            }
            db.prepare("UPDATE orders SET lifecycle_stage = 'CANCELLED', cancelled_reason = 'Cancelled during Pi reconciliation', updated_at = datetime('now') WHERE id = ?").run(
              String(payment.order_id)
            );
            db.prepare(
              `INSERT INTO order_timeline_events (id, order_id, stage, title, description, actor_type)
               VALUES (?, ?, 'CANCELLED', 'Order Cancelled', 'Payment was cancelled in Pi Wallet and reconciled.', 'SYSTEM')`
            ).run(`ote_${crypto.randomUUID().replace(/-/g, '')}`, String(payment.order_id));
          } catch (err) {
            if (!isMissingSchemaError(err)) throw err;
          }
        })();
        reconciledStatus = PaymentStatus.CANCELLED;
        actionTaken = 'MARKED_CANCELLED';
      } else if (piDto.status.developer_approved && payment.status === PaymentStatus.PENDING) {
        db.transaction(() => {
          db.prepare("UPDATE payments SET status = 'APPROVED', approved_at = COALESCE(approved_at, datetime('now')), updated_at = datetime('now') WHERE id = ?").run(String(payment.id));
          db.prepare(
            `INSERT INTO payment_events (id, payment_id, previous_status, new_status, event_source, payload_json)
             VALUES (?, ?, 'PENDING', 'APPROVED', 'PI_RECONCILE', ?)`
          ).run(
            `pev_${crypto.randomUUID().replace(/-/g, '')}`,
            String(payment.id),
            JSON.stringify({ developerApproved: true })
          );
          writeAuditLog(db, {
            actorUserId: req.auth?.userId,
            actorRole: req.auth?.role,
            action: 'PAYMENT_RECONCILED_APPROVED',
            entityType: 'payment',
            entityId: String(payment.id),
            natureOfChange: `Reconciled payment ${String(payment.pi_payment_id)} as APPROVED from Pi API`,
            ipAddress: req.ip,
          });
        })();
        reconciledStatus = PaymentStatus.APPROVED;
        actionTaken = 'MARKED_APPROVED';
      }

      persistPaymentBlockchainMetadata(String(payment.id), piDto);

      return res.json({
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
      return res.status(400).json({
        error: 'RECONCILE_FAILED',
        message: err instanceof Error ? err.message : 'Unable to reconcile with Pi API',
      });
    }
  });

  router.get('/history/me', requireAuth, (req, res) => {
    let rows: Array<Record<string, unknown>>;
    try {
      rows = db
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
        .all(req.auth!.userId, req.auth!.userId, req.auth!.email || '', req.auth!.email || '') as Array<Record<string, unknown>>;
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      rows = db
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
        .all(req.auth!.userId, req.auth!.userId, req.auth!.email || '', req.auth!.email || '') as Array<Record<string, unknown>>;
    }

    const favorites = db
      .prepare(
        `SELECT id, wallet_address, label, merchant_id, business_name, created_at
         FROM favorite_wallets
         WHERE user_id = ?
         ORDER BY created_at DESC`
      )
      .all(req.auth!.userId) as Array<Record<string, unknown>>;

    const favoriteSet = new Set(favorites.map((f) => String(f.wallet_address).toLowerCase()));

    return res.json({
      payments: rows.map((r) => {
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

  router.get('/favorites', requireAuth, (req, res) => {
    const favorites = db
      .prepare(
        `SELECT id, wallet_address, label, merchant_id, business_name, created_at
         FROM favorite_wallets
         WHERE user_id = ?
         ORDER BY created_at DESC`
      )
      .all(req.auth!.userId);
    return res.json({ favorites });
  });

  router.post('/favorites', requireAuth, (req, res) => {
    const schema = z.object({
      walletAddress: z.string().trim().min(3).max(160),
      label: z.string().trim().max(80).default(''),
      merchantId: z.string().trim().max(80).optional(),
      businessName: z.string().trim().max(150).default(''),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }

    const { walletAddress, label, merchantId, businessName } = parsed.data;
    const existing = db
      .prepare('SELECT id FROM favorite_wallets WHERE user_id = ? AND LOWER(wallet_address) = LOWER(?)')
      .get(req.auth!.userId, walletAddress) as { id: string } | undefined;

    if (existing) {
      db.prepare(
        `UPDATE favorite_wallets
         SET label = COALESCE(NULLIF(?, ''), label),
             business_name = COALESCE(NULLIF(?, ''), business_name)
         WHERE id = ?`
      ).run(label, businessName, existing.id);
      const updated = db.prepare('SELECT * FROM favorite_wallets WHERE id = ?').get(existing.id);
      return res.json({ favorite: updated, favorited: true });
    }

    const id = `fav_${crypto.randomUUID().replace(/-/g, '')}`;
    db.prepare(
      `INSERT INTO favorite_wallets (id, user_id, wallet_address, label, merchant_id, business_name)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(id, req.auth!.userId, walletAddress, label || businessName || 'Saved Wallet', merchantId || null, businessName);

    const created = db.prepare('SELECT * FROM favorite_wallets WHERE id = ?').get(id);
    return res.status(201).json({ favorite: created, favorited: true });
  });

  router.post('/favorites/toggle', requireAuth, (req, res) => {
    const schema = z.object({
      walletAddress: z.string().trim().min(3).max(160),
      label: z.string().trim().max(80).default(''),
      merchantId: z.string().trim().max(80).optional(),
      businessName: z.string().trim().max(150).default(''),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }

    const { walletAddress, label, merchantId, businessName } = parsed.data;
    const existing = db
      .prepare('SELECT id FROM favorite_wallets WHERE user_id = ? AND LOWER(wallet_address) = LOWER(?)')
      .get(req.auth!.userId, walletAddress) as { id: string } | undefined;

    if (existing) {
      db.prepare('DELETE FROM favorite_wallets WHERE id = ?').run(existing.id);
      return res.json({ favorited: false, walletAddress });
    }

    const id = `fav_${crypto.randomUUID().replace(/-/g, '')}`;
    db.prepare(
      `INSERT INTO favorite_wallets (id, user_id, wallet_address, label, merchant_id, business_name)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(id, req.auth!.userId, walletAddress, label || businessName || 'Saved Wallet', merchantId || null, businessName);

    const created = db.prepare('SELECT * FROM favorite_wallets WHERE id = ?').get(id);
    return res.status(201).json({ favorited: true, favorite: created, walletAddress });
  });

  router.delete('/favorites/:walletAddress', requireAuth, (req, res) => {
    const walletAddress = decodeURIComponent(req.params.walletAddress || '').trim();
    if (!walletAddress) return res.status(400).json({ error: 'VALIDATION_ERROR' });
    const info = db
      .prepare('DELETE FROM favorite_wallets WHERE user_id = ? AND LOWER(wallet_address) = LOWER(?)')
      .run(req.auth!.userId, walletAddress);
    return res.json({ removed: info.changes > 0, walletAddress });
  });

  router.put('/:paymentId/note', requireAuth, (req, res) => {
    const schema = z.object({
      label: z.string().trim().max(60).default(''),
      note: z.string().trim().max(500).default(''),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }

    const owned = db
      .prepare(
        `SELECT p.id
         FROM payments p
         JOIN orders o ON o.id = p.order_id
         WHERE p.id = ? AND (o.buyer_user_id = ? OR (? != '' AND LOWER(o.buyer_email) = LOWER(?)))`
      )
      .get(req.params.paymentId, req.auth!.userId, req.auth!.email || '', req.auth!.email || '') as { id: string } | undefined;

    if (!owned) {
      return res.status(404).json({
        error: 'PAYMENT_NOT_FOUND',
        message: 'Transaction not found for this account.',
      });
    }

    const { label, note } = parsed.data;
    if (!label && !note) {
      db.prepare('DELETE FROM transaction_notes WHERE user_id = ? AND payment_id = ?').run(
        req.auth!.userId,
        owned.id
      );
      return res.json({ paymentId: owned.id, privateLabel: '', privateNote: '' });
    }

    const existing = db
      .prepare('SELECT id FROM transaction_notes WHERE user_id = ? AND payment_id = ?')
      .get(req.auth!.userId, owned.id) as { id: string } | undefined;

    if (existing) {
      db.prepare(
        `UPDATE transaction_notes
         SET label = ?, note = ?, updated_at = datetime('now')
         WHERE id = ?`
      ).run(label, note, existing.id);
    } else {
      db.prepare(
        `INSERT INTO transaction_notes (id, user_id, payment_id, label, note)
         VALUES (?, ?, ?, ?, ?)`
      ).run(`tnote_${crypto.randomUUID().replace(/-/g, '')}`, req.auth!.userId, owned.id, label, note);
    }

    return res.json({
      paymentId: owned.id,
      privateLabel: label,
      privateNote: note,
    });
  });

  router.get('/:piPaymentId', (req, res) => {
    const precheck = precheckOrderOrPaymentCredentials(req);
    if (!precheck.ok) {
      return res.status(precheck.status).json({ error: precheck.error, message: precheck.message });
    }

    const payment = db
      .prepare(
        `SELECT p.*, o.order_reference, o.external_order_id, o.status as order_status, o.buyer_user_id, o.buyer_email, m.business_name
         FROM payments p
         JOIN orders o ON o.id = p.order_id
         JOIN merchants m ON m.id = p.merchant_id
         WHERE p.pi_payment_id = ? OR p.id = ?`
      )
      .get(req.params.piPaymentId, req.params.piPaymentId) as Record<string, unknown> | undefined;

    if (!payment) return respondMissingProtectedResource(req, res, 'PAYMENT_NOT_FOUND');

    const authz = authorizeOrderAccess(req, {
      id: payment.order_id,
      merchant_id: payment.merchant_id,
      buyer_user_id: payment.buyer_user_id,
      buyer_email: payment.buyer_email,
    });
    if (!authz.authorized) {
      return res.status(authz.status).json({ error: authz.error, message: authz.message });
    }

    const events = db
      .prepare('SELECT * FROM payment_events WHERE payment_id = ? ORDER BY created_at ASC')
      .all(String(payment.id));
    let sellerPayout: Record<string, unknown> | undefined;
    try {
      sellerPayout = db
        .prepare('SELECT * FROM seller_payouts WHERE payment_id = ? LIMIT 1')
        .get(String(payment.id)) as Record<string, unknown> | undefined;
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    const isPrivilegedViewer =
      Boolean(req.auth) &&
      (req.auth!.role === 'ADMIN' ||
        req.auth!.role === 'SUPER_ADMIN' ||
        (req.auth!.merchantId && req.auth!.merchantId === String(payment.merchant_id)) ||
        (payment.buyer_user_id && req.auth!.userId === String(payment.buyer_user_id)) ||
        matchesAuthBuyerEmail(payment.buyer_email, req.auth!.email));

    const safePayment = { ...payment };
    delete safePayment.buyer_user_id;
    delete safePayment.buyer_email;
    if (!isPrivilegedViewer) {
      delete safePayment.payer_pi_uid;
    }

    return res.json({
      payment: {
        ...safePayment,
        amountPi: stroopsToPi(Number(payment.amount_stroops)),
      },
      events,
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

  // Refund request workflow (respecting Pi A2U feasibility gate)
  router.post('/refunds', requireAuth, (req, res) => {
    const schema = z.object({
      orderId: z.string().min(4),
      reason: z.string().trim().min(5).max(500),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(parsed.data.orderId) as Record<string, unknown> | undefined;
    if (!order) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });

    const isOwner =
      (order.buyer_user_id && String(order.buyer_user_id) === req.auth!.userId) ||
      matchesAuthBuyerEmail(order.buyer_email, req.auth!.email) ||
      (req.auth!.merchantId && String(order.merchant_id) === req.auth!.merchantId);

    if (!isOwner && req.auth!.role !== 'ADMIN' && req.auth!.role !== 'SUPER_ADMIN') {
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Only the buyer or merchant on this order may request a refund.',
      });
    }

    const payment = db
      .prepare("SELECT * FROM payments WHERE order_id = ? AND status = 'COMPLETED'")
      .get(String(order.id)) as Record<string, unknown> | undefined;
    if (!payment) {
      return res.status(400).json({ error: 'NO_COMPLETED_PAYMENT', message: 'Refunds can only be requested on verified completed payments' });
    }

    const existingRefund = db
      .prepare('SELECT id FROM refunds WHERE payment_id = ?')
      .get(String(payment.id)) as { id: string } | undefined;
    if (existingRefund) {
      return res.status(409).json({
        error: 'REFUND_ALREADY_REQUESTED',
        message: 'A refund request already exists for this payment.',
      });
    }

    const merchant = db
      .prepare('SELECT user_id FROM merchants WHERE id = ?')
      .get(String(order.merchant_id)) as { user_id: string } | undefined;

    const settings = getComplianceSettings();
    const refundId = `ref_${crypto.randomUUID().replace(/-/g, '')}`;
    const note = settings.custodialA2uEnabled
      ? 'Queued for Pi App-to-User (A2U) refund settlement'
      : 'Merchant direct-refund review required (automated custodial A2U payouts disabled pending KYB/Mainnet approval)';

    db.transaction(() => {
      db.prepare(
        `INSERT INTO refunds (id, payment_id, order_id, merchant_id, requested_by_user_id, amount_stroops, reason, status, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'REFUND_PENDING', ?)`
      ).run(refundId, String(payment.id), String(order.id), String(order.merchant_id), req.auth!.userId, Number(payment.amount_stroops), parsed.data.reason, note);

      db.prepare("UPDATE payments SET status = 'REFUND_PENDING', updated_at = datetime('now') WHERE id = ?").run(String(payment.id));
      db.prepare("UPDATE orders SET status = 'REFUND_PENDING', updated_at = datetime('now') WHERE id = ?").run(String(order.id));

      if (merchant) {
        db.prepare(
          `INSERT INTO notifications (id, user_id, category, title, body, is_read)
           VALUES (?, ?, 'REFUND', ?, ?, 0)`
        ).run(
          `ntf_${crypto.randomUUID().replace(/-/g, '')}`,
          merchant.user_id,
          `Refund Requested: Order ${String(order.order_reference)}`,
          `${getActorLabel(req)} requested a refund of ${stroopsToPi(Number(payment.amount_stroops))} Pi. Reason: ${parsed.data.reason.slice(0, 140)}`
        );
      }

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'REFUND_REQUESTED',
        entityType: 'refund',
        entityId: refundId,
        natureOfChange: `Requested refund of ${stroopsToPi(Number(payment.amount_stroops))} Pi for order ${String(order.order_reference)}`,
        metadata: {
          orderId: String(order.id),
          orderReference: String(order.order_reference),
          amountStroops: Number(payment.amount_stroops),
        },
        ipAddress: req.ip,
      });
    })();

    return res.status(201).json({
      refundId,
      status: 'REFUND_PENDING',
      automatedA2uEnabled: settings.custodialA2uEnabled,
      note,
    });
  });

  // Dispute workflow
  router.post('/disputes', requireAuth, (req, res) => {
    const schema = z.object({
      orderId: z.string().min(4),
      reasonCategory: z.enum(['NON_DELIVERY', 'SIGNIFICANTLY_NOT_AS_DESCRIBED', 'UNAUTHORIZED_CHARGE', 'SERVICE_INCOMPLETE']),
      description: z.string().trim().min(10).max(2000),
      evidence: z.string().trim().max(4000).optional(),
      evidenceUrls: z.array(z.string().trim().max(500)).max(5).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(parsed.data.orderId) as Record<string, unknown> | undefined;
    if (!order) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });

    const isBuyerOwner =
      (order.buyer_user_id && String(order.buyer_user_id) === req.auth!.userId) ||
      matchesAuthBuyerEmail(order.buyer_email, req.auth!.email);
    if (!isBuyerOwner) {
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Only the buyer on this order can open a dispute.',
      });
    }

    const payment = db.prepare('SELECT * FROM payments WHERE order_id = ?').get(String(order.id)) as Record<string, unknown> | undefined;
    if (!payment || payment.status !== 'COMPLETED') {
      return res.status(400).json({ error: 'DISPUTE_REQUIRES_COMPLETED_PAYMENT' });
    }

    const existingDispute = db
      .prepare('SELECT id FROM disputes WHERE payment_id = ?')
      .get(String(payment.id)) as { id: string } | undefined;
    if (existingDispute) {
      return res.status(409).json({
        error: 'DISPUTE_ALREADY_EXISTS',
        message: 'A dispute has already been submitted for this transaction.',
      });
    }

    const evidenceItems: Array<{ type: string; content: string; submittedAt: string }> = [];
    const nowIso = new Date().toISOString();
    if (parsed.data.evidence && parsed.data.evidence.length > 0) {
      evidenceItems.push({
        type: 'BUYER_STATEMENT_EVIDENCE',
        content: parsed.data.evidence,
        submittedAt: nowIso,
      });
    }
    for (const ref of parsed.data.evidenceUrls || []) {
      const trimmed = ref.trim();
      if (trimmed) {
        const urlCheck = isSafeEvidenceRefOrUrl(trimmed);
        if (!urlCheck.valid) {
          return res.status(400).json({ error: 'INVALID_EVIDENCE_URL', message: urlCheck.reason });
        }
        evidenceItems.push({
          type: 'SUPPORTING_REFERENCE',
          content: trimmed,
          submittedAt: nowIso,
        });
      }
    }

    const merchant = db
      .prepare('SELECT id, user_id, business_name FROM merchants WHERE id = ?')
      .get(String(order.merchant_id)) as { id: string; user_id: string; business_name: string } | undefined;

    const disputeId = `dsp_${crypto.randomUUID().replace(/-/g, '')}`;
    db.transaction(() => {
      db.prepare(
        `INSERT INTO disputes (id, order_id, payment_id, buyer_user_id, merchant_id, reason_category, description, evidence_json, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')`
      ).run(
        disputeId,
        String(order.id),
        String(payment.id),
        req.auth!.userId,
        String(order.merchant_id),
        parsed.data.reasonCategory,
        parsed.data.description,
        JSON.stringify(evidenceItems)
      );

      db.prepare("UPDATE payments SET status = 'DISPUTED', updated_at = datetime('now') WHERE id = ?").run(String(payment.id));
      db.prepare("UPDATE orders SET status = 'DISPUTED', updated_at = datetime('now') WHERE id = ?").run(String(order.id));

      if (merchant) {
        db.prepare(
          `INSERT INTO notifications (id, user_id, category, title, body, is_read)
           VALUES (?, ?, 'DISPUTE', ?, ?, 0)`
        ).run(
          `ntf_${crypto.randomUUID().replace(/-/g, '')}`,
          merchant.user_id,
          `Dispute Opened: Order ${String(order.order_reference)}`,
          `Buyer ${getActorLabel(req)} marked payment (${stroopsToPi(Number(payment.amount_stroops))} Pi) as DISPUTED (${parsed.data.reasonCategory}). ${parsed.data.evidence ? `Evidence provided: ${parsed.data.evidence.slice(0, 160)}` : parsed.data.description.slice(0, 160)}`
        );
      }

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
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
        ipAddress: req.ip,
      });
    })();

    void dispatchMerchantWebhook(db, String(order.merchant_id), 'order.disputed', {
      disputeId,
      orderId: String(order.id),
      orderReference: String(order.order_reference),
      paymentId: String(payment.id),
      reasonCategory: parsed.data.reasonCategory,
      description: parsed.data.description,
      evidence: evidenceItems,
    }).catch(() => {});

    return res.status(201).json({
      disputeId,
      status: 'OPEN',
      paymentStatus: 'DISPUTED',
      merchantNotified: Boolean(merchant),
      evidenceCount: evidenceItems.length,
    });
  });

  // Genuine verified-purchase reviews only
  router.post('/reviews', requireAuth, (req, res) => {
    const schema = z.object({
      orderId: z.string().min(4),
      rating: z.number().int().min(1).max(5),
      comment: z.string().min(5).max(1000),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const order = db
      .prepare("SELECT * FROM orders WHERE id = ? AND status IN ('PAID', 'FULFILLED')")
      .get(parsed.data.orderId) as Record<string, unknown> | undefined;

    if (!order) {
      return res.status(403).json({
        error: 'VERIFIED_PURCHASE_REQUIRED',
        message: 'Reviews can only be submitted for verified paid orders.',
      });
    }

    const isOrderBuyer =
      (order.buyer_user_id && String(order.buyer_user_id) === req.auth!.userId) ||
      matchesAuthBuyerEmail(order.buyer_email, req.auth!.email);
    if (!isOrderBuyer) {
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Only the verified buyer on this order may submit a review.',
      });
    }

    const existingReview = db
      .prepare('SELECT id FROM reviews WHERE order_id = ?')
      .get(String(order.id));
    if (existingReview) {
      return res.status(409).json({
        error: 'REVIEW_ALREADY_SUBMITTED',
        message: 'A verified review has already been recorded for this order.',
      });
    }

    const reviewId = `rev_${crypto.randomUUID().replace(/-/g, '')}`;
    db.transaction(() => {
      db.prepare(
        `INSERT INTO reviews (id, order_id, merchant_id, buyer_user_id, rating, comment, verified_purchase)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      ).run(reviewId, String(order.id), String(order.merchant_id), req.auth!.userId, parsed.data.rating, parsed.data.comment);

      const avg = db
        .prepare('SELECT AVG(rating) as avg_rating FROM reviews WHERE merchant_id = ?')
        .get(String(order.merchant_id)) as { avg_rating: number };

      db.prepare('UPDATE merchants SET reputation_avg_x100 = ? WHERE id = ?').run(
        Math.round((avg.avg_rating || 0) * 100),
        String(order.merchant_id)
      );

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'VERIFIED_REVIEW_CREATED',
        entityType: 'review',
        entityId: reviewId,
        natureOfChange: `Verified buyer submitted ${parsed.data.rating}/5 review for merchant ${String(order.merchant_id)}`,
        ipAddress: req.ip,
      });
    })();

    return res.status(201).json({ reviewId, verifiedPurchase: true });
  });

  return router;
}
