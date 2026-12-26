import { Hono } from 'hono';
import { z } from 'zod';
import { generateId, isSafeEvidenceRefOrUrl } from '../crypto.ts';
import { buildAuditInsertStatement, getClientIp, requireAuth } from '../security.ts';
import { UserRole } from '../../../../packages/shared/src/types.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';

const EvidenceType = z.enum([
  'PACKING_PHOTO',
  'COURIER_RECEIPT',
  'DELIVERY_PROOF',
  'DIGITAL_DELIVERY',
  'SERVICE_DELIVERABLE',
  'SERVICE_MILESTONE',
]);

const DisputeReason = z.enum([
  'ITEM_NOT_RECEIVED',
  'WRONG_ITEM',
  'DAMAGED_ITEM',
  'NOT_AS_DESCRIBED',
  'DIGITAL_NOT_RECEIVED',
  'SERVICE_NOT_DELIVERED',
  'SERVICE_INCOMPLETE',
  'DUPLICATE_CHARGE',
  'OTHER',
]);

function validateEvidenceReference(value: string): { valid: boolean; reason?: string } {
  const safe = isSafeEvidenceRefOrUrl(value);
  if (!safe.valid) return safe;
  if (/^http:\/\//i.test(value.trim())) {
    return { valid: false, reason: 'Evidence URLs must use HTTPS.' };
  }
  return { valid: true };
}

function isAdmin(role: string): boolean {
  return role === UserRole.ADMIN || role === UserRole.SUPER_ADMIN;
}

async function resolveOrderAccess(db: D1Database, orderId: string, auth: {
  userId: string; email?: string | null; merchantId?: string; role: string;
}) {
  const order = await db.prepare(
    `SELECT o.id, o.order_reference, o.merchant_id, o.buyer_user_id, o.buyer_email,
            o.status, o.lifecycle_stage, m.user_id AS merchant_owner_user_id
     FROM orders o JOIN merchants m ON m.id = o.merchant_id
     WHERE o.id = ? OR o.order_reference = ?`
  ).bind(orderId, orderId).first<Record<string, unknown>>();
  if (!order) return { order: null, allowed: false };
  const buyer = Boolean(order.buyer_user_id && String(order.buyer_user_id) === auth.userId) ||
    Boolean(order.buyer_email && auth.email && String(order.buyer_email).toLowerCase() === auth.email.toLowerCase());
  const merchant = Boolean(auth.merchantId && String(order.merchant_id) === auth.merchantId);
  return { order, allowed: buyer || merchant || isAdmin(auth.role), buyer, merchant };
}

export function createTrustRoutes() {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();

  // Merchant-submitted evidence is retained in an immutable, attributable record.
  // A URL is evidence supplied by the merchant, not independent proof of delivery.
  app.post('/orders/:orderId/evidence', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    if (!auth.merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);
    const parsed = z.object({
      evidenceType: EvidenceType,
      evidenceRef: z.string().trim().min(8).max(500),
      description: z.string().trim().max(1000).default(''),
    }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const safe = validateEvidenceReference(parsed.data.evidenceRef);
    if (!safe.valid) return c.json({ error: 'UNSAFE_EVIDENCE_REFERENCE', message: safe.reason }, 400);

    const db = c.env.DB;
    const order = await db.prepare(
      'SELECT id, order_reference, status FROM orders WHERE id = ? AND merchant_id = ?'
    ).bind(c.req.param('orderId'), auth.merchantId).first<{ id: string; order_reference: string; status: string }>();
    if (!order) return c.json({ error: 'ORDER_NOT_FOUND' }, 404);
    if (!['PAID', 'PROCESSING', 'FULFILLED', 'DISPUTED'].includes(order.status)) {
      return c.json({ error: 'ORDER_NOT_READY_FOR_EVIDENCE', message: 'Evidence can only be attached to a paid order.' }, 409);
    }

    const evidenceId = generateId('evd');
    const audit = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ORDER_FULFILLMENT_EVIDENCE_ADDED',
      entityType: 'order_fulfillment_evidence',
      entityId: evidenceId,
      metadata: { orderId: order.id, evidenceType: parsed.data.evidenceType },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    await db.batch([
      db.prepare(
        `INSERT INTO order_fulfillment_evidence
         (id, order_id, merchant_id, submitted_by_user_id, evidence_type, evidence_ref, description)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(evidenceId, order.id, auth.merchantId, auth.userId, parsed.data.evidenceType, parsed.data.evidenceRef, parsed.data.description),
      db.prepare(
        `INSERT INTO order_timeline_events (id, order_id, stage, actor_type, actor_user_id, title, description, metadata_json)
         VALUES (?, ?, COALESCE((SELECT lifecycle_stage FROM orders WHERE id = ?), 'PAID'), 'MERCHANT', ?, 'Fulfillment Evidence Added', ?, ?)`
      ).bind(generateId('ote'), order.id, order.id, auth.userId, parsed.data.description || parsed.data.evidenceType, JSON.stringify({ evidenceId, evidenceType: parsed.data.evidenceType })),
      audit.statement,
    ]);
    return c.json({ evidenceId, orderId: order.id, evidenceType: parsed.data.evidenceType, status: 'RECORDED_AS_MERCHANT_SUBMITTED' }, 201);
  });

  app.get('/orders/:orderId/evidence', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const db = c.env.DB;
    const access = await resolveOrderAccess(db, c.req.param('orderId'), auth);
    if (!access.order) return c.json({ error: 'ORDER_NOT_FOUND' }, 404);
    if (!access.allowed) return c.json({ error: 'FORBIDDEN' }, 403);
    const evidence = await db.prepare(
      `SELECT id, evidence_type, evidence_ref, description, submitted_by_user_id, created_at
       FROM order_fulfillment_evidence WHERE order_id = ? ORDER BY created_at ASC`
    ).bind(String(access.order.id)).all();
    return c.json({ evidence: evidence.results || [] });
  });

  app.post('/orders/:orderId/disputes', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const parsed = z.object({
      reasonCategory: DisputeReason,
      description: z.string().trim().min(15).max(3000),
      evidenceRefs: z.array(z.string().trim().min(8).max(500)).max(8).default([]),
    }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    for (const ref of parsed.data.evidenceRefs) {
      const safe = validateEvidenceReference(ref);
      if (!safe.valid) return c.json({ error: 'UNSAFE_EVIDENCE_REFERENCE', message: safe.reason }, 400);
    }

    const db = c.env.DB;
    const access = await resolveOrderAccess(db, c.req.param('orderId'), auth);
    if (!access.order) return c.json({ error: 'ORDER_NOT_FOUND' }, 404);
    if (!access.buyer) return c.json({ error: 'BUYER_ONLY', message: 'Only the buyer associated with this order can open a dispute.' }, 403);
    if (!['PAID', 'PROCESSING', 'FULFILLED', 'DISPUTED'].includes(String(access.order.status))) {
      return c.json({ error: 'ORDER_NOT_DISPUTABLE', message: 'A dispute requires a paid order.' }, 409);
    }

    const existing = await db.prepare(
      `SELECT id FROM order_disputes WHERE order_id = ? AND status IN ('OPEN', 'UNDER_REVIEW') LIMIT 1`
    ).bind(String(access.order.id)).first<{ id: string }>();
    if (existing) return c.json({ error: 'ACTIVE_DISPUTE_EXISTS', disputeId: existing.id }, 409);

    const payment = await db.prepare(
      `SELECT id FROM payments WHERE order_id = ? AND status IN ('COMPLETED', 'REFUND_PENDING') ORDER BY created_at DESC LIMIT 1`
    ).bind(String(access.order.id)).first<{ id: string }>();
    const disputeId = generateId('dsp');
    const audit = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ORDER_DISPUTE_OPENED',
      entityType: 'order_dispute',
      entityId: disputeId,
      metadata: { orderId: access.order.id, reasonCategory: parsed.data.reasonCategory },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    const merchantOwner = String(access.order.merchant_owner_user_id || '');
    const batch: D1PreparedStatement[] = [
      db.prepare(
        `INSERT INTO order_disputes
         (id, order_id, payment_id, merchant_id, buyer_user_id, reason_category, description, evidence_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(disputeId, String(access.order.id), payment?.id || null, String(access.order.merchant_id), auth.userId,
        parsed.data.reasonCategory, parsed.data.description, JSON.stringify(parsed.data.evidenceRefs)),
      db.prepare(
        `INSERT INTO order_dispute_events (id, dispute_id, actor_type, actor_user_id, event_type, notes)
         VALUES (?, ?, 'BUYER', ?, 'DISPUTE_OPENED', ?)`
      ).bind(generateId('dse'), disputeId, auth.userId, parsed.data.description),
      db.prepare(
        `UPDATE orders SET status = 'DISPUTED', lifecycle_stage = 'DISPUTED', updated_at = datetime('now') WHERE id = ?`
      ).bind(String(access.order.id)),
      audit.statement,
    ];
    if (merchantOwner) batch.push(db.prepare(
      `INSERT INTO notifications (id, user_id, category, title, body) VALUES (?, ?, 'DISPUTE', ?, ?)`
    ).bind(generateId('ntf'), merchantOwner, `Buyer dispute · ${String(access.order.order_reference)}`,
      `A buyer opened a dispute: ${parsed.data.reasonCategory}. Respond through the merchant support workflow.`));
    await db.batch(batch);
    return c.json({ disputeId, orderId: String(access.order.id), status: 'OPEN' }, 201);
  });

  app.get('/orders/:orderId/disputes', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const db = c.env.DB;
    const access = await resolveOrderAccess(db, c.req.param('orderId'), auth);
    if (!access.order) return c.json({ error: 'ORDER_NOT_FOUND' }, 404);
    if (!access.allowed) return c.json({ error: 'FORBIDDEN' }, 403);
    const disputes = await db.prepare(
      'SELECT * FROM order_disputes WHERE order_id = ? ORDER BY created_at DESC'
    ).bind(String(access.order.id)).all<Record<string, unknown>>();
    const withEvents = await Promise.all((disputes.results || []).map(async (dispute) => {
      const events = await db.prepare(
        'SELECT id, actor_type, actor_user_id, event_type, notes, metadata_json, created_at FROM order_dispute_events WHERE dispute_id = ? ORDER BY created_at ASC'
      ).bind(String(dispute.id)).all();
      return { ...dispute, events: events.results || [] };
    }));
    return c.json({ disputes: withEvents });
  });

  app.post('/disputes/:disputeId/respond', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    if (!auth.merchantId) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);
    const parsed = z.object({
      response: z.string().trim().min(15).max(3000),
      evidenceRefs: z.array(z.string().trim().min(8).max(500)).max(8).default([]),
    }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    for (const ref of parsed.data.evidenceRefs) {
      const safe = isSafeEvidenceRefOrUrl(ref);
      if (!safe.valid) return c.json({ error: 'UNSAFE_EVIDENCE_REFERENCE', message: safe.reason }, 400);
    }
    const db = c.env.DB;
    const dispute = await db.prepare(
      `SELECT d.id, d.order_id, d.status, o.buyer_user_id, o.order_reference
       FROM order_disputes d JOIN orders o ON o.id = d.order_id
       WHERE d.id = ? AND d.merchant_id = ?`
    ).bind(c.req.param('disputeId'), auth.merchantId).first<{
      id: string; order_id: string; status: string; buyer_user_id: string | null; order_reference: string;
    }>();
    if (!dispute) return c.json({ error: 'DISPUTE_NOT_FOUND' }, 404);
    if (!['OPEN', 'UNDER_REVIEW'].includes(dispute.status)) return c.json({ error: 'DISPUTE_CLOSED' }, 409);
    const statements: D1PreparedStatement[] = [
      db.prepare(
        `UPDATE order_disputes SET status = 'UNDER_REVIEW', updated_at = datetime('now') WHERE id = ?`
      ).bind(dispute.id),
      db.prepare(
        `INSERT INTO order_dispute_events (id, dispute_id, actor_type, actor_user_id, event_type, notes, metadata_json)
         VALUES (?, ?, 'MERCHANT', ?, 'MERCHANT_RESPONSE', ?, ?)`
      ).bind(generateId('dse'), dispute.id, auth.userId, parsed.data.response, JSON.stringify({ evidenceRefs: parsed.data.evidenceRefs })),
    ];
    if (dispute.buyer_user_id) {
      statements.push(db.prepare(
        `INSERT INTO notifications (id, user_id, category, title, body)
         VALUES (?, ?, 'DISPUTE', ?, ?)`
      ).bind(generateId('ntf'), dispute.buyer_user_id,
        `Seller responded · ${dispute.order_reference}`,
        'The seller has submitted a response to your buyer protection case. Open My Orders to review it.'));
    }
    await db.batch(statements);
    return c.json({ disputeId: dispute.id, status: 'UNDER_REVIEW', responseRecorded: true });
  });

  app.post('/disputes/:disputeId/resolve', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    if (!isAdmin(auth.role)) return c.json({ error: 'ADMIN_ONLY' }, 403);
    const parsed = z.object({
      outcome: z.enum(['RESOLVED_BUYER', 'RESOLVED_SELLER', 'CLOSED']),
      notes: z.string().trim().min(10).max(2000),
    }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    const db = c.env.DB;
    const dispute = await db.prepare(
      `SELECT d.id, d.order_id, d.status, o.buyer_user_id, o.order_reference
       FROM order_disputes d JOIN orders o ON o.id = d.order_id WHERE d.id = ?`
    ).bind(c.req.param('disputeId')).first<{
      id: string; order_id: string; status: string; buyer_user_id: string | null; order_reference: string;
    }>();
    if (!dispute) return c.json({ error: 'DISPUTE_NOT_FOUND' }, 404);
    if (!['OPEN', 'UNDER_REVIEW'].includes(dispute.status)) return c.json({ error: 'DISPUTE_ALREADY_RESOLVED' }, 409);
    const audit = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ORDER_DISPUTE_RESOLVED',
      entityType: 'order_dispute',
      entityId: dispute.id,
      metadata: { outcome: parsed.data.outcome },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    await db.batch([
      db.prepare(
        `UPDATE order_disputes SET status = ?, resolution_notes = ?, reviewed_by_user_id = ?,
         reviewed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`
      ).bind(parsed.data.outcome, parsed.data.notes, auth.userId, dispute.id),
      db.prepare(
        `INSERT INTO order_dispute_events (id, dispute_id, actor_type, actor_user_id, event_type, notes)
         VALUES (?, ?, 'ADMIN', ?, ?, ?)`
      ).bind(generateId('dse'), dispute.id, auth.userId, parsed.data.outcome, parsed.data.notes),
      ...(dispute.buyer_user_id ? [db.prepare(
        `INSERT INTO notifications (id, user_id, category, title, body)
         VALUES (?, ?, 'DISPUTE', ?, ?)`
      ).bind(generateId('ntf'), dispute.buyer_user_id,
        `Buyer protection case resolved · ${dispute.order_reference}`,
        `Your case outcome is ${parsed.data.outcome}. ${parsed.data.notes}`)] : []),
      audit.statement,
    ]);
    return c.json({ disputeId: dispute.id, status: parsed.data.outcome, orderPaymentStatusChanged: false, refundAutomaticallyIssued: false,
      message: parsed.data.outcome === 'RESOLVED_BUYER'
        ? 'Buyer-favourable outcome recorded. This does not itself issue a Pi refund; a separate verified Pi refund settlement is required.'
        : 'Dispute outcome recorded.' });
  });

  return app;
}
