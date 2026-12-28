import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import {
  OFFICIAL_PI_OAUTH_AUTHORIZE_URL,
  OFFICIAL_PI_OAUTH_SCOPES,
} from '../../../../packages/shared/src/pi-constants.ts';
import {
  formatInternalPiOauthEmail,
  isInternalPiOauthEmail,
  normalizePublicEmail,
  UserRole,
} from '../../../../packages/shared/src/types.ts';
import {
  consumeMfaRecoveryCodeAsync,
  countRemainingRecoveryCodes,
  decryptMfaSecretAsync,
  encryptMfaSecretAsync,
  generateId,
  generateMfaRecoveryCodes,
  generateOpaqueToken,
  generateQrSvgDataUrl,
  generateTotpSecret,
  hashMfaRecoveryCodesAsync,
  hashPasswordAsync,
  hmacSha256HexAsync,
  isMissingSchemaError,
  isSafeHttpUrl,
  sha256HexAsync,
  timingSafeStringEqualAsync,
  validatePasswordStrength,
  verifyPasswordAsync,
  verifyTotpCodeWithStepAsync,
} from '../crypto.ts';
import type { WorkerPiNetworkClient } from '../pi-client.ts';
import {
  buildAuditInsertStatement,
  clearSessionCookie,
  createRateLimiter,
  generateSessionCsrfTokenAsync,
  getClientIp,
  getIdleSessionPolicy,
  isEmbeddedWebViewRequest,
  isHttpsRequest,
  logStructured,
  requireAuth,
  setSessionCookie,
  writeAuditLog,
} from '../security.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';
import { createWebAuthnRoutes } from './webauthn.ts';
import { buildPasswordResetEmail, buildVerificationEmail, sendTransactionalEmail } from '../email.ts';

function parseSqliteUtcMs(ts: string | null | undefined): number {
  if (!ts) return NaN;
  if (ts.includes('T')) return new Date(ts).getTime();
  return new Date(`${ts.replace(' ', 'T')}Z`).getTime();
}

function isLikelyRecoveryCode(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (/^\d{6}$/.test(trimmed)) return false;
  const cleaned = trimmed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return cleaned.length === 8;
}

function encodeBase64UrlUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64UrlUtf8(input: string): string | null {
  try {
    const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

async function createPiOauthMfaPendingTokenAsync(
  payloadData: { userId: string; piUid: string; piUsername: string; piWalletAddress: string | null },
  sessionSecret: string
): Promise<string> {
  const envelope = encodeBase64UrlUtf8(
    JSON.stringify({
      ...payloadData,
      exp: Math.floor(Date.now() / 1000) + 300,
      nonce: generateOpaqueToken(12),
    })
  );
  const sig = await hmacSha256HexAsync(sessionSecret, `piomfa:${envelope}`);
  return `${envelope}.${sig}`;
}

async function verifyPiOauthMfaPendingTokenAsync(
  token: string,
  sessionSecret: string
): Promise<{
  valid: boolean;
  userId?: string;
  piUid?: string;
  piUsername?: string;
  piWalletAddress?: string | null;
}> {
  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false };
  const [envelope, sig] = parts;
  if (!envelope || !sig) return { valid: false };
  const expectedSig = await hmacSha256HexAsync(sessionSecret, `piomfa:${envelope}`);
  if (!(await timingSafeStringEqualAsync(sig, expectedSig))) {
    return { valid: false };
  }
  const rawJson = decodeBase64UrlUtf8(envelope);
  if (!rawJson) return { valid: false };
  try {
    const data = JSON.parse(rawJson) as {
      userId?: string;
      piUid?: string;
      piUsername?: string;
      piWalletAddress?: string | null;
      exp?: number;
    };
    if (
      !data.userId ||
      !data.piUid ||
      !data.piUsername ||
      typeof data.exp !== 'number' ||
      data.exp < Math.floor(Date.now() / 1000)
    ) {
      return { valid: false };
    }
    return {
      valid: true,
      userId: data.userId,
      piUid: data.piUid,
      piUsername: data.piUsername,
      piWalletAddress: data.piWalletAddress ?? null,
    };
  } catch {
    return { valid: false };
  }
}

const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(128),
  confirmPassword: z.string().max(128).optional(),
  fullName: z.string().min(2).max(120),
  accountType: z.enum(['BUYER', 'MERCHANT']).default('BUYER'),
  businessName: z.string().min(2).max(150).optional(),
  legalEntityType: z
    .enum(['INDIVIDUAL', 'SOLE_PROPRIETOR', 'LLC', 'CORPORATION', 'PARTNERSHIP'])
    .optional(),
  country: z.string().min(2).max(80).optional(),
  websiteUrl: z.string().url().optional().or(z.literal('')),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  mfaCode: z.string().max(32).optional(),
  recoveryCode: z.string().max(32).optional(),
});

interface PiAuthUserRow {
  id: string;
  email: string | null;
  full_name: string;
  role: UserRole;
  status: string;
  email_verified: number;
  mfa_enabled: number;
  mfa_secret: string | null;
  mfa_last_used_step: number | null;
  mfa_recovery_codes_json: string | null;
  locked_until: string | null;
  has_password: number;
  pi_uid: string | null;
  pi_username: string | null;
  pi_wallet_address: string | null;
  pi_linked_at: string | null;
  merchant_id: string | null;
  business_name: string | null;
  verification_status: string | null;
  plan_tier: string | null;
}

async function fetchPiAuthUserByUidWithFallback(
  db: D1Database,
  piUid: string
): Promise<{ row: PiAuthUserRow | null; pre0011: boolean }> {
  try {
    const row = await db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.role, u.status, u.email_verified, u.mfa_enabled, u.mfa_secret,
                u.mfa_last_used_step, u.mfa_recovery_codes_json, u.locked_until,
                (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                u.pi_uid, u.pi_username, u.pi_wallet_address, u.pi_linked_at,
                m.id as merchant_id, m.business_name, m.verification_status, m.plan_tier
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE u.pi_uid = ?`
      )
      .bind(piUid)
      .first<PiAuthUserRow>();
    return { row: row ?? null, pre0011: false };
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
    logStructured('warn', 'd1_pre_0011_fallback', { route: 'fetchPiAuthUserByUid', message: err instanceof Error ? err.message : String(err) });
    const row = await db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.role, u.status, u.email_verified, u.mfa_enabled, u.mfa_secret,
                u.locked_until,
                (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                u.pi_uid, u.pi_username, u.pi_wallet_address,
                m.id as merchant_id, m.business_name, m.verification_status, m.plan_tier
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE u.pi_uid = ?`
      )
      .bind(piUid)
      .first<Omit<PiAuthUserRow, 'mfa_last_used_step' | 'mfa_recovery_codes_json' | 'pi_linked_at'>>();
    return {
      row: row
        ? {
            ...row,
            mfa_last_used_step: null,
            mfa_recovery_codes_json: null,
            pi_linked_at: null,
          }
        : null,
      pre0011: true,
    };
  }
}

async function fetchAuthProfileByIdWithFallback(
  db: D1Database,
  userId: string
): Promise<Record<string, unknown> | null> {
  try {
    const row = await db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.role, u.email_verified, u.mfa_enabled,
                u.mfa_recovery_codes_json, u.pi_uid, u.pi_username, u.pi_wallet_address, u.pi_linked_at,
                (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                m.id as merchant_id, m.business_name, m.verification_status, m.plan_tier
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE u.id = ?`
      )
      .bind(userId)
      .first<Record<string, unknown>>();
    return row ?? null;
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
    logStructured('warn', 'd1_pre_0011_fallback', { route: 'fetchAuthProfileById', message: err instanceof Error ? err.message : String(err) });
    const row = await db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.role, u.email_verified, u.mfa_enabled,
                u.pi_uid, u.pi_username, u.pi_wallet_address,
                (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                m.id as merchant_id, m.business_name, m.verification_status, m.plan_tier
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE u.id = ?`
      )
      .bind(userId)
      .first<Record<string, unknown>>();
    return row ? { ...row, mfa_recovery_codes_json: null, pi_linked_at: null } : null;
  }
}

export function createAuthRoutes(
  getPiClient: (c: {
    env: WorkerEnv;
    get: (k: 'runtimeConfig') => import('../config.ts').WorkerRuntimeConfig;
  }) => WorkerPiNetworkClient
) {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();
  const authLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxRequests: 40, keyPrefix: 'auth' });
  const verificationResendLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxRequests: 3, keyPrefix: 'email-verification-resend' });

  app.route('/webauthn', createWebAuthnRoutes());

  app.post('/register', authLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = registerSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const data = parsed.data;
    if (data.confirmPassword !== undefined && data.confirmPassword !== data.password) {
      return c.json(
        { error: 'PASSWORD_MISMATCH', message: 'Passwords do not match.' },
        400
      );
    }

    const pwCheck = validatePasswordStrength(data.password);
    if (!pwCheck.valid) {
      return c.json({ error: 'WEAK_PASSWORD', message: pwCheck.reason }, 400);
    }

    const cfg = c.get('runtimeConfig');
    if (cfg.isProduction && !cfg.securitySecretsReady) {
      return c.json(
        {
          error: 'SECURITY_CONFIGURATION_INCOMPLETE',
          message: 'Server security secrets are not fully configured in production.',
        },
        503
      );
    }

    const requiresEmailVerification = cfg.isProduction;
    const db = c.env.DB;
    const normalizedEmail = data.email.trim().toLowerCase();
    if (isInternalPiOauthEmail(normalizedEmail)) {
      return c.json({ error: 'VALIDATION_ERROR', message: 'Please provide a valid external email address.' }, 400);
    }

    const existing = await db.prepare('SELECT id FROM users WHERE email = ?').bind(normalizedEmail).first();
    if (existing) {
      return c.json({ error: 'EMAIL_EXISTS', message: 'An account with this email already exists' }, 409);
    }

    if (data.websiteUrl && data.websiteUrl.trim()) {
      const urlCheck = isSafeHttpUrl(data.websiteUrl);
      if (!urlCheck.valid) {
        return c.json({ error: 'INVALID_WEBSITE_URL', message: urlCheck.reason }, 400);
      }
    }

    let role: UserRole = UserRole.BUYER;
    if (data.accountType === 'MERCHANT') {
      if (!data.businessName) {
        return c.json(
          { error: 'BUSINESS_NAME_REQUIRED', message: 'Business or seller name is required for merchant registration' },
          400
        );
      }
      role = UserRole.MERCHANT;
    }

    const userId = generateId('usr');
    const passwordHash = await hashPasswordAsync(data.password);
    const verificationToken = generateOpaqueToken(24);
    const verificationTokenHash = await sha256HexAsync(verificationToken);
    const verificationTokenId = generateId('evt');
    let merchantId: string | undefined;

    const ip = getClientIp(c.req.raw.headers);
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO users (id, email, password_hash, role, full_name, email_verified, email_verification_token)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`
        )
        .bind(userId, normalizedEmail, passwordHash, role, data.fullName.trim(), requiresEmailVerification ? 0 : 1),
      db.prepare(
        `INSERT INTO email_verification_tokens (id, user_id, token_hash, expires_at)
         VALUES (?, ?, ?, datetime('now', '+30 minutes'))`
      ).bind(verificationTokenId, userId, verificationTokenHash),
    ];

    if (role === UserRole.BUYER) {
      statements.push(
        db
          .prepare(`INSERT INTO buyer_profiles (id, user_id, default_region) VALUES (?, ?, 'GLOBAL')`)
          .bind(generateId('buy'), userId)
      );
    }

    if (role === UserRole.MERCHANT) {
      merchantId = generateId('mer');
      statements.push(
        db
          .prepare(
            `INSERT INTO merchants (id, user_id, business_name, legal_entity_type, country, website_url, support_email, verification_status, plan_tier)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'UNVERIFIED', 'FREE')`
          )
          .bind(
            merchantId,
            userId,
            data.businessName!.trim(),
            data.legalEntityType || 'INDIVIDUAL',
            data.country || 'GLOBAL',
            data.websiteUrl || null,
            normalizedEmail
          ),
        db
          .prepare(
            `INSERT INTO subscriptions (id, merchant_id, plan_tier, status, monthly_fee_usd_cents, current_period_start, current_period_end)
             VALUES (?, ?, 'FREE', 'ACTIVE', 0, datetime('now'), datetime('now', '+30 days'))`
          )
          .bind(generateId('sub'), merchantId)
      );
    }

    let devSessionToken: string | null = null;
    let devCsrfToken: string | null = null;
    if (!requiresEmailVerification) {
      devSessionToken = generateOpaqueToken(32);
      const devSessionId = generateId('ses');
      devCsrfToken = await generateSessionCsrfTokenAsync(devSessionId, cfg.sessionSecret);
      const devSessionHash = await sha256HexAsync(devSessionToken);
      statements.push(
        db.prepare(
          `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, last_activity_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now', '+7 days'))`
        ).bind(devSessionId, userId, devSessionHash, devCsrfToken, ip, c.req.header('user-agent') || null)
      );
    }

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: userId,
      actorRole: role,
      action: 'USER_REGISTERED',
      entityType: 'user',
      entityId: userId,
      natureOfChange: `Registered new ${role} account (${normalizedEmail})`,
      metadata: { role, merchantId },
      ipAddress: ip,
    });
    statements.push(auditStmt.statement);

    try {
      await db.batch(statements);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      // Older D1 databases do not have migration 0015 yet. Preserve the
      // legacy verification-token column until the additive migration lands.
      const legacyStatements = [...statements];
      legacyStatements.splice(1, 1);
      legacyStatements[0] = db
        .prepare(
          `INSERT INTO users (id, email, password_hash, role, full_name, email_verified, email_verification_token)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(userId, normalizedEmail, passwordHash, role, data.fullName.trim(), requiresEmailVerification ? 0 : 1, requiresEmailVerification ? verificationToken : null);
      await db.batch(legacyStatements);
    }
    let verificationEmailSent = !requiresEmailVerification;
    if (requiresEmailVerification) {
      try {
        const verificationEmail = buildVerificationEmail(c.env, verificationToken, data.fullName.trim());
        verificationEmail.to = normalizedEmail;
        verificationEmailSent = await sendTransactionalEmail(c.env, verificationEmail);
      } catch (err) {
        logStructured('error', 'registration_verification_email_failed', {
          userId,
          message: err instanceof Error ? err.message.slice(0, 200) : 'unknown',
        });
      }
    }
    if (requiresEmailVerification && !verificationEmailSent) {
      try {
        await db.prepare(
          "UPDATE email_verification_tokens SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL"
        ).bind(verificationTokenId).run();
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        await db.prepare(
          "UPDATE users SET email_verification_token = NULL WHERE id = ? AND email_verification_token = ?"
        ).bind(userId, verificationToken).run();
      }
    }
    if (devSessionToken) setSessionCookie(c, devSessionToken, cfg.isProduction);
    const devWebviewSessionToken =
      devSessionToken && isEmbeddedWebViewRequest(c.req.raw) ? devSessionToken : undefined;
    return c.json(
      {
        user: {
          id: userId,
          email: normalizedEmail,
          fullName: data.fullName.trim(),
          role,
          emailVerified: !requiresEmailVerification,
          mfaEnabled: false,
          mfaSetupRequired: role === UserRole.MERCHANT,
          recoveryCodesRemaining: 0,
          hasPassword: true,
          piUid: null,
          piUsername: null,
          piWalletAddress: null,
          piLinkedAt: null,
          merchantId,
        },
        verificationRequired: requiresEmailVerification,
        verificationEmailSent,
        ...(devCsrfToken ? { csrfToken: devCsrfToken } : {}),
        ...(devWebviewSessionToken ? { webviewSessionToken: devWebviewSessionToken } : {}),
        ...(!requiresEmailVerification ? { idlePolicy: await getIdleSessionPolicy(db) } : {}),
      },
      201
    );
  });

  app.post('/resend-verification', verificationResendLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ email: z.string().email().max(254) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const normalizedEmail = parsed.data.email.trim().toLowerCase();
    const genericMessage = 'If an unverified account exists for that email, a new verification link will be sent.';
    if (isInternalPiOauthEmail(normalizedEmail)) {
      return c.json({ requested: true, message: genericMessage });
    }

    const user = await db.prepare(
      'SELECT id, role, full_name, email_verified FROM users WHERE email = ?'
    ).bind(normalizedEmail).first<{ id: string; role: string; full_name: string; email_verified: number }>();
    if (!user || user.email_verified) return c.json({ requested: true, message: genericMessage });

    const rawToken = generateOpaqueToken(24);
    const tokenHash = await sha256HexAsync(rawToken);
    const tokenId = generateId('evt');
    try {
      await db.batch([
        db.prepare(
          "UPDATE email_verification_tokens SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL"
        ).bind(user.id),
        db.prepare(
          "INSERT INTO email_verification_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, datetime('now', '+30 minutes'))"
        ).bind(tokenId, user.id, tokenHash),
      ]);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      await db.prepare(
        "UPDATE users SET email_verification_token = ? WHERE id = ? AND email_verified = 0"
      ).bind(rawToken, user.id).run();
    }

    let sent = false;
    try {
      const email = buildVerificationEmail(c.env, rawToken, user.full_name || 'there');
      email.to = normalizedEmail;
      sent = await sendTransactionalEmail(c.env, email);
    } catch (err) {
      logStructured('error', 'verification_resend_email_failed', {
        userId: user.id,
        message: err instanceof Error ? err.message.slice(0, 160) : 'unknown',
      });
    }
    if (!sent) {
      try {
        await db.prepare(
          "UPDATE email_verification_tokens SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL"
        ).bind(tokenId).run();
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        await db.prepare(
          "UPDATE users SET email_verification_token = NULL WHERE id = ? AND email_verification_token = ?"
        ).bind(user.id, rawToken).run();
      }
    }
    return c.json({ requested: true, message: genericMessage });
  });

  app.post('/verify-email', authLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ token: z.string().min(10) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const tokenHash = await sha256HexAsync(parsed.data.token.trim());
    let user: { id: string; role: string; token_id: string | null } | null = null;
    try {
      user = await db
        .prepare(
          `SELECT u.id, u.role, evt.id AS token_id
           FROM email_verification_tokens evt
           JOIN users u ON u.id = evt.user_id
           WHERE evt.token_hash = ? AND evt.used_at IS NULL AND evt.expires_at > datetime('now')`
        )
        .bind(tokenHash)
        .first<{ id: string; role: string; token_id: string }>();
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      const legacyUser = await db
        .prepare('SELECT id, role FROM users WHERE email_verification_token = ?')
        .bind(parsed.data.token.trim())
        .first<{ id: string; role: string }>();
      if (legacyUser) user = { ...legacyUser, token_id: null };
    }

    if (!user) {
      return c.json({ error: 'INVALID_TOKEN', message: 'Invalid or expired verification token' }, 400);
    }

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: user.id,
      actorRole: user.role,
      action: 'EMAIL_VERIFIED',
      entityType: 'user',
      entityId: user.id,
      ipAddress: getClientIp(c.req.raw.headers),
    });

    if (user.token_id) {
      const consumeMarker = `${new Date().toISOString()}#${generateId('consume')}`;
      const results = await db.batch([
        db.prepare(
          "UPDATE email_verification_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > datetime('now')"
        ).bind(consumeMarker, user.token_id),
        db.prepare(
          "UPDATE users SET email_verified = 1, email_verification_token = NULL, updated_at = datetime('now') WHERE id = ? AND email_verified = 0 AND EXISTS (SELECT 1 FROM email_verification_tokens WHERE id = ? AND used_at = ?)"
        ).bind(user.id, user.token_id, consumeMarker),
      ]);
      if ((results[0]?.meta.changes || 0) !== 1 || (results[1]?.meta.changes || 0) !== 1) {
        return c.json({ error: 'INVALID_TOKEN', message: 'Invalid or expired verification token' }, 400);
      }
    } else {
      const legacyResult = await db.prepare(
        "UPDATE users SET email_verified = 1, email_verification_token = NULL, updated_at = datetime('now') WHERE id = ? AND email_verified = 0 AND email_verification_token = ?"
      ).bind(user.id, parsed.data.token.trim()).run();
      if ((legacyResult.meta.changes || 0) !== 1) {
        return c.json({ error: 'INVALID_TOKEN', message: 'Invalid or expired verification token' }, 400);
      }
    }
    await db.batch([auditStmt.statement]);

    return c.json({ verified: true });
  });

  app.post('/forgot-password', authLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ email: z.string().email().max(254) }).safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', message: 'Enter a valid email address.' }, 400);
    }

    const db = c.env.DB;
    const cfg = c.get('runtimeConfig');
    const ip = getClientIp(c.req.raw.headers);
    const normalizedEmail = parsed.data.email.trim().toLowerCase();

    const genericMessage =
      'If an active account exists for that email, a password reset link or code has been prepared.';
    const deliveryConfigured = Boolean(c.env.RESEND_API_KEY?.trim() && c.env.EMAIL_FROM?.trim());

    if (isInternalPiOauthEmail(normalizedEmail)) {
      return c.json({ requested: true, emailDeliveryConfigured: deliveryConfigured, message: genericMessage });
    }

    const user = await db
      .prepare('SELECT id, role, status, full_name FROM users WHERE email = ?')
      .bind(normalizedEmail)
      .first<{ id: string; role: string; status: string; full_name: string }>();

    if (!user || user.status !== 'ACTIVE') {
      return c.json({ requested: true, emailDeliveryConfigured: deliveryConfigured, message: genericMessage });
    }

    const rawResetToken = generateOpaqueToken(24);
    const tokenHash = await sha256HexAsync(rawResetToken);
    const resetId = generateId('pwr');

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: user.id,
      actorRole: user.role,
      action: 'PASSWORD_RESET_REQUESTED',
      entityType: 'user',
      entityId: user.id,
      natureOfChange: 'Generated single-use 30-minute password reset token',
      ipAddress: ip,
    });

    try {
      await db.batch([
        db
          .prepare("UPDATE password_reset_tokens SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL")
          .bind(user.id),
        db
          .prepare(
            `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at)
             VALUES (?, ?, ?, datetime('now', '+30 minutes'))`
          )
          .bind(resetId, user.id, tokenHash),
        auditStmt.statement,
      ]);
    } catch (err) {
      if (isMissingSchemaError(err)) {
        return c.json(
          {
            error: 'DATABASE_MIGRATION_REQUIRED',
            message: 'Password reset requires database migration 0011_auth_2fa_recovery.sql on D1.',
          },
          503
        );
      }
      throw err;
    }

    let emailDeliveryConfigured = false;
    try {
      const resetEmail = buildPasswordResetEmail(c.env, rawResetToken, user.full_name || 'there');
      resetEmail.to = normalizedEmail;
      emailDeliveryConfigured = await sendTransactionalEmail(c.env, resetEmail);
    } catch (err) {
      await db.prepare("UPDATE password_reset_tokens SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL").bind(resetId).run();
      logStructured('error', 'password_reset_email_failed', {
        userId: user.id,
        message: err instanceof Error ? err.message.slice(0, 200) : 'unknown',
      });
    }
    if (!emailDeliveryConfigured) {
      await db.prepare("UPDATE password_reset_tokens SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL").bind(resetId).run();
    }
    return c.json({ requested: true, emailDeliveryConfigured, message: genericMessage });
  });

  app.post('/reset-password', authLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        token: z.string().min(16).max(256),
        newPassword: z.string().min(8).max(128),
        confirmPassword: z.string().min(8).max(128),
      })
      .safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    if (parsed.data.confirmPassword !== parsed.data.newPassword) {
      return c.json({ error: 'PASSWORD_MISMATCH', message: 'Passwords do not match.' }, 400);
    }

    const pwCheck = validatePasswordStrength(parsed.data.newPassword);
    if (!pwCheck.valid) {
      return c.json({ error: 'WEAK_PASSWORD', message: pwCheck.reason }, 400);
    }

    const db = c.env.DB;
    const tokenHash = await sha256HexAsync(parsed.data.token.trim());
    let resetRow: {
      id: string;
      user_id: string;
      expires_at: string;
      used_at: string | null;
      role: string;
      status: string;
    } | null = null;
    try {
      resetRow = await db
        .prepare(
          `SELECT pr.id, pr.user_id, pr.expires_at, pr.used_at, u.role, u.status
           FROM password_reset_tokens pr
           JOIN users u ON u.id = pr.user_id
           WHERE pr.token_hash = ?`
        )
        .bind(tokenHash)
        .first<{
          id: string;
          user_id: string;
          expires_at: string;
          used_at: string | null;
          role: string;
          status: string;
        }>();
    } catch (err) {
      if (isMissingSchemaError(err)) {
        return c.json(
          {
            error: 'DATABASE_MIGRATION_REQUIRED',
            message: 'Password reset requires database migration 0011_auth_2fa_recovery.sql on D1.',
          },
          503
        );
      }
      throw err;
    }

    if (!resetRow || resetRow.used_at || parseSqliteUtcMs(resetRow.expires_at) <= Date.now()) {
      return c.json(
        {
          error: 'INVALID_OR_EXPIRED_RESET_TOKEN',
          message: 'This password reset token is invalid, expired, or has already been used.',
        },
        400
      );
    }

    if (resetRow.status !== 'ACTIVE') {
      return c.json({ error: 'ACCOUNT_DISABLED', message: 'Account is suspended or locked.' }, 403);
    }

    const newHash = await hashPasswordAsync(parsed.data.newPassword);
    const ip = getClientIp(c.req.raw.headers);

    const consumeMarker = `${new Date().toISOString()}#${generateId('consume')}`;
    const resetResults = await db.batch([
      db.prepare(
        "UPDATE password_reset_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > datetime('now')"
      ).bind(consumeMarker, resetRow.id),
      db.prepare(
        "UPDATE users SET password_hash = ?, failed_login_attempts = 0, locked_until = NULL, updated_at = datetime('now') WHERE id = ? AND EXISTS (SELECT 1 FROM password_reset_tokens WHERE id = ? AND used_at = ?)"
      ).bind(newHash, resetRow.user_id, resetRow.id, consumeMarker),
      db.prepare(
        "DELETE FROM sessions WHERE user_id = ? AND EXISTS (SELECT 1 FROM password_reset_tokens WHERE id = ? AND used_at = ?)"
      ).bind(resetRow.user_id, resetRow.id, consumeMarker),
    ]);
    if ((resetResults[0]?.meta.changes || 0) !== 1 || (resetResults[1]?.meta.changes || 0) !== 1) {
      return c.json(
        { error: 'INVALID_OR_EXPIRED_RESET_TOKEN', message: 'This password reset token is invalid, expired, or has already been used.' },
        400
      );
    }

    const auditStmt = await buildAuditInsertStatement(
      db,
      {
        actorUserId: resetRow.user_id,
        actorRole: resetRow.role,
        action: 'PASSWORD_RESET_COMPLETED',
        entityType: 'user',
        entityId: resetRow.user_id,
        natureOfChange: 'Reset account password and revoked all existing sessions',
        ipAddress: ip,
      },
      undefined,
      {
        clause: 'EXISTS (SELECT 1 FROM password_reset_tokens WHERE id = ? AND used_at = ?)',
        bindings: [resetRow.id, consumeMarker],
      }
    );
    await db.batch([auditStmt.statement]);

    clearSessionCookie(c);
    return c.json({
      reset: true,
      message: 'Your password has been updated and older sessions have been signed out. Please sign in now.',
    });
  });

  app.post('/login', authLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const cfg = c.get('runtimeConfig');
    if (cfg.isProduction && !cfg.securitySecretsReady) {
      return c.json(
        {
          error: 'SECURITY_CONFIGURATION_INCOMPLETE',
          message: 'Server security secrets are not fully configured in production.',
        },
        503
      );
    }

    const db = c.env.DB;
    const ip = getClientIp(c.req.raw.headers);
    const normalizedEmail = parsed.data.email.trim().toLowerCase();
    if (isInternalPiOauthEmail(normalizedEmail)) {
      return c.json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }, 401);
    }

    const user = await db
      .prepare(
        `SELECT u.*, m.id as merchant_id
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE u.email = ?`
      )
      .bind(normalizedEmail)
      .first<{
        id: string;
        email: string | null;
        password_hash: string | null;
        role: UserRole;
        full_name: string;
        email_verified: number;
        mfa_enabled: number;
        mfa_secret: string | null;
        mfa_last_used_step: number | null;
        mfa_recovery_codes_json: string | null;
        pi_uid: string | null;
        pi_username: string | null;
        pi_wallet_address: string | null;
        pi_linked_at: string | null;
        status: string;
        failed_login_attempts: number;
        locked_until: string | null;
        merchant_id: string | null;
      }>();

    if (!user || !user.password_hash) {
      return c.json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }, 401);
    }

    if (user.status !== 'ACTIVE') {
      return c.json({ error: 'ACCOUNT_DISABLED', message: 'Account is suspended or locked' }, 403);
    }

    if (user.locked_until && parseSqliteUtcMs(user.locked_until) > Date.now()) {
      return c.json(
        {
          error: 'ACCOUNT_TEMPORARILY_LOCKED',
          message: 'Too many failed attempts. Please wait 15 minutes before trying again.',
        },
        429
      );
    }

    const validPassword = await verifyPasswordAsync(parsed.data.password, user.password_hash);
    if (!validPassword) {
      const nextAttempts = user.failed_login_attempts + 1;
      const lockClause = nextAttempts >= 5 ? ", locked_until = datetime('now', '+15 minutes')" : '';
      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: user.id,
        actorRole: user.role,
        action: 'LOGIN_FAILED',
        entityType: 'user',
        entityId: user.id,
        metadata: { attempts: nextAttempts },
        ipAddress: ip,
      });

      await db.batch([
        db
          .prepare(`UPDATE users SET failed_login_attempts = ?${lockClause}, updated_at = datetime('now') WHERE id = ?`)
          .bind(nextAttempts, user.id),
        auditStmt.statement,
      ]);

      return c.json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }, 401);
    }

    if (cfg.isProduction && !user.email_verified) {
      return c.json({
        error: 'EMAIL_NOT_VERIFIED',
        message: 'Verify your email address before signing in. Request a new verification link if needed.',
      }, 403);
    }

    let nextMfaLastStep = user.mfa_last_used_step;
    let updatedRecoveryJson: string | null = null;
    let remainingRecoveryCodes = countRemainingRecoveryCodes(user.mfa_recovery_codes_json);
    let recoveryCodeUsed = false;

    if (user.mfa_enabled && user.mfa_secret) {
      const candidateRecovery =
        parsed.data.recoveryCode?.trim() ||
        (isLikelyRecoveryCode(parsed.data.mfaCode) ? parsed.data.mfaCode?.trim() : '');
      const candidateTotp = !candidateRecovery ? parsed.data.mfaCode?.trim() || '' : '';

      if (candidateRecovery) {
        const recoveryRes = await consumeMfaRecoveryCodeAsync(
          user.mfa_recovery_codes_json,
          candidateRecovery
        );
        if (!recoveryRes.valid || !recoveryRes.updatedJson) {
          return c.json(
            {
              error: 'INVALID_RECOVERY_CODE',
              message: 'Invalid or already used MFA recovery code.',
            },
            401
          );
        }
        updatedRecoveryJson = recoveryRes.updatedJson;
        remainingRecoveryCodes = recoveryRes.remaining;
        recoveryCodeUsed = true;

        // Atomically consume the recovery code so parallel logins cannot
        // both authenticate using the same single-use code.
        const recoveryConsume = await db
          .prepare(
            "UPDATE users SET mfa_recovery_codes_json = ?, failed_login_attempts = 0, locked_until = NULL, updated_at = datetime('now') WHERE id = ? AND mfa_recovery_codes_json = ?"
          )
          .bind(updatedRecoveryJson, user.id, user.mfa_recovery_codes_json)
          .run();
        if ((recoveryConsume.meta?.changes || 0) !== 1) {
          return c.json(
            {
              error: 'INVALID_RECOVERY_CODE',
              message: 'Invalid or already used MFA recovery code.',
            },
            401
          );
        }
      } else {
        const plainSecret = await decryptMfaSecretAsync(user.mfa_secret, c.env);
        const stepCheck =
          plainSecret && candidateTotp
            ? await verifyTotpCodeWithStepAsync(plainSecret, candidateTotp, user.mfa_last_used_step)
            : { valid: false, matchedStep: null };

        if (stepCheck.replayed) {
          return c.json(
            {
              error: 'MFA_CODE_REPLAYED',
              message: 'This 6-digit authenticator code has already been used. Wait for the next code and try again.',
            },
            401
          );
        }
        if (!stepCheck.valid || stepCheck.matchedStep === null) {
          return c.json(
            { error: 'MFA_REQUIRED', message: 'Valid 6-digit authenticator MFA code or recovery code required' },
            401
          );
        }
        nextMfaLastStep = stepCheck.matchedStep;

        // Atomically reserve this TOTP time-step before issuing a session.
        // Parallel requests that validated the same code cannot both win.
        const stepConsume = await db
          .prepare(
            "UPDATE users SET mfa_last_used_step = ?, failed_login_attempts = 0, locked_until = NULL, updated_at = datetime('now') WHERE id = ? AND (mfa_last_used_step IS NULL OR mfa_last_used_step < ?)"
          )
          .bind(nextMfaLastStep, user.id, nextMfaLastStep)
          .run();
        if ((stepConsume.meta?.changes || 0) !== 1) {
          return c.json(
            {
              error: 'MFA_CODE_REPLAYED',
              message: 'This 6-digit authenticator code has already been used. Wait for the next code and try again.',
            },
            401
          );
        }
      }
    }

    const sessionToken = generateOpaqueToken(32);
    const sessionId = generateId('ses');
    const csrfToken = await generateSessionCsrfTokenAsync(sessionId, cfg.sessionSecret);
    const tokenHash = await sha256HexAsync(sessionToken);

    const sessionInsertStmt = db
      .prepare(
        `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, last_activity_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now', '+7 days'))`
      )
      .bind(sessionId, user.id, tokenHash, csrfToken, ip, c.req.header('user-agent') || null);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: user.id,
      actorRole: user.role,
      action: 'LOGIN_SUCCEEDED',
      entityType: 'user',
      entityId: user.id,
      natureOfChange: recoveryCodeUsed
        ? `Password + 2FA recovery code authentication succeeded (${user.role})`
        : `Password authentication succeeded (${user.role})`,
      ipAddress: ip,
    });

    const batchStatements: D1PreparedStatement[] = [
      db
        .prepare("UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_at = datetime('now') WHERE id = ?")
        .bind(user.id),
    ];
    if (updatedRecoveryJson !== null) {
      const recoveryAudit = await buildAuditInsertStatement(db, {
        actorUserId: user.id,
        actorRole: user.role,
        action: 'MFA_RECOVERY_CODE_USED',
        entityType: 'user',
        entityId: user.id,
        metadata: { remainingRecoveryCodes },
        ipAddress: ip,
      }, auditStmt.entryHash);
      batchStatements.push(recoveryAudit.statement);
    }
    batchStatements.push(sessionInsertStmt, auditStmt.statement);

    try {
      await db.batch(batchStatements);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      logStructured('warn', 'd1_pre_0011_fallback', {
        route: 'login',
        userId: user.id,
        message: err instanceof Error ? err.message : String(err),
      });
      await db.batch([
        db
          .prepare("UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_at = datetime('now') WHERE id = ?")
          .bind(user.id),
        sessionInsertStmt,
        auditStmt.statement,
      ]);
    }
    setSessionCookie(c, sessionToken, cfg.isProduction);

    const webviewSessionToken = isEmbeddedWebViewRequest(c.req.raw) ? sessionToken : undefined;
    return c.json({
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
        role: user.role,
        emailVerified: Boolean(user.email_verified),
        mfaEnabled: Boolean(user.mfa_enabled),
        mfaSetupRequired: user.role === UserRole.MERCHANT && !user.mfa_enabled,
        recoveryCodesRemaining: remainingRecoveryCodes,
        hasPassword: true,
        piUid: user.pi_uid,
        piUsername: user.pi_username,
        piWalletAddress: user.pi_wallet_address,
        piLinkedAt: user.pi_linked_at ?? null,
        merchantId: user.merchant_id || undefined,
      },
      csrfToken,
      ...(webviewSessionToken ? { webviewSessionToken } : {}),
      idlePolicy: await getIdleSessionPolicy(db),
    });
  });

  app.post('/pi-oauth/start', authLimiter, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsedBody = z
      .object({
        mode: z.enum(['signin', 'link']).default('signin'),
        reauthPassword: z.string().min(1).max(128).optional(),
        mfaCode: z.string().max(32).optional(),
      })
      .safeParse(body || {});
    if (!parsedBody.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsedBody.error.flatten() }, 400);
    }

    const mode = parsedBody.data.mode;
    const cfg = c.get('runtimeConfig');
    if (cfg.isProduction && !cfg.securitySecretsReady) {
      return c.json(
        {
          error: 'SECURITY_CONFIGURATION_INCOMPLETE',
          message: 'Server security secrets are not fully configured in production.',
        },
        503
      );
    }
    const db = c.env.DB;
    let linkUserId = '';

    if (mode === 'link') {
      const auth = c.get('auth');
      if (!auth) {
        return c.json({ error: 'UNAUTHORIZED', message: 'Sign in before linking a Pi account.' }, 401);
      }

      const userRow = await db
        .prepare('SELECT id, password_hash, mfa_enabled, mfa_secret FROM users WHERE id = ?')
        .bind(auth.userId)
        .first<{
          id: string;
          password_hash: string | null;
          mfa_enabled: number;
          mfa_secret: string | null;
        }>();

      if (!userRow) {
        return c.json({ error: 'UNAUTHORIZED', message: 'User account not found.' }, 401);
      }

      let recentlyVerified = false;
      if (auth.sessionId) {
        const sess = await db
          .prepare('SELECT created_at, webauthn_verified_at FROM sessions WHERE id = ?')
          .bind(auth.sessionId)
          .first<{ created_at: string; webauthn_verified_at: string | null }>();
        const createdMs = parseSqliteUtcMs(sess?.created_at);
        const stepUpMs = parseSqliteUtcMs(sess?.webauthn_verified_at);
        recentlyVerified =
          (Number.isFinite(createdMs) && Date.now() - createdMs <= 15 * 60 * 1000) ||
          (Number.isFinite(stepUpMs) && Date.now() - stepUpMs <= 15 * 60 * 1000);
      }

      if (!recentlyVerified) {
        let reauthOk = false;
        if (parsedBody.data.reauthPassword && userRow.password_hash) {
          reauthOk = await verifyPasswordAsync(parsedBody.data.reauthPassword, userRow.password_hash);
        } else if (parsedBody.data.mfaCode && userRow.mfa_enabled && userRow.mfa_secret) {
          const plain = await decryptMfaSecretAsync(userRow.mfa_secret, c.env);
          if (plain) {
            reauthOk = (await verifyTotpCodeWithStepAsync(plain, parsedBody.data.mfaCode)).valid;
          }
        }
        if (!reauthOk) {
          return c.json(
            {
              error: 'STEP_UP_VERIFICATION_REQUIRED',
              message:
                'Confirm your password, authenticator code, or biometric passkey before linking a Pi account.',
            },
            403
          );
        }
      }
      linkUserId = auth.userId;
    }

    const piClient = getPiClient(c);
    const clientId =
      cfg.piOauthClientId ||
      (!cfg.isProduction && piClient.isSandboxHarnessActive() ? 'sandbox_trade_connect_pi' : '');

    if (!clientId) {
      return c.json(
        {
          error: 'PI_OAUTH_NOT_CONFIGURED',
          message: 'Pi OAuth Client ID is not configured on the server.',
        },
        503
      );
    }

    const state = generateOpaqueToken(24);
    const issuedAt = Math.floor(Date.now() / 1000);
    const cookiePayload =
      mode === 'link'
        ? `${state}.${issuedAt}.link.${linkUserId}`
        : `${state}.${issuedAt}`;
    const sig = await hmacSha256HexAsync(cfg.cookieSecret, cookiePayload);

    const oauthHttps = isHttpsRequest(c.req.raw);
    setCookie(c, 'ptc_pi_oauth_state', `${cookiePayload}.${sig}`, {
      httpOnly: true,
      sameSite: oauthHttps ? 'None' : 'Lax',
      secure: oauthHttps,
      ...(oauthHttps ? { partitioned: true } : {}),
      path: '/',
      maxAge: 600,
    });

    const redirectUri = `${cfg.appUrl}/signin/callback`;
    const authorizeUrl =
      `${OFFICIAL_PI_OAUTH_AUTHORIZE_URL}` +
      `?response_type=token` +
      `&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&scope=${encodeURIComponent(OFFICIAL_PI_OAUTH_SCOPES)}` +
      `&state=${encodeURIComponent(state)}`;

    return c.json({
      authorizeUrl,
      state,
      redirectUri,
      mode,
    });
  });

  app.post('/pi-oauth/callback', authLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .union([
        z.object({
          accessToken: z.string().min(10).max(4096),
          state: z.string().min(16).max(256),
          mfaCode: z.string().min(6).max(32).optional(),
          recoveryCode: z.string().min(6).max(32).optional(),
        }),
        z.object({
          mfaChallengeToken: z.string().min(16).max(2048),
          mfaCode: z.string().min(6).max(32).optional(),
          recoveryCode: z.string().min(6).max(32).optional(),
        }),
        z.object({
          error: z.string().min(1).max(200),
          errorDescription: z.string().max(500).optional(),
          state: z.string().max(256).optional(),
        }),
      ])
      .safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const cfg = c.get('runtimeConfig');
    if (cfg.isProduction && !cfg.securitySecretsReady) {
      return c.json(
        {
          error: 'SECURITY_CONFIGURATION_INCOMPLETE',
          message: 'Server security secrets are not fully configured in production.',
        },
        503
      );
    }
    const db = c.env.DB;
    const ip = getClientIp(c.req.raw.headers);
    const piClient = getPiClient(c);

    let piUid = '';
    let piUsername = '';
    let piWalletAddress: string | null = null;
    let challengeTokenToConsume: string | null = null;

    if ('mfaChallengeToken' in parsed.data) {
      const ticket = await verifyPiOauthMfaPendingTokenAsync(parsed.data.mfaChallengeToken, cfg.sessionSecret);
      if (!ticket.valid || !ticket.userId || !ticket.piUid || !ticket.piUsername) {
        return c.json(
          {
            error: 'INVALID_OAUTH_STATE',
            message: 'Pi verification challenge expired or invalid. Please sign in with Pi again.',
          },
          401
        );
      }
      piUid = ticket.piUid;
      piUsername = ticket.piUsername;
      piWalletAddress = ticket.piWalletAddress ?? null;
      challengeTokenToConsume = parsed.data.mfaChallengeToken;
    } else {
      const rawStateCookie = getCookie(c, 'ptc_pi_oauth_state');
      const oauthHttps = isHttpsRequest(c.req.raw);
      deleteCookie(c, 'ptc_pi_oauth_state', {
        path: '/',
        httpOnly: true,
        sameSite: oauthHttps ? 'None' : 'Lax',
        secure: oauthHttps,
        ...(oauthHttps ? { partitioned: true } : {}),
      });

      const parts = rawStateCookie ? rawStateCookie.split('.') : [];
      const cookieState = parts[0] || '';
      const issuedAt = Number(parts[1]);
      let oauthMode: 'signin' | 'link' = 'signin';
      let linkUserId = '';
      let sig = '';
      let signedBase = '';

      if (parts.length === 3) {
        sig = parts[2] || '';
        signedBase = `${cookieState}.${parts[1]}`;
      } else if (parts.length === 5 && parts[2] === 'link' && parts[3]) {
        oauthMode = 'link';
        linkUserId = parts[3];
        sig = parts[4] || '';
        signedBase = `${cookieState}.${parts[1]}.link.${linkUserId}`;
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const incomingState = parsed.data.state || '';

      const expectedSig =
        signedBase && Number.isFinite(issuedAt)
          ? await hmacSha256HexAsync(cfg.cookieSecret, signedBase)
          : '';

      const stateValid =
        Boolean(signedBase) &&
        Boolean(cookieState) &&
        Boolean(incomingState) &&
        Boolean(sig) &&
        Number.isFinite(issuedAt) &&
        issuedAt <= nowSec + 30 &&
        nowSec - issuedAt <= 600 &&
        (await timingSafeStringEqualAsync(sig, expectedSig)) &&
        (await timingSafeStringEqualAsync(cookieState, incomingState));

      if (!stateValid) {
        return c.json(
          {
            error: 'INVALID_OAUTH_STATE',
            message: 'Invalid or expired Pi sign-in state. Please try signing in again.',
          },
          403
        );
      }

      const stateConsumeHash = await sha256HexAsync(cookieState);
      const consumeRes = await db
        .prepare(
          `INSERT OR IGNORE INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
           VALUES (?, 'pi_oauth_state', 200, '{}')`
        )
        .bind(`pi_oauth_state:${stateConsumeHash}`)
        .run();

      if ((consumeRes.meta?.changes || 0) === 0) {
        return c.json(
          {
            error: 'INVALID_OAUTH_STATE',
            message: 'Pi sign-in state has already been used. Please initiate sign-in again.',
          },
          403
        );
      }

      if ('error' in parsed.data) {
        const safeError = parsed.data.error.replace(/[\r\n]/g, ' ').slice(0, 120);
        const safeDesc = (parsed.data.errorDescription || '').replace(/[\r\n]/g, ' ').slice(0, 240);
        await writeAuditLog(db, {
          action: 'PI_OAUTH_PROVIDER_ERROR',
          entityType: 'oauth',
          entityId: stateConsumeHash.slice(0, 24),
          natureOfChange: `Pi OAuth authorization returned error (${safeError})`,
          metadata: { error: safeError, description: safeDesc || undefined, mode: oauthMode },
          ipAddress: ip,
        });
        return c.json(
          {
            error: 'PI_OAUTH_PROVIDER_ERROR',
            stateValidated: true,
            mode: oauthMode,
            message: `Pi Network authorization was cancelled or denied (${safeDesc || safeError}).`,
          },
          400
        );
      }

      let piUser: { uid: string; username: string; wallet_address?: string };
      try {
        piUser = await piClient.verifyUserAccessToken(parsed.data.accessToken);
      } catch (err) {
        return c.json(
          {
            error: 'INVALID_PI_TOKEN',
            message: err instanceof Error ? err.message : 'Unable to verify Pi access token',
          },
          401
        );
      }

      piUid = (piUser.uid || '').trim();
      piUsername = (piUser.username || '').trim();
      piWalletAddress = piUser.wallet_address?.trim() || null;
      if (!piUid || !piUsername) {
        return c.json(
          {
            error: 'INVALID_PI_PROFILE',
            message: 'Pi Network did not return a valid Pioneer profile.',
          },
          401
        );
      }

      if (oauthMode === 'link') {
        const auth = c.get('auth');
        if (!auth || auth.userId !== linkUserId) {
          return c.json(
            {
              error: 'SESSION_MISMATCH',
              message: 'Please remain signed into your account while linking your Pi identity.',
            },
            403
          );
        }

        const conflict = await db
          .prepare('SELECT id FROM users WHERE pi_uid = ? AND id != ?')
          .bind(piUid, auth.userId)
          .first<{ id: string }>();

        if (conflict) {
          return c.json(
            {
              error: 'PI_IDENTITY_ALREADY_LINKED',
              message: 'This Pi Network identity is already linked to another account.',
            },
            409
          );
        }

        const auditStmt = await buildAuditInsertStatement(db, {
          actorUserId: auth.userId,
          actorRole: auth.role,
          action: 'PI_ACCOUNT_LINKED',
          entityType: 'user',
          entityId: auth.userId,
          natureOfChange: `Linked Pi Network identity @${piUsername} via OAuth (${piClient.getMode()})`,
          metadata: { piUid, piUsername, mode: piClient.getMode() },
          ipAddress: ip,
        });

        try {
          await db.batch([
            db
              .prepare(
                `UPDATE users
                 SET pi_uid = ?, pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
                     pi_linked_at = COALESCE(pi_linked_at, datetime('now')), updated_at = datetime('now')
                 WHERE id = ?`
              )
              .bind(piUid, piUsername, piWalletAddress, auth.userId),
            auditStmt.statement,
          ]);
        } catch (err) {
          if (!isMissingSchemaError(err)) throw err;
          await db.batch([
            db
              .prepare(
                `UPDATE users
                 SET pi_uid = ?, pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
                     updated_at = datetime('now')
                 WHERE id = ?`
              )
              .bind(piUid, piUsername, piWalletAddress, auth.userId),
            auditStmt.statement,
          ]);
        }

        const updatedRow = await fetchAuthProfileByIdWithFallback(db, auth.userId);

        return c.json({
          linked: true,
          mode: 'link',
          csrfToken: auth.csrfToken,
          idlePolicy: await getIdleSessionPolicy(db),
          user: updatedRow
            ? {
                id: updatedRow.id,
                email: normalizePublicEmail(updatedRow.email as string | null),
                fullName: updatedRow.full_name,
                role: updatedRow.role,
                emailVerified: Boolean(updatedRow.email_verified),
                mfaEnabled: Boolean(updatedRow.mfa_enabled),
                mfaSetupRequired: updatedRow.role === UserRole.MERCHANT && !updatedRow.mfa_enabled,
                recoveryCodesRemaining: countRemainingRecoveryCodes(
                  updatedRow.mfa_recovery_codes_json as string | null | undefined
                ),
                hasPassword: Boolean(updatedRow.has_password),
                piUid: updatedRow.pi_uid,
                piUsername: updatedRow.pi_username,
                piWalletAddress: updatedRow.pi_wallet_address ?? null,
                piLinkedAt: updatedRow.pi_linked_at ?? null,
                merchantId: updatedRow.merchant_id || undefined,
                businessName: updatedRow.business_name || undefined,
                merchantVerificationStatus: updatedRow.verification_status || undefined,
                planTier: updatedRow.plan_tier || undefined,
              }
            : null,
        });
      }
    }

    const { row: existing, pre0011 } = await fetchPiAuthUserByUidWithFallback(db, piUid);

    if (existing && existing.status !== 'ACTIVE') {
      return c.json({ error: 'ACCOUNT_DISABLED', message: 'Account is suspended or locked' }, 403);
    }

    if (existing && existing.locked_until && parseSqliteUtcMs(existing.locked_until) > Date.now()) {
      return c.json(
        {
          error: 'ACCOUNT_TEMPORARILY_LOCKED',
          message: 'Too many failed attempts. Please wait 15 minutes before trying again.',
        },
        429
      );
    }

    if (
      existing &&
      (existing.role === UserRole.SUPER_ADMIN ||
        existing.role === UserRole.MERCHANT ||
        (existing.role === UserRole.ADMIN && normalizePublicEmail(existing.email) !== null))
    ) {
      return c.json(
        {
          error: 'PRIVILEGED_AUTH_REQUIRED',
          message:
            'Merchant, Admin, and Super Admin accounts must sign in using their email, password, and 2FA credentials.',
        },
        403
      );
    }

    let nextMfaStep = existing?.mfa_last_used_step ?? null;
    let updatedRecoveryJson: string | null = null;
    let remainingRecoveryCodes = existing
      ? countRemainingRecoveryCodes(existing.mfa_recovery_codes_json)
      : 0;

    if (existing && existing.mfa_enabled && existing.mfa_secret) {
      const candidateRecovery =
        parsed.data.recoveryCode?.trim() ||
        (isLikelyRecoveryCode(parsed.data.mfaCode) ? parsed.data.mfaCode?.trim() : '');
      const candidateTotp = !candidateRecovery ? parsed.data.mfaCode?.trim() || '' : '';

      if (candidateRecovery) {
        const res = await consumeMfaRecoveryCodeAsync(existing.mfa_recovery_codes_json, candidateRecovery);
        if (!res.valid || !res.updatedJson) {
          return c.json(
            { error: 'INVALID_RECOVERY_CODE', message: 'Invalid or already used MFA recovery code.' },
            401
          );
        }
        updatedRecoveryJson = res.updatedJson;
        remainingRecoveryCodes = res.remaining;
      } else {
        const plainSecret = await decryptMfaSecretAsync(existing.mfa_secret, c.env);
        const stepCheck =
          plainSecret && candidateTotp
            ? await verifyTotpCodeWithStepAsync(plainSecret, candidateTotp, existing.mfa_last_used_step)
            : { valid: false, matchedStep: null };
        if (stepCheck.replayed) {
          return c.json(
            {
              error: 'MFA_CODE_REPLAYED',
              message: 'This 6-digit authenticator code has already been used. Wait for the next code and try again.',
            },
            401
          );
        }
        if (!stepCheck.valid || stepCheck.matchedStep === null) {
          const mfaChallengeToken = await createPiOauthMfaPendingTokenAsync(
            { userId: existing.id, piUid, piUsername, piWalletAddress },
            cfg.sessionSecret
          );
          return c.json(
            {
              error: 'MFA_REQUIRED',
              message: 'Valid 6-digit authenticator MFA code or recovery code required',
              mfaChallengeToken,
            },
            401
          );
        }
        nextMfaStep = stepCheck.matchedStep;
      }
    }

    if (challengeTokenToConsume) {
      const chHash = await sha256HexAsync(challengeTokenToConsume);
      const chConsume = await db
        .prepare(
          `INSERT OR IGNORE INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
           VALUES (?, 'pi_oauth_mfa_ticket', 200, '{}')`
        )
        .bind(`pi_oauth_mfa:${chHash}`)
        .run();
      if ((chConsume.meta?.changes || 0) === 0) {
        return c.json(
          {
            error: 'INVALID_OAUTH_STATE',
            message: 'Pi verification challenge already used. Please sign in with Pi again.',
          },
          401
        );
      }
    }

    const isNewUser = !existing;
    const userId = existing ? existing.id : generateId('usr');
    const role: UserRole = existing ? existing.role : UserRole.BUYER;
    const fullName = existing ? existing.full_name : `@${piUsername}`;
    const email = existing ? normalizePublicEmail(existing.email) : null;
    const emailVerified = existing ? Boolean(existing.email_verified) : false;
    const mfaEnabled = existing ? Boolean(existing.mfa_enabled) : false;
    const hasPassword = existing ? Boolean(existing.has_password) : false;
    const finalWalletAddress = piWalletAddress ?? existing?.pi_wallet_address ?? null;

    const sessionToken = generateOpaqueToken(32);
    const sessionId = generateId('ses');
    const csrfToken = await generateSessionCsrfTokenAsync(sessionId, cfg.sessionSecret);
    const tokenHash = await sha256HexAsync(sessionToken);

    const sessionStmt = db
      .prepare(
        `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, last_activity_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now', '+7 days'))`
      )
      .bind(sessionId, userId, tokenHash, csrfToken, ip, c.req.header('user-agent') || null);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: userId,
      actorRole: role,
      action: 'PI_OAUTH_LOGIN_SUCCEEDED',
      entityType: 'user',
      entityId: userId,
      natureOfChange: isNewUser
        ? `Provisioned Pi OAuth buyer account (@${piUsername}) via ${piClient.getMode()}`
        : `Authenticated existing ${role} via Pi OAuth (@${piUsername})`,
      metadata: { piUid, piUsername, isNewUser, mode: piClient.getMode() },
      ipAddress: ip,
    });

    const buildSignInStatements = async (useLegacySchema: boolean): Promise<D1PreparedStatement[]> => {
      const stmts: D1PreparedStatement[] = [];
      if (existing) {
        if (useLegacySchema) {
          stmts.push(
            db
              .prepare(
                `UPDATE users
                 SET pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
                     updated_at = datetime('now')
                 WHERE id = ?`
              )
              .bind(piUsername, piWalletAddress, userId)
          );
        } else {
          stmts.push(
            db
              .prepare(
                `UPDATE users
                 SET pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
                     pi_linked_at = COALESCE(pi_linked_at, datetime('now')),
                     mfa_last_used_step = COALESCE(?, mfa_last_used_step),
                     mfa_recovery_codes_json = COALESCE(?, mfa_recovery_codes_json),
                     updated_at = datetime('now')
                 WHERE id = ?`
              )
              .bind(piUsername, piWalletAddress, nextMfaStep, updatedRecoveryJson, userId)
          );
          if (updatedRecoveryJson !== null) {
            const recAudit = await buildAuditInsertStatement(db, {
              actorUserId: userId,
              actorRole: role,
              action: 'MFA_RECOVERY_CODE_USED',
              entityType: 'user',
              entityId: userId,
              metadata: { remainingRecoveryCodes },
              ipAddress: ip,
            }, auditStmt.entryHash);
            stmts.push(recAudit.statement);
          }
        }
      } else {
        if (useLegacySchema) {
          stmts.push(
            db
              .prepare(
                `INSERT INTO users (id, email, password_hash, role, full_name, email_verified, pi_uid, pi_username, pi_wallet_address)
                 VALUES (?, ?, '', 'BUYER', ?, 0, ?, ?, ?)`
              )
              .bind(userId, formatInternalPiOauthEmail(piUid), fullName, piUid, piUsername, piWalletAddress)
          );
        } else {
          stmts.push(
            db
              .prepare(
                `INSERT INTO users (id, email, password_hash, role, full_name, email_verified, pi_uid, pi_username, pi_wallet_address, pi_linked_at)
                 VALUES (?, ?, '', 'BUYER', ?, 0, ?, ?, ?, datetime('now'))`
              )
              .bind(userId, formatInternalPiOauthEmail(piUid), fullName, piUid, piUsername, piWalletAddress)
          );
        }
        stmts.push(
          db
            .prepare(`INSERT INTO buyer_profiles (id, user_id, default_region) VALUES (?, ?, 'GLOBAL')`)
            .bind(generateId('buy'), userId)
        );
      }
      stmts.push(sessionStmt, auditStmt.statement);
      return stmts;
    };

    try {
      await db.batch(await buildSignInStatements(pre0011));
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      await db.batch(await buildSignInStatements(true));
    }
    setSessionCookie(c, sessionToken, cfg.isProduction);

    const webviewSessionToken = isEmbeddedWebViewRequest(c.req.raw) ? sessionToken : undefined;
    return c.json({
      user: {
        id: userId,
        email,
        fullName,
        role,
        emailVerified,
        mfaEnabled,
        mfaSetupRequired: false,
        recoveryCodesRemaining: remainingRecoveryCodes,
        hasPassword,
        piUid,
        piUsername,
        piWalletAddress: finalWalletAddress,
        piLinkedAt: existing?.pi_linked_at || new Date().toISOString(),
        merchantId: existing?.merchant_id || undefined,
        businessName: existing?.business_name || undefined,
        merchantVerificationStatus: existing?.verification_status || undefined,
        planTier: existing?.plan_tier || undefined,
      },
      csrfToken,
      ...(webviewSessionToken ? { webviewSessionToken } : {}),
      isNewUser,
      mode: 'signin',
      idlePolicy: await getIdleSessionPolicy(db),
    });
  });

  app.post('/pi-sdk-login', authLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .union([
        z.object({
          accessToken: z.string().min(10).max(4096),
          mfaCode: z.string().min(6).max(32).optional(),
          recoveryCode: z.string().min(6).max(32).optional(),
        }),
        z.object({
          mfaChallengeToken: z.string().min(16).max(2048),
          mfaCode: z.string().min(6).max(32).optional(),
          recoveryCode: z.string().min(6).max(32).optional(),
        }),
      ])
      .safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const cfg = c.get('runtimeConfig');
    if (cfg.isProduction && !cfg.securitySecretsReady) {
      return c.json(
        {
          error: 'SECURITY_CONFIGURATION_INCOMPLETE',
          message: 'Server security secrets are not fully configured in production.',
        },
        503
      );
    }
    const db = c.env.DB;
    const ip = getClientIp(c.req.raw.headers);
    const piClient = getPiClient(c);

    let piUid = '';
    let piUsername = '';
    let piWalletAddress: string | null = null;
    let challengeTokenToConsume: string | null = null;

    if ('mfaChallengeToken' in parsed.data) {
      const ticket = await verifyPiOauthMfaPendingTokenAsync(parsed.data.mfaChallengeToken, cfg.sessionSecret);
      if (!ticket.valid || !ticket.userId || !ticket.piUid || !ticket.piUsername) {
        return c.json(
          {
            error: 'INVALID_OAUTH_STATE',
            message: 'Pi verification challenge expired or invalid. Please tap Sign in with Pi Browser again.',
          },
          401
        );
      }
      piUid = ticket.piUid;
      piUsername = ticket.piUsername;
      piWalletAddress = ticket.piWalletAddress ?? null;
      challengeTokenToConsume = parsed.data.mfaChallengeToken;
    } else {
      let piUser: { uid: string; username: string; wallet_address?: string };
      try {
        piUser = await piClient.verifyUserAccessToken(parsed.data.accessToken);
      } catch (err) {
        return c.json(
          {
            error: 'INVALID_PI_TOKEN',
            message: err instanceof Error ? err.message : 'Unable to verify Pi access token',
          },
          401
        );
      }

      piUid = (piUser.uid || '').trim();
      piUsername = (piUser.username || '').trim();
      piWalletAddress = piUser.wallet_address?.trim() || null;
      if (!piUid || !piUsername) {
        return c.json(
          {
            error: 'INVALID_PI_PROFILE',
            message: 'Pi Network did not return a valid Pioneer profile.',
          },
          401
        );
      }
    }

    const { row: existing, pre0011 } = await fetchPiAuthUserByUidWithFallback(db, piUid);

    if (existing && existing.status !== 'ACTIVE') {
      return c.json({ error: 'ACCOUNT_DISABLED', message: 'Account is suspended or locked' }, 403);
    }

    if (existing && existing.locked_until && parseSqliteUtcMs(existing.locked_until) > Date.now()) {
      return c.json(
        {
          error: 'ACCOUNT_TEMPORARILY_LOCKED',
          message: 'Too many failed attempts. Please wait 15 minutes before trying again.',
        },
        429
      );
    }

    if (
      existing &&
      (existing.role === UserRole.SUPER_ADMIN ||
        existing.role === UserRole.MERCHANT ||
        (existing.role === UserRole.ADMIN && normalizePublicEmail(existing.email) !== null))
    ) {
      return c.json(
        {
          error: 'PRIVILEGED_AUTH_REQUIRED',
          message:
            'Merchant, Admin, and Super Admin accounts must sign in using their email, password, and 2FA credentials.',
        },
        403
      );
    }

    let nextMfaStep = existing?.mfa_last_used_step ?? null;
    let updatedRecoveryJson: string | null = null;
    let remainingRecoveryCodes = existing
      ? countRemainingRecoveryCodes(existing.mfa_recovery_codes_json)
      : 0;

    if (existing && existing.mfa_enabled && existing.mfa_secret) {
      const candidateRecovery =
        parsed.data.recoveryCode?.trim() ||
        (isLikelyRecoveryCode(parsed.data.mfaCode) ? parsed.data.mfaCode?.trim() : '');
      const candidateTotp = !candidateRecovery ? parsed.data.mfaCode?.trim() || '' : '';

      if (candidateRecovery) {
        const res = await consumeMfaRecoveryCodeAsync(existing.mfa_recovery_codes_json, candidateRecovery);
        if (!res.valid || !res.updatedJson) {
          return c.json(
            { error: 'INVALID_RECOVERY_CODE', message: 'Invalid or already used MFA recovery code.' },
            401
          );
        }
        updatedRecoveryJson = res.updatedJson;
        remainingRecoveryCodes = res.remaining;
      } else {
        const plainSecret = await decryptMfaSecretAsync(existing.mfa_secret, c.env);
        const stepCheck =
          plainSecret && candidateTotp
            ? await verifyTotpCodeWithStepAsync(plainSecret, candidateTotp, existing.mfa_last_used_step)
            : { valid: false, matchedStep: null };
        if (stepCheck.replayed) {
          return c.json(
            {
              error: 'MFA_CODE_REPLAYED',
              message: 'This 6-digit authenticator code has already been used. Wait for the next code and try again.',
            },
            401
          );
        }
        if (!stepCheck.valid || stepCheck.matchedStep === null) {
          const mfaChallengeToken = await createPiOauthMfaPendingTokenAsync(
            { userId: existing.id, piUid, piUsername, piWalletAddress },
            cfg.sessionSecret
          );
          return c.json(
            {
              error: 'MFA_REQUIRED',
              message: 'Valid 6-digit authenticator MFA code or recovery code required',
              mfaChallengeToken,
            },
            401
          );
        }
        nextMfaStep = stepCheck.matchedStep;
      }
    }

    if (challengeTokenToConsume) {
      const chHash = await sha256HexAsync(challengeTokenToConsume);
      const chConsume = await db
        .prepare(
          `INSERT OR IGNORE INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
           VALUES (?, 'pi_sdk_mfa_ticket', 200, '{}')`
        )
        .bind(`pi_sdk_mfa:${chHash}`)
        .run();
      if ((chConsume.meta?.changes || 0) === 0) {
        return c.json(
          {
            error: 'INVALID_OAUTH_STATE',
            message: 'Pi verification challenge already used. Please tap Sign in with Pi Browser again.',
          },
          401
        );
      }
    }

    const isNewUser = !existing;
    const userId = existing ? existing.id : generateId('usr');
    const role: UserRole = existing ? existing.role : UserRole.BUYER;
    const fullName = existing ? existing.full_name : `@${piUsername}`;
    const email = existing ? normalizePublicEmail(existing.email) : null;
    const emailVerified = existing ? Boolean(existing.email_verified) : false;
    const mfaEnabled = existing ? Boolean(existing.mfa_enabled) : false;
    const hasPassword = existing ? Boolean(existing.has_password) : false;
    const finalWalletAddress = piWalletAddress ?? existing?.pi_wallet_address ?? null;

    const sessionToken = generateOpaqueToken(32);
    const sessionId = generateId('ses');
    const csrfToken = await generateSessionCsrfTokenAsync(sessionId, cfg.sessionSecret);
    const tokenHash = await sha256HexAsync(sessionToken);

    const sessionStmt = db
      .prepare(
        `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, last_activity_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now', '+7 days'))`
      )
      .bind(sessionId, userId, tokenHash, csrfToken, ip, c.req.header('user-agent') || null);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: userId,
      actorRole: role,
      action: 'PI_SDK_LOGIN_SUCCEEDED',
      entityType: 'user',
      entityId: userId,
      natureOfChange: isNewUser
        ? `Provisioned Pi Browser SDK buyer account (@${piUsername}) via ${piClient.getMode()}`
        : `Authenticated existing ${role} via Pi Browser SDK (@${piUsername})`,
      metadata: { piUid, piUsername, isNewUser, mode: piClient.getMode() },
      ipAddress: ip,
    });

    const buildSdkStatements = async (useLegacySchema: boolean): Promise<D1PreparedStatement[]> => {
      const stmts: D1PreparedStatement[] = [];
      if (existing) {
        if (useLegacySchema) {
          stmts.push(
            db
              .prepare(
                `UPDATE users
                 SET pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
                     updated_at = datetime('now')
                 WHERE id = ?`
              )
              .bind(piUsername, piWalletAddress, userId)
          );
        } else {
          stmts.push(
            db
              .prepare(
                `UPDATE users
                 SET pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
                     pi_linked_at = COALESCE(pi_linked_at, datetime('now')),
                     mfa_last_used_step = COALESCE(?, mfa_last_used_step),
                     mfa_recovery_codes_json = COALESCE(?, mfa_recovery_codes_json),
                     updated_at = datetime('now')
                 WHERE id = ?`
              )
              .bind(piUsername, piWalletAddress, nextMfaStep, updatedRecoveryJson, userId)
          );
          if (updatedRecoveryJson !== null) {
            const recAudit = await buildAuditInsertStatement(db, {
              actorUserId: userId,
              actorRole: role,
              action: 'MFA_RECOVERY_CODE_USED',
              entityType: 'user',
              entityId: userId,
              metadata: { remainingRecoveryCodes },
              ipAddress: ip,
            }, auditStmt.entryHash);
            stmts.push(recAudit.statement);
          }
        }
      } else {
        if (useLegacySchema) {
          stmts.push(
            db
              .prepare(
                `INSERT INTO users (id, email, password_hash, role, full_name, email_verified, pi_uid, pi_username, pi_wallet_address)
                 VALUES (?, ?, '', 'BUYER', ?, 0, ?, ?, ?)`
              )
              .bind(userId, formatInternalPiOauthEmail(piUid), fullName, piUid, piUsername, piWalletAddress)
          );
        } else {
          stmts.push(
            db
              .prepare(
                `INSERT INTO users (id, email, password_hash, role, full_name, email_verified, pi_uid, pi_username, pi_wallet_address, pi_linked_at)
                 VALUES (?, ?, '', 'BUYER', ?, 0, ?, ?, ?, datetime('now'))`
              )
              .bind(userId, formatInternalPiOauthEmail(piUid), fullName, piUid, piUsername, piWalletAddress)
          );
        }
        stmts.push(
          db
            .prepare(`INSERT INTO buyer_profiles (id, user_id, default_region) VALUES (?, ?, 'GLOBAL')`)
            .bind(generateId('buy'), userId)
        );
      }
      stmts.push(sessionStmt, auditStmt.statement);
      return stmts;
    };

    try {
      await db.batch(await buildSdkStatements(pre0011));
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      await db.batch(await buildSdkStatements(true));
    }
    setSessionCookie(c, sessionToken, cfg.isProduction);

    const webviewSessionToken = isEmbeddedWebViewRequest(c.req.raw) ? sessionToken : undefined;
    return c.json({
      user: {
        id: userId,
        email,
        fullName,
        role,
        emailVerified,
        mfaEnabled,
        mfaSetupRequired: false,
        recoveryCodesRemaining: remainingRecoveryCodes,
        hasPassword,
        piUid,
        piUsername,
        piWalletAddress: finalWalletAddress,
        piLinkedAt: existing?.pi_linked_at || new Date().toISOString(),
        merchantId: existing?.merchant_id || undefined,
        businessName: existing?.business_name || undefined,
        merchantVerificationStatus: existing?.verification_status || undefined,
        planTier: existing?.plan_tier || undefined,
      },
      csrfToken,
      ...(webviewSessionToken ? { webviewSessionToken } : {}),
      isNewUser,
      mode: 'signin',
      authMethod: 'pi_sdk',
      idlePolicy: await getIdleSessionPolicy(db),
    });
  });

  app.post('/logout', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsedReason = z.object({ reason: z.enum(['MANUAL', 'IDLE_TIMEOUT']).optional() }).safeParse(body);
    const reason = parsedReason.success && parsedReason.data.reason === 'IDLE_TIMEOUT' ? 'IDLE_TIMEOUT' : 'MANUAL';

    const db = c.env.DB;
    const auth = c.get('auth')!;
    if (auth.sessionId) {
      await db.prepare('DELETE FROM sessions WHERE id = ?').bind(auth.sessionId).run();
    }

    await writeAuditLog(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: reason === 'IDLE_TIMEOUT' ? 'SESSION_IDLE_LOGOUT' : 'SESSION_LOGOUT',
      entityType: 'session',
      entityId: auth.sessionId || auth.userId,
      natureOfChange:
        reason === 'IDLE_TIMEOUT'
          ? 'Automatic logout executed after user idle-session countdown expired'
          : 'User manually signed out of session',
      ipAddress: getClientIp(c.req.raw.headers),
    });

    clearSessionCookie(c);
    return c.json({ loggedOut: true, reason });
  });

  app.post('/session/keepalive', requireAuth, async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    if (auth.sessionId) {
      await db
        .prepare("UPDATE sessions SET last_activity_at = datetime('now') WHERE id = ?")
        .bind(auth.sessionId)
        .run();
    }
    return c.json({
      active: true,
      idlePolicy: await getIdleSessionPolicy(db),
    });
  });

  app.get('/me', async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth');
    const sessionAuthError = c.get('sessionAuthError');
    if (!auth && sessionAuthError === 'AUTH_SERVICE_UNAVAILABLE') {
      return c.json(
        {
          authenticated: false,
          user: null,
          error: 'AUTH_SERVICE_UNAVAILABLE',
          message: 'Unable to verify your active session due to a temporary database error. Please retry shortly.',
        },
        503
      );
    }
    const idlePolicy = await getIdleSessionPolicy(db);
    if (!auth) {
      return c.json({
        authenticated: false,
        user: null,
        sessionExpiredReason: sessionAuthError === 'SESSION_IDLE_EXPIRED' ? 'SESSION_IDLE_EXPIRED' : undefined,
        idlePolicy,
      });
    }

    const row = await fetchAuthProfileByIdWithFallback(db, auth.userId);

    if (!row) {
      return c.json({ authenticated: false, user: null, idlePolicy });
    }

    return c.json({
      authenticated: true,
      csrfToken: auth.csrfToken,
      idlePolicy,
      user: {
        id: row.id,
        email: normalizePublicEmail(row.email as string | null),
        fullName: row.full_name,
        role: row.role,
        emailVerified: Boolean(row.email_verified),
        mfaEnabled: Boolean(row.mfa_enabled),
        mfaSetupRequired: row.role === UserRole.MERCHANT && !row.mfa_enabled,
        recoveryCodesRemaining: countRemainingRecoveryCodes(
          row.mfa_recovery_codes_json as string | null | undefined
        ),
        hasPassword: Boolean(row.has_password),
        piUid: row.pi_uid,
        piUsername: row.pi_username,
        piWalletAddress: row.pi_wallet_address ?? null,
        piLinkedAt: row.pi_linked_at ?? null,
        merchantId: row.merchant_id,
        businessName: row.business_name,
        merchantVerificationStatus: row.verification_status,
        planTier: row.plan_tier,
      },
    });
  });

  app.get('/sessions', requireAuth, async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const res = await db
      .prepare(
        `SELECT id, ip_address, user_agent, expires_at, created_at
         FROM sessions
         WHERE user_id = ? AND datetime(expires_at) > datetime('now')
         ORDER BY created_at DESC`
      )
      .bind(auth.userId)
      .all<{
        id: string;
        ip_address: string | null;
        user_agent: string | null;
        expires_at: string;
        created_at: string;
      }>();

    return c.json({
      sessions: (res.results || []).map((s) => ({
        id: s.id,
        ipAddress: s.ip_address || 'Unknown',
        userAgent: s.user_agent || 'Web / API Client',
        expiresAt: s.expires_at,
        createdAt: s.created_at,
        isCurrent: s.id === auth.sessionId,
      })),
    });
  });

  app.get('/notifications', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const res = await c.env.DB
      .prepare(
        `SELECT id, category, title, body, is_read, created_at
         FROM notifications
         WHERE user_id = ?
         ORDER BY created_at DESC
         LIMIT 30`
      )
      .bind(auth.userId)
      .all<{
        id: string;
        category: string;
        title: string;
        body: string;
        is_read: number;
        created_at: string;
      }>();
    const notifications = res.results || [];
    const unreadCount = notifications.filter((n) => !n.is_read).length;
    return c.json({ notifications, unreadCount });
  });

  app.post('/notifications/:id/read', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const info = await c.env.DB
      .prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?')
      .bind(c.req.param('id'), auth.userId)
      .run();
    return c.json({ updated: (info.meta.changes || 0) > 0 });
  });

  app.post('/notifications/read-all', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const info = await c.env.DB
      .prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0')
      .bind(auth.userId)
      .run();
    return c.json({ updatedCount: info.meta.changes || 0 });
  });

  app.delete('/sessions/:sessionId', requireAuth, async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const targetId = c.req.param('sessionId');
    const info = await db
      .prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?')
      .bind(targetId, auth.userId)
      .run();

    if ((info.meta.changes || 0) === 0) {
      return c.json({ error: 'SESSION_NOT_FOUND' }, 404);
    }

    await writeAuditLog(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'SESSION_REVOKED',
      entityType: 'session',
      entityId: targetId,
      ipAddress: getClientIp(c.req.raw.headers),
    });

    if (targetId === auth.sessionId) {
      clearSessionCookie(c);
    }
    return c.json({ revoked: true, revokedCurrent: targetId === auth.sessionId });
  });

  app.post('/logout-all', requireAuth, async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const info = await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(auth.userId).run();
    await writeAuditLog(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'ALL_SESSIONS_REVOKED',
      entityType: 'user',
      entityId: auth.userId,
      metadata: { revokedCount: info.meta.changes || 0 },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    clearSessionCookie(c);
    return c.json({ loggedOutAll: true, revokedCount: info.meta.changes || 0 });
  });

  app.post('/change-password', authLimiter, requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        currentPassword: z.string().min(1).optional(),
        newPassword: z.string().min(8).max(128),
        confirmPassword: z.string().max(128).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    if (parsed.data.confirmPassword !== undefined && parsed.data.confirmPassword !== parsed.data.newPassword) {
      return c.json({ error: 'PASSWORD_MISMATCH', message: 'Passwords do not match.' }, 400);
    }

    const pwCheck = validatePasswordStrength(parsed.data.newPassword);
    if (!pwCheck.valid) return c.json({ error: 'WEAK_PASSWORD', message: pwCheck.reason }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const user = await db
      .prepare('SELECT id, password_hash, role FROM users WHERE id = ?')
      .bind(auth.userId)
      .first<{ id: string; password_hash: string | null; role: string }>();

    if (!user) {
      return c.json({ error: 'UNAUTHORIZED', message: 'User account not found.' }, 401);
    }

    if (user.password_hash) {
      if (!parsed.data.currentPassword) {
        return c.json(
          { error: 'CURRENT_PASSWORD_REQUIRED', message: 'Current password is required to update password.' },
          400
        );
      }
      if (parsed.data.currentPassword === parsed.data.newPassword) {
        return c.json(
          { error: 'PASSWORD_REUSE_BLOCKED', message: 'New password must differ from your current password.' },
          400
        );
      }
      if (!(await verifyPasswordAsync(parsed.data.currentPassword, user.password_hash))) {
        return c.json({ error: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect.' }, 401);
      }
    }

    const newHash = await hashPasswordAsync(parsed.data.newPassword);
    await db
      .prepare("UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(newHash, user.id)
      .run();

    const revokeRes = auth.sessionId
      ? await db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').bind(user.id, auth.sessionId).run()
      : await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();
    const revokedOtherSessions = revokeRes.meta.changes || 0;

    await writeAuditLog(db, {
      actorUserId: user.id,
      actorRole: user.role,
      action: user.password_hash ? 'PASSWORD_CHANGED' : 'PASSWORD_SET',
      entityType: 'user',
      entityId: user.id,
      metadata: { revokedOtherSessions },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    return c.json({ changed: true, passwordSet: !user.password_hash, revokedOtherSessions });
  });

  app.post('/mfa/setup', authLimiter, requireAuth, async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const secret = generateTotpSecret();
    const encryptedPending = await encryptMfaSecretAsync(secret, c.env);
    const accountLabel = auth.email || (auth.piUsername ? `@${auth.piUsername}` : auth.userId);
    const otpauthUrl = `otpauth://totp/PI%20TRADE%20CONNECT:${encodeURIComponent(accountLabel)}?secret=${secret}&issuer=PI%20TRADE%20CONNECT`;
    const qrCodeDataUrl = await generateQrSvgDataUrl(otpauthUrl);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'MFA_SETUP_INITIATED',
      entityType: 'user',
      entityId: auth.userId,
      natureOfChange: 'Generated staged encrypted TOTP 2FA authenticator secret & QR provisioning URI',
      ipAddress: getClientIp(c.req.raw.headers),
    });

    try {
      await db.batch([
        db
          .prepare("UPDATE users SET mfa_pending_secret = ?, updated_at = datetime('now') WHERE id = ?")
          .bind(encryptedPending, auth.userId),
        auditStmt.statement,
      ]);
    } catch (err) {
      if (isMissingSchemaError(err)) {
        return c.json(
          {
            error: 'DATABASE_MIGRATION_REQUIRED',
            message: 'Staged 2FA setup requires database migration 0011_auth_2fa_recovery.sql on D1.',
          },
          503
        );
      }
      throw err;
    }

    return c.json({ secret, otpauthUrl, qrCodeDataUrl, pendingConfirmation: true });
  });

  app.post('/mfa/enable', authLimiter, requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ code: z.string().length(6) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    let user: {
      mfa_secret: string | null;
      mfa_pending_secret: string | null;
      mfa_last_used_step: number | null;
    } | null = null;
    try {
      user = await db
        .prepare('SELECT mfa_secret, mfa_pending_secret, mfa_last_used_step FROM users WHERE id = ?')
        .bind(auth.userId)
        .first<{
          mfa_secret: string | null;
          mfa_pending_secret: string | null;
          mfa_last_used_step: number | null;
        }>();
    } catch (err) {
      if (isMissingSchemaError(err)) {
        return c.json(
          {
            error: 'DATABASE_MIGRATION_REQUIRED',
            message: 'Enabling 2FA requires database migration 0011_auth_2fa_recovery.sql on D1.',
          },
          503
        );
      }
      throw err;
    }

    const storedCandidate = user?.mfa_pending_secret || user?.mfa_secret;
    const plainSecret = await decryptMfaSecretAsync(storedCandidate, c.env);
    if (!plainSecret) {
      return c.json(
        { error: 'MFA_SETUP_NOT_STARTED', message: 'Generate a 2FA QR secret before verifying.' },
        400
      );
    }

    const stepRes = await verifyTotpCodeWithStepAsync(
      plainSecret,
      parsed.data.code,
      user?.mfa_pending_secret ? null : user?.mfa_last_used_step
    );
    if (stepRes.replayed) {
      return c.json(
        { error: 'MFA_CODE_REPLAYED', message: 'That verification code was already used. Wait for the next code.' },
        400
      );
    }
    if (!stepRes.valid || stepRes.matchedStep === null) {
      return c.json({ error: 'INVALID_MFA_CODE', message: 'Invalid 6-digit MFA verification code' }, 400);
    }

    const encryptedActive = await encryptMfaSecretAsync(plainSecret, c.env);
    const recoveryCodes = generateMfaRecoveryCodes(10);
    const hashedCodes = await hashMfaRecoveryCodesAsync(recoveryCodes);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'MFA_ENABLED',
      entityType: 'user',
      entityId: auth.userId,
      natureOfChange: 'Enabled encrypted TOTP Two-Factor Authentication with single-use recovery codes',
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `UPDATE users
           SET mfa_enabled = 1, mfa_secret = ?, mfa_pending_secret = NULL,
               mfa_last_used_step = ?, mfa_recovery_codes_json = ?, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(encryptedActive, stepRes.matchedStep, JSON.stringify(hashedCodes), auth.userId),
      auditStmt.statement,
    ]);

    return c.json({
      mfaEnabled: true,
      mfaSetupRequired: false,
      recoveryCodes,
      recoveryCodesRemaining: recoveryCodes.length,
    });
  });

  app.post('/mfa/recovery-codes/regenerate', authLimiter, requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        currentPassword: z.string().min(1).optional(),
        code: z.string().length(6).optional(),
      })
      .safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const user = await db
      .prepare('SELECT password_hash, mfa_enabled, mfa_secret, mfa_last_used_step FROM users WHERE id = ?')
      .bind(auth.userId)
      .first<{
        password_hash: string | null;
        mfa_enabled: number;
        mfa_secret: string | null;
        mfa_last_used_step: number | null;
      }>();

    if (!user || !user.mfa_enabled || !user.mfa_secret) {
      return c.json(
        { error: 'MFA_NOT_ENABLED', message: 'Enable 2FA before regenerating recovery codes.' },
        400
      );
    }

    let verified = false;
    let nextStep: number | null = null;
    if (parsed.data.code) {
      const plain = await decryptMfaSecretAsync(user.mfa_secret, c.env);
      const res = plain
        ? await verifyTotpCodeWithStepAsync(plain, parsed.data.code, user.mfa_last_used_step)
        : { valid: false, matchedStep: null };
      if (res.replayed) {
        return c.json({ error: 'MFA_CODE_REPLAYED', message: 'This 6-digit code was already used.' }, 401);
      }
      if (!res.valid || res.matchedStep === null) {
        return c.json({ error: 'INVALID_MFA_CODE', message: 'Invalid 6-digit authenticator code.' }, 401);
      }
      verified = true;
      nextStep = res.matchedStep;
    } else if (parsed.data.currentPassword && user.password_hash) {
      if (!(await verifyPasswordAsync(parsed.data.currentPassword, user.password_hash))) {
        return c.json({ error: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect.' }, 401);
      }
      verified = true;
    } else if (auth.sessionId) {
      const sess = await db
        .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
        .bind(auth.sessionId)
        .first<{ webauthn_verified_at: string | null }>();
      const stepUpMs = parseSqliteUtcMs(sess?.webauthn_verified_at);
      verified = Number.isFinite(stepUpMs) && Date.now() - stepUpMs <= 15 * 60 * 1000;
    }

    if (!verified) {
      return c.json(
        {
          error: 'STEP_UP_VERIFICATION_REQUIRED',
          message: 'Confirm your current password, active 6-digit authenticator code, or biometric passkey to regenerate recovery codes.',
        },
        403
      );
    }

    const recoveryCodes = generateMfaRecoveryCodes(10);
    const hashedCodes = await hashMfaRecoveryCodesAsync(recoveryCodes);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'MFA_RECOVERY_CODES_REGENERATED',
      entityType: 'user',
      entityId: auth.userId,
      natureOfChange: 'Regenerated 10 single-use 2FA recovery codes (invalidated prior batch)',
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `UPDATE users
           SET mfa_recovery_codes_json = ?,
               mfa_last_used_step = COALESCE(?, mfa_last_used_step),
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(JSON.stringify(hashedCodes), nextStep, auth.userId),
      auditStmt.statement,
    ]);

    return c.json({ recoveryCodes, recoveryCodesRemaining: recoveryCodes.length });
  });

  app.post('/mfa/disable', authLimiter, requireAuth, async (c) => {
    const auth = c.get('auth')!;
    if (auth.role === UserRole.MERCHANT) {
      return c.json(
        {
          error: 'MFA_MANDATORY_FOR_MERCHANT',
          message:
            'Two-Factor Authentication (TOTP) is mandatory for merchant accounts and cannot be disabled. You may rotate your authenticator secret instead.',
        },
        403
      );
    }

    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        currentPassword: z.string().min(1).optional(),
        code: z.string().min(6).max(32).optional(),
        recoveryCode: z.string().min(6).max(32).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const user = await db
      .prepare(
        'SELECT password_hash, mfa_enabled, mfa_secret, mfa_last_used_step, mfa_recovery_codes_json FROM users WHERE id = ?'
      )
      .bind(auth.userId)
      .first<{
        password_hash: string | null;
        mfa_enabled: number;
        mfa_secret: string | null;
        mfa_last_used_step: number | null;
        mfa_recovery_codes_json: string | null;
      }>();

    if (!user) {
      return c.json({ error: 'UNAUTHORIZED', message: 'User account not found.' }, 401);
    }

    if (user.password_hash) {
      if (
        !parsed.data.currentPassword ||
        !(await verifyPasswordAsync(parsed.data.currentPassword, user.password_hash))
      ) {
        return c.json({ error: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect.' }, 401);
      }
    } else if (!user.mfa_enabled || !user.mfa_secret) {
      let stepUpVerified = false;
      if (auth.sessionId) {
        const sess = await db
          .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
          .bind(auth.sessionId)
          .first<{ webauthn_verified_at: string | null }>();
        const verifiedMs = parseSqliteUtcMs(sess?.webauthn_verified_at);
        stepUpVerified = Number.isFinite(verifiedMs) && Date.now() - verifiedMs <= 15 * 60 * 1000;
      }
      if (!stepUpVerified) {
        return c.json(
          {
            error: 'STEP_UP_VERIFICATION_REQUIRED',
            message: 'Set a password or complete biometric passkey verification before modifying MFA.',
          },
          403
        );
      }
    }

    if (user.mfa_enabled && user.mfa_secret) {
      const candidateRecovery =
        parsed.data.recoveryCode?.trim() ||
        (isLikelyRecoveryCode(parsed.data.code) ? parsed.data.code?.trim() : '');
      const candidateTotp = !candidateRecovery ? parsed.data.code?.trim() || '' : '';

      if (candidateRecovery) {
        const recRes = await consumeMfaRecoveryCodeAsync(user.mfa_recovery_codes_json, candidateRecovery);
        if (!recRes.valid) {
          return c.json(
            { error: 'INVALID_RECOVERY_CODE', message: 'Invalid or already used MFA recovery code.' },
            400
          );
        }
      } else {
        const plainSecret = await decryptMfaSecretAsync(user.mfa_secret, c.env);
        const stepCheck =
          plainSecret && candidateTotp
            ? await verifyTotpCodeWithStepAsync(plainSecret, candidateTotp, user.mfa_last_used_step)
            : { valid: false, matchedStep: null };
        if (stepCheck.replayed) {
          return c.json(
            { error: 'MFA_CODE_REPLAYED', message: 'This 6-digit code was already used. Wait for the next code.' },
            400
          );
        }
        if (!stepCheck.valid) {
          return c.json(
            { error: 'INVALID_MFA_CODE', message: 'Valid 6-digit MFA code or recovery code required to disable MFA.' },
            400
          );
        }
      }
    }

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'MFA_DISABLED',
      entityType: 'user',
      entityId: auth.userId,
      natureOfChange: 'Disabled TOTP Two-Factor Authentication on non-merchant account',
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `UPDATE users
           SET mfa_enabled = 0, mfa_secret = NULL, mfa_pending_secret = NULL,
               mfa_last_used_step = NULL, mfa_recovery_codes_json = NULL, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(auth.userId),
      auditStmt.statement,
    ]);

    return c.json({ mfaEnabled: false, recoveryCodesRemaining: 0 });
  });

  // Dedicated account-linking endpoint: unlike checkout identity verification,
  // linking an existing account always requires fresh password or TOTP proof.
  app.post('/pi-link', authLimiter, requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({
      accessToken: z.string().min(10).max(4096),
      reauthPassword: z.string().min(1).max(128).optional(),
      mfaCode: z.string().min(6).max(32).optional(),
    }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const csrfHeader = c.req.header('x-csrf-token') || '';
    if (!csrfHeader || !auth.csrfToken || !(await timingSafeStringEqualAsync(csrfHeader, auth.csrfToken))) {
      return c.json({ error: 'CSRF_VALIDATION_FAILED', message: 'Invalid or missing X-CSRF-Token header.' }, 403);
    }
    if (auth.sessionId && csrfHeader.includes('.')) {
      const [nonce, sig] = csrfHeader.split('.');
      const expectedSig = (await hmacSha256HexAsync(c.get('runtimeConfig').sessionSecret, `${auth.sessionId}.${nonce}`)).slice(0, 32);
      if (!sig || !(await timingSafeStringEqualAsync(sig, expectedSig))) {
        return c.json({ error: 'CSRF_VALIDATION_FAILED', message: 'Session CSRF signature verification failed.' }, 403);
      }
    }
    const account = await db
      .prepare('SELECT id, password_hash, mfa_enabled, mfa_secret, mfa_last_used_step FROM users WHERE id = ?')
      .bind(auth.userId)
      .first<{
        id: string;
        password_hash: string | null;
        mfa_enabled: number;
        mfa_secret: string | null;
        mfa_last_used_step: number | null;
      }>();
    if (!account) return c.json({ error: 'UNAUTHORIZED', message: 'Account not found.' }, 401);

    let stepUpVerified = false;
    if (parsed.data.reauthPassword && account.password_hash) {
      stepUpVerified = await verifyPasswordAsync(parsed.data.reauthPassword, account.password_hash);
    }
    if (!stepUpVerified && parsed.data.mfaCode && account.mfa_enabled && account.mfa_secret) {
      const secret = await decryptMfaSecretAsync(account.mfa_secret, c.env);
      const stepCheck = secret
        ? await verifyTotpCodeWithStepAsync(secret, parsed.data.mfaCode, account.mfa_last_used_step)
        : { valid: false, matchedStep: null, replayed: false };
      if (stepCheck.replayed) {
        return c.json({ error: 'MFA_CODE_REPLAYED', message: 'Wait for the next authenticator code and try again.' }, 401);
      }
      if (stepCheck.valid && stepCheck.matchedStep !== null) {
        const consumed = await db.prepare(
          "UPDATE users SET mfa_last_used_step = ?, updated_at = datetime('now') WHERE id = ? AND (mfa_last_used_step IS NULL OR mfa_last_used_step < ?)"
        ).bind(stepCheck.matchedStep, auth.userId, stepCheck.matchedStep).run();
        stepUpVerified = (consumed.meta?.changes || 0) === 1;
      }
    }
    if (!stepUpVerified) {
      return c.json({
        error: parsed.data.reauthPassword || parsed.data.mfaCode ? 'STEP_UP_VERIFICATION_FAILED' : 'STEP_UP_VERIFICATION_REQUIRED',
        message: 'Enter your current account password or a fresh 6-digit authenticator code before linking Pi.',
      }, parsed.data.reauthPassword || parsed.data.mfaCode ? 401 : 403);
    }

    const piClient = getPiClient(c);
    let piUser: { uid: string; username: string; wallet_address?: string };
    try {
      piUser = await piClient.verifyUserAccessToken(parsed.data.accessToken);
    } catch (err) {
      return c.json({
        error: 'INVALID_PI_TOKEN',
        message: err instanceof Error ? err.message : 'Unable to verify Pi access token.',
      }, 401);
    }
    const piUid = (piUser.uid || '').trim();
    const piUsername = (piUser.username || '').trim();
    if (!piUid || !piUsername) {
      return c.json({ error: 'INVALID_PI_PROFILE', message: 'Pi Network did not return a valid Pioneer profile.' }, 401);
    }

    const conflictUser = await db.prepare('SELECT id FROM users WHERE pi_uid = ? AND id != ?')
      .bind(piUid, auth.userId).first<{ id: string }>();
    if (conflictUser) {
      return c.json({
        error: 'PI_IDENTITY_ALREADY_LINKED',
        message: 'This Pi identity is linked to another account. Sign in to that original account or contact support for a verified recovery review. No account data has been changed.',
      }, 409);
    }

    const walletAddress = piUser.wallet_address?.trim() || null;
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'PI_ACCOUNT_LINKED',
      entityType: 'user',
      entityId: auth.userId,
      natureOfChange: `Linked Pi Network identity @${piUsername} via native Pi Browser SDK (${piClient.getMode()}) after fresh step-up verification`,
      metadata: { piUid, piUsername, mode: piClient.getMode(), stepUp: parsed.data.reauthPassword ? 'PASSWORD' : 'TOTP' },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    try {
      await db.batch([
        db.prepare(`UPDATE users
          SET pi_uid = ?, pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
              pi_linked_at = COALESCE(pi_linked_at, datetime('now')), updated_at = datetime('now')
          WHERE id = ? AND (pi_uid IS NULL OR pi_uid = ?)`)
          .bind(piUid, piUsername, walletAddress, auth.userId, piUid),
        auditStmt.statement,
      ]);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      await db.batch([
        db.prepare(`UPDATE users
          SET pi_uid = ?, pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address), updated_at = datetime('now')
          WHERE id = ? AND (pi_uid IS NULL OR pi_uid = ?)`)
          .bind(piUid, piUsername, walletAddress, auth.userId, piUid),
        auditStmt.statement,
      ]);
    }
    return c.json({ linked: true, piUid, piUsername, piWalletAddress: walletAddress, mode: piClient.getMode() });
  });

  app.post('/pi-verify', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ accessToken: z.string().min(10) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const piClient = getPiClient(c);
    const db = c.env.DB;
    const auth = c.get('auth')!;

    try {
      const piUser = await piClient.verifyUserAccessToken(parsed.data.accessToken);
      const conflictUser = await db
        .prepare('SELECT id FROM users WHERE pi_uid = ? AND id != ?')
        .bind(piUser.uid, auth.userId)
        .first<{ id: string }>();

      if (conflictUser) {
        return c.json(
          {
            error: 'PI_IDENTITY_ALREADY_LINKED',
            message: 'This Pi Network identity is already linked to another account.',
          },
          409
        );
      }

      const walletAddress = piUser.wallet_address?.trim() || null;
      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'PI_ACCOUNT_LINKED',
        entityType: 'user',
        entityId: auth.userId,
        natureOfChange: `Verified Pi Network identity @${piUser.username} via ${piClient.getMode()}`,
        metadata: { piUid: piUser.uid, piUsername: piUser.username, mode: piClient.getMode() },
        ipAddress: getClientIp(c.req.raw.headers),
      });

      try {
        await db.batch([
          db
            .prepare(
              `UPDATE users
               SET pi_uid = ?, pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
                   pi_linked_at = COALESCE(pi_linked_at, datetime('now')), updated_at = datetime('now')
               WHERE id = ?`
            )
            .bind(piUser.uid, piUser.username, walletAddress, auth.userId),
          auditStmt.statement,
        ]);
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        await db.batch([
          db
            .prepare(
              `UPDATE users
               SET pi_uid = ?, pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
                   updated_at = datetime('now')
               WHERE id = ?`
            )
            .bind(piUser.uid, piUser.username, walletAddress, auth.userId),
          auditStmt.statement,
        ]);
      }

      return c.json({
        linked: true,
        piUid: piUser.uid,
        piUsername: piUser.username,
        piWalletAddress: walletAddress,
        mode: piClient.getMode(),
      });
    } catch (err) {
      return c.json(
        {
          error: 'PI_VERIFICATION_FAILED',
          message: err instanceof Error ? err.message : 'Unable to verify Pi token',
        },
        400
      );
    }
  });

  // One-time recipient claim: the Pi identity is verified server-side against the exact
  // wallet address supplied by the issuer. The raw bearer token is never stored in D1.
  app.post('/recipient-claims', authLimiter, requireAuth, async (c) => {
    const auth = c.get('auth')!;
    if (!['ADMIN', 'SUPER_ADMIN'].includes(String(auth.role).toUpperCase())) {
      return c.json({ error: 'FORBIDDEN', message: 'Only an authorized administrator can issue recipient claims.' }, 403);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({
      expectedWalletAddress: z.string().regex(/^G[A-Z2-7]{55}$/),
    }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const token = generateOpaqueToken(32);
    const tokenHash = await sha256HexAsync(token);
    const claimId = generateId('pi_claim');
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
    await c.env.DB.prepare(
      `INSERT INTO pi_recipient_claims
       (id, issued_by_user_id, expected_wallet_address, token_hash, expires_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(claimId, auth.userId, parsed.data.expectedWalletAddress, tokenHash, expiresAt).run();

    const appUrl = (c.env.APP_URL || 'https://testnet.pi-trade-connect.site').replace(/\/+$/, '');
    return c.json({
      claimId,
      claimUrl: `${appUrl}/recipient-claim/${encodeURIComponent(token)}`,
      expiresAt,
      singleUse: true,
    }, 201);
  });

  // Public redemption is safe because possession of the one-time token is combined
  // with an official Pi access token verified by the Platform API and wallet equality.
  app.post('/recipient-claims/redeem', authLimiter, requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({
      token: z.string().min(32).max(256),
      accessToken: z.string().min(10).max(4096),
    }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const auth = c.get('auth')!;
    const piClient = getPiClient(c);
    let piUser: { uid: string; username: string; wallet_address?: string };
    try {
      piUser = await piClient.verifyUserAccessToken(parsed.data.accessToken);
    } catch {
      return c.json({ error: 'INVALID_PI_TOKEN', message: 'Pi Network identity could not be verified.' }, 401);
    }
    const piUid = (piUser.uid || '').trim();
    const piUsername = (piUser.username || '').trim();
    const walletAddress = (piUser.wallet_address || '').trim();
    if (!piUid || !piUsername || !/^G[A-Z2-7]{55}$/.test(walletAddress)) {
      return c.json({ error: 'PI_WALLET_REQUIRED', message: 'Pi authentication must return a valid wallet address. Re-authenticate with wallet_address permission.' }, 422);
    }

    const tokenHash = await sha256HexAsync(parsed.data.token);
    const db = c.env.DB;
    const existing = await db.prepare(
      'SELECT pi_uid FROM users WHERE id = ?'
    ).bind(auth.userId).first<{ pi_uid: string | null }>();
    if (!existing) return c.json({ error: 'UNAUTHORIZED', message: 'Trade Connect account not found.' }, 401);
    if (existing.pi_uid && existing.pi_uid !== piUid) {
      return c.json({ error: 'ACCOUNT_ALREADY_LINKED', message: 'This Trade Connect account is already linked to a different Pi identity.' }, 409);
    }

    try {
      const claimBatch = await db.batch([
        db.prepare(
          `UPDATE pi_recipient_claims
           SET claimed_by_user_id = ?, claimed_pi_uid = ?, claimed_pi_username = ?, claimed_wallet_address = ?,
               claimed_at = datetime('now')
           WHERE token_hash = ? AND claimed_at IS NULL
             AND expires_at > datetime('now')
             AND expected_wallet_address = ?
             AND NOT EXISTS (SELECT 1 FROM users WHERE pi_uid = ? AND id != ?)`
        ).bind(auth.userId, piUid, piUsername, walletAddress, tokenHash, walletAddress, piUid, auth.userId),
        db.prepare(
          `UPDATE users
           SET pi_uid = ?, pi_username = ?, pi_wallet_address = ?,
               pi_linked_at = COALESCE(pi_linked_at, datetime('now')), updated_at = datetime('now')
           WHERE id = ? AND (pi_uid IS NULL OR pi_uid = ?)
             AND EXISTS (
               SELECT 1 FROM pi_recipient_claims
               WHERE token_hash = ? AND claimed_by_user_id = ? AND claimed_pi_uid = ? AND claimed_wallet_address = ?
             )`
        ).bind(piUid, piUsername, walletAddress, auth.userId, piUid, tokenHash, auth.userId, piUid, walletAddress),
      ]);
      if (Number(claimBatch[0]?.meta?.changes || 0) !== 1 || Number(claimBatch[1]?.meta?.changes || 0) !== 1) {
        return c.json({ error: 'CLAIM_INVALID_OR_USED', message: 'This claim is expired, already used, or belongs to a different Pi wallet.' }, 409);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (/unique|constraint/i.test(message)) {
        return c.json({ error: 'PI_IDENTITY_ALREADY_CLAIMED', message: 'This Pi identity or wallet has already been claimed.' }, 409);
      }
      throw err;
    }
    const confirmed = await db.prepare(
      'SELECT id FROM pi_recipient_claims WHERE token_hash = ? AND claimed_by_user_id = ? AND claimed_pi_uid = ? AND claimed_wallet_address = ?'
    ).bind(tokenHash, auth.userId, piUid, walletAddress).first<{ id: string }>();
    if (!confirmed) {
      return c.json({ error: 'CLAIM_INVALID_OR_USED', message: 'This claim is expired, already used, or belongs to a different Pi wallet.' }, 409);
    }
    return c.json({ claimed: true, piUid, piUsername, walletAddress, linkedToAccount: true, singleUse: true });
  });

  app.post('/pi-unlink', authLimiter, requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        currentPassword: z.string().min(1).optional(),
        mfaCode: z.string().max(32).optional(),
        recoveryCode: z.string().max(32).optional(),
      })
      .safeParse(body || {});
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const user = await db
      .prepare(
        'SELECT id, role, password_hash, mfa_enabled, mfa_secret, mfa_last_used_step, mfa_recovery_codes_json, pi_uid, pi_username FROM users WHERE id = ?'
      )
      .bind(auth.userId)
      .first<{
        id: string;
        role: string;
        password_hash: string | null;
        mfa_enabled: number;
        mfa_secret: string | null;
        mfa_last_used_step: number | null;
        mfa_recovery_codes_json: string | null;
        pi_uid: string | null;
        pi_username: string | null;
      }>();

    if (!user) {
      return c.json({ error: 'UNAUTHORIZED', message: 'User account not found.' }, 401);
    }
    if (!user.pi_uid) {
      return c.json({ error: 'PI_NOT_LINKED', message: 'No Pi account is currently linked.' }, 400);
    }

    const passkeyRow = await db
      .prepare('SELECT COUNT(*) as c FROM webauthn_credentials WHERE user_id = ?')
      .bind(auth.userId)
      .first<{ c: number }>();
    const hasPassword = Boolean(user.password_hash);
    const hasPasskey = Number(passkeyRow?.c || 0) > 0;
    if (!hasPassword && !hasPasskey) {
      return c.json(
        {
          error: 'CANNOT_UNLINK_LAST_AUTH_METHOD',
          message:
            'Set an account password or register a biometric passkey before unlinking your Pi identity so you are never locked out.',
        },
        400
      );
    }

    let reauthOk = false;
    let nextStep: number | null = null;
    let updatedRecoveryJson: string | null = null;

    if (parsed.data.currentPassword && user.password_hash) {
      if (!(await verifyPasswordAsync(parsed.data.currentPassword, user.password_hash))) {
        return c.json({ error: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect.' }, 401);
      }
      reauthOk = true;
    } else if ((parsed.data.mfaCode || parsed.data.recoveryCode) && user.mfa_enabled && user.mfa_secret) {
      const candidateRecovery =
        parsed.data.recoveryCode?.trim() ||
        (isLikelyRecoveryCode(parsed.data.mfaCode) ? parsed.data.mfaCode?.trim() : '');
      if (candidateRecovery) {
        const rec = await consumeMfaRecoveryCodeAsync(user.mfa_recovery_codes_json, candidateRecovery);
        if (!rec.valid || !rec.updatedJson) {
          return c.json({ error: 'INVALID_RECOVERY_CODE', message: 'Invalid or used recovery code.' }, 401);
        }
        updatedRecoveryJson = rec.updatedJson;
        reauthOk = true;
      } else if (parsed.data.mfaCode) {
        const plain = await decryptMfaSecretAsync(user.mfa_secret, c.env);
        const res = plain
          ? await verifyTotpCodeWithStepAsync(plain, parsed.data.mfaCode, user.mfa_last_used_step)
          : { valid: false, matchedStep: null };
        if (!res.valid || res.matchedStep === null) {
          return c.json({ error: 'INVALID_MFA_CODE', message: 'Invalid 6-digit authenticator code.' }, 401);
        }
        nextStep = res.matchedStep;
        reauthOk = true;
      }
    } else if (auth.sessionId) {
      const sess = await db
        .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
        .bind(auth.sessionId)
        .first<{ webauthn_verified_at: string | null }>();
      const stepUpMs = parseSqliteUtcMs(sess?.webauthn_verified_at);
      reauthOk = Number.isFinite(stepUpMs) && Date.now() - stepUpMs <= 15 * 60 * 1000;
    }

    if (!reauthOk) {
      return c.json(
        {
          error: 'STEP_UP_VERIFICATION_REQUIRED',
          message: 'Confirm your password, authenticator code, or biometric passkey to unlink your Pi identity.',
        },
        403
      );
    }

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'PI_ACCOUNT_UNLINKED',
      entityType: 'user',
      entityId: auth.userId,
      natureOfChange: `Unlinked Pi Network identity ${user.pi_username ? `@${user.pi_username}` : user.pi_uid}`,
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `UPDATE users
           SET pi_uid = NULL, pi_username = NULL, pi_wallet_address = NULL, pi_linked_at = NULL,
               mfa_last_used_step = COALESCE(?, mfa_last_used_step),
               mfa_recovery_codes_json = COALESCE(?, mfa_recovery_codes_json),
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(nextStep, updatedRecoveryJson, auth.userId),
      auditStmt.statement,
    ]);

    return c.json({ unlinked: true });
  });

  return app;
}
