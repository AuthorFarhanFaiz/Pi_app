import { Router } from 'express';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { piToStroops, stroopsToPi } from '../../../../packages/payment-core/src/decimal-money.ts';
import {
  PiA2uError,
  PiA2uService,
  resolveEffectivePiNetworkMode,
  sanitizeA2uErrorMessage,
  type PiA2uSdkFactory,
} from '../../../../packages/payment-core/src/pi-a2u-service.ts';
import { normalizePublicEmail, UserRole } from '../../../../packages/shared/src/types.ts';
import {
  AUTHORIZED_SUPER_ADMIN_EMAIL,
  decryptMfaSecret,
  verifyPassword,
  verifyTotpCodeWithStep,
} from '../../../../packages/security/src/crypto.ts';
import {
  type AuthenticatedContext,
  requireAuth,
  requireRole,
  verifyAuditLogChain,
  writeAuditLog,
} from '../middleware/security.ts';
import { buildConfigDiagnostics, loadRuntimeConfig } from '../config/env.ts';
import type { PiNetworkClient } from '../../../../packages/payment-core/src/pi-network-client.ts';

function parseSqliteUtcMs(ts: string | null | undefined): number {
  if (!ts) return NaN;
  if (ts.includes('T')) return new Date(ts).getTime();
  return new Date(`${ts.replace(' ', 'T')}Z`).getTime();
}

function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table|no such column|has no column named/i.test(msg);
}

function requireSuperAdminGovernance(
  db: Database.Database,
  auth: AuthenticatedContext,
  options: { requireStepUp: boolean; mfaCode?: string; reauthPassword?: string }
): { ok: true } | { ok: false; status: 401 | 403; error: string; message: string } {
  const user = db
    .prepare(
      'SELECT id, email, role, password_hash, email_verified, mfa_enabled, mfa_secret, mfa_last_used_step FROM users WHERE id = ?'
    )
    .get(auth.userId) as
    | {
        id: string;
        email: string | null;
        role: string;
        password_hash: string | null;
        email_verified: number;
        mfa_enabled: number;
        mfa_secret: string | null;
        mfa_last_used_step: number | null;
      }
    | undefined;

  if (
    !user ||
    user.role !== UserRole.SUPER_ADMIN ||
    (user.email || '').toLowerCase() !== AUTHORIZED_SUPER_ADMIN_EMAIL
  ) {
    return {
      ok: false,
      status: 403,
      error: 'SUPER_ADMIN_LOCKED',
      message: 'This governance operation is strictly locked to the verified Super Admin account.',
    };
  }

  if (Number(user.email_verified) !== 1) {
    return {
      ok: false,
      status: 403,
      error: 'EMAIL_VERIFICATION_REQUIRED',
      message: 'Super Admin email address must be verified before performing governance actions.',
    };
  }

  if (Number(user.mfa_enabled) !== 1 || !user.mfa_secret) {
    return {
      ok: false,
      status: 403,
      error: 'MFA_SETUP_REQUIRED',
      message: 'TOTP MFA must be enabled on the Super Admin account before governance actions.',
    };
  }

  if (!options.requireStepUp) {
    return { ok: true };
  }

  const mfaCode = options.mfaCode?.trim();
  if (mfaCode) {
    const plainSecret = decryptMfaSecret(user.mfa_secret);
    const stepCheck = plainSecret
      ? verifyTotpCodeWithStep(plainSecret, mfaCode, user.mfa_last_used_step)
      : { valid: false, matchedStep: null, replayed: false };
    if (!stepCheck.valid || stepCheck.matchedStep === null) {
      return {
        ok: false,
        status: 401,
        error: 'INVALID_STEP_UP_CREDENTIALS',
        message: 'Invalid or already-used 6-digit MFA verification code for Super Admin step-up.',
      };
    }
    const consumed = db.prepare("UPDATE users SET mfa_last_used_step = ?, updated_at = datetime('now') WHERE id = ? AND (mfa_last_used_step IS NULL OR mfa_last_used_step < ?)").run(stepCheck.matchedStep, user.id, stepCheck.matchedStep);
    if (consumed.changes !== 1) {
      return {
        ok: false,
        status: 401,
        error: 'INVALID_STEP_UP_CREDENTIALS',
        message: 'Invalid or already-used 6-digit MFA verification code for Super Admin step-up.',
      };
    }
    return { ok: true };
  }

  if (options.reauthPassword) {
    if (!user.password_hash || !verifyPassword(options.reauthPassword, user.password_hash)) {
      return {
        ok: false,
        status: 401,
        error: 'INVALID_STEP_UP_CREDENTIALS',
        message: 'Password re-authentication failed for Super Admin step-up.',
      };
    }
    return { ok: true };
  }

  if (auth.sessionId) {
    const sess = db
      .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
      .get(auth.sessionId) as { webauthn_verified_at: string | null } | undefined;
    const verifiedMs = parseSqliteUtcMs(sess?.webauthn_verified_at);
    if (Number.isFinite(verifiedMs) && Date.now() - verifiedMs <= 15 * 60 * 1000) {
      return { ok: true };
    }
  }

  return {
    ok: false,
    status: 403,
    error: 'STEP_UP_VERIFICATION_REQUIRED',
    message:
      'Step-up verification required: provide mfaCode, reauthPassword, or recent WebAuthn biometric verification.',
  };
}

function requireAdminStepUp(
  db: Database.Database,
  auth: AuthenticatedContext,
  options: { mfaCode?: string; reauthPassword?: string }
): { ok: true } | { ok: false; status: 401 | 403; error: string; message: string } {
  const user = db
    .prepare(
      'SELECT id, role, status, password_hash, mfa_enabled, mfa_secret, mfa_last_used_step FROM users WHERE id = ?'
    )
    .get(auth.userId) as
    | {
        id: string;
        role: string;
        status: string;
        password_hash: string | null;
        mfa_enabled: number;
        mfa_secret: string | null;
        mfa_last_used_step: number | null;
      }
    | undefined;

  if (
    !user ||
    user.status !== 'ACTIVE' ||
    (user.role !== UserRole.ADMIN && user.role !== UserRole.SUPER_ADMIN)
  ) {
    return {
      ok: false,
      status: 403,
      error: 'FORBIDDEN',
      message: 'Active administrator role required for this sensitive governance operation.',
    };
  }

  const mfaCode = options.mfaCode?.trim();
  if (mfaCode) {
    if (Number(user.mfa_enabled) !== 1 || !user.mfa_secret) {
      return {
        ok: false,
        status: 401,
        error: 'INVALID_STEP_UP_CREDENTIALS',
        message: 'TOTP MFA is not enabled on this administrator account.',
      };
    }
    const plainSecret = decryptMfaSecret(user.mfa_secret);
    const stepCheck = plainSecret
      ? verifyTotpCodeWithStep(plainSecret, mfaCode, user.mfa_last_used_step)
      : { valid: false, matchedStep: null, replayed: false };
    if (!stepCheck.valid || stepCheck.matchedStep === null) {
      return {
        ok: false,
        status: 401,
        error: 'INVALID_STEP_UP_CREDENTIALS',
        message: 'Invalid or already-used 6-digit MFA verification code for administrator step-up.',
      };
    }
    const consumed = db.prepare("UPDATE users SET mfa_last_used_step = ?, updated_at = datetime('now') WHERE id = ? AND (mfa_last_used_step IS NULL OR mfa_last_used_step < ?)").run(stepCheck.matchedStep, user.id, stepCheck.matchedStep);
    if (consumed.changes !== 1) {
      return {
        ok: false,
        status: 401,
        error: 'INVALID_STEP_UP_CREDENTIALS',
        message: 'Invalid or already-used 6-digit MFA verification code for administrator step-up.',
      };
    }
    return { ok: true };
  }

  if (options.reauthPassword) {
    if (!user.password_hash || !verifyPassword(options.reauthPassword, user.password_hash)) {
      return {
        ok: false,
        status: 401,
        error: 'INVALID_STEP_UP_CREDENTIALS',
        message: 'Password re-authentication failed for administrator step-up.',
      };
    }
    return { ok: true };
  }

  if (auth.sessionId) {
    const sess = db
      .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
      .get(auth.sessionId) as { webauthn_verified_at: string | null } | undefined;
    const verifiedMs = parseSqliteUtcMs(sess?.webauthn_verified_at);
    if (Number.isFinite(verifiedMs) && Date.now() - verifiedMs <= 15 * 60 * 1000) {
      return { ok: true };
    }
  }

  return {
    ok: false,
    status: 403,
    error: 'STEP_UP_VERIFICATION_REQUIRED',
    message:
      'Step-up verification required: provide mfaCode, reauthPassword, or recent WebAuthn biometric verification.',
  };
}

export function createAdminRouter(
  db: Database.Database,
  piClient?: PiNetworkClient,
  sdkFactory?: PiA2uSdkFactory
): Router {
  const router = Router();

  router.use(requireAuth, requireRole(UserRole.ADMIN, UserRole.SUPER_ADMIN));

  router.get('/config-status', (_req, res) => {
    const cfg = loadRuntimeConfig();
    const diagnostics = buildConfigDiagnostics(
      cfg,
      db,
      process.env,
      piClient?.getMode(),
      piClient?.isSandboxHarnessActive()
    );
    return res.json(diagnostics);
  });

  router.post('/pi-connectivity-check', async (req, res) => {
    const cfg = loadRuntimeConfig();
    const baseUrl = piClient?.getApiBaseUrl() || cfg.piApiBaseUrl;
    const mode = piClient?.getMode() || cfg.piNetworkMode;
    const hasKey = piClient ? piClient.hasApiKeyConfigured() : Boolean(cfg.piApiKey);

    try {
      const probeRes = await fetch(`${baseUrl}/me`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8_000),
      });
      const reachable = probeRes.status === 401 || probeRes.status === 200 || probeRes.status === 403;
      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'ADMIN_PI_CONNECTIVITY_CHECKED',
        entityType: 'system_config',
        entityId: 'pi_platform_api',
        natureOfChange: `Probed Pi Platform API host (${baseUrl}) -> HTTP ${probeRes.status}`,
        metadata: { baseUrl, httpStatus: probeRes.status, reachable, mode, keyConfigured: hasKey },
        ipAddress: req.ip,
      });
      return res.json({
        reachable,
        httpStatus: probeRes.status,
        apiBaseUrl: baseUrl,
        mode,
        appIdConfigured: Boolean(cfg.piAppId),
        serverApiKeyConfigured: hasKey,
        checkedAt: new Date().toISOString(),
        note: reachable
          ? 'Pi Platform API host responded cleanly to unauthenticated probe (401 expected without Pioneer Bearer token).'
          : `Unexpected HTTP ${probeRes.status} from Pi Platform host.`,
      });
    } catch (err) {
      return res.status(502).json({
        reachable: false,
        apiBaseUrl: baseUrl,
        mode,
        appIdConfigured: Boolean(cfg.piAppId),
        serverApiKeyConfigured: hasKey,
        checkedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : 'Network unreachable',
      });
    }
  });

  router.get('/overview', (_req, res) => {
    const merchantStats = db
      .prepare(
        `SELECT COUNT(*) as total,
                SUM(CASE WHEN verification_status = 'VERIFIED' THEN 1 ELSE 0 END) as verified,
                SUM(CASE WHEN verification_status = 'PENDING_REVIEW' THEN 1 ELSE 0 END) as pending_kyb
         FROM merchants`
      )
      .get() as Record<string, number>;

    const storeStats = db
      .prepare("SELECT COUNT(*) as active_stores FROM merchant_stores WHERE integration_status = 'CONNECTED'")
      .get() as { active_stores: number };

    const paymentStats = db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) as completed,
           SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as failed,
           COALESCE(SUM(CASE WHEN status = 'COMPLETED' THEN amount_stroops ELSE 0 END), 0) as volume_stroops
         FROM payments`
      )
      .get() as { completed: number; failed: number; volume_stroops: number };

    const commissionStats = db
      .prepare('SELECT COALESCE(SUM(fee_stroops), 0) as total_fees FROM commissions')
      .get() as { total_fees: number };

    const subscriptionRevenue = db
      .prepare("SELECT COALESCE(SUM(monthly_fee_usd_cents), 0) as mrr_cents FROM subscriptions WHERE status = 'ACTIVE'")
      .get() as { mrr_cents: number };

    const merchants = db
      .prepare(
        `SELECT m.*, u.email, u.full_name,
                (SELECT CASE WHEN mv.document_reference LIKE 'v1.%' THEN 'Encrypted reference on file' ELSE 'Legacy plaintext reference on file — remediation required' END FROM merchant_verifications mv WHERE mv.merchant_id = m.id ORDER BY submitted_at DESC LIMIT 1) as latest_kyb_doc
         FROM merchants m
         JOIN users u ON u.id = m.user_id
         ORDER BY m.created_at DESC
         LIMIT 50`
      )
      .all();

    const riskAlerts = db
      .prepare('SELECT * FROM risk_events ORDER BY created_at DESC LIMIT 30')
      .all();

    const disputes = db
      .prepare(
        `SELECT d.*, m.business_name, o.order_reference
         FROM disputes d
         JOIN merchants m ON m.id = d.merchant_id
         JOIN orders o ON o.id = d.order_id
         ORDER BY d.created_at DESC LIMIT 30`
      )
      .all();

    const auditLogs = db
      .prepare('SELECT * FROM audit_logs ORDER BY rowid DESC LIMIT 50')
      .all();

    const chainVerification = verifyAuditLogChain(db);

    const adminActions = db
      .prepare('SELECT * FROM admin_actions ORDER BY created_at DESC LIMIT 30')
      .all();

    const systemSettings = db.prepare('SELECT * FROM system_settings ORDER BY key ASC').all();

    let syncJobs: Array<Record<string, unknown>> = [];
    let returnRequests: Array<Record<string, unknown>> = [];
    try {
      syncJobs = db
        .prepare(
          `SELECT sj.*, m.business_name, ms.store_name
           FROM synchronization_jobs sj
           JOIN merchants m ON m.id = sj.merchant_id
           LEFT JOIN merchant_stores ms ON ms.id = sj.store_id
           ORDER BY sj.created_at DESC
           LIMIT 25`
        )
        .all() as Array<Record<string, unknown>>;
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    try {
      returnRequests = db
        .prepare(
          `SELECT rr.*, m.business_name, o.order_reference, o.total_stroops
           FROM return_requests rr
           JOIN merchants m ON m.id = rr.merchant_id
           JOIN orders o ON o.id = rr.order_id
           ORDER BY rr.created_at DESC
           LIMIT 25`
        )
        .all() as Array<Record<string, unknown>>;
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    return res.json({
      overview: {
        totalMerchants: merchantStats.total || 0,
        verifiedMerchants: merchantStats.verified || 0,
        pendingKyb: merchantStats.pending_kyb || 0,
        activeStores: storeStats.active_stores || 0,
        completedTransactions: paymentStats.completed || 0,
        failedPayments: paymentStats.failed || 0,
        transactionVolumePi: stroopsToPi(paymentStats.volume_stroops || 0),
        commissionRevenuePi: stroopsToPi(commissionStats.total_fees || 0),
        subscriptionMrrUsd: ((subscriptionRevenue.mrr_cents || 0) / 100).toFixed(2),
      },
      merchants,
      riskAlerts,
      disputes,
      auditLogs,
      chainVerification,
      adminActions,
      systemSettings,
      syncJobs,
      returnRequests: returnRequests.map((r) => ({
        ...r,
        totalPi: stroopsToPi(Number(r.total_stroops || 0)),
      })),
    });
  });

  router.get('/audit-logs', (req, res) => {
    const action = typeof req.query.action === 'string' ? req.query.action.trim() : '';
    const actorRole = typeof req.query.actorRole === 'string' ? req.query.actorRole.trim() : '';
    const entityType = typeof req.query.entityType === 'string' ? req.query.entityType.trim() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const limit = Math.min(500, Math.max(10, Number(req.query.limit) || 150));

    let logs = db
      .prepare('SELECT * FROM audit_logs ORDER BY rowid DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;

    if (action) logs = logs.filter((l) => String(l.action) === action);
    if (actorRole) logs = logs.filter((l) => String(l.actor_role || '') === actorRole);
    if (entityType) logs = logs.filter((l) => String(l.entity_type || '') === entityType);
    if (q) {
      logs = logs.filter((l) =>
        `${l.action} ${l.actor_user_id} ${l.actor_role} ${l.entity_type} ${l.entity_id} ${l.nature_of_change} ${l.ip_address}`
          .toLowerCase()
          .includes(q)
      );
    }

    return res.json({
      logs,
      chainVerification: verifyAuditLogChain(db),
    });
  });

  router.post('/merchants/:id/review', (req, res) => {
    const schema = z.object({
      decision: z.enum(['VERIFIED', 'REJECTED', 'SUSPENDED']),
      notes: z.string().min(3).max(500),
      mfaCode: z.string().trim().min(6).max(12).optional(),
      reauthPassword: z.string().min(1).max(128).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });
    const stepUp = requireAdminStepUp(db, req.auth!, {
      mfaCode: parsed.data.mfaCode,
      reauthPassword: parsed.data.reauthPassword,
    });
    if (!stepUp.ok) return res.status(stepUp.status).json({ error: stepUp.error, message: stepUp.message });

    const merchant = db.prepare('SELECT * FROM merchants WHERE id = ?').get(req.params.id) as Record<string, unknown> | undefined;
    if (!merchant) return res.status(404).json({ error: 'MERCHANT_NOT_FOUND' });

    const actionId = `adm_${crypto.randomUUID().replace(/-/g, '')}`;
    db.transaction(() => {
      db.prepare("UPDATE merchants SET verification_status = ?, updated_at = datetime('now') WHERE id = ?").run(
        parsed.data.decision,
        req.params.id
      );

      db.prepare(
        `UPDATE merchant_verifications
         SET status = ?, reviewer_user_id = ?, review_notes = ?, reviewed_at = datetime('now')
         WHERE merchant_id = ? AND status = 'PENDING_REVIEW'`
      ).run(
        parsed.data.decision === 'VERIFIED' ? 'APPROVED' : 'REJECTED',
        req.auth!.userId,
        parsed.data.notes,
        req.params.id
      );

      db.prepare(
        `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
         VALUES (?, ?, 'MERCHANT_KYB_REVIEW', 'merchant', ?, ?, ?, ?)`
      ).run(
        actionId,
        req.auth!.userId,
        req.params.id,
        parsed.data.notes,
        JSON.stringify({ verification_status: merchant.verification_status }),
        JSON.stringify({ verification_status: parsed.data.decision })
      );

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'ADMIN_MERCHANT_REVIEWED',
        entityType: 'merchant',
        entityId: req.params.id,
        natureOfChange: `Admin changed merchant KYB status from ${String(merchant.verification_status)} to ${parsed.data.decision}`,
        metadata: { decision: parsed.data.decision, notes: parsed.data.notes },
        ipAddress: req.ip,
      });
    })();

    return res.json({ updated: true, verificationStatus: parsed.data.decision });
  });

  router.post('/disputes/:id/resolve', (req, res) => {
    const schema = z.object({
      status: z.enum(['UNDER_ADMIN_REVIEW', 'RESOLVED_BUYER', 'RESOLVED_MERCHANT', 'CLOSED']),
      resolutionNotes: z.string().min(5).max(1000),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const dispute = db.prepare('SELECT * FROM disputes WHERE id = ?').get(req.params.id) as Record<string, unknown> | undefined;
    if (!dispute) return res.status(404).json({ error: 'DISPUTE_NOT_FOUND' });

    db.transaction(() => {
      db.prepare(
        "UPDATE disputes SET status = ?, resolution_notes = ?, updated_at = datetime('now') WHERE id = ?"
      ).run(parsed.data.status, parsed.data.resolutionNotes, req.params.id);

      db.prepare(
        `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
         VALUES (?, ?, 'DISPUTE_RESOLUTION', 'dispute', ?, ?, ?, ?)`
      ).run(
        `adm_${crypto.randomUUID().replace(/-/g, '')}`,
        req.auth!.userId,
        req.params.id,
        parsed.data.resolutionNotes,
        JSON.stringify({ status: dispute.status }),
        JSON.stringify({ status: parsed.data.status })
      );

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'ADMIN_DISPUTE_RESOLVED',
        entityType: 'dispute',
        entityId: req.params.id,
        natureOfChange: `Admin resolved dispute from ${String(dispute.status)} to ${parsed.data.status}`,
        metadata: { status: parsed.data.status },
        ipAddress: req.ip,
      });
    })();

    return res.json({ updated: true, status: parsed.data.status });
  });

  router.post('/risk-events/:id/resolve', (req, res) => {
    const schema = z.object({
      notes: z.string().trim().min(5).max(500),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const event = db.prepare('SELECT * FROM risk_events WHERE id = ?').get(req.params.id) as Record<string, unknown> | undefined;
    if (!event) return res.status(404).json({ error: 'RISK_EVENT_NOT_FOUND' });

    db.transaction(() => {
      db.prepare('UPDATE risk_events SET resolved = 1 WHERE id = ?').run(req.params.id);

      db.prepare(
        `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
         VALUES (?, ?, 'RISK_EVENT_RESOLVED', 'risk_event', ?, ?, ?, ?)`
      ).run(
        `adm_${crypto.randomUUID().replace(/-/g, '')}`,
        req.auth!.userId,
        req.params.id,
        parsed.data.notes,
        JSON.stringify({ resolved: Number(event.resolved || 0) }),
        JSON.stringify({ resolved: 1 })
      );

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'ADMIN_RISK_EVENT_RESOLVED',
        entityType: 'risk_event',
        entityId: req.params.id,
        natureOfChange: `Resolved ${String(event.risk_level)} risk event (score ${String(event.risk_score)})`,
        metadata: { riskLevel: event.risk_level, riskScore: event.risk_score },
        ipAddress: req.ip,
      });
    })();

    return res.json({ resolved: true, id: req.params.id });
  });

  router.get('/users', (req, res) => {
    const govCheck = requireSuperAdminGovernance(db, req.auth!, { requireStepUp: false });
    if (!govCheck.ok) {
      return res.status(govCheck.status).json({ error: govCheck.error, message: govCheck.message });
    }

    const rawUsers = db
      .prepare(
        `SELECT u.id, u.email, u.pi_username, (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                u.full_name, u.role, u.status, u.email_verified, u.mfa_enabled,
                u.created_at, u.updated_at, m.id as merchant_id, m.business_name
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         ORDER BY u.created_at DESC
         LIMIT 200`
      )
      .all() as Array<Record<string, unknown>>;

    const users = rawUsers.map((u) => ({
      ...u,
      email: normalizePublicEmail(u.email as string | null),
    }));

    return res.json({ users });
  });

  router.patch('/users/:id/role', (req, res) => {
    const rawBody = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const govCheck = requireSuperAdminGovernance(db, req.auth!, {
      requireStepUp: true,
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!govCheck.ok) {
      return res.status(govCheck.status).json({ error: govCheck.error, message: govCheck.message });
    }

    const schema = z.object({
      role: z.enum(['BUYER', 'ADMIN']),
      reason: z.string().trim().min(5).max(300),
      mfaCode: z.string().trim().min(6).max(12).optional(),
      reauthPassword: z.string().min(1).max(128).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const target = db
      .prepare(
        `SELECT u.id, u.email, u.pi_username, u.role, m.id as merchant_id
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE u.id = ?`
      )
      .get(req.params.id) as
      | { id: string; email: string | null; pi_username: string | null; role: string; merchant_id: string | null }
      | undefined;

    if (!target) return res.status(404).json({ error: 'USER_NOT_FOUND' });
    if (
      (target.email || '').toLowerCase() === AUTHORIZED_SUPER_ADMIN_EMAIL ||
      target.role === UserRole.SUPER_ADMIN
    ) {
      return res.status(403).json({
        error: 'SUPER_ADMIN_IMMUTABLE',
        message: 'Cannot modify the role of the sole authorized Super Admin.',
      });
    }
    if (target.merchant_id || target.role === UserRole.MERCHANT) {
      return res.status(409).json({
        error: 'MERCHANT_ROLE_LOCKED',
        message: 'Merchant-linked accounts cannot be reassigned between BUYER and ADMIN.',
      });
    }

    const targetEmail = normalizePublicEmail(target.email);
    const targetLabel = targetEmail || (target.pi_username ? `@${target.pi_username}` : target.id);
    let sessionsRevoked = 0;
    db.transaction(() => {
      db.prepare("UPDATE users SET role = ?, updated_at = datetime('now') WHERE id = ?").run(
        parsed.data.role,
        target.id
      );
      const delRes = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
      sessionsRevoked = delRes.changes;

      db.prepare(
        `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
         VALUES (?, ?, 'USER_ROLE_UPDATE', 'user', ?, ?, ?, ?)`
      ).run(
        `adm_${crypto.randomUUID().replace(/-/g, '')}`,
        req.auth!.userId,
        target.id,
        parsed.data.reason,
        JSON.stringify({ role: target.role }),
        JSON.stringify({ role: parsed.data.role })
      );

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'ADMIN_USER_ROLE_UPDATED',
        entityType: 'user',
        entityId: target.id,
        natureOfChange: `Super Admin updated role for ${targetLabel} from ${target.role} to ${parsed.data.role}`,
        metadata: {
          targetEmail,
          targetPiUsername: target.pi_username,
          previousRole: target.role,
          newRole: parsed.data.role,
          reason: parsed.data.reason,
        },
        ipAddress: req.ip,
      });
    })();

    return res.json({
      updated: true,
      userId: target.id,
      previousRole: target.role,
      role: parsed.data.role,
      sessionsRevoked,
    });
  });

  router.patch('/settings', (req, res) => {
    const rawBody = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const govCheck = requireSuperAdminGovernance(db, req.auth!, {
      requireStepUp: true,
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!govCheck.ok) {
      return res.status(govCheck.status).json({ error: govCheck.error, message: govCheck.message });
    }

    const schema = z.object({
      key: z.enum([
        'high_value_payments_enabled',
        'high_value_threshold_stroops',
        'custodial_a2u_payouts_enabled',
        'testnet_a2u_eligibility_enabled',
        'pi_network_mode',
        'idle_session_timeout_seconds',
        'idle_warning_seconds',
      ]),
      value: z.string().trim().min(1).max(120),
      reason: z.string().trim().min(5).max(300),
      mfaCode: z.string().trim().min(6).max(12).optional(),
      reauthPassword: z.string().min(1).max(128).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const { key, value } = parsed.data;
    if (
      (key === 'high_value_payments_enabled' ||
        key === 'custodial_a2u_payouts_enabled' ||
        key === 'testnet_a2u_eligibility_enabled') &&
      value !== 'true' &&
      value !== 'false'
    ) {
      return res.status(400).json({
        error: 'INVALID_SETTING_VALUE',
        message: `${key} must be "true" or "false".`,
      });
    }
    if (
      key === 'testnet_a2u_eligibility_enabled' &&
      value === 'true' &&
      resolveEffectivePiNetworkMode(db, process.env) === 'mainnet'
    ) {
      return res.status(403).json({
        error: 'MAINNET_A2U_FORBIDDEN',
        message: 'Testnet A2U eligibility cannot be enabled in a Mainnet deployment.',
      });
    }
    if (key === 'pi_network_mode') {
      if (!['testnet_sandbox', 'testnet_live', 'mainnet'].includes(value)) {
        return res.status(400).json({
          error: 'INVALID_SETTING_VALUE',
          message: 'pi_network_mode must be testnet_sandbox, testnet_live, or mainnet.',
        });
      }
      const cfg = loadRuntimeConfig();
      const hasKey = piClient ? piClient.hasApiKeyConfigured() : Boolean(cfg.piApiKey);
      if (value === 'testnet_live' && !hasKey) {
        return res.status(400).json({
          error: 'PI_LIVE_CREDENTIALS_REQUIRED',
          message: 'Configure PI_API_KEY on the server before activating testnet_live mode.',
        });
      }
      if (value === 'mainnet' && (!hasKey || !cfg.piAppId)) {
        return res.status(400).json({
          error: 'PI_MAINNET_CREDENTIALS_REQUIRED',
          message: 'Configure both PI_API_KEY and PI_APP_ID on the server before activating mainnet mode.',
        });
      }
    }
    if (key === 'high_value_threshold_stroops') {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 10_000_000 || n > 500_000_000_000) {
        return res.status(400).json({
          error: 'INVALID_SETTING_VALUE',
          message: 'high_value_threshold_stroops must be an integer between 10000000 (1 Pi) and 500000000000 (50,000 Pi).',
        });
      }
    }
    if (key === 'idle_session_timeout_seconds') {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 10 || n > 86400) {
        return res.status(400).json({
          error: 'INVALID_SETTING_VALUE',
          message: 'idle_session_timeout_seconds must be an integer between 10 and 86400.',
        });
      }
    }
    if (key === 'idle_warning_seconds') {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 5 || n > 600) {
        return res.status(400).json({
          error: 'INVALID_SETTING_VALUE',
          message: 'idle_warning_seconds must be an integer between 5 and 600.',
        });
      }
    }

    const prev = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(key) as { value: string } | undefined;

    db.transaction(() => {
      db.prepare(
        `INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
      ).run(key, value);

      db.prepare(
        `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
         VALUES (?, ?, 'SYSTEM_SETTING_UPDATE', 'system_setting', ?, ?, ?, ?)`
      ).run(
        `adm_${crypto.randomUUID().replace(/-/g, '')}`,
        req.auth!.userId,
        parsed.data.key,
        parsed.data.reason,
        JSON.stringify({ value: prev?.value ?? null }),
        JSON.stringify({ value: parsed.data.value })
      );

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'ADMIN_SETTING_UPDATED',
        entityType: 'system_setting',
        entityId: parsed.data.key,
        natureOfChange: `Updated system setting ${parsed.data.key}: ${prev?.value ?? 'unset'} -> ${parsed.data.value}`,
        metadata: { previous: prev?.value ?? null, next: parsed.data.value, reason: parsed.data.reason },
        ipAddress: req.ip,
      });
    })();

    return res.json({ updated: true, key: parsed.data.key, value: parsed.data.value });
  });

  // =========================================================================
  // TESTNET APP-TO-USER (A2U) 5-UNIQUE-WALLET ELIGIBILITY CONTROLS (NEVER MAINNET)
  // =========================================================================

  router.get('/a2u/testnet/status', (_req, res) => {
    try {
      const service = new PiA2uService(db, { sdkFactory });
      return res.json(service.getStatusSummary());
    } catch (err) {
      if (isMissingSchemaError(err)) {
        return res.status(503).json({
          error: 'DATABASE_MIGRATION_REQUIRED',
          message: 'Testnet A2U ledger migration (0014) must be applied before viewing A2U eligibility status.',
        });
      }
      throw err;
    }
  });

  router.post('/a2u/testnet/payouts', async (req, res) => {
    const rawBody = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const stepUp = requireAdminStepUp(db, req.auth!, {
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!stepUp.ok) {
      return res.status(stepUp.status).json({ error: stepUp.error, message: stepUp.message });
    }

    const parsed = z
      .object({
        recipientUserId: z.string().trim().min(1).max(120),
        expectedPiUid: z.string().trim().min(4).max(128).optional(),
        amountStroops: z.number().int().positive().optional(),
        amountPi: z.union([z.number().positive(), z.string().trim().min(1).max(32)]).optional(),
        memo: z.string().trim().min(3).max(120),
        purpose: z
          .enum(['ELIGIBILITY_FIVE_WALLETS', 'TESTNET_TEST_PAYOUT'])
          .default('ELIGIBILITY_FIVE_WALLETS'),
        idempotencyKey: z.string().trim().min(8).max(160).optional(),
        mfaCode: z.string().trim().min(6).max(12).optional(),
        reauthPassword: z.string().min(1).max(128).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }

    let amountStroops = parsed.data.amountStroops ?? 0;
    if (!amountStroops && parsed.data.amountPi !== undefined) {
      try {
        amountStroops = piToStroops(String(parsed.data.amountPi));
      } catch {
        return res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'Invalid Pi decimal amount provided.',
        });
      }
    }
    if (!Number.isSafeInteger(amountStroops) || amountStroops <= 0) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Provide a positive amountPi or amountStroops value.',
      });
    }

    const service = new PiA2uService(db, { sdkFactory });
    try {
      const result = await service.executeTestnetA2uPayout({
        recipientUserId: parsed.data.recipientUserId,
        expectedPiUid: parsed.data.expectedPiUid,
        amountStroops,
        memo: parsed.data.memo,
        purpose: parsed.data.purpose,
        idempotencyKey: parsed.data.idempotencyKey,
        initiatedByUserId: req.auth!.userId,
      });

      if (!result.idempotent) {
        db.transaction(() => {
          db.prepare(
            `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
             VALUES (?, ?, 'TESTNET_A2U_PAYOUT', 'testnet_a2u_payout', ?, ?, ?, ?)`
          ).run(
            `adm_${crypto.randomUUID().replace(/-/g, '')}`,
            req.auth!.userId,
            result.payout.id,
            parsed.data.memo,
            JSON.stringify({ status: 'PENDING_CREATE' }),
            JSON.stringify({
              status: result.payout.status,
              piPaymentId: result.payout.pi_a2u_payment_id,
              txid: result.payout.txid,
            })
          );

          writeAuditLog(db, {
            actorUserId: req.auth!.userId,
            actorRole: req.auth!.role,
            action: 'ADMIN_TESTNET_A2U_EXECUTED',
            entityType: 'testnet_a2u_payout',
            entityId: result.payout.id,
            natureOfChange: `Completed Testnet A2U payout of ${result.payout.amountPi} Pi to ${result.payout.recipient_pi_uid}`,
            metadata: {
              purpose: result.payout.purpose,
              recipientUserId: result.payout.recipient_user_id,
              recipientPiUid: result.payout.recipient_pi_uid,
              amountStroops: result.payout.amount_stroops,
              piPaymentId: result.payout.pi_a2u_payment_id,
              txid: result.payout.txid,
              status: result.payout.status,
            },
            ipAddress: req.ip,
          });
        })();
      }

      const summary = service.getStatusSummary();
      return res.status(result.idempotent ? 200 : 201).json({
        ...result,
        eligibilityProgress: summary.eligibilityProgress,
      });
    } catch (err) {
      if (err instanceof PiA2uError) {
        writeAuditLog(db, {
          actorUserId: req.auth!.userId,
          actorRole: req.auth!.role,
          action: 'ADMIN_TESTNET_A2U_FAILED',
          entityType: 'testnet_a2u_payout',
          entityId: err.payoutId || parsed.data.recipientUserId,
          natureOfChange: `Testnet A2U payout blocked/failed (${err.code}): ${sanitizeA2uErrorMessage(err.message)}`,
          metadata: {
            code: err.code,
            httpStatus: err.httpStatus,
            recipientUserId: parsed.data.recipientUserId,
            piPaymentId: err.piPaymentId ?? null,
            txid: err.txid ?? null,
          },
          ipAddress: req.ip,
        });
        return res.status(err.httpStatus).json({
          error: err.code,
          message: err.message,
          payoutId: err.payoutId ?? null,
          piPaymentId: err.piPaymentId ?? null,
          txid: err.txid ?? null,
        });
      }
      throw err;
    }
  });

  router.post('/a2u/testnet/payouts/:id/recover', async (req, res) => {
    const rawBody = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const stepUp = requireAdminStepUp(db, req.auth!, {
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!stepUp.ok) {
      return res.status(stepUp.status).json({ error: stepUp.error, message: stepUp.message });
    }

    const service = new PiA2uService(db, { sdkFactory });
    try {
      const result = await service.recoverPayout(req.params.id);
      if (!result.idempotent) {
        db.transaction(() => {
          db.prepare(
            `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
             VALUES (?, ?, 'TESTNET_A2U_RECOVER', 'testnet_a2u_payout', ?, ?, ?, ?)`
          ).run(
            `adm_${crypto.randomUUID().replace(/-/g, '')}`,
            req.auth!.userId,
            result.payout.id,
            'Admin recovery & completion sync',
            JSON.stringify({ piPaymentId: result.payout.pi_a2u_payment_id }),
            JSON.stringify({ status: result.payout.status, txid: result.payout.txid })
          );

          writeAuditLog(db, {
            actorUserId: req.auth!.userId,
            actorRole: req.auth!.role,
            action: 'ADMIN_TESTNET_A2U_RECOVERED',
            entityType: 'testnet_a2u_payout',
            entityId: result.payout.id,
            natureOfChange: `Recovered Testnet A2U payout ${result.payout.id} -> ${result.payout.status}`,
            metadata: {
              piPaymentId: result.payout.pi_a2u_payment_id,
              txid: result.payout.txid,
              status: result.payout.status,
            },
            ipAddress: req.ip,
          });
        })();
      }
      const summary = service.getStatusSummary();
      return res.json({
        ...result,
        eligibilityProgress: summary.eligibilityProgress,
      });
    } catch (err) {
      if (err instanceof PiA2uError) {
        return res.status(err.httpStatus).json({
          error: err.code,
          message: err.message,
          payoutId: err.payoutId ?? req.params.id,
          piPaymentId: err.piPaymentId ?? null,
          txid: err.txid ?? null,
        });
      }
      throw err;
    }
  });

  router.post('/a2u/testnet/payouts/:id/cancel', async (req, res) => {
    const rawBody = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const stepUp = requireAdminStepUp(db, req.auth!, {
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!stepUp.ok) {
      return res.status(stepUp.status).json({ error: stepUp.error, message: stepUp.message });
    }

    const parsed = z
      .object({
        reason: z.string().trim().min(5).max(300).default('Cancelled incomplete Testnet A2U payout by admin'),
        mfaCode: z.string().trim().min(6).max(12).optional(),
        reauthPassword: z.string().min(1).max(128).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }

    const service = new PiA2uService(db, { sdkFactory });
    try {
      const payout = await service.cancelPayout(req.params.id, parsed.data.reason);
      db.transaction(() => {
        db.prepare(
          `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
           VALUES (?, ?, 'TESTNET_A2U_CANCEL', 'testnet_a2u_payout', ?, ?, ?, ?)`
        ).run(
          `adm_${crypto.randomUUID().replace(/-/g, '')}`,
          req.auth!.userId,
          payout.id,
          parsed.data.reason,
          JSON.stringify({ piPaymentId: payout.pi_a2u_payment_id }),
          JSON.stringify({ status: payout.status })
        );

        writeAuditLog(db, {
          actorUserId: req.auth!.userId,
          actorRole: req.auth!.role,
          action: 'ADMIN_TESTNET_A2U_CANCELLED',
          entityType: 'testnet_a2u_payout',
          entityId: payout.id,
          natureOfChange: `Cancelled unsubmitted Testnet A2U payout ${payout.id}: ${parsed.data.reason}`,
          metadata: { piPaymentId: payout.pi_a2u_payment_id, reason: parsed.data.reason },
          ipAddress: req.ip,
        });
      })();
      return res.json({ cancelled: true, payout });
    } catch (err) {
      if (err instanceof PiA2uError) {
        return res.status(err.httpStatus).json({
          error: err.code,
          message: err.message,
          payoutId: err.payoutId ?? req.params.id,
          piPaymentId: err.piPaymentId ?? null,
          txid: err.txid ?? null,
        });
      }
      throw err;
    }
  });

  router.post('/a2u/testnet/reconcile-incomplete', async (req, res) => {
    const service = new PiA2uService(db, { sdkFactory });
    try {
      const result = await service.inspectIncompleteServerPayments();
      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'ADMIN_TESTNET_A2U_RECONCILED',
        entityType: 'testnet_a2u_payout',
        entityId: 'incomplete_server_payments',
        natureOfChange: `Inspected ${result.incompletePayments.length} incomplete Testnet server A2U payment(s)`,
        metadata: { count: result.incompletePayments.length },
        ipAddress: req.ip,
      });
      return res.json(result);
    } catch (err) {
      if (err instanceof PiA2uError) {
        return res.status(err.httpStatus).json({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  return router;
}

