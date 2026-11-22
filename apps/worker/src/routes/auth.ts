import { Hono } from 'hono';
import { z } from 'zod';
import { UserRole } from '../../../../packages/shared/src/types.ts';
import {
  generateId,
  generateOpaqueToken,
  generateQrSvgDataUrl,
  generateTotpSecret,
  hashPasswordAsync,
  sha256HexAsync,
  validatePasswordStrength,
  verifyPasswordAsync,
  verifyTotpCodeAsync,
} from '../crypto.ts';
import type { WorkerPiNetworkClient } from '../pi-client.ts';
import {
  buildAuditInsertStatement,
  clearSessionCookie,
  createRateLimiter,
  generateSessionCsrfTokenAsync,
  getClientIp,
  getIdleSessionPolicy,
  requireAuth,
  setSessionCookie,
  writeAuditLog,
} from '../security.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';
import { createWebAuthnRoutes } from './webauthn.ts';

const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(128),
  fullName: z.string().min(2).max(120),
  accountType: z.enum(['BUYER', 'MERCHANT', 'ADMIN_BOOTSTRAP']).default('BUYER'),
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
  mfaCode: z.string().optional(),
});

export function createAuthRoutes(
  getPiClient: (c: { env: WorkerEnv; get: (k: 'runtimeConfig') => import('../config.ts').WorkerRuntimeConfig }) => WorkerPiNetworkClient
) {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();
  const authLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxRequests: 40, keyPrefix: 'auth' });

  app.route('/webauthn', createWebAuthnRoutes());

  app.post('/register', authLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = registerSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const data = parsed.data;
    const pwCheck = validatePasswordStrength(data.password);
    if (!pwCheck.valid) {
      return c.json({ error: 'WEAK_PASSWORD', message: pwCheck.reason }, 400);
    }

    const db = c.env.DB;
    const normalizedEmail = data.email.trim().toLowerCase();

    const existing = await db.prepare('SELECT id FROM users WHERE email = ?').bind(normalizedEmail).first();
    if (existing) {
      return c.json({ error: 'EMAIL_EXISTS', message: 'An account with this email already exists' }, 409);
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
    } else if (data.accountType === 'ADMIN_BOOTSTRAP') {
      const adminCount = await db
        .prepare("SELECT COUNT(*) as cnt FROM users WHERE role IN ('ADMIN', 'SUPER_ADMIN')")
        .first<{ cnt: number }>();
      if ((adminCount?.cnt || 0) > 0) {
        return c.json(
          {
            error: 'ADMIN_BOOTSTRAP_CLOSED',
            message: 'An administrator account already exists. Privileged roles must be assigned by an existing Super Admin.',
          },
          403
        );
      }
      role = UserRole.SUPER_ADMIN;
    }

    const userId = generateId('usr');
    const passwordHash = await hashPasswordAsync(data.password);
    const verificationToken = generateOpaqueToken(16);
    let merchantId: string | undefined;

    const ip = getClientIp(c.req.raw.headers);
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO users (id, email, password_hash, role, full_name, email_verified, email_verification_token)
           VALUES (?, ?, ?, ?, ?, 0, ?)`
        )
        .bind(userId, normalizedEmail, passwordHash, role, data.fullName.trim(), verificationToken),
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

    const cfg = c.get('runtimeConfig');
    const sessionToken = generateOpaqueToken(32);
    const sessionId = generateId('ses');
    const csrfToken = await generateSessionCsrfTokenAsync(sessionId, cfg.sessionSecret);
    const tokenHash = await sha256HexAsync(sessionToken);

    statements.push(
      db
        .prepare(
          `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, last_activity_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now', '+7 days'))`
        )
        .bind(sessionId, userId, tokenHash, csrfToken, ip, c.req.header('user-agent') || null)
    );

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

    await db.batch(statements);
    setSessionCookie(c, sessionToken, cfg.isProduction);

    return c.json(
      {
        user: {
          id: userId,
          email: normalizedEmail,
          fullName: data.fullName.trim(),
          role,
          emailVerified: false,
          mfaEnabled: false,
          mfaSetupRequired: role === UserRole.MERCHANT,
          merchantId,
        },
        csrfToken,
        idlePolicy: await getIdleSessionPolicy(db),
        verificationTokenPreview: !cfg.isProduction ? verificationToken : undefined,
      },
      201
    );
  });

  app.post('/verify-email', authLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ token: z.string().min(10) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const user = await db
      .prepare('SELECT id, role FROM users WHERE email_verification_token = ?')
      .bind(parsed.data.token)
      .first<{ id: string; role: string }>();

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

    await db.batch([
      db
        .prepare("UPDATE users SET email_verified = 1, email_verification_token = NULL, updated_at = datetime('now') WHERE id = ?")
        .bind(user.id),
      auditStmt.statement,
    ]);

    return c.json({ verified: true });
  });

  app.post('/login', authLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const ip = getClientIp(c.req.raw.headers);
    const normalizedEmail = parsed.data.email.trim().toLowerCase();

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
        email: string;
        password_hash: string;
        role: UserRole;
        full_name: string;
        email_verified: number;
        mfa_enabled: number;
        mfa_secret: string | null;
        status: string;
        failed_login_attempts: number;
        locked_until: string | null;
        merchant_id: string | null;
      }>();

    if (!user) {
      return c.json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }, 401);
    }

    if (user.status !== 'ACTIVE') {
      return c.json({ error: 'ACCOUNT_DISABLED', message: 'Account is suspended or locked' }, 403);
    }

    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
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

    if (user.mfa_enabled && user.mfa_secret) {
      if (!parsed.data.mfaCode || !(await verifyTotpCodeAsync(user.mfa_secret, parsed.data.mfaCode))) {
        return c.json(
          { error: 'MFA_REQUIRED', message: 'Valid 6-digit authenticator MFA code required' },
          401
        );
      }
    }

    const cfg = c.get('runtimeConfig');
    const sessionToken = generateOpaqueToken(32);
    const sessionId = generateId('ses');
    const csrfToken = await generateSessionCsrfTokenAsync(sessionId, cfg.sessionSecret);
    const tokenHash = await sha256HexAsync(sessionToken);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: user.id,
      actorRole: user.role,
      action: 'LOGIN_SUCCEEDED',
      entityType: 'user',
      entityId: user.id,
      natureOfChange: `Password authentication succeeded (${user.role})`,
      ipAddress: ip,
    });

    await db.batch([
      db
        .prepare("UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_at = datetime('now') WHERE id = ?")
        .bind(user.id),
      db
        .prepare(
          `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, last_activity_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now', '+7 days'))`
        )
        .bind(sessionId, user.id, tokenHash, csrfToken, ip, c.req.header('user-agent') || null),
      auditStmt.statement,
    ]);

    setSessionCookie(c, sessionToken, cfg.isProduction);

    return c.json({
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
        role: user.role,
        emailVerified: Boolean(user.email_verified),
        mfaEnabled: Boolean(user.mfa_enabled),
        mfaSetupRequired: user.role === UserRole.MERCHANT && !user.mfa_enabled,
        merchantId: user.merchant_id || undefined,
      },
      csrfToken,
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
    const idlePolicy = await getIdleSessionPolicy(db);
    if (!auth) {
      return c.json({ authenticated: false, user: null, idlePolicy });
    }

    const row = await db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.role, u.email_verified, u.mfa_enabled, u.pi_uid, u.pi_username,
                m.id as merchant_id, m.business_name, m.verification_status, m.plan_tier
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE u.id = ?`
      )
      .bind(auth.userId)
      .first<Record<string, unknown>>();

    if (!row) {
      return c.json({ authenticated: false, user: null, idlePolicy });
    }

    return c.json({
      authenticated: true,
      csrfToken: auth.csrfToken,
      idlePolicy,
      user: {
        id: row.id,
        email: row.email,
        fullName: row.full_name,
        role: row.role,
        emailVerified: Boolean(row.email_verified),
        mfaEnabled: Boolean(row.mfa_enabled),
        mfaSetupRequired: row.role === UserRole.MERCHANT && !row.mfa_enabled,
        piUid: row.pi_uid,
        piUsername: row.pi_username,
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
        currentPassword: z.string().min(1),
        newPassword: z.string().min(8).max(128),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const pwCheck = validatePasswordStrength(parsed.data.newPassword);
    if (!pwCheck.valid) return c.json({ error: 'WEAK_PASSWORD', message: pwCheck.reason }, 400);

    if (parsed.data.currentPassword === parsed.data.newPassword) {
      return c.json(
        { error: 'PASSWORD_REUSE_BLOCKED', message: 'New password must differ from your current password.' },
        400
      );
    }

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const user = await db
      .prepare('SELECT id, password_hash, role FROM users WHERE id = ?')
      .bind(auth.userId)
      .first<{ id: string; password_hash: string; role: string }>();

    if (!user || !(await verifyPasswordAsync(parsed.data.currentPassword, user.password_hash))) {
      return c.json({ error: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect.' }, 401);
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
      action: 'PASSWORD_CHANGED',
      entityType: 'user',
      entityId: user.id,
      metadata: { revokedOtherSessions },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    return c.json({ changed: true, revokedOtherSessions });
  });

  app.post('/mfa/setup', authLimiter, requireAuth, async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const secret = generateTotpSecret();
    const otpauthUrl = `otpauth://totp/PI%20TRADE%20CONNECT:${encodeURIComponent(auth.email)}?secret=${secret}&issuer=PI%20TRADE%20CONNECT`;
    const qrCodeDataUrl = await generateQrSvgDataUrl(otpauthUrl);

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'MFA_SETUP_INITIATED',
      entityType: 'user',
      entityId: auth.userId,
      natureOfChange: 'Generated new TOTP 2FA authenticator secret & QR provisioning URI',
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db.prepare('UPDATE users SET mfa_secret = ? WHERE id = ?').bind(secret, auth.userId),
      auditStmt.statement,
    ]);

    return c.json({ secret, otpauthUrl, qrCodeDataUrl });
  });

  app.post('/mfa/enable', authLimiter, requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ code: z.string().length(6) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const user = await db
      .prepare('SELECT mfa_secret FROM users WHERE id = ?')
      .bind(auth.userId)
      .first<{ mfa_secret: string | null }>();

    if (!user?.mfa_secret || !(await verifyTotpCodeAsync(user.mfa_secret, parsed.data.code))) {
      return c.json({ error: 'INVALID_MFA_CODE', message: 'Invalid 6-digit MFA verification code' }, 400);
    }

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'MFA_ENABLED',
      entityType: 'user',
      entityId: auth.userId,
      natureOfChange: 'Enabled mandatory TOTP Two-Factor Authentication on account',
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db.prepare("UPDATE users SET mfa_enabled = 1, updated_at = datetime('now') WHERE id = ?").bind(auth.userId),
      auditStmt.statement,
    ]);

    return c.json({ mfaEnabled: true, mfaSetupRequired: false });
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
        currentPassword: z.string().min(1),
        code: z.string().length(6).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const user = await db
      .prepare('SELECT password_hash, mfa_enabled, mfa_secret FROM users WHERE id = ?')
      .bind(auth.userId)
      .first<{ password_hash: string; mfa_enabled: number; mfa_secret: string | null }>();

    if (!user || !(await verifyPasswordAsync(parsed.data.currentPassword, user.password_hash))) {
      return c.json({ error: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect.' }, 401);
    }

    if (user.mfa_enabled && user.mfa_secret) {
      if (!parsed.data.code || !(await verifyTotpCodeAsync(user.mfa_secret, parsed.data.code))) {
        return c.json(
          { error: 'INVALID_MFA_CODE', message: 'Valid 6-digit MFA code required to disable MFA.' },
          400
        );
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
        .prepare("UPDATE users SET mfa_enabled = 0, mfa_secret = NULL, updated_at = datetime('now') WHERE id = ?")
        .bind(auth.userId),
      auditStmt.statement,
    ]);

    return c.json({ mfaEnabled: false });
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

      await db.batch([
        db
          .prepare("UPDATE users SET pi_uid = ?, pi_username = ?, updated_at = datetime('now') WHERE id = ?")
          .bind(piUser.uid, piUser.username, auth.userId),
        auditStmt.statement,
      ]);

      return c.json({
        linked: true,
        piUid: piUser.uid,
        piUsername: piUser.username,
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

  return app;
}
