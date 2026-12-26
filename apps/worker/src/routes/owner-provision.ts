import { Hono } from 'hono';
import { z } from 'zod';
import {
  AUTHORIZED_SUPER_ADMIN_EMAIL,
  decryptMfaSecretAsync,
  generateId,
  timingSafeStringEqualAsync,
  verifyTotpCodeWithStepAsync,
} from '../crypto.ts';
import { buildAuditInsertStatement, getClientIp } from '../security.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';

const TESTNET_APP_URL = 'https://testnet.pi-trade-connect.site';
const TESTNET_PI_APP_ID = 'trade-connect-pi-bcay';
const OWNER_USER_ID = 'usr_ad55f7ce4e034209ac11aa3f646561d5';
const PROVISIONING_REASON = 'One-time owner account provisioning on isolated Pi Testnet';

export function createOwnerProvisionRoutes() {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();

  app.post('/', async (c) => {
    const env = c.env;
    if (
      env.APP_URL !== TESTNET_APP_URL ||
      env.PI_APP_ID !== TESTNET_PI_APP_ID ||
      !env.PI_NETWORK_MODE?.startsWith('testnet')
    ) {
      return c.json({ error: 'NOT_FOUND' }, 404);
    }

    const expectedToken = env.TESTNET_OWNER_PROVISIONING_TOKEN;
    if (!expectedToken || expectedToken.length < 32) {
      return c.json({ error: 'NOT_FOUND' }, 404);
    }

    const authorization = c.req.header('authorization') || '';
    const suppliedToken = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
    if (!suppliedToken || !(await timingSafeStringEqualAsync(suppliedToken, expectedToken))) {
      return c.json({ error: 'UNAUTHORIZED' }, 401);
    }

    const parsed = z.object({ mfaCode: z.string().regex(/^\d{6}$/) }).safeParse(
      await c.req.json().catch(() => null)
    );
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = env.DB;
    // This marker must be armed manually in the canonical Testnet D1 database.
    // It is intentionally absent from Mainnet and Cloudflare preview databases.
    const provisioningMarker = await db
      .prepare("SELECT value FROM system_settings WHERE key = 'testnet_owner_provisioning_state'")
      .first<{ value: string }>();
    if (provisioningMarker?.value !== 'armed') {
      return c.json({ error: 'TESTNET_DATABASE_NOT_ARMED' }, 404);
    }

    const owner = await db
      .prepare(
        'SELECT id, email, role, status, email_verified, mfa_enabled, mfa_secret, mfa_last_used_step FROM users WHERE id = ?'
      )
      .bind(OWNER_USER_ID)
      .first<{
        id: string;
        email: string;
        role: string;
        status: string;
        email_verified: number;
        mfa_enabled: number;
        mfa_secret: string | null;
        mfa_last_used_step: number | null;
      }>();

    if (
      !owner ||
      owner.email.toLowerCase() !== AUTHORIZED_SUPER_ADMIN_EMAIL ||
      owner.role !== 'BUYER' ||
      owner.status !== 'ACTIVE' ||
      Number(owner.email_verified) !== 1 ||
      Number(owner.mfa_enabled) !== 1 ||
      !owner.mfa_secret
    ) {
      return c.json({ error: 'OWNER_ACCOUNT_NOT_ELIGIBLE' }, 409);
    }

    const existingSuperAdmin = await db
      .prepare("SELECT id FROM users WHERE role = 'SUPER_ADMIN' LIMIT 1")
      .first<{ id: string }>();
    if (existingSuperAdmin) return c.json({ error: 'SUPER_ADMIN_ALREADY_EXISTS' }, 409);

    const mfaSecret = await decryptMfaSecretAsync(owner.mfa_secret, env);
    if (!mfaSecret) return c.json({ error: 'OWNER_MFA_SECRET_INVALID' }, 409);
    const mfaCheck = await verifyTotpCodeWithStepAsync(
      mfaSecret,
      parsed.data.mfaCode,
      owner.mfa_last_used_step
    );
    if (mfaCheck.replayed) return c.json({ error: 'MFA_CODE_REPLAYED' }, 401);
    if (!mfaCheck.valid || mfaCheck.matchedStep === null) {
      return c.json({ error: 'INVALID_MFA_CODE' }, 401);
    }

    const audit = await buildAuditInsertStatement(
      db,
      {
        actorUserId: owner.id,
        actorRole: owner.role,
        action: 'SUPER_ADMIN_OWNER_PROVISIONED',
        entityType: 'user',
        entityId: owner.id,
        natureOfChange: 'Provisioned the verified owner account as the sole Super Admin through the one-time Testnet-only provisioning flow.',
        metadata: {
          previousRole: 'BUYER',
          newRole: 'SUPER_ADMIN',
          environment: 'TESTNET',
          provisioning: 'one-time-owner-flow',
        },
        ipAddress: getClientIp(c.req.raw.headers),
      },
      undefined,
      {
        clause: "EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'SUPER_ADMIN') AND EXISTS (SELECT 1 FROM system_settings WHERE key = 'testnet_owner_provisioning_state' AND value = 'armed')",
        bindings: [OWNER_USER_ID],
      }
    );

    const results = await db.batch([
      db
        .prepare(
          "UPDATE users SET role = 'SUPER_ADMIN', mfa_last_used_step = ?, updated_at = datetime('now') WHERE id = ? AND email = ? AND role = 'BUYER' AND status = 'ACTIVE' AND email_verified = 1 AND mfa_enabled = 1 AND mfa_secret IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'SUPER_ADMIN') AND EXISTS (SELECT 1 FROM system_settings WHERE key = 'testnet_owner_provisioning_state' AND value = 'armed')"
        )
        .bind(mfaCheck.matchedStep, OWNER_USER_ID, AUTHORIZED_SUPER_ADMIN_EMAIL),
      db
        .prepare(
          "DELETE FROM sessions WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'SUPER_ADMIN') AND EXISTS (SELECT 1 FROM system_settings WHERE key = 'testnet_owner_provisioning_state' AND value = 'armed')"
        )
        .bind(OWNER_USER_ID, OWNER_USER_ID),
      db
        .prepare(
          "INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json) SELECT ?, ?, 'SUPER_ADMIN_OWNER_PROVISIONED', 'user', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'SUPER_ADMIN') AND EXISTS (SELECT 1 FROM system_settings WHERE key = 'testnet_owner_provisioning_state' AND value = 'armed')"
        )
        .bind(
          generateId('adm'),
          OWNER_USER_ID,
          OWNER_USER_ID,
          PROVISIONING_REASON,
          JSON.stringify({ role: 'BUYER' }),
          JSON.stringify({ role: 'SUPER_ADMIN', environment: 'TESTNET' }),
          OWNER_USER_ID
        ),
      audit.statement,
      db
        .prepare(
          "UPDATE system_settings SET value = 'consumed', updated_at = datetime('now') WHERE key = 'testnet_owner_provisioning_state' AND value = 'armed' AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'SUPER_ADMIN')"
        )
        .bind(OWNER_USER_ID),
    ]);

    if (
      (results[0]?.meta?.changes || 0) !== 1 ||
      (results[4]?.meta?.changes || 0) !== 1
    ) {
      return c.json({ error: 'OWNER_PROVISIONING_NOT_APPLIED' }, 409);
    }

    return c.json({
      provisioned: true,
      role: 'SUPER_ADMIN',
      sessionsRevoked: results[1]?.meta?.changes || 0,
      auditLogId: audit.id,
      provisioningMarker: 'consumed',
      nextStep: 'Remove TESTNET_OWNER_PROVISIONING_TOKEN from the Testnet Worker secrets, then sign in again.',
    });
  });

  return app;
}
