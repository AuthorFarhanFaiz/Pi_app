import { Router } from 'express';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  hashPassword,
  verifyPassword,
  generateOpaqueToken,
  sha256Hex,
  generateTotpSecret,
  verifyTotpCode,
  validatePasswordStrength,
} from '../../../../packages/security/src/crypto.ts';
import { PiNetworkClient } from '../../../../packages/payment-core/src/pi-network-client.ts';
import { UserRole } from '../../../../packages/shared/src/types.ts';
import QRCode from 'qrcode';
import {
  createRateLimiter,
  generateSessionCsrfToken,
  getIdleSessionPolicy,
  requireAuth,
  writeAuditLog,
} from '../middleware/security.ts';
import { createWebAuthnRouter } from './webauthn.ts';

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

export function createAuthRouter(
  db: Database.Database,
  piClient: PiNetworkClient = new PiNetworkClient()
): Router {
  const router = Router();
  const authLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxRequests: 40, keyPrefix: 'auth' });

  router.use('/webauthn', createWebAuthnRouter(db));

  router.post('/register', authLimiter, (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }

    const data = parsed.data;
    const pwCheck = validatePasswordStrength(data.password);
    if (!pwCheck.valid) {
      return res.status(400).json({ error: 'WEAK_PASSWORD', message: pwCheck.reason });
    }

    const normalizedEmail = data.email.trim().toLowerCase();

    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
    if (existing) {
      return res.status(409).json({ error: 'EMAIL_EXISTS', message: 'An account with this email already exists' });
    }

    let role: UserRole = UserRole.BUYER;
    if (data.accountType === 'MERCHANT') {
      if (!data.businessName) {
        return res.status(400).json({ error: 'BUSINESS_NAME_REQUIRED', message: 'Business or seller name is required for merchant registration' });
      }
      role = UserRole.MERCHANT;
    } else if (data.accountType === 'ADMIN_BOOTSTRAP') {
      // Only allow creating initial admin if zero admins exist in the database
      const adminCount = db
        .prepare("SELECT COUNT(*) as cnt FROM users WHERE role IN ('ADMIN', 'SUPER_ADMIN')")
        .get() as { cnt: number };
      if (adminCount.cnt > 0) {
        return res.status(403).json({
          error: 'ADMIN_BOOTSTRAP_CLOSED',
          message: 'An administrator account already exists. Privileged roles must be assigned by an existing Super Admin.',
        });
      }
      role = UserRole.SUPER_ADMIN;
    }

    const userId = `usr_${crypto.randomUUID().replace(/-/g, '')}`;
    const passwordHash = hashPassword(data.password);
    const verificationToken = generateOpaqueToken(16);
    let merchantId: string | undefined;

    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO users (id, email, password_hash, role, full_name, email_verified, email_verification_token)
         VALUES (?, ?, ?, ?, ?, 0, ?)`
      ).run(userId, normalizedEmail, passwordHash, role, data.fullName.trim(), verificationToken);

      if (role === UserRole.BUYER) {
        db.prepare(
          `INSERT INTO buyer_profiles (id, user_id, default_region)
           VALUES (?, ?, 'GLOBAL')`
        ).run(`buy_${crypto.randomUUID().replace(/-/g, '')}`, userId);
      }

      if (role === UserRole.MERCHANT) {
        merchantId = `mer_${crypto.randomUUID().replace(/-/g, '')}`;
        db.prepare(
          `INSERT INTO merchants (id, user_id, business_name, legal_entity_type, country, website_url, support_email, verification_status, plan_tier)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'UNVERIFIED', 'FREE')`
        ).run(
          merchantId,
          userId,
          data.businessName!.trim(),
          data.legalEntityType || 'INDIVIDUAL',
          data.country || 'GLOBAL',
          data.websiteUrl || null,
          normalizedEmail
        );

        db.prepare(
          `INSERT INTO subscriptions (id, merchant_id, plan_tier, status, monthly_fee_usd_cents, current_period_start, current_period_end)
           VALUES (?, ?, 'FREE', 'ACTIVE', 0, datetime('now'), datetime('now', '+30 days'))`
        ).run(`sub_${crypto.randomUUID().replace(/-/g, '')}`, merchantId);
      }

      writeAuditLog(db, {
        actorUserId: userId,
        actorRole: role,
        action: 'USER_REGISTERED',
        entityType: 'user',
        entityId: userId,
        natureOfChange: `Registered new ${role} account (${normalizedEmail})`,
        metadata: { role, merchantId },
        ipAddress: req.ip,
      });
    });

    tx();

    // Create active session right after registration (with email_verified=0 until verified)
    const sessionToken = generateOpaqueToken(32);
    const sessionId = `ses_${crypto.randomUUID().replace(/-/g, '')}`;
    const csrfToken = generateSessionCsrfToken(sessionId);
    db.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, last_activity_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now', '+7 days'))`
    ).run(
      sessionId,
      userId,
      sha256Hex(sessionToken),
      csrfToken,
      req.ip || null,
      req.headers['user-agent'] || null
    );

    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie('ptc_session', sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production' && isHttps,
      path: '/',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    return res.status(201).json({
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
      idlePolicy: getIdleSessionPolicy(db),
      // Returned in non-SMTP local/Testnet mode so verification flow can be completed cleanly
      verificationTokenPreview:
        process.env.NODE_ENV !== 'production' ? verificationToken : undefined,
    });
  });

  router.post('/verify-email', authLimiter, (req, res) => {
    const schema = z.object({ token: z.string().min(10) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }

    const user = db
      .prepare('SELECT id, role FROM users WHERE email_verification_token = ?')
      .get(parsed.data.token) as { id: string; role: string } | undefined;

    if (!user) {
      return res.status(400).json({ error: 'INVALID_TOKEN', message: 'Invalid or expired verification token' });
    }

    db.prepare(
      "UPDATE users SET email_verified = 1, email_verification_token = NULL, updated_at = datetime('now') WHERE id = ?"
    ).run(user.id);

    writeAuditLog(db, {
      actorUserId: user.id,
      actorRole: user.role,
      action: 'EMAIL_VERIFIED',
      entityType: 'user',
      entityId: user.id,
      ipAddress: req.ip,
    });

    return res.json({ verified: true });
  });

  router.post('/login', authLimiter, (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }

    const normalizedEmail = parsed.data.email.trim().toLowerCase();
    const user = db
      .prepare(
        `SELECT u.*, m.id as merchant_id
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE u.email = ?`
      )
      .get(normalizedEmail) as
      | {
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
        }
      | undefined;

    if (!user) {
      return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
    }

    if (user.status !== 'ACTIVE') {
      return res.status(403).json({ error: 'ACCOUNT_DISABLED', message: 'Account is suspended or locked' });
    }

    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      return res.status(429).json({
        error: 'ACCOUNT_TEMPORARILY_LOCKED',
        message: 'Too many failed attempts. Please wait 15 minutes before trying again.',
      });
    }

    const validPassword = verifyPassword(parsed.data.password, user.password_hash);
    if (!validPassword) {
      const nextAttempts = user.failed_login_attempts + 1;
      const lockClause =
        nextAttempts >= 5 ? ", locked_until = datetime('now', '+15 minutes')" : '';
      db.prepare(
        `UPDATE users SET failed_login_attempts = ?${lockClause}, updated_at = datetime('now') WHERE id = ?`
      ).run(nextAttempts, user.id);

      writeAuditLog(db, {
        actorUserId: user.id,
        actorRole: user.role,
        action: 'LOGIN_FAILED',
        entityType: 'user',
        entityId: user.id,
        metadata: { attempts: nextAttempts },
        ipAddress: req.ip,
      });

      return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
    }

    if (user.mfa_enabled && user.mfa_secret) {
      if (!parsed.data.mfaCode || !verifyTotpCode(user.mfa_secret, parsed.data.mfaCode)) {
        return res.status(401).json({
          error: 'MFA_REQUIRED',
          message: 'Valid 6-digit authenticator MFA code required',
        });
      }
    }

    db.prepare(
      "UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_at = datetime('now') WHERE id = ?"
    ).run(user.id);

    const sessionToken = generateOpaqueToken(32);
    const sessionId = `ses_${crypto.randomUUID().replace(/-/g, '')}`;
    const csrfToken = generateSessionCsrfToken(sessionId);
    db.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, last_activity_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now', '+7 days'))`
    ).run(
      sessionId,
      user.id,
      sha256Hex(sessionToken),
      csrfToken,
      req.ip || null,
      req.headers['user-agent'] || null
    );

    writeAuditLog(db, {
      actorUserId: user.id,
      actorRole: user.role,
      action: 'LOGIN_SUCCEEDED',
      entityType: 'user',
      entityId: user.id,
      natureOfChange: `Password authentication succeeded (${user.role})`,
      ipAddress: req.ip,
    });

    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie('ptc_session', sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production' && isHttps,
      path: '/',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    return res.json({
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
      idlePolicy: getIdleSessionPolicy(db),
    });
  });

  router.post('/logout', requireAuth, (req, res) => {
    const parsedReason = z
      .object({ reason: z.enum(['MANUAL', 'IDLE_TIMEOUT']).optional() })
      .safeParse(req.body || {});
    const reason = parsedReason.success && parsedReason.data.reason === 'IDLE_TIMEOUT' ? 'IDLE_TIMEOUT' : 'MANUAL';

    if (req.auth?.sessionId) {
      db.prepare('DELETE FROM sessions WHERE id = ?').run(req.auth.sessionId);
    }

    writeAuditLog(db, {
      actorUserId: req.auth!.userId,
      actorRole: req.auth!.role,
      action: reason === 'IDLE_TIMEOUT' ? 'SESSION_IDLE_LOGOUT' : 'SESSION_LOGOUT',
      entityType: 'session',
      entityId: req.auth?.sessionId || req.auth!.userId,
      natureOfChange:
        reason === 'IDLE_TIMEOUT'
          ? 'Automatic logout executed after user idle-session countdown expired'
          : 'User manually signed out of session',
      ipAddress: req.ip,
    });

    res.clearCookie('ptc_session', { path: '/' });
    return res.json({ loggedOut: true, reason });
  });

  router.post('/session/keepalive', requireAuth, (req, res) => {
    if (req.auth?.sessionId) {
      db.prepare("UPDATE sessions SET last_activity_at = datetime('now') WHERE id = ?").run(
        req.auth.sessionId
      );
    }
    return res.json({
      active: true,
      idlePolicy: getIdleSessionPolicy(db),
    });
  });

  router.get('/me', (req, res) => {
    if (!req.auth) {
      return res.json({ authenticated: false, user: null, idlePolicy: getIdleSessionPolicy(db) });
    }
    const row = db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.role, u.email_verified, u.mfa_enabled, u.pi_uid, u.pi_username,
                m.id as merchant_id, m.business_name, m.verification_status, m.plan_tier
         FROM users u
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE u.id = ?`
      )
      .get(req.auth.userId) as Record<string, unknown> | undefined;

    if (!row) {
      return res.json({ authenticated: false, user: null, idlePolicy: getIdleSessionPolicy(db) });
    }

    return res.json({
      authenticated: true,
      csrfToken: req.auth.csrfToken,
      idlePolicy: getIdleSessionPolicy(db),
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

  router.get('/sessions', requireAuth, (req, res) => {
    const rows = db
      .prepare(
        `SELECT id, ip_address, user_agent, expires_at, created_at
         FROM sessions
         WHERE user_id = ? AND datetime(expires_at) > datetime('now')
         ORDER BY created_at DESC`
      )
      .all(req.auth!.userId) as Array<{
      id: string;
      ip_address: string | null;
      user_agent: string | null;
      expires_at: string;
      created_at: string;
    }>;

    return res.json({
      sessions: rows.map((s) => ({
        id: s.id,
        ipAddress: s.ip_address || 'Unknown',
        userAgent: s.user_agent || 'Web / API Client',
        expiresAt: s.expires_at,
        createdAt: s.created_at,
        isCurrent: s.id === req.auth!.sessionId,
      })),
    });
  });

  router.delete('/sessions/:sessionId', requireAuth, (req, res) => {
    const targetId = req.params.sessionId;
    const info = db
      .prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?')
      .run(targetId, req.auth!.userId);

    if (info.changes === 0) {
      return res.status(404).json({ error: 'SESSION_NOT_FOUND' });
    }

    writeAuditLog(db, {
      actorUserId: req.auth!.userId,
      actorRole: req.auth!.role,
      action: 'SESSION_REVOKED',
      entityType: 'session',
      entityId: targetId,
      ipAddress: req.ip,
    });

    if (targetId === req.auth!.sessionId) {
      res.clearCookie('ptc_session', { path: '/' });
    }
    return res.json({ revoked: true, revokedCurrent: targetId === req.auth!.sessionId });
  });

  router.post('/logout-all', requireAuth, (req, res) => {
    const info = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(req.auth!.userId);
    writeAuditLog(db, {
      actorUserId: req.auth!.userId,
      actorRole: req.auth!.role,
      action: 'ALL_SESSIONS_REVOKED',
      entityType: 'user',
      entityId: req.auth!.userId,
      metadata: { revokedCount: info.changes },
      ipAddress: req.ip,
    });
    res.clearCookie('ptc_session', { path: '/' });
    return res.json({ loggedOutAll: true, revokedCount: info.changes });
  });

  router.post('/change-password', authLimiter, requireAuth, (req, res) => {
    const schema = z.object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(8).max(128),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }

    const pwCheck = validatePasswordStrength(parsed.data.newPassword);
    if (!pwCheck.valid) {
      return res.status(400).json({ error: 'WEAK_PASSWORD', message: pwCheck.reason });
    }

    if (parsed.data.currentPassword === parsed.data.newPassword) {
      return res.status(400).json({
        error: 'PASSWORD_REUSE_BLOCKED',
        message: 'New password must differ from your current password.',
      });
    }

    const user = db
      .prepare('SELECT id, password_hash, role FROM users WHERE id = ?')
      .get(req.auth!.userId) as { id: string; password_hash: string; role: string } | undefined;

    if (!user || !verifyPassword(parsed.data.currentPassword, user.password_hash)) {
      return res.status(401).json({
        error: 'INVALID_CURRENT_PASSWORD',
        message: 'Current password is incorrect.',
      });
    }

    const newHash = hashPassword(parsed.data.newPassword);
    let revokedOtherSessions = 0;

    db.transaction(() => {
      db.prepare("UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?").run(
        newHash,
        user.id
      );

      if (req.auth!.sessionId) {
        revokedOtherSessions = db
          .prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?')
          .run(user.id, req.auth!.sessionId).changes;
      } else {
        revokedOtherSessions = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id).changes;
      }

      writeAuditLog(db, {
        actorUserId: user.id,
        actorRole: user.role,
        action: 'PASSWORD_CHANGED',
        entityType: 'user',
        entityId: user.id,
        metadata: { revokedOtherSessions },
        ipAddress: req.ip,
      });
    })();

    return res.json({ changed: true, revokedOtherSessions });
  });

  router.post('/mfa/setup', authLimiter, requireAuth, async (req, res) => {
    const secret = generateTotpSecret();
    db.prepare('UPDATE users SET mfa_secret = ? WHERE id = ?').run(secret, req.auth!.userId);
    const otpauthUrl = `otpauth://totp/PI%20TRADE%20CONNECT:${encodeURIComponent(req.auth!.email)}?secret=${secret}&issuer=PI%20TRADE%20CONNECT`;
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl, { width: 220, margin: 1 });

    writeAuditLog(db, {
      actorUserId: req.auth!.userId,
      actorRole: req.auth!.role,
      action: 'MFA_SETUP_INITIATED',
      entityType: 'user',
      entityId: req.auth!.userId,
      natureOfChange: 'Generated new TOTP 2FA authenticator secret & QR provisioning URI',
      ipAddress: req.ip,
    });

    return res.json({ secret, otpauthUrl, qrCodeDataUrl });
  });

  router.post('/mfa/enable', authLimiter, requireAuth, (req, res) => {
    const parsed = z.object({ code: z.string().length(6) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }
    const user = db
      .prepare('SELECT mfa_secret FROM users WHERE id = ?')
      .get(req.auth!.userId) as { mfa_secret: string | null } | undefined;

    if (!user?.mfa_secret || !verifyTotpCode(user.mfa_secret, parsed.data.code)) {
      return res.status(400).json({ error: 'INVALID_MFA_CODE', message: 'Invalid 6-digit MFA verification code' });
    }

    db.prepare("UPDATE users SET mfa_enabled = 1, updated_at = datetime('now') WHERE id = ?").run(req.auth!.userId);
    writeAuditLog(db, {
      actorUserId: req.auth!.userId,
      actorRole: req.auth!.role,
      action: 'MFA_ENABLED',
      entityType: 'user',
      entityId: req.auth!.userId,
      natureOfChange: 'Enabled mandatory TOTP Two-Factor Authentication on account',
      ipAddress: req.ip,
    });

    return res.json({ mfaEnabled: true, mfaSetupRequired: false });
  });

  router.post('/mfa/disable', authLimiter, requireAuth, (req, res) => {
    if (req.auth!.role === UserRole.MERCHANT) {
      return res.status(403).json({
        error: 'MFA_MANDATORY_FOR_MERCHANT',
        message: 'Two-Factor Authentication (TOTP) is mandatory for merchant accounts and cannot be disabled. You may rotate your authenticator secret instead.',
      });
    }

    const parsed = z
      .object({
        currentPassword: z.string().min(1),
        code: z.string().length(6).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }

    const user = db
      .prepare('SELECT password_hash, mfa_enabled, mfa_secret FROM users WHERE id = ?')
      .get(req.auth!.userId) as
      | { password_hash: string; mfa_enabled: number; mfa_secret: string | null }
      | undefined;

    if (!user || !verifyPassword(parsed.data.currentPassword, user.password_hash)) {
      return res.status(401).json({ error: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect.' });
    }

    if (user.mfa_enabled && user.mfa_secret) {
      if (!parsed.data.code || !verifyTotpCode(user.mfa_secret, parsed.data.code)) {
        return res.status(400).json({ error: 'INVALID_MFA_CODE', message: 'Valid 6-digit MFA code required to disable MFA.' });
      }
    }

    db.prepare(
      "UPDATE users SET mfa_enabled = 0, mfa_secret = NULL, updated_at = datetime('now') WHERE id = ?"
    ).run(req.auth!.userId);

    writeAuditLog(db, {
      actorUserId: req.auth!.userId,
      actorRole: req.auth!.role,
      action: 'MFA_DISABLED',
      entityType: 'user',
      entityId: req.auth!.userId,
      natureOfChange: 'Disabled TOTP Two-Factor Authentication on non-merchant account',
      ipAddress: req.ip,
    });

    return res.json({ mfaEnabled: false });
  });

  // Verifies Pi SDK user access token via official Pi /v2/me endpoint
  router.post('/pi-verify', requireAuth, async (req, res) => {
    const parsed = z.object({ accessToken: z.string().min(10) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }
    try {
      const piUser = await piClient.verifyUserAccessToken(parsed.data.accessToken);
      db.prepare(
        "UPDATE users SET pi_uid = ?, pi_username = ?, updated_at = datetime('now') WHERE id = ?"
      ).run(piUser.uid, piUser.username, req.auth!.userId);

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'PI_ACCOUNT_LINKED',
        entityType: 'user',
        entityId: req.auth!.userId,
        natureOfChange: `Verified Pi Network identity @${piUser.username} via ${piClient.getMode()}`,
        metadata: { piUid: piUser.uid, piUsername: piUser.username, mode: piClient.getMode() },
        ipAddress: req.ip,
      });

      return res.json({
        linked: true,
        piUid: piUser.uid,
        piUsername: piUser.username,
        mode: piClient.getMode(),
      });
    } catch (err) {
      return res.status(400).json({
        error: 'PI_VERIFICATION_FAILED',
        message: err instanceof Error ? err.message : 'Unable to verify Pi token',
      });
    }
  });

  return router;
}
