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
const LEGACY_SUPER_ADMIN_USER_ID = 'usr_9c4bda872b6b43589f30a6502b16072f';
const LEGACY_SUPER_ADMIN_EMAIL = 'alp128916@gmail.com';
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

    // Only recover the one known, unverified legacy Testnet account. Any other
    // Super Admin state remains a hard stop; no general role-reset capability is exposed.
    const existingSuperAdmin = await db
      .prepare(
        `SELECT u.id, u.email, u.status, u.email_verified, u.mfa_enabled, u.mfa_secret,
                EXISTS (SELECT 1 FROM merchants m WHERE m.user_id = u.id) AS has_merchant
         FROM users u
         WHERE u.role = 'SUPER_ADMIN'
         LIMIT 2`
      )
      .all<{
        id: string;
        email: string;
        status: string;
        email_verified: number;
        mfa_enabled: number;
        mfa_secret: string | null;
        has_merchant: number;
      }>();
    if ((existingSuperAdmin.results || []).length > 1) {
      return c.json({ error: 'SUPER_ADMIN_ALREADY_EXISTS' }, 409);
    }
    const legacySuperAdmin = existingSuperAdmin.results?.[0] || null;
    if (
      legacySuperAdmin &&
      (legacySuperAdmin.id !== LEGACY_SUPER_ADMIN_USER_ID ||
        (legacySuperAdmin.email || '').toLowerCase() !== LEGACY_SUPER_ADMIN_EMAIL ||
        legacySuperAdmin.status !== 'ACTIVE' ||
        ![0, 1].includes(Number(legacySuperAdmin.email_verified)) ||
        Number(legacySuperAdmin.mfa_enabled) !== 0 ||
        Boolean(legacySuperAdmin.mfa_secret) ||
        Number(legacySuperAdmin.has_merchant) !== 0)
    ) {
      return c.json({ error: 'SUPER_ADMIN_ALREADY_EXISTS' }, 409);
    }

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
        natureOfChange: legacySuperAdmin
          ? 'Demoted the exact known unverified legacy Testnet Super Admin to BUYER and provisioned the verified owner as the sole Super Admin.'
          : 'Provisioned the verified owner account as the sole Super Admin through the one-time Testnet-only provisioning flow.',
        metadata: {
          previousRole: 'BUYER',
          newRole: 'SUPER_ADMIN',
          environment: 'TESTNET',
          provisioning: 'one-time-owner-flow',
          legacySuperAdmin: legacySuperAdmin
            ? {
                id: LEGACY_SUPER_ADMIN_USER_ID,
                email: LEGACY_SUPER_ADMIN_EMAIL,
                previousRole: 'SUPER_ADMIN',
                newRole: 'BUYER',
                emailVerified: Number(legacySuperAdmin.email_verified) === 1,
                mfaEnabled: false,
              }
            : null,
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
      // This update is deliberately pinned to the exact legacy Testnet identity
      // and its previously verified unsafe state. It cannot demote any other admin.
      db
        .prepare(
          "UPDATE users SET role = 'BUYER', updated_at = datetime('now') WHERE id = ? AND email = ? AND role = 'SUPER_ADMIN' AND status = 'ACTIVE' AND email_verified IN (0, 1) AND mfa_enabled = 0 AND (mfa_secret IS NULL OR mfa_secret = '') AND NOT EXISTS (SELECT 1 FROM merchants WHERE user_id = ?)"
        )
        .bind(LEGACY_SUPER_ADMIN_USER_ID, LEGACY_SUPER_ADMIN_EMAIL, LEGACY_SUPER_ADMIN_USER_ID),
      db
        .prepare(
          "UPDATE users SET role = 'SUPER_ADMIN', mfa_last_used_step = ?, updated_at = datetime('now') WHERE id = ? AND email = ? AND role = 'BUYER' AND status = 'ACTIVE' AND email_verified = 1 AND mfa_enabled = 1 AND mfa_secret IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'SUPER_ADMIN') AND EXISTS (SELECT 1 FROM system_settings WHERE key = 'testnet_owner_provisioning_state' AND value = 'armed')"
        )
        .bind(mfaCheck.matchedStep, OWNER_USER_ID, AUTHORIZED_SUPER_ADMIN_EMAIL),
      db
        .prepare(
          "DELETE FROM sessions WHERE user_id = ? AND ? = 1 AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'BUYER')"
        )
        .bind(LEGACY_SUPER_ADMIN_USER_ID, legacySuperAdmin ? 1 : 0, LEGACY_SUPER_ADMIN_USER_ID),
      db
        .prepare(
          "DELETE FROM sessions WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'SUPER_ADMIN') AND EXISTS (SELECT 1 FROM system_settings WHERE key = 'testnet_owner_provisioning_state' AND value = 'armed')"
        )
        .bind(OWNER_USER_ID, OWNER_USER_ID),
      db
        .prepare(
          "INSERT INTO admin_actions (id, admin_user_id, action_type, target_type, target_id, reason, previous_state_json, new_state_json) SELECT ?, ?, 'SUPER_ADMIN_LEGACY_DEMOTED', 'user', ?, ?, ?, ? WHERE ? = 1 AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'SUPER_ADMIN') AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'BUYER')"
        )
        .bind(
          generateId('adm'),
          OWNER_USER_ID,
          LEGACY_SUPER_ADMIN_USER_ID,
          'One-time recovery of the exact unverified legacy Testnet Super Admin account',
          JSON.stringify({ role: 'SUPER_ADMIN', emailVerified: Number(legacySuperAdmin?.email_verified) === 1, mfaEnabled: false }),
          JSON.stringify({ role: 'BUYER', environment: 'TESTNET' }),
          legacySuperAdmin ? 1 : 0,
          OWNER_USER_ID,
          LEGACY_SUPER_ADMIN_USER_ID
        ),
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

    const legacyDemotionChanges = results[0]?.meta?.changes || 0;
    const ownerPromotionChanges = results[1]?.meta?.changes || 0;
    const markerChanges = results[7]?.meta?.changes || 0;
    if (
      (legacySuperAdmin && legacyDemotionChanges !== 1) ||
      ownerPromotionChanges !== 1 ||
      markerChanges !== 1
    ) {
      return c.json({ error: 'OWNER_PROVISIONING_NOT_APPLIED' }, 409);
    }


    return c.json({
      provisioned: true,
      role: 'SUPER_ADMIN',
      legacySuperAdminDemoted: Boolean(legacySuperAdmin),
      legacyAccountId: legacySuperAdmin ? LEGACY_SUPER_ADMIN_USER_ID : null,
      sessionsRevoked:
        (results[2]?.meta?.changes || 0) + (results[3]?.meta?.changes || 0),
      auditLogId: audit.id,
      provisioningMarker: 'consumed',
      nextStep: 'Remove TESTNET_OWNER_PROVISIONING_TOKEN from the Testnet Worker secrets, then sign in again.',
    });
  });

  return app;
}
