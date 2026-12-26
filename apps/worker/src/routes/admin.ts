import { Hono } from 'hono';
import { z } from 'zod';
import { piToStroops, stroopsToPi } from '../../../../packages/payment-core/src/decimal-money.ts';
import { normalizePublicEmail, UserRole } from '../../../../packages/shared/src/types.ts';
import {
  cancelWorkerTestnetA2uPayout,
  executeWorkerTestnetA2uPayout,
  getWorkerTestnetA2uStatus,
  inspectWorkerIncompleteA2uPayments,
  recoverWorkerTestnetA2uPayout,
  sanitizeWorkerA2uError,
  WorkerA2uError,
} from '../a2u-delegation.ts';
import { buildConfigDiagnostics, resolveEffectivePiMode } from '../config.ts';
import {
  AUTHORIZED_SUPER_ADMIN_EMAIL,
  decryptMfaSecretAsync,
  encryptSecretAsync,
  generateId,
  verifyPasswordAsync,
  verifyTotpCodeWithStepAsync,
} from '../crypto.ts';
import type { WorkerPiNetworkClient } from '../pi-client.ts';
import {
  buildAuditInsertStatement,
  getClientIp,
  requireAuth,
  requireRole,
  verifyAuditLogChain,
  writeAuditLog,
} from '../security.ts';
import type { AuthenticatedContext, WorkerEnv, WorkerVariables } from '../types.ts';

function parseSqliteUtcMs(ts: string | null | undefined): number {
  if (!ts) return NaN;
  if (ts.includes('T')) return new Date(ts).getTime();
  return new Date(`${ts.replace(' ', 'T')}Z`).getTime();
}

function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table|no such column|has no column named/i.test(msg);
}

async function requireSuperAdminGovernance(
  db: D1Database,
  auth: AuthenticatedContext,
  env: WorkerEnv,
  options: { requireStepUp: boolean; mfaCode?: string; reauthPassword?: string }
): Promise<{ ok: true } | { ok: false; status: 401 | 403; error: string; message: string }> {
  const user = await db
    .prepare(
      'SELECT id, email, role, password_hash, email_verified, mfa_enabled, mfa_secret, mfa_last_used_step FROM users WHERE id = ?'
    )
    .bind(auth.userId)
    .first<{
      id: string;
      email: string | null;
      role: string;
      password_hash: string | null;
      email_verified: number;
      mfa_enabled: number;
      mfa_secret: string | null;
      mfa_last_used_step: number | null;
    }>();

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
    const plainSecret = await decryptMfaSecretAsync(user.mfa_secret, env);
    const stepCheck = plainSecret
      ? await verifyTotpCodeWithStepAsync(plainSecret, mfaCode, user.mfa_last_used_step)
      : { valid: false, matchedStep: null, replayed: false };
    if (!stepCheck.valid || stepCheck.matchedStep === null) {
      return {
        ok: false,
        status: 401,
        error: 'INVALID_STEP_UP_CREDENTIALS',
        message: 'Invalid or already-used 6-digit MFA verification code for Super Admin step-up.',
      };
    }
    const consumed = await db
      .prepare("UPDATE users SET mfa_last_used_step = ?, updated_at = datetime('now') WHERE id = ? AND (mfa_last_used_step IS NULL OR mfa_last_used_step < ?)")
      .bind(stepCheck.matchedStep, user.id, stepCheck.matchedStep)
      .run();
    if ((consumed.meta?.changes || 0) !== 1) {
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
    const validPw = user.password_hash
      ? await verifyPasswordAsync(options.reauthPassword, user.password_hash)
      : false;
    if (!validPw) {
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
    const sess = await db
      .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
      .bind(auth.sessionId)
      .first<{ webauthn_verified_at: string | null }>();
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

async function requireAdminStepUp(
  db: D1Database,
  auth: AuthenticatedContext,
  env: WorkerEnv,
  options: { mfaCode?: string; reauthPassword?: string }
): Promise<{ ok: true } | { ok: false; status: 401 | 403; error: string; message: string }> {
  const user = await db
    .prepare(
      'SELECT id, role, status, password_hash, mfa_enabled, mfa_secret, mfa_last_used_step FROM users WHERE id = ?'
    )
    .bind(auth.userId)
    .first<{
      id: string;
      role: string;
      status: string;
      password_hash: string | null;
      mfa_enabled: number;
      mfa_secret: string | null;
      mfa_last_used_step: number | null;
    }>();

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
    const plainSecret = await decryptMfaSecretAsync(user.mfa_secret, env);
    const stepCheck = plainSecret
      ? await verifyTotpCodeWithStepAsync(plainSecret, mfaCode, user.mfa_last_used_step)
      : { valid: false, matchedStep: null, replayed: false };
    if (!stepCheck.valid || stepCheck.matchedStep === null) {
      return {
        ok: false,
        status: 401,
        error: 'INVALID_STEP_UP_CREDENTIALS',
        message: 'Invalid or already-used 6-digit MFA verification code for administrator step-up.',
      };
    }
    const consumed = await db
      .prepare("UPDATE users SET mfa_last_used_step = ?, updated_at = datetime('now') WHERE id = ? AND (mfa_last_used_step IS NULL OR mfa_last_used_step < ?)")
      .bind(stepCheck.matchedStep, user.id, stepCheck.matchedStep)
      .run();
    if ((consumed.meta?.changes || 0) !== 1) {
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
    const validPw = user.password_hash
      ? await verifyPasswordAsync(options.reauthPassword, user.password_hash)
      : false;
    if (!validPw) {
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
    const sess = await db
      .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
      .bind(auth.sessionId)
      .first<{ webauthn_verified_at: string | null }>();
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

export function createAdminRoutes(
  getPiClient: (c: { env: WorkerEnv; get: (k: 'runtimeConfig') => import('../config.ts').WorkerRuntimeConfig }) => WorkerPiNetworkClient,
  a2uFetch: typeof fetch = globalThis.fetch
) {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();

  app.use('*', requireAuth, requireRole(UserRole.ADMIN, UserRole.SUPER_ADMIN));

  app.get('/config-status', async (c) => {
    const cfg = c.get('runtimeConfig');
    const piClient = getPiClient(c);
    const diagnostics = await buildConfigDiagnostics(
      cfg,
      c.env.DB,
      c.env,
      piClient.getMode(),
      piClient.isSandboxHarnessActive()
    );
    return c.json(diagnostics);
  });

  app.post('/pi-connectivity-check', async (c) => {
    const cfg = c.get('runtimeConfig');
    const piClient = getPiClient(c);
    const baseUrl = piClient.getApiBaseUrl();
    const mode = piClient.getMode();
    const hasKey = piClient.hasApiKeyConfigured();
    const auth = c.get('auth')!;

    try {
      const probeRes = await fetch(`${baseUrl}/me`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8_000),
      });
      const reachable = probeRes.status === 401 || probeRes.status === 200 || probeRes.status === 403;
      await writeAuditLog(c.env.DB, {
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'ADMIN_PI_CONNECTIVITY_CHECKED',
        entityType: 'system_config',
        entityId: 'pi_platform_api',
        natureOfChange: `Probed Pi Platform API host (${baseUrl}) -> HTTP ${probeRes.status}`,
        metadata: { baseUrl, httpStatus: probeRes.status, reachable, mode, keyConfigured: hasKey },
        ipAddress: getClientIp(c.req.raw.headers),
      });
      return c.json({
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
      return c.json(
        {
          reachable: false,
          apiBaseUrl: baseUrl,
          mode,
          appIdConfigured: Boolean(cfg.piAppId),
          serverApiKeyConfigured: hasKey,
          checkedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : 'Network unreachable',
        },
        502
      );
    }
  });

  app.get('/overview', async (c) => {
    const db = c.env.DB;
    const [
      merchantStats,
      storeStats,
      paymentStats,
      commissionStats,
      subscriptionRevenue,
      merchantsRes,
      riskAlertsRes,
      disputesRes,
      auditLogsRes,
      adminActionsRes,
      systemSettingsRes,
      chainVerification,
    ] = await Promise.all([
      db
        .prepare(
          `SELECT COUNT(*) as total,
                  SUM(CASE WHEN verification_status = 'VERIFIED' THEN 1 ELSE 0 END) as verified,
                  SUM(CASE WHEN verification_status = 'PENDING_REVIEW' THEN 1 ELSE 0 END) as pending_kyb
           FROM merchants`
        )
        .first<Record<string, number>>(),
      db
        .prepare("SELECT COUNT(*) as active_stores FROM merchant_stores WHERE integration_status = 'CONNECTED'")
        .first<{ active_stores: number }>(),
      db
        .prepare(
          `SELECT
             SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) as completed,
             SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as failed,
             COALESCE(SUM(CASE WHEN status = 'COMPLETED' THEN amount_stroops ELSE 0 END), 0) as volume_stroops
           FROM payments`
        )
        .first<{ completed: number; failed: number; volume_stroops: number }>(),
      db.prepare('SELECT COALESCE(SUM(fee_stroops), 0) as total_fees FROM commissions').first<{ total_fees: number }>(),
      db
        .prepare("SELECT COALESCE(SUM(monthly_fee_usd_cents), 0) as mrr_cents FROM subscriptions WHERE status = 'ACTIVE'")
        .first<{ mrr_cents: number }>(),
      db
        .prepare(
          `SELECT m.*, u.email, u.full_name,
                  (SELECT CASE WHEN mv.document_reference LIKE 'v1.%' THEN 'Encrypted reference on file' ELSE 'Legacy plaintext reference on file — remediation required' END FROM merchant_verifications mv WHERE mv.merchant_id = m.id ORDER BY submitted_at DESC LIMIT 1) as latest_kyb_doc
           FROM merchants m
           JOIN users u ON u.id = m.user_id
           ORDER BY m.created_at DESC
           LIMIT 50`
        )
        .all(),
      db.prepare('SELECT * FROM risk_events ORDER BY created_at DESC LIMIT 30').all(),
      db
        .prepare(
          `SELECT d.*, m.business_name, o.order_reference
           FROM disputes d
           JOIN merchants m ON m.id = d.merchant_id
           JOIN orders o ON o.id = d.order_id
           ORDER BY d.created_at DESC LIMIT 30`
        )
        .all(),
      db.prepare('SELECT * FROM audit_logs ORDER BY rowid DESC LIMIT 50').all(),
      db.prepare('SELECT * FROM admin_actions ORDER BY created_at DESC LIMIT 30').all(),
      db.prepare('SELECT * FROM system_settings ORDER BY key ASC').all(),
      verifyAuditLogChain(db),
    ]);

    const [syncJobsRes, returnRequestsRes] = await Promise.all([
      db
        .prepare(
          `SELECT sj.*, m.business_name, ms.store_name
           FROM synchronization_jobs sj
           JOIN merchants m ON m.id = sj.merchant_id
           LEFT JOIN merchant_stores ms ON ms.id = sj.store_id
           ORDER BY sj.created_at DESC
           LIMIT 25`
        )
        .all<Record<string, unknown>>()
        .catch((err) => {
          if (isMissingSchemaError(err)) return { results: [] as Array<Record<string, unknown>> };
          throw err;
        }),
      db
        .prepare(
          `SELECT rr.*, m.business_name, o.order_reference, o.total_stroops
           FROM return_requests rr
           JOIN merchants m ON m.id = rr.merchant_id
           JOIN orders o ON o.id = rr.order_id
           ORDER BY rr.created_at DESC
           LIMIT 25`
        )
        .all<Record<string, unknown>>()
        .catch((err) => {
          if (isMissingSchemaError(err)) return { results: [] as Array<Record<string, unknown>> };
          throw err;
        }),
    ]);

    return c.json({
      overview: {
        totalMerchants: merchantStats?.total || 0,
        verifiedMerchants: merchantStats?.verified || 0,
        pendingKyb: merchantStats?.pending_kyb || 0,
        activeStores: storeStats?.active_stores || 0,
        completedTransactions: paymentStats?.completed || 0,
        failedPayments: paymentStats?.failed || 0,
        transactionVolumePi: stroopsToPi(paymentStats?.volume_stroops || 0),
        commissionRevenuePi: stroopsToPi(commissionStats?.total_fees || 0),
        subscriptionMrrUsd: ((subscriptionRevenue?.mrr_cents || 0) / 100).toFixed(2),
      },
      merchants: merchantsRes.results || [],
      riskAlerts: riskAlertsRes.results || [],
      disputes: disputesRes.results || [],
      auditLogs: auditLogsRes.results || [],
      chainVerification,
      adminActions: adminActionsRes.results || [],
      systemSettings: systemSettingsRes.results || [],
      syncJobs: syncJobsRes.results || [],
      returnRequests: (returnRequestsRes.results || []).map((r) => ({
        ...r,
        totalPi: stroopsToPi(Number(r.total_stroops || 0)),
      })),
    });
  });

  app.get('/audit-logs', async (c) => {
    const db = c.env.DB;
    const action = (c.req.query('action') || '').trim();
    const actorRole = (c.req.query('actorRole') || '').trim();
    const entityType = (c.req.query('entityType') || '').trim();
    const q = (c.req.query('q') || '').trim().toLowerCase();
    const limit = Math.min(500, Math.max(10, Number(c.req.query('limit')) || 150));

    const res = await db
      .prepare('SELECT * FROM audit_logs ORDER BY rowid DESC LIMIT ?')
      .bind(limit)
      .all<Record<string, unknown>>();
    let logs = res.results || [];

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

    return c.json({
      logs,
      chainVerification: await verifyAuditLogChain(db),
    });
  });

  app.post('/merchants/:id/review', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        decision: z.enum(['VERIFIED', 'REJECTED', 'SUSPENDED']),
        notes: z.string().min(3).max(500),
        mfaCode: z.string().trim().min(6).max(12).optional(),
        reauthPassword: z.string().min(1).max(128).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const stepUp = await requireAdminStepUp(db, auth, c.env, {
      mfaCode: parsed.data.mfaCode,
      reauthPassword: parsed.data.reauthPassword,
    });
    if (!stepUp.ok) return c.json({ error: stepUp.error, message: stepUp.message }, stepUp.status);
    const merchantId = c.req.param('id');
    const merchant = await db
      .prepare('SELECT * FROM merchants WHERE id = ?')
      .bind(merchantId)
      .first<Record<string, unknown>>();
    if (!merchant) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);

    const actionId = generateId('adm');
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ADMIN_MERCHANT_REVIEWED',
      entityType: 'merchant',
      entityId: merchantId,
      natureOfChange: `Admin changed merchant KYB status from ${String(merchant.verification_status)} to ${parsed.data.decision}`,
      metadata: { decision: parsed.data.decision, notes: parsed.data.notes },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare("UPDATE merchants SET verification_status = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(parsed.data.decision, merchantId),
      db
        .prepare(
          `UPDATE merchant_verifications
           SET status = ?, reviewer_user_id = ?, review_notes = ?, reviewed_at = datetime('now')
           WHERE merchant_id = ? AND status = 'PENDING_REVIEW'`
        )
        .bind(parsed.data.decision === 'VERIFIED' ? 'APPROVED' : 'REJECTED', auth.userId, parsed.data.notes, merchantId),
      db
        .prepare(
          `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
           VALUES (?, ?, 'MERCHANT_KYB_REVIEW', 'merchant', ?, ?, ?, ?)`
        )
        .bind(
          actionId,
          auth.userId,
          merchantId,
          parsed.data.notes,
          JSON.stringify({ verification_status: merchant.verification_status }),
          JSON.stringify({ verification_status: parsed.data.decision })
        ),
      auditStmt.statement,
    ]);

    return c.json({ updated: true, verificationStatus: parsed.data.decision });
  });

  app.post('/disputes/:id/resolve', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        status: z.enum(['UNDER_ADMIN_REVIEW', 'RESOLVED_BUYER', 'RESOLVED_MERCHANT', 'CLOSED']),
        resolutionNotes: z.string().min(5).max(1000),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const disputeId = c.req.param('id');
    const dispute = await db
      .prepare('SELECT * FROM disputes WHERE id = ?')
      .bind(disputeId)
      .first<Record<string, unknown>>();
    if (!dispute) return c.json({ error: 'DISPUTE_NOT_FOUND' }, 404);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ADMIN_DISPUTE_RESOLVED',
      entityType: 'dispute',
      entityId: disputeId,
      natureOfChange: `Admin resolved dispute from ${String(dispute.status)} to ${parsed.data.status}`,
      metadata: { status: parsed.data.status },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare("UPDATE disputes SET status = ?, resolution_notes = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(parsed.data.status, parsed.data.resolutionNotes, disputeId),
      db
        .prepare(
          `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
           VALUES (?, ?, 'DISPUTE_RESOLUTION', 'dispute', ?, ?, ?, ?)`
        )
        .bind(
          generateId('adm'),
          auth.userId,
          disputeId,
          parsed.data.resolutionNotes,
          JSON.stringify({ status: dispute.status }),
          JSON.stringify({ status: parsed.data.status })
        ),
      auditStmt.statement,
    ]);

    return c.json({ updated: true, status: parsed.data.status });
  });

  app.post('/risk-events/:id/resolve', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ notes: z.string().trim().min(5).max(500) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const eventId = c.req.param('id');
    const event = await db
      .prepare('SELECT * FROM risk_events WHERE id = ?')
      .bind(eventId)
      .first<Record<string, unknown>>();
    if (!event) return c.json({ error: 'RISK_EVENT_NOT_FOUND' }, 404);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ADMIN_RISK_EVENT_RESOLVED',
      entityType: 'risk_event',
      entityId: eventId,
      natureOfChange: `Resolved ${String(event.risk_level)} risk event (score ${String(event.risk_score)})`,
      metadata: { riskLevel: event.risk_level, riskScore: event.risk_score },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db.prepare('UPDATE risk_events SET resolved = 1 WHERE id = ?').bind(eventId),
      db
        .prepare(
          `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
           VALUES (?, ?, 'RISK_EVENT_RESOLVED', 'risk_event', ?, ?, ?, ?)`
        )
        .bind(
          generateId('adm'),
          auth.userId,
          eventId,
          parsed.data.notes,
          JSON.stringify({ resolved: Number(event.resolved || 0) }),
          JSON.stringify({ resolved: 1 })
        ),
      auditStmt.statement,
    ]);

    return c.json({ resolved: true, id: eventId });
  });

  app.get('/users', async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const govCheck = await requireSuperAdminGovernance(db, auth, c.env, { requireStepUp: false });
    if (!govCheck.ok) {
      return c.json({ error: govCheck.error, message: govCheck.message }, govCheck.status);
    }

    const res = await db
      .prepare(
        `SELECT u.id, u.email, u.pi_username, (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                u.full_name, u.role, u.status, u.email_verified, u.mfa_enabled,
                u.created_at, u.updated_at, m.id as merchant_id, m.business_name
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         ORDER BY u.created_at DESC
         LIMIT 200`
      )
      .all<Record<string, unknown>>();

    const users = (res.results || []).map((u) => ({
      ...u,
      email: normalizePublicEmail(u.email as string | null),
    }));

    return c.json({ users });
  });

  app.patch('/users/:id/role', async (c) => {
    const body = await c.req.json().catch(() => null);
    const rawBody = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const db = c.env.DB;
    const auth = c.get('auth')!;

    const govCheck = await requireSuperAdminGovernance(db, auth, c.env, {
      requireStepUp: true,
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!govCheck.ok) {
      return c.json({ error: govCheck.error, message: govCheck.message }, govCheck.status);
    }

    const parsed = z
      .object({
        role: z.enum(['BUYER', 'ADMIN']),
        reason: z.string().trim().min(5).max(300),
        mfaCode: z.string().trim().min(6).max(12).optional(),
        reauthPassword: z.string().min(1).max(128).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const targetId = c.req.param('id');
    const target = await db
      .prepare(
        `SELECT u.id, u.email, u.pi_username, u.role, m.id as merchant_id
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE u.id = ?`
      )
      .bind(targetId)
      .first<{ id: string; email: string | null; pi_username: string | null; role: string; merchant_id: string | null }>();

    if (!target) return c.json({ error: 'USER_NOT_FOUND' }, 404);
    if (
      (target.email || '').toLowerCase() === AUTHORIZED_SUPER_ADMIN_EMAIL ||
      target.role === UserRole.SUPER_ADMIN
    ) {
      return c.json(
        { error: 'SUPER_ADMIN_IMMUTABLE', message: 'Cannot modify the role of the sole authorized Super Admin.' },
        403
      );
    }
    if (target.merchant_id || target.role === UserRole.MERCHANT) {
      return c.json(
        {
          error: 'MERCHANT_ROLE_LOCKED',
          message: 'Merchant-linked accounts cannot be reassigned between BUYER and ADMIN.',
        },
        409
      );
    }

    const targetEmail = normalizePublicEmail(target.email);
    const targetLabel = targetEmail || (target.pi_username ? `@${target.pi_username}` : target.id);
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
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
      ipAddress: getClientIp(c.req.raw.headers),
    });

    const batchResults = await db.batch([
      db
        .prepare("UPDATE users SET role = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(parsed.data.role, target.id),
      db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id),
      db
        .prepare(
          `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
           VALUES (?, ?, 'USER_ROLE_UPDATE', 'user', ?, ?, ?, ?)`
        )
        .bind(
          generateId('adm'),
          auth.userId,
          target.id,
          parsed.data.reason,
          JSON.stringify({ role: target.role }),
          JSON.stringify({ role: parsed.data.role })
        ),
      auditStmt.statement,
    ]);

    return c.json({
      updated: true,
      userId: target.id,
      previousRole: target.role,
      role: parsed.data.role,
      sessionsRevoked: batchResults[1]?.meta?.changes || 0,
    });
  });

  app.patch('/settings', async (c) => {
    const body = await c.req.json().catch(() => null);
    const rawBody = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const db = c.env.DB;
    const auth = c.get('auth')!;

    const govCheck = await requireSuperAdminGovernance(db, auth, c.env, {
      requireStepUp: true,
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!govCheck.ok) {
      return c.json({ error: govCheck.error, message: govCheck.message }, govCheck.status);
    }

    const parsed = z
      .object({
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
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const { key, value } = parsed.data;
    const cfg = c.get('runtimeConfig');
    const piClient = getPiClient(c);

    if (
      (key === 'high_value_payments_enabled' ||
        key === 'custodial_a2u_payouts_enabled' ||
        key === 'testnet_a2u_eligibility_enabled') &&
      value !== 'true' &&
      value !== 'false'
    ) {
      return c.json({ error: 'INVALID_SETTING_VALUE', message: `${key} must be "true" or "false".` }, 400);
    }
    if (key === 'testnet_a2u_eligibility_enabled' && value === 'true') {
      const { effectiveMode } = await resolveEffectivePiMode(cfg, db);
      if (effectiveMode === 'mainnet') {
        return c.json(
          {
            error: 'MAINNET_A2U_FORBIDDEN',
            message: 'Testnet A2U eligibility cannot be enabled in a Mainnet deployment.',
          },
          403
        );
      }
    }
    if (key === 'pi_network_mode') {
      if (!['testnet_sandbox', 'testnet_live', 'mainnet'].includes(value)) {
        return c.json(
          { error: 'INVALID_SETTING_VALUE', message: 'pi_network_mode must be testnet_sandbox, testnet_live, or mainnet.' },
          400
        );
      }
      const hasKey = piClient.hasApiKeyConfigured();
      if (value === 'testnet_live' && !hasKey) {
        return c.json(
          {
            error: 'PI_LIVE_CREDENTIALS_REQUIRED',
            message: 'Configure PI_API_KEY Worker secret before activating testnet_live mode.',
          },
          400
        );
      }
      if (value === 'mainnet' && (!hasKey || !cfg.piAppId)) {
        return c.json(
          {
            error: 'PI_MAINNET_CREDENTIALS_REQUIRED',
            message: 'Configure both PI_API_KEY and PI_APP_ID before activating mainnet mode.',
          },
          400
        );
      }
    }
    if (key === 'high_value_threshold_stroops') {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 10_000_000 || n > 500_000_000_000) {
        return c.json(
          {
            error: 'INVALID_SETTING_VALUE',
            message: 'high_value_threshold_stroops must be an integer between 10000000 (1 Pi) and 500000000000 (50,000 Pi).',
          },
          400
        );
      }
    }
    if (key === 'idle_session_timeout_seconds') {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 10 || n > 86400) {
        return c.json(
          {
            error: 'INVALID_SETTING_VALUE',
            message: 'idle_session_timeout_seconds must be an integer between 10 and 86400.',
          },
          400
        );
      }
    }
    if (key === 'idle_warning_seconds') {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 5 || n > 600) {
        return c.json(
          { error: 'INVALID_SETTING_VALUE', message: 'idle_warning_seconds must be an integer between 5 and 600.' },
          400
        );
      }
    }

    const prev = await db.prepare('SELECT value FROM system_settings WHERE key = ?').bind(key).first<{ value: string }>();

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ADMIN_SETTING_UPDATED',
      entityType: 'system_setting',
      entityId: key,
      natureOfChange: `Updated system setting ${key}: ${prev?.value ?? 'unset'} -> ${value}`,
      metadata: { previous: prev?.value ?? null, next: value, reason: parsed.data.reason },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
        )
        .bind(key, value),
      db
        .prepare(
          `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
           VALUES (?, ?, 'SYSTEM_SETTING_UPDATE', 'system_setting', ?, ?, ?, ?)`
        )
        .bind(
          generateId('adm'),
          auth.userId,
          key,
          parsed.data.reason,
          JSON.stringify({ value: prev?.value ?? null }),
          JSON.stringify({ value })
        ),
      auditStmt.statement,
    ]);

    return c.json({ updated: true, key, value });
  });

  // Privacy-safe, step-up protected migration of legacy manual KYB references.
  app.get('/kyb/legacy-encryption/status', async (c) => {
    const auth = c.get('auth')!;
    const db = c.env.DB;
    const govCheck = await requireSuperAdminGovernance(db, auth, c.env, { requireStepUp: false });
    if (!govCheck.ok) return c.json({ error: govCheck.error, message: govCheck.message }, govCheck.status);
    const [legacy, encrypted] = await Promise.all([
      db.prepare("SELECT COUNT(*) AS count FROM merchant_verifications WHERE document_reference NOT LIKE 'v1.%'").first<{ count: number }>(),
      db.prepare("SELECT COUNT(*) AS count FROM merchant_verifications WHERE document_reference LIKE 'v1.%'").first<{ count: number }>(),
    ]);
    return c.json({ legacyPlaintextReferences: Number(legacy?.count || 0), encryptedReferences: Number(encrypted?.count || 0) });
  });

  app.post('/kyb/legacy-encryption/run', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({
      reason: z.string().trim().min(8).max(300),
      backupReference: z.string().trim().min(6).max(160),
      mfaCode: z.string().trim().min(6).max(12).optional(),
      reauthPassword: z.string().min(1).max(128).optional(),
      limit: z.number().int().min(1).max(25).default(25),
    }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);
    const auth = c.get('auth')!;
    const db = c.env.DB;
    const govCheck = await requireSuperAdminGovernance(db, auth, c.env, {
      requireStepUp: true,
      mfaCode: parsed.data.mfaCode,
      reauthPassword: parsed.data.reauthPassword,
    });
    if (!govCheck.ok) return c.json({ error: govCheck.error, message: govCheck.message }, govCheck.status);

    const pending = await db.prepare(
      "SELECT id, document_reference FROM merchant_verifications WHERE document_reference NOT LIKE 'v1.%' ORDER BY rowid ASC LIMIT ?"
    ).bind(parsed.data.limit).all<{ id: string; document_reference: string }>();
    const rows = pending.results || [];
    if (rows.length === 0) return c.json({ migrated: 0, remaining: 0, complete: true });

    await writeAuditLog(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'KYB_LEGACY_ENCRYPTION_STARTED',
      entityType: 'merchant_verifications',
      entityId: 'legacy-reference-backfill',
      natureOfChange: 'Started encrypted-at-rest migration of legacy business verification references',
      metadata: { requestedLimit: parsed.data.limit, selectedCount: rows.length, reason: parsed.data.reason, backupReference: parsed.data.backupReference },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    const statements: D1PreparedStatement[] = [];
    for (const row of rows) {
      const encryptedReference = await encryptSecretAsync(row.document_reference, c.env as Record<string, unknown>);
      statements.push(
        db.prepare(
          "UPDATE merchant_verifications SET document_reference = ? WHERE id = ? AND document_reference = ? AND document_reference NOT LIKE 'v1.%'"
        ).bind(encryptedReference, row.id, row.document_reference)
      );
    }
    const results = await db.batch(statements);
    const migrated = results.reduce((sum, result) => sum + Number(result.meta?.changes || 0), 0);
    const remaining = await db.prepare(
      "SELECT COUNT(*) AS count FROM merchant_verifications WHERE document_reference NOT LIKE 'v1.%'"
    ).first<{ count: number }>();

    await writeAuditLog(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'KYB_LEGACY_ENCRYPTION_COMPLETED',
      entityType: 'merchant_verifications',
      entityId: 'legacy-reference-backfill',
      natureOfChange: 'Completed a bounded encrypted-at-rest migration batch for legacy business verification references',
      metadata: { migrated, remaining: Number(remaining?.count || 0), reason: parsed.data.reason, backupReference: parsed.data.backupReference },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    return c.json({ migrated, remaining: Number(remaining?.count || 0), complete: Number(remaining?.count || 0) === 0 });
  });

  // =========================================================================
  // TESTNET APP-TO-USER (A2U) 5-UNIQUE-WALLET ELIGIBILITY CONTROLS (NEVER MAINNET)
  // =========================================================================

  app.get('/a2u/testnet/status', async (c) => {
    const cfg = c.get('runtimeConfig');
    try {
      const summary = await getWorkerTestnetA2uStatus(c.env.DB, cfg);
      return c.json(summary);
    } catch (err) {
      if (isMissingSchemaError(err)) {
        return c.json(
          {
            error: 'DATABASE_MIGRATION_REQUIRED',
            message: 'Testnet A2U ledger migration (0014) must be applied before viewing A2U eligibility status.',
          },
          503
        );
      }
      throw err;
    }
  });

  app.post('/a2u/testnet/payouts', async (c) => {
    const body = await c.req.json().catch(() => null);
    const rawBody = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const cfg = c.get('runtimeConfig');

    const stepUp = await requireAdminStepUp(db, auth, c.env, {
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!stepUp.ok) {
      return c.json({ error: stepUp.error, message: stepUp.message }, stepUp.status);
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
      .safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    let amountStroops = parsed.data.amountStroops ?? 0;
    if (!amountStroops && parsed.data.amountPi !== undefined) {
      try {
        amountStroops = piToStroops(String(parsed.data.amountPi));
      } catch {
        return c.json({ error: 'VALIDATION_ERROR', message: 'Invalid Pi decimal amount provided.' }, 400);
      }
    }
    if (!Number.isSafeInteger(amountStroops) || amountStroops <= 0) {
      return c.json({ error: 'VALIDATION_ERROR', message: 'Provide a positive amountPi or amountStroops value.' }, 400);
    }

    try {
      const result = await executeWorkerTestnetA2uPayout(
        db,
        cfg,
        {
          recipientUserId: parsed.data.recipientUserId,
          expectedPiUid: parsed.data.expectedPiUid,
          amountStroops,
          memo: parsed.data.memo,
          purpose: parsed.data.purpose,
          idempotencyKey: parsed.data.idempotencyKey,
          initiatedByUserId: auth.userId,
        },
        a2uFetch
      );

      if (!result.idempotent) {
        const auditStmt = await buildAuditInsertStatement(db, {
          actorUserId: auth.userId,
          actorRole: auth.role,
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
          ipAddress: getClientIp(c.req.raw.headers),
        });

        await db.batch([
          db
            .prepare(
              `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
               VALUES (?, ?, 'TESTNET_A2U_PAYOUT', 'testnet_a2u_payout', ?, ?, ?, ?)`
            )
            .bind(
              generateId('adm'),
              auth.userId,
              result.payout.id,
              parsed.data.memo,
              JSON.stringify({ status: 'PENDING_CREATE' }),
              JSON.stringify({
                status: result.payout.status,
                piPaymentId: result.payout.pi_a2u_payment_id,
                txid: result.payout.txid,
              })
            ),
          auditStmt.statement,
        ]);
      }

      const summary = await getWorkerTestnetA2uStatus(db, cfg);
      return c.json(
        {
          ...result,
          eligibilityProgress: summary.eligibilityProgress,
        },
        result.idempotent ? 200 : 201
      );
    } catch (err) {
      if (err instanceof WorkerA2uError) {
        await writeAuditLog(db, {
          actorUserId: auth.userId,
          actorRole: auth.role,
          action: 'ADMIN_TESTNET_A2U_FAILED',
          entityType: 'testnet_a2u_payout',
          entityId: err.payoutId || parsed.data.recipientUserId,
          natureOfChange: `Testnet A2U payout blocked/failed (${err.code}): ${sanitizeWorkerA2uError(err.message)}`,
          metadata: {
            code: err.code,
            httpStatus: err.httpStatus,
            recipientUserId: parsed.data.recipientUserId,
            piPaymentId: err.piPaymentId ?? null,
            txid: err.txid ?? null,
          },
          ipAddress: getClientIp(c.req.raw.headers),
        });
        return c.json(
          {
            error: err.code,
            message: err.message,
            payoutId: err.payoutId ?? null,
            piPaymentId: err.piPaymentId ?? null,
            txid: err.txid ?? null,
          },
          err.httpStatus as 400
        );
      }
      throw err;
    }
  });

  app.post('/a2u/testnet/payouts/:id/recover', async (c) => {
    const body = await c.req.json().catch(() => null);
    const rawBody = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const cfg = c.get('runtimeConfig');
    const payoutId = c.req.param('id');

    const stepUp = await requireAdminStepUp(db, auth, c.env, {
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!stepUp.ok) {
      return c.json({ error: stepUp.error, message: stepUp.message }, stepUp.status);
    }

    try {
      const result = await recoverWorkerTestnetA2uPayout(db, cfg, payoutId, a2uFetch);
      if (!result.idempotent) {
        const auditStmt = await buildAuditInsertStatement(db, {
          actorUserId: auth.userId,
          actorRole: auth.role,
          action: 'ADMIN_TESTNET_A2U_RECOVERED',
          entityType: 'testnet_a2u_payout',
          entityId: result.payout.id,
          natureOfChange: `Recovered Testnet A2U payout ${result.payout.id} -> ${result.payout.status}`,
          metadata: {
            piPaymentId: result.payout.pi_a2u_payment_id,
            txid: result.payout.txid,
            status: result.payout.status,
          },
          ipAddress: getClientIp(c.req.raw.headers),
        });
        await db.batch([
          db
            .prepare(
              `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
               VALUES (?, ?, 'TESTNET_A2U_RECOVER', 'testnet_a2u_payout', ?, ?, ?, ?)`
            )
            .bind(
              generateId('adm'),
              auth.userId,
              result.payout.id,
              'Admin recovery & completion sync',
              JSON.stringify({ piPaymentId: result.payout.pi_a2u_payment_id }),
              JSON.stringify({ status: result.payout.status, txid: result.payout.txid })
            ),
          auditStmt.statement,
        ]);
      }
      const summary = await getWorkerTestnetA2uStatus(db, cfg);
      return c.json({
        ...result,
        eligibilityProgress: summary.eligibilityProgress,
      });
    } catch (err) {
      if (err instanceof WorkerA2uError) {
        return c.json(
          {
            error: err.code,
            message: err.message,
            payoutId: err.payoutId ?? payoutId,
            piPaymentId: err.piPaymentId ?? null,
            txid: err.txid ?? null,
          },
          err.httpStatus as 400
        );
      }
      throw err;
    }
  });

  app.post('/a2u/testnet/payouts/:id/cancel', async (c) => {
    const body = await c.req.json().catch(() => null);
    const rawBody = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const cfg = c.get('runtimeConfig');
    const payoutId = c.req.param('id');

    const stepUp = await requireAdminStepUp(db, auth, c.env, {
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!stepUp.ok) {
      return c.json({ error: stepUp.error, message: stepUp.message }, stepUp.status);
    }

    const parsed = z
      .object({
        reason: z.string().trim().min(5).max(300).default('Cancelled incomplete Testnet A2U payout by admin'),
        mfaCode: z.string().trim().min(6).max(12).optional(),
        reauthPassword: z.string().min(1).max(128).optional(),
      })
      .safeParse(body ?? {});
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    try {
      const payout = await cancelWorkerTestnetA2uPayout(db, cfg, payoutId, parsed.data.reason, a2uFetch);
      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'ADMIN_TESTNET_A2U_CANCELLED',
        entityType: 'testnet_a2u_payout',
        entityId: payout.id,
        natureOfChange: `Cancelled unsubmitted Testnet A2U payout ${payout.id}: ${parsed.data.reason}`,
        metadata: { piPaymentId: payout.pi_a2u_payment_id, reason: parsed.data.reason },
        ipAddress: getClientIp(c.req.raw.headers),
      });
      await db.batch([
        db
          .prepare(
            `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
             VALUES (?, ?, 'TESTNET_A2U_CANCEL', 'testnet_a2u_payout', ?, ?, ?, ?)`
          )
          .bind(
            generateId('adm'),
            auth.userId,
            payout.id,
            parsed.data.reason,
            JSON.stringify({ piPaymentId: payout.pi_a2u_payment_id }),
            JSON.stringify({ status: payout.status })
          ),
        auditStmt.statement,
      ]);
      return c.json({ cancelled: true, payout });
    } catch (err) {
      if (err instanceof WorkerA2uError) {
        return c.json(
          {
            error: err.code,
            message: err.message,
            payoutId: err.payoutId ?? payoutId,
            piPaymentId: err.piPaymentId ?? null,
            txid: err.txid ?? null,
          },
          err.httpStatus as 400
        );
      }
      throw err;
    }
  });

  app.post('/a2u/testnet/reconcile-incomplete', async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const cfg = c.get('runtimeConfig');
    try {
      const result = await inspectWorkerIncompleteA2uPayments(db, cfg, a2uFetch);
      await writeAuditLog(db, {
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'ADMIN_TESTNET_A2U_RECONCILED',
        entityType: 'testnet_a2u_payout',
        entityId: 'incomplete_server_payments',
        natureOfChange: `Inspected ${result.incompletePayments.length} incomplete Testnet server A2U payment(s)`,
        metadata: { count: result.incompletePayments.length },
        ipAddress: getClientIp(c.req.raw.headers),
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof WorkerA2uError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus as 400);
      }
      throw err;
    }
  });


  // =========================================================================
  // SUPER ADMIN ACCOUNT STATUS & SESSION GOVERNANCE
  // =========================================================================

  // Session metadata is sensitive account-activity information. Accept step-up
  // credentials only in a CSRF-protected POST body, never in a URL/query string.
  app.post('/users/:id/sessions', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        mfaCode: z.string().trim().max(12).optional(),
        reauthPassword: z.string().max(256).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const govCheck = await requireSuperAdminGovernance(db, auth, c.env, {
      requireStepUp: true,
      ...(parsed.data.mfaCode ? { mfaCode: parsed.data.mfaCode } : {}),
      ...(parsed.data.reauthPassword ? { reauthPassword: parsed.data.reauthPassword } : {}),
    });
    if (!govCheck.ok) {
      return c.json({ error: govCheck.error, message: govCheck.message }, govCheck.status);
    }

    const targetId = c.req.param('id');
    const target = await db
      .prepare('SELECT id, email, full_name, role, status FROM users WHERE id = ?')
      .bind(targetId)
      .first<{ id: string; email: string | null; full_name: string; role: string; status: string }>();
    if (!target) return c.json({ error: 'USER_NOT_FOUND' }, 404);
    if (target.role === UserRole.SUPER_ADMIN || (target.email || '').toLowerCase() === AUTHORIZED_SUPER_ADMIN_EMAIL) {
      return c.json({ error: 'SUPER_ADMIN_IMMUTABLE', message: 'The protected Super Admin sessions cannot be inspected through user governance.' }, 403);
    }

    const sessions = await db
      .prepare(
        `SELECT ip_address, user_agent, created_at, expires_at
         FROM sessions
         WHERE user_id = ? AND expires_at > datetime('now')
         ORDER BY created_at DESC
         LIMIT 50`
      )
      .bind(targetId)
      .all<Record<string, unknown>>();

    return c.json({
      user: { id: target.id, email: normalizePublicEmail(target.email), fullName: target.full_name, role: target.role, status: target.status },
      sessions: sessions.results || [],
      activeSessionCount: sessions.results?.length || 0,
    });
  });

  app.post('/users/:id/revoke-sessions', async (c) => {
    const body = await c.req.json().catch(() => null);
    const rawBody = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const govCheck = await requireSuperAdminGovernance(db, auth, c.env, {
      requireStepUp: true,
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!govCheck.ok) {
      return c.json({ error: govCheck.error, message: govCheck.message }, govCheck.status);
    }
    const parsed = z.object({
      reason: z.string().trim().min(5).max(300),
      mfaCode: z.string().trim().min(6).max(12).optional(),
      reauthPassword: z.string().min(1).max(128).optional(),
    }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const targetId = c.req.param('id');
    if (targetId === auth.userId) {
      return c.json({ error: 'SELF_SESSION_REVOCATION_BLOCKED', message: 'Use the normal sign-out flow to end your own session.' }, 409);
    }
    const target = await db
      .prepare('SELECT id, email, role FROM users WHERE id = ?')
      .bind(targetId)
      .first<{ id: string; email: string | null; role: string }>();
    if (!target) return c.json({ error: 'USER_NOT_FOUND' }, 404);
    if (target.role === UserRole.SUPER_ADMIN || (target.email || '').toLowerCase() === AUTHORIZED_SUPER_ADMIN_EMAIL) {
      return c.json({ error: 'SUPER_ADMIN_IMMUTABLE', message: 'The protected Super Admin sessions cannot be revoked through user governance.' }, 403);
    }

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ADMIN_USER_SESSIONS_REVOKED',
      entityType: 'user',
      entityId: targetId,
      natureOfChange: `Super Admin revoked all active sessions for user ${targetId}`,
      metadata: { reason: parsed.data.reason, targetEmail: normalizePublicEmail(target.email) },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    const results = await db.batch([
      db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetId),
      db.prepare(
        `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
         VALUES (?, ?, 'USER_SESSIONS_REVOKED', 'user', ?, ?, ?, ?)`
      ).bind(generateId('adm'), auth.userId, targetId, parsed.data.reason, JSON.stringify({ sessions: 'active_or_expired' }), JSON.stringify({ sessions: 0 })),
      auditStmt.statement,
    ]);
    return c.json({ revoked: true, userId: targetId, sessionsRevoked: results[0]?.meta?.changes || 0 });
  });

  app.patch('/users/:id/status', async (c) => {
    const body = await c.req.json().catch(() => null);
    const rawBody = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const govCheck = await requireSuperAdminGovernance(db, auth, c.env, {
      requireStepUp: true,
      mfaCode: typeof rawBody.mfaCode === 'string' ? rawBody.mfaCode : undefined,
      reauthPassword: typeof rawBody.reauthPassword === 'string' ? rawBody.reauthPassword : undefined,
    });
    if (!govCheck.ok) {
      return c.json({ error: govCheck.error, message: govCheck.message }, govCheck.status);
    }
    const parsed = z.object({
      status: z.enum(['ACTIVE', 'SUSPENDED', 'LOCKED']),
      reason: z.string().trim().min(5).max(300),
      mfaCode: z.string().trim().min(6).max(12).optional(),
      reauthPassword: z.string().min(1).max(128).optional(),
    }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const targetId = c.req.param('id');
    if (targetId === auth.userId) {
      return c.json({ error: 'SELF_STATUS_CHANGE_BLOCKED', message: 'You cannot change your own account status.' }, 409);
    }
    const target = await db
      .prepare('SELECT id, email, role, status FROM users WHERE id = ?')
      .bind(targetId)
      .first<{ id: string; email: string | null; role: string; status: string }>();
    if (!target) return c.json({ error: 'USER_NOT_FOUND' }, 404);
    if (target.role === UserRole.SUPER_ADMIN || (target.email || '').toLowerCase() === AUTHORIZED_SUPER_ADMIN_EMAIL) {
      return c.json({ error: 'SUPER_ADMIN_IMMUTABLE', message: 'The protected Super Admin account cannot be changed through user governance.' }, 403);
    }
    if (target.status === parsed.data.status) {
      return c.json({ updated: true, userId: targetId, status: target.status, sessionsRevoked: 0, unchanged: true });
    }

    const revokeSessions = parsed.data.status !== 'ACTIVE';
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ADMIN_USER_STATUS_UPDATED',
      entityType: 'user',
      entityId: targetId,
      natureOfChange: `Super Admin changed user status from ${target.status} to ${parsed.data.status}`,
      metadata: { previousStatus: target.status, newStatus: parsed.data.status, reason: parsed.data.reason },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    const statements: D1PreparedStatement[] = [
      db.prepare(`UPDATE users SET status = ?, updated_at = datetime('now') WHERE id = ? AND status = ?`)
        .bind(parsed.data.status, targetId, target.status),
    ];
    if (revokeSessions) {
      statements.push(db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetId));
      statements.push(
        db.prepare('UPDATE api_credentials SET is_active = 0 WHERE merchant_id IN (SELECT id FROM merchants WHERE user_id = ?)')
          .bind(targetId)
      );
    }
    statements.push(
      db.prepare(
        `INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json)
         VALUES (?, ?, 'USER_STATUS_UPDATE', 'user', ?, ?, ?, ?)`
      ).bind(generateId('adm'), auth.userId, targetId, parsed.data.reason, JSON.stringify({ status: target.status }), JSON.stringify({ status: parsed.data.status })),
      auditStmt.statement
    );
    const results = await db.batch(statements);
    if (results[0]?.meta?.changes !== 1) {
      return c.json({ error: 'USER_STATUS_CONFLICT', message: 'User status changed concurrently; refresh and retry.' }, 409);
    }
    return c.json({
      updated: true,
      userId: targetId,
      previousStatus: target.status,
      status: parsed.data.status,
      sessionsRevoked: revokeSessions ? results[1]?.meta?.changes || 0 : 0,
      merchantApiKeysDisabled: revokeSessions ? results[2]?.meta?.changes || 0 : 0,
    });
  });

  return app;
}
