import { Router } from 'express';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  consumeMfaRecoveryCode,
  countRemainingRecoveryCodes,
  decryptMfaSecret,
  encryptMfaSecret,
  generateMfaRecoveryCodes,
  generateOpaqueToken,
  generateTotpSecret,
  hashMfaRecoveryCodes,
  hashPassword,
  hmacSha256Hex,
  isSafeHttpUrl,
  sha256Hex,
  validatePasswordStrength,
  verifyPassword,
  verifyTotpCodeWithStep,
} from '../../../../packages/security/src/crypto.ts';
import { PiNetworkClient } from '../../../../packages/payment-core/src/pi-network-client.ts';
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
import QRCode from 'qrcode';
import { loadRuntimeConfig } from '../config/env.ts';
import {
  createRateLimiter,
  generateSessionCsrfToken,
  getIdleSessionPolicy,
  requireAuth,
  writeAuditLog,
} from '../middleware/security.ts';
import { createWebAuthnRouter } from './webauthn.ts';

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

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

function createPiOauthMfaPendingToken(
  payloadData: { userId: string; piUid: string; piUsername: string; piWalletAddress: string | null },
  sessionSecret: string
): string {
  const envelope = Buffer.from(
    JSON.stringify({
      ...payloadData,
      exp: Math.floor(Date.now() / 1000) + 300,
      nonce: generateOpaqueToken(12),
    }),
    'utf8'
  ).toString('base64url');
  const sig = hmacSha256Hex(sessionSecret, `piomfa:${envelope}`);
  return `${envelope}.${sig}`;
}

function verifyPiOauthMfaPendingToken(
  token: string,
  sessionSecret: string
): {
  valid: boolean;
  userId?: string;
  piUid?: string;
  piUsername?: string;
  piWalletAddress?: string | null;
} {
  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false };
  const [envelope, sig] = parts;
  if (!envelope || !sig) return { valid: false };
  const expectedSig = hmacSha256Hex(sessionSecret, `piomfa:${envelope}`);
  if (!timingSafeHexEqual(sig, expectedSig)) {
    return { valid: false };
  }
  try {
    const rawJson = Buffer.from(envelope, 'base64url').toString('utf8');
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
    if (data.confirmPassword !== undefined && data.confirmPassword !== data.password) {
      return res.status(400).json({ error: 'PASSWORD_MISMATCH', message: 'Passwords do not match.' });
    }

    const pwCheck = validatePasswordStrength(data.password);
    if (!pwCheck.valid) {
      return res.status(400).json({ error: 'WEAK_PASSWORD', message: pwCheck.reason });
    }

    const normalizedEmail = data.email.trim().toLowerCase();
    if (isInternalPiOauthEmail(normalizedEmail)) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Please provide a valid external email address.' });
    }

    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
    if (existing) {
      return res.status(409).json({ error: 'EMAIL_EXISTS', message: 'An account with this email already exists' });
    }

    if (data.websiteUrl && data.websiteUrl.trim()) {
      const urlCheck = isSafeHttpUrl(data.websiteUrl);
      if (!urlCheck.valid) {
        return res.status(400).json({ error: 'INVALID_WEBSITE_URL', message: urlCheck.reason });
      }
    }

    let role: UserRole = UserRole.BUYER;
    if (data.accountType === 'MERCHANT') {
      if (!data.businessName) {
        return res.status(400).json({ error: 'BUSINESS_NAME_REQUIRED', message: 'Business or seller name is required for merchant registration' });
      }
      role = UserRole.MERCHANT;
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
        recoveryCodesRemaining: 0,
        hasPassword: true,
        piUid: null,
        piUsername: null,
        piWalletAddress: null,
        piLinkedAt: null,
        merchantId,
      },
      csrfToken,
      idlePolicy: getIdleSessionPolicy(db),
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

  router.post('/forgot-password', authLimiter, (req, res) => {
    const parsed = z.object({ email: z.string().email().max(254) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Enter a valid email address.' });
    }

    const cfg = loadRuntimeConfig();
    const normalizedEmail = parsed.data.email.trim().toLowerCase();
    const genericMessage =
      'If an active account exists for that email, a password reset link or code has been prepared.';

    if (isInternalPiOauthEmail(normalizedEmail)) {
      return res.json({ requested: true, emailDeliveryConfigured: false, message: genericMessage });
    }

    const user = db
      .prepare('SELECT id, role, status FROM users WHERE email = ?')
      .get(normalizedEmail) as { id: string; role: string; status: string } | undefined;

    if (!user || user.status !== 'ACTIVE') {
      return res.json({ requested: true, emailDeliveryConfigured: false, message: genericMessage });
    }

    const rawResetToken = generateOpaqueToken(24);
    const tokenHash = sha256Hex(rawResetToken);
    const resetId = `pwr_${crypto.randomUUID().replace(/-/g, '')}`;

    db.transaction(() => {
      db.prepare("UPDATE password_reset_tokens SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL").run(
        user.id
      );
      db.prepare(
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at)
         VALUES (?, ?, ?, datetime('now', '+30 minutes'))`
      ).run(resetId, user.id, tokenHash);

      writeAuditLog(db, {
        actorUserId: user.id,
        actorRole: user.role,
        action: 'PASSWORD_RESET_REQUESTED',
        entityType: 'user',
        entityId: user.id,
        natureOfChange: 'Generated single-use 30-minute password reset token',
        ipAddress: req.ip,
      });
    })();

    return res.json({
      requested: true,
      emailDeliveryConfigured: false,
      message: genericMessage,
      resetTokenPreview: !cfg.isProduction ? rawResetToken : undefined,
    });
  });

  router.post('/reset-password', authLimiter, (req, res) => {
    const parsed = z
      .object({
        token: z.string().min(16).max(256),
        newPassword: z.string().min(8).max(128),
        confirmPassword: z.string().min(8).max(128),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }

    if (parsed.data.confirmPassword !== parsed.data.newPassword) {
      return res.status(400).json({ error: 'PASSWORD_MISMATCH', message: 'Passwords do not match.' });
    }

    const pwCheck = validatePasswordStrength(parsed.data.newPassword);
    if (!pwCheck.valid) {
      return res.status(400).json({ error: 'WEAK_PASSWORD', message: pwCheck.reason });
    }

    const tokenHash = sha256Hex(parsed.data.token.trim());
    const resetRow = db
      .prepare(
        `SELECT pr.id, pr.user_id, pr.expires_at, pr.used_at, u.role, u.status
         FROM password_reset_tokens pr
         JOIN users u ON u.id = pr.user_id
         WHERE pr.token_hash = ?`
      )
      .get(tokenHash) as
      | {
          id: string;
          user_id: string;
          expires_at: string;
          used_at: string | null;
          role: string;
          status: string;
        }
      | undefined;

    if (!resetRow || resetRow.used_at || parseSqliteUtcMs(resetRow.expires_at) <= Date.now()) {
      return res.status(400).json({
        error: 'INVALID_OR_EXPIRED_RESET_TOKEN',
        message: 'This password reset token is invalid, expired, or has already been used.',
      });
    }

    if (resetRow.status !== 'ACTIVE') {
      return res.status(403).json({ error: 'ACCOUNT_DISABLED', message: 'Account is suspended or locked.' });
    }

    const newHash = hashPassword(parsed.data.newPassword);
    let consumed = false;
    db.transaction(() => {
      const consumeRes = db
        .prepare("UPDATE password_reset_tokens SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL")
        .run(resetRow.id);
      if (consumeRes.changes === 0) return;
      consumed = true;

      db.prepare(
        "UPDATE users SET password_hash = ?, failed_login_attempts = 0, locked_until = NULL, updated_at = datetime('now') WHERE id = ?"
      ).run(newHash, resetRow.user_id);

      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(resetRow.user_id);

      writeAuditLog(db, {
        actorUserId: resetRow.user_id,
        actorRole: resetRow.role,
        action: 'PASSWORD_RESET_COMPLETED',
        entityType: 'user',
        entityId: resetRow.user_id,
        natureOfChange: 'Reset account password and revoked all existing sessions',
        ipAddress: req.ip,
      });
    })();

    if (!consumed) {
      return res.status(400).json({
        error: 'INVALID_OR_EXPIRED_RESET_TOKEN',
        message: 'This password reset token has already been used.',
      });
    }

    res.clearCookie('ptc_session', { path: '/' });
    return res.json({
      reset: true,
      message: 'Your password has been updated and older sessions have been signed out. Please sign in now.',
    });
  });

  router.post('/login', authLimiter, (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }

    const normalizedEmail = parsed.data.email.trim().toLowerCase();
    if (isInternalPiOauthEmail(normalizedEmail)) {
      return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
    }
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
        }
      | undefined;

    if (!user || !user.password_hash) {
      return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
    }

    if (user.status !== 'ACTIVE') {
      return res.status(403).json({ error: 'ACCOUNT_DISABLED', message: 'Account is suspended or locked' });
    }

    if (user.locked_until && parseSqliteUtcMs(user.locked_until) > Date.now()) {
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
        const rec = consumeMfaRecoveryCode(user.mfa_recovery_codes_json, candidateRecovery);
        if (!rec.valid || !rec.updatedJson) {
          return res.status(401).json({
            error: 'INVALID_RECOVERY_CODE',
            message: 'Invalid or already used MFA recovery code.',
          });
        }
        updatedRecoveryJson = rec.updatedJson;
        remainingRecoveryCodes = rec.remaining;
        recoveryCodeUsed = true;
      } else {
        const plainSecret = decryptMfaSecret(user.mfa_secret);
        const stepCheck =
          plainSecret && candidateTotp
            ? verifyTotpCodeWithStep(plainSecret, candidateTotp, user.mfa_last_used_step)
            : { valid: false, matchedStep: null };

        if (stepCheck.replayed) {
          return res.status(401).json({
            error: 'MFA_CODE_REPLAYED',
            message: 'This 6-digit authenticator code has already been used. Wait for the next code and try again.',
          });
        }
        if (!stepCheck.valid || stepCheck.matchedStep === null) {
          return res.status(401).json({
            error: 'MFA_REQUIRED',
            message: 'Valid 6-digit authenticator MFA code or recovery code required',
          });
        }
        nextMfaLastStep = stepCheck.matchedStep;
      }
    }

    const sessionToken = generateOpaqueToken(32);
    const sessionId = `ses_${crypto.randomUUID().replace(/-/g, '')}`;
    const csrfToken = generateSessionCsrfToken(sessionId);

    db.transaction(() => {
      if (updatedRecoveryJson !== null) {
        db.prepare(
          "UPDATE users SET failed_login_attempts = 0, locked_until = NULL, mfa_recovery_codes_json = ?, updated_at = datetime('now') WHERE id = ?"
        ).run(updatedRecoveryJson, user.id);

        writeAuditLog(db, {
          actorUserId: user.id,
          actorRole: user.role,
          action: 'MFA_RECOVERY_CODE_USED',
          entityType: 'user',
          entityId: user.id,
          metadata: { remainingRecoveryCodes },
          ipAddress: req.ip,
        });
      } else if (nextMfaLastStep !== user.mfa_last_used_step && nextMfaLastStep !== null) {
        db.prepare(
          "UPDATE users SET failed_login_attempts = 0, locked_until = NULL, mfa_last_used_step = ?, updated_at = datetime('now') WHERE id = ?"
        ).run(nextMfaLastStep, user.id);
      } else {
        db.prepare(
          "UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_at = datetime('now') WHERE id = ?"
        ).run(user.id);
      }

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
        natureOfChange: recoveryCodeUsed
          ? `Password + 2FA recovery code authentication succeeded (${user.role})`
          : `Password authentication succeeded (${user.role})`,
        ipAddress: req.ip,
      });
    })();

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
        recoveryCodesRemaining: remainingRecoveryCodes,
        hasPassword: true,
        piUid: user.pi_uid,
        piUsername: user.pi_username,
        piWalletAddress: user.pi_wallet_address,
        piLinkedAt: user.pi_linked_at ?? null,
        merchantId: user.merchant_id || undefined,
      },
      csrfToken,
      idlePolicy: getIdleSessionPolicy(db),
    });
  });

  router.post('/pi-oauth/start', authLimiter, (req, res) => {
    const parsedBody = z
      .object({
        mode: z.enum(['signin', 'link']).default('signin'),
        reauthPassword: z.string().min(1).max(128).optional(),
        mfaCode: z.string().max(32).optional(),
      })
      .safeParse(req.body || {});
    if (!parsedBody.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsedBody.error.flatten() });
    }

    const mode = parsedBody.data.mode;
    const cfg = loadRuntimeConfig();
    let linkUserId = '';

    if (mode === 'link') {
      if (!req.auth) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Sign in before linking a Pi account.' });
      }
      const userRow = db
        .prepare('SELECT id, password_hash, mfa_enabled, mfa_secret FROM users WHERE id = ?')
        .get(req.auth.userId) as
        | { id: string; password_hash: string | null; mfa_enabled: number; mfa_secret: string | null }
        | undefined;
      if (!userRow) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User account not found.' });
      }

      let recentlyVerified = false;
      if (req.auth.sessionId) {
        const sess = db
          .prepare('SELECT created_at, webauthn_verified_at FROM sessions WHERE id = ?')
          .get(req.auth.sessionId) as { created_at: string; webauthn_verified_at: string | null } | undefined;
        const createdMs = parseSqliteUtcMs(sess?.created_at);
        const stepUpMs = parseSqliteUtcMs(sess?.webauthn_verified_at);
        recentlyVerified =
          (Number.isFinite(createdMs) && Date.now() - createdMs <= 15 * 60 * 1000) ||
          (Number.isFinite(stepUpMs) && Date.now() - stepUpMs <= 15 * 60 * 1000);
      }

      if (!recentlyVerified) {
        let reauthOk = false;
        if (parsedBody.data.reauthPassword && userRow.password_hash) {
          reauthOk = verifyPassword(parsedBody.data.reauthPassword, userRow.password_hash);
        } else if (parsedBody.data.mfaCode && userRow.mfa_enabled && userRow.mfa_secret) {
          const plain = decryptMfaSecret(userRow.mfa_secret);
          if (plain) {
            reauthOk = verifyTotpCodeWithStep(plain, parsedBody.data.mfaCode).valid;
          }
        }
        if (!reauthOk) {
          return res.status(403).json({
            error: 'STEP_UP_VERIFICATION_REQUIRED',
            message: 'Confirm your password, authenticator code, or biometric passkey before linking a Pi account.',
          });
        }
      }
      linkUserId = req.auth.userId;
    }

    const clientId =
      cfg.piOauthClientId ||
      (!cfg.isProduction && piClient.isSandboxHarnessActive() ? 'sandbox_trade_connect_pi' : '');

    if (!clientId) {
      return res.status(503).json({
        error: 'PI_OAUTH_NOT_CONFIGURED',
        message: 'Pi OAuth Client ID is not configured on the server.',
      });
    }

    const state = generateOpaqueToken(24);
    const issuedAt = Math.floor(Date.now() / 1000);
    const cookiePayload =
      mode === 'link'
        ? `${state}.${issuedAt}.link.${linkUserId}`
        : `${state}.${issuedAt}`;
    const sig = hmacSha256Hex(cfg.cookieSecret, cookiePayload);

    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie('ptc_pi_oauth_state', `${cookiePayload}.${sig}`, {
      httpOnly: true,
      sameSite: 'lax',
      secure: cfg.isProduction && isHttps,
      path: '/',
      maxAge: 600_000,
    });

    const redirectUri = `${cfg.appUrl}/signin/callback`;
    const authorizeUrl =
      `${OFFICIAL_PI_OAUTH_AUTHORIZE_URL}` +
      `?response_type=token` +
      `&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&scope=${encodeURIComponent(OFFICIAL_PI_OAUTH_SCOPES)}` +
      `&state=${encodeURIComponent(state)}`;

    return res.json({
      authorizeUrl,
      state,
      redirectUri,
      mode,
    });
  });

  router.post('/pi-oauth/callback', authLimiter, async (req, res) => {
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
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }

    const cfg = loadRuntimeConfig();
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';

    let piUid = '';
    let piUsername = '';
    let piWalletAddress: string | null = null;
    let challengeTokenToConsume: string | null = null;

    if ('mfaChallengeToken' in parsed.data) {
      const ticket = verifyPiOauthMfaPendingToken(parsed.data.mfaChallengeToken, cfg.sessionSecret);
      if (!ticket.valid || !ticket.userId || !ticket.piUid || !ticket.piUsername) {
        return res.status(401).json({
          error: 'INVALID_OAUTH_STATE',
          message: 'Pi verification challenge expired or invalid. Please sign in with Pi again.',
        });
      }
      piUid = ticket.piUid;
      piUsername = ticket.piUsername;
      piWalletAddress = ticket.piWalletAddress ?? null;
      challengeTokenToConsume = parsed.data.mfaChallengeToken;
    } else {
      const rawStateCookie = req.cookies?.ptc_pi_oauth_state as string | undefined;
      res.clearCookie('ptc_pi_oauth_state', {
        httpOnly: true,
        sameSite: 'lax',
        secure: cfg.isProduction && isHttps,
        path: '/',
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
        signedBase && Number.isFinite(issuedAt) ? hmacSha256Hex(cfg.cookieSecret, signedBase) : '';

      const stateValid =
        Boolean(signedBase) &&
        Boolean(cookieState) &&
        Boolean(incomingState) &&
        Boolean(sig) &&
        Number.isFinite(issuedAt) &&
        issuedAt <= nowSec + 30 &&
        nowSec - issuedAt <= 600 &&
        timingSafeHexEqual(sig, expectedSig) &&
        timingSafeHexEqual(cookieState, incomingState);

      if (!stateValid) {
        return res.status(403).json({
          error: 'INVALID_OAUTH_STATE',
          message: 'Invalid or expired Pi sign-in state. Please try signing in again.',
        });
      }

      const stateConsumeHash = sha256Hex(cookieState);
      const consumeRes = db
        .prepare(
          `INSERT OR IGNORE INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
           VALUES (?, 'pi_oauth_state', 200, '{}')`
        )
        .run(`pi_oauth_state:${stateConsumeHash}`);

      if (consumeRes.changes === 0) {
        return res.status(403).json({
          error: 'INVALID_OAUTH_STATE',
          message: 'Pi sign-in state has already been used. Please initiate sign-in again.',
        });
      }

      if ('error' in parsed.data) {
        const safeError = parsed.data.error.replace(/[\r\n]/g, ' ').slice(0, 120);
        const safeDesc = (parsed.data.errorDescription || '').replace(/[\r\n]/g, ' ').slice(0, 240);
        writeAuditLog(db, {
          action: 'PI_OAUTH_PROVIDER_ERROR',
          entityType: 'oauth',
          entityId: stateConsumeHash.slice(0, 24),
          natureOfChange: `Pi OAuth authorization returned error (${safeError})`,
          metadata: { error: safeError, description: safeDesc || undefined, mode: oauthMode },
          ipAddress: req.ip,
        });
        return res.status(400).json({
          error: 'PI_OAUTH_PROVIDER_ERROR',
          stateValidated: true,
          mode: oauthMode,
          message: `Pi Network authorization was cancelled or denied (${safeDesc || safeError}).`,
        });
      }

      let piUser: { uid: string; username: string; wallet_address?: string };
      try {
        piUser = await piClient.verifyUserAccessToken(parsed.data.accessToken);
      } catch (err) {
        return res.status(401).json({
          error: 'INVALID_PI_TOKEN',
          message: err instanceof Error ? err.message : 'Unable to verify Pi access token',
        });
      }

      piUid = (piUser.uid || '').trim();
      piUsername = (piUser.username || '').trim();
      piWalletAddress = piUser.wallet_address?.trim() || null;
      if (!piUid || !piUsername) {
        return res.status(401).json({
          error: 'INVALID_PI_PROFILE',
          message: 'Pi Network did not return a valid Pioneer profile.',
        });
      }

      if (oauthMode === 'link') {
        if (!req.auth || req.auth.userId !== linkUserId) {
          return res.status(403).json({
            error: 'SESSION_MISMATCH',
            message: 'Please remain signed into your account while linking your Pi identity.',
          });
        }

        const conflict = db
          .prepare('SELECT id FROM users WHERE pi_uid = ? AND id != ?')
          .get(piUid, req.auth.userId) as { id: string } | undefined;
        if (conflict) {
          return res.status(409).json({
            error: 'PI_IDENTITY_ALREADY_LINKED',
            message: 'This Pi Network identity is already linked to another account.',
          });
        }

        db.transaction(() => {
          db.prepare(
            `UPDATE users
             SET pi_uid = ?, pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
                 pi_linked_at = COALESCE(pi_linked_at, datetime('now')), updated_at = datetime('now')
             WHERE id = ?`
          ).run(piUid, piUsername, piWalletAddress, req.auth!.userId);

          writeAuditLog(db, {
            actorUserId: req.auth!.userId,
            actorRole: req.auth!.role,
            action: 'PI_ACCOUNT_LINKED',
            entityType: 'user',
            entityId: req.auth!.userId,
            natureOfChange: `Linked Pi Network identity @${piUsername} via OAuth (${piClient.getMode()})`,
            metadata: { piUid, piUsername, mode: piClient.getMode() },
            ipAddress: req.ip,
          });
        })();

        const updatedRow = db
          .prepare(
            `SELECT u.id, u.email, u.full_name, u.role, u.email_verified, u.mfa_enabled, u.mfa_recovery_codes_json,
                    u.pi_uid, u.pi_username, u.pi_wallet_address, u.pi_linked_at,
                    (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                    m.id as merchant_id, m.business_name, m.verification_status, m.plan_tier
             FROM users u
             LEFT JOIN merchants m ON m.user_id = u.id
             WHERE u.id = ?`
          )
          .get(req.auth.userId) as Record<string, unknown> | undefined;

        return res.json({
          linked: true,
          mode: 'link',
          csrfToken: req.auth.csrfToken,
          idlePolicy: getIdleSessionPolicy(db),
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

    const existing = db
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
      .get(piUid) as
      | {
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
      | undefined;

    if (existing && existing.status !== 'ACTIVE') {
      return res.status(403).json({ error: 'ACCOUNT_DISABLED', message: 'Account is suspended or locked' });
    }

    if (existing && existing.locked_until && parseSqliteUtcMs(existing.locked_until) > Date.now()) {
      return res.status(429).json({
        error: 'ACCOUNT_TEMPORARILY_LOCKED',
        message: 'Too many failed attempts. Please wait 15 minutes before trying again.',
      });
    }

    if (
      existing &&
      (existing.role === UserRole.SUPER_ADMIN ||
        existing.role === UserRole.MERCHANT ||
        (existing.role === UserRole.ADMIN && normalizePublicEmail(existing.email) !== null))
    ) {
      return res.status(403).json({
        error: 'PRIVILEGED_AUTH_REQUIRED',
        message:
          'Merchant, Admin, and Super Admin accounts must sign in using their email, password, and 2FA credentials.',
      });
    }

    let nextMfaStep: number | null = existing?.mfa_last_used_step ?? null;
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
        const resRec = consumeMfaRecoveryCode(existing.mfa_recovery_codes_json, candidateRecovery);
        if (!resRec.valid || !resRec.updatedJson) {
          return res.status(401).json({
            error: 'INVALID_RECOVERY_CODE',
            message: 'Invalid or already used MFA recovery code.',
          });
        }
        updatedRecoveryJson = resRec.updatedJson;
        remainingRecoveryCodes = resRec.remaining;
      } else {
        const plainSecret = decryptMfaSecret(existing.mfa_secret);
        const stepCheck =
          plainSecret && candidateTotp
            ? verifyTotpCodeWithStep(plainSecret, candidateTotp, existing.mfa_last_used_step)
            : { valid: false, matchedStep: null };
        if (stepCheck.replayed) {
          return res.status(401).json({
            error: 'MFA_CODE_REPLAYED',
            message: 'This 6-digit authenticator code has already been used. Wait for the next code and try again.',
          });
        }
        if (!stepCheck.valid || stepCheck.matchedStep === null) {
          const mfaChallengeToken = createPiOauthMfaPendingToken(
            { userId: existing.id, piUid, piUsername, piWalletAddress },
            cfg.sessionSecret
          );
          return res.status(401).json({
            error: 'MFA_REQUIRED',
            message: 'Valid 6-digit authenticator MFA code or recovery code required',
            mfaChallengeToken,
          });
        }
        nextMfaStep = stepCheck.matchedStep;
      }
    }

    if (challengeTokenToConsume) {
      const chHash = sha256Hex(challengeTokenToConsume);
      const chConsume = db
        .prepare(
          `INSERT OR IGNORE INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
           VALUES (?, 'pi_oauth_mfa_ticket', 200, '{}')`
        )
        .run(`pi_oauth_mfa:${chHash}`);
      if (chConsume.changes === 0) {
        return res.status(401).json({
          error: 'INVALID_OAUTH_STATE',
          message: 'Pi verification challenge already used. Please sign in with Pi again.',
        });
      }
    }

    const isNewUser = !existing;
    const userId = existing ? existing.id : `usr_${crypto.randomUUID().replace(/-/g, '')}`;
    const role: UserRole = existing ? existing.role : UserRole.BUYER;
    const fullName = existing ? existing.full_name : `@${piUsername}`;
    const email = existing ? normalizePublicEmail(existing.email) : null;
    const emailVerified = existing ? Boolean(existing.email_verified) : false;
    const mfaEnabled = existing ? Boolean(existing.mfa_enabled) : false;
    const hasPassword = existing ? Boolean(existing.has_password) : false;
    const finalWalletAddress = piWalletAddress ?? existing?.pi_wallet_address ?? null;

    const sessionToken = generateOpaqueToken(32);
    const sessionId = `ses_${crypto.randomUUID().replace(/-/g, '')}`;
    const csrfToken = generateSessionCsrfToken(sessionId);

    db.transaction(() => {
      if (existing) {
        db.prepare(
          `UPDATE users
           SET pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
               pi_linked_at = COALESCE(pi_linked_at, datetime('now')),
               mfa_last_used_step = COALESCE(?, mfa_last_used_step),
               mfa_recovery_codes_json = COALESCE(?, mfa_recovery_codes_json),
               updated_at = datetime('now')
           WHERE id = ?`
        ).run(piUsername, piWalletAddress, nextMfaStep, updatedRecoveryJson, userId);

        if (updatedRecoveryJson !== null) {
          writeAuditLog(db, {
            actorUserId: userId,
            actorRole: role,
            action: 'MFA_RECOVERY_CODE_USED',
            entityType: 'user',
            entityId: userId,
            metadata: { remainingRecoveryCodes },
            ipAddress: req.ip,
          });
        }
      } else {
        db.prepare(
          `INSERT INTO users (id, email, password_hash, role, full_name, email_verified, pi_uid, pi_username, pi_wallet_address, pi_linked_at)
           VALUES (?, ?, '', 'BUYER', ?, 0, ?, ?, ?, datetime('now'))`
        ).run(userId, formatInternalPiOauthEmail(piUid), fullName, piUid, piUsername, piWalletAddress);

        db.prepare(`INSERT INTO buyer_profiles (id, user_id, default_region) VALUES (?, ?, 'GLOBAL')`).run(
          `buy_${crypto.randomUUID().replace(/-/g, '')}`,
          userId
        );
      }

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

      writeAuditLog(db, {
        actorUserId: userId,
        actorRole: role,
        action: 'PI_OAUTH_LOGIN_SUCCEEDED',
        entityType: 'user',
        entityId: userId,
        natureOfChange: isNewUser
          ? `Provisioned Pi OAuth buyer account (@${piUsername}) via ${piClient.getMode()}`
          : `Authenticated existing ${role} via Pi OAuth (@${piUsername})`,
        metadata: { piUid, piUsername, isNewUser, mode: piClient.getMode() },
        ipAddress: req.ip,
      });
    })();

    res.cookie('ptc_session', sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production' && isHttps,
      path: '/',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    return res.json({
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
      isNewUser,
      mode: 'signin',
      idlePolicy: getIdleSessionPolicy(db),
    });
  });

  router.post('/pi-sdk-login', authLimiter, async (req, res) => {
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
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }

    const cfg = loadRuntimeConfig();
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';

    let piUid = '';
    let piUsername = '';
    let piWalletAddress: string | null = null;
    let challengeTokenToConsume: string | null = null;

    if ('mfaChallengeToken' in parsed.data) {
      const ticket = verifyPiOauthMfaPendingToken(parsed.data.mfaChallengeToken, cfg.sessionSecret);
      if (!ticket.valid || !ticket.userId || !ticket.piUid || !ticket.piUsername) {
        return res.status(401).json({
          error: 'INVALID_OAUTH_STATE',
          message: 'Pi verification challenge expired or invalid. Please tap Sign in with Pi Browser again.',
        });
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
        return res.status(401).json({
          error: 'INVALID_PI_TOKEN',
          message: err instanceof Error ? err.message : 'Unable to verify Pi access token',
        });
      }

      piUid = (piUser.uid || '').trim();
      piUsername = (piUser.username || '').trim();
      piWalletAddress = piUser.wallet_address?.trim() || null;
      if (!piUid || !piUsername) {
        return res.status(401).json({
          error: 'INVALID_PI_PROFILE',
          message: 'Pi Network did not return a valid Pioneer profile.',
        });
      }
    }

    const existing = db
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
      .get(piUid) as
      | {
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
      | undefined;

    if (existing && existing.status !== 'ACTIVE') {
      return res.status(403).json({ error: 'ACCOUNT_DISABLED', message: 'Account is suspended or locked' });
    }

    if (existing && existing.locked_until && parseSqliteUtcMs(existing.locked_until) > Date.now()) {
      return res.status(429).json({
        error: 'ACCOUNT_TEMPORARILY_LOCKED',
        message: 'Too many failed attempts. Please wait 15 minutes before trying again.',
      });
    }

    if (
      existing &&
      (existing.role === UserRole.SUPER_ADMIN ||
        existing.role === UserRole.MERCHANT ||
        (existing.role === UserRole.ADMIN && normalizePublicEmail(existing.email) !== null))
    ) {
      return res.status(403).json({
        error: 'PRIVILEGED_AUTH_REQUIRED',
        message:
          'Merchant, Admin, and Super Admin accounts must sign in using their email, password, and 2FA credentials.',
      });
    }

    let nextMfaStep: number | null = existing?.mfa_last_used_step ?? null;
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
        const resRec = consumeMfaRecoveryCode(existing.mfa_recovery_codes_json, candidateRecovery);
        if (!resRec.valid || !resRec.updatedJson) {
          return res.status(401).json({
            error: 'INVALID_RECOVERY_CODE',
            message: 'Invalid or already used MFA recovery code.',
          });
        }
        updatedRecoveryJson = resRec.updatedJson;
        remainingRecoveryCodes = resRec.remaining;
      } else {
        const plainSecret = decryptMfaSecret(existing.mfa_secret);
        const stepCheck =
          plainSecret && candidateTotp
            ? verifyTotpCodeWithStep(plainSecret, candidateTotp, existing.mfa_last_used_step)
            : { valid: false, matchedStep: null };
        if (stepCheck.replayed) {
          return res.status(401).json({
            error: 'MFA_CODE_REPLAYED',
            message: 'This 6-digit authenticator code has already been used. Wait for the next code and try again.',
          });
        }
        if (!stepCheck.valid || stepCheck.matchedStep === null) {
          const mfaChallengeToken = createPiOauthMfaPendingToken(
            { userId: existing.id, piUid, piUsername, piWalletAddress },
            cfg.sessionSecret
          );
          return res.status(401).json({
            error: 'MFA_REQUIRED',
            message: 'Valid 6-digit authenticator MFA code or recovery code required',
            mfaChallengeToken,
          });
        }
        nextMfaStep = stepCheck.matchedStep;
      }
    }

    if (challengeTokenToConsume) {
      const chHash = sha256Hex(challengeTokenToConsume);
      const chConsume = db
        .prepare(
          `INSERT OR IGNORE INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
           VALUES (?, 'pi_sdk_mfa_ticket', 200, '{}')`
        )
        .run(`pi_sdk_mfa:${chHash}`);
      if (chConsume.changes === 0) {
        return res.status(401).json({
          error: 'INVALID_OAUTH_STATE',
          message: 'Pi verification challenge already used. Please tap Sign in with Pi Browser again.',
        });
      }
    }

    const isNewUser = !existing;
    const userId = existing ? existing.id : `usr_${crypto.randomUUID().replace(/-/g, '')}`;
    const role: UserRole = existing ? existing.role : UserRole.BUYER;
    const fullName = existing ? existing.full_name : `@${piUsername}`;
    const email = existing ? normalizePublicEmail(existing.email) : null;
    const emailVerified = existing ? Boolean(existing.email_verified) : false;
    const mfaEnabled = existing ? Boolean(existing.mfa_enabled) : false;
    const hasPassword = existing ? Boolean(existing.has_password) : false;
    const finalWalletAddress = piWalletAddress ?? existing?.pi_wallet_address ?? null;

    const sessionToken = generateOpaqueToken(32);
    const sessionId = `ses_${crypto.randomUUID().replace(/-/g, '')}`;
    const csrfToken = generateSessionCsrfToken(sessionId);

    db.transaction(() => {
      if (existing) {
        db.prepare(
          `UPDATE users
           SET pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
               pi_linked_at = COALESCE(pi_linked_at, datetime('now')),
               mfa_last_used_step = COALESCE(?, mfa_last_used_step),
               mfa_recovery_codes_json = COALESCE(?, mfa_recovery_codes_json),
               updated_at = datetime('now')
           WHERE id = ?`
        ).run(piUsername, piWalletAddress, nextMfaStep, updatedRecoveryJson, userId);

        if (updatedRecoveryJson !== null) {
          writeAuditLog(db, {
            actorUserId: userId,
            actorRole: role,
            action: 'MFA_RECOVERY_CODE_USED',
            entityType: 'user',
            entityId: userId,
            metadata: { remainingRecoveryCodes },
            ipAddress: req.ip,
          });
        }
      } else {
        db.prepare(
          `INSERT INTO users (id, email, password_hash, role, full_name, email_verified, pi_uid, pi_username, pi_wallet_address, pi_linked_at)
           VALUES (?, ?, '', 'BUYER', ?, 0, ?, ?, ?, datetime('now'))`
        ).run(userId, formatInternalPiOauthEmail(piUid), fullName, piUid, piUsername, piWalletAddress);

        db.prepare(`INSERT INTO buyer_profiles (id, user_id, default_region) VALUES (?, ?, 'GLOBAL')`).run(
          `buy_${crypto.randomUUID().replace(/-/g, '')}`,
          userId
        );
      }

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

      writeAuditLog(db, {
        actorUserId: userId,
        actorRole: role,
        action: 'PI_SDK_LOGIN_SUCCEEDED',
        entityType: 'user',
        entityId: userId,
        natureOfChange: isNewUser
          ? `Provisioned Pi Browser SDK buyer account (@${piUsername}) via ${piClient.getMode()}`
          : `Authenticated existing ${role} via Pi Browser SDK (@${piUsername})`,
        metadata: { piUid, piUsername, isNewUser, mode: piClient.getMode() },
        ipAddress: req.ip,
      });
    })();

    res.cookie('ptc_session', sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production' && isHttps,
      path: '/',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    return res.json({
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
      isNewUser,
      mode: 'signin',
      authMethod: 'pi_sdk',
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
    if (!req.auth && req.sessionAuthError === 'AUTH_SERVICE_UNAVAILABLE') {
      return res.status(503).json({
        authenticated: false,
        user: null,
        error: 'AUTH_SERVICE_UNAVAILABLE',
        message: 'Unable to verify your active session due to a temporary database error. Please retry shortly.',
      });
    }
    if (!req.auth) {
      return res.json({
        authenticated: false,
        user: null,
        sessionExpiredReason: req.sessionAuthError === 'SESSION_IDLE_EXPIRED' ? 'SESSION_IDLE_EXPIRED' : undefined,
        idlePolicy: getIdleSessionPolicy(db),
      });
    }
    const row = db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.role, u.email_verified, u.mfa_enabled,
                u.mfa_recovery_codes_json, u.pi_uid, u.pi_username, u.pi_wallet_address, u.pi_linked_at,
                (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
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

  router.get('/notifications', requireAuth, (req, res) => {
    const rows = db
      .prepare(
        `SELECT id, category, title, body, is_read, created_at
         FROM notifications
         WHERE user_id = ?
         ORDER BY created_at DESC
         LIMIT 30`
      )
      .all(req.auth!.userId) as Array<{
      id: string;
      category: string;
      title: string;
      body: string;
      is_read: number;
      created_at: string;
    }>;
    const unreadCount = rows.filter((n) => !n.is_read).length;
    return res.json({ notifications: rows, unreadCount });
  });

  router.post('/notifications/:id/read', requireAuth, (req, res) => {
    const info = db
      .prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?')
      .run(req.params.id, req.auth!.userId);
    return res.json({ updated: info.changes > 0 });
  });

  router.post('/notifications/read-all', requireAuth, (req, res) => {
    const info = db
      .prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0')
      .run(req.auth!.userId);
    return res.json({ updatedCount: info.changes });
  });

  router.get('/notifications', requireAuth, (req, res) => {
    const rows = db
      .prepare(
        `SELECT id, category, title, body, is_read, created_at
         FROM notifications
         WHERE user_id = ?
         ORDER BY created_at DESC
         LIMIT 30`
      )
      .all(req.auth!.userId) as Array<{
      id: string;
      category: string;
      title: string;
      body: string;
      is_read: number;
      created_at: string;
    }>;
    const unreadCount = rows.filter((n) => !n.is_read).length;
    return res.json({ notifications: rows, unreadCount });
  });

  router.post('/notifications/:id/read', requireAuth, (req, res) => {
    const info = db
      .prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?')
      .run(req.params.id, req.auth!.userId);
    return res.json({ updated: info.changes > 0 });
  });

  router.post('/notifications/read-all', requireAuth, (req, res) => {
    const info = db
      .prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0')
      .run(req.auth!.userId);
    return res.json({ updatedCount: info.changes });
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
      currentPassword: z.string().min(1).optional(),
      newPassword: z.string().min(8).max(128),
      confirmPassword: z.string().max(128).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }

    if (parsed.data.confirmPassword !== undefined && parsed.data.confirmPassword !== parsed.data.newPassword) {
      return res.status(400).json({ error: 'PASSWORD_MISMATCH', message: 'Passwords do not match.' });
    }

    const pwCheck = validatePasswordStrength(parsed.data.newPassword);
    if (!pwCheck.valid) {
      return res.status(400).json({ error: 'WEAK_PASSWORD', message: pwCheck.reason });
    }

    const user = db
      .prepare('SELECT id, password_hash, role FROM users WHERE id = ?')
      .get(req.auth!.userId) as { id: string; password_hash: string | null; role: string } | undefined;

    if (!user) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User account not found.' });
    }

    if (user.password_hash) {
      if (!parsed.data.currentPassword) {
        return res.status(400).json({
          error: 'CURRENT_PASSWORD_REQUIRED',
          message: 'Current password is required to update password.',
        });
      }
      if (parsed.data.currentPassword === parsed.data.newPassword) {
        return res.status(400).json({
          error: 'PASSWORD_REUSE_BLOCKED',
          message: 'New password must differ from your current password.',
        });
      }
      if (!verifyPassword(parsed.data.currentPassword, user.password_hash)) {
        return res.status(401).json({
          error: 'INVALID_CURRENT_PASSWORD',
          message: 'Current password is incorrect.',
        });
      }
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
        action: user.password_hash ? 'PASSWORD_CHANGED' : 'PASSWORD_SET',
        entityType: 'user',
        entityId: user.id,
        metadata: { revokedOtherSessions },
        ipAddress: req.ip,
      });
    })();

    return res.json({ changed: true, passwordSet: !user.password_hash, revokedOtherSessions });
  });

  router.post('/mfa/setup', authLimiter, requireAuth, async (req, res) => {
    const secret = generateTotpSecret();
    const encryptedPending = encryptMfaSecret(secret);
    db.prepare("UPDATE users SET mfa_pending_secret = ?, updated_at = datetime('now') WHERE id = ?").run(
      encryptedPending,
      req.auth!.userId
    );
    const accountLabel = req.auth!.email || (req.auth!.piUsername ? `@${req.auth!.piUsername}` : req.auth!.userId);
    const otpauthUrl = `otpauth://totp/PI%20TRADE%20CONNECT:${encodeURIComponent(accountLabel)}?secret=${secret}&issuer=PI%20TRADE%20CONNECT`;
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl, { width: 220, margin: 1 });

    writeAuditLog(db, {
      actorUserId: req.auth!.userId,
      actorRole: req.auth!.role,
      action: 'MFA_SETUP_INITIATED',
      entityType: 'user',
      entityId: req.auth!.userId,
      natureOfChange: 'Generated staged encrypted TOTP 2FA authenticator secret & QR provisioning URI',
      ipAddress: req.ip,
    });

    return res.json({ secret, otpauthUrl, qrCodeDataUrl, pendingConfirmation: true });
  });

  router.post('/mfa/enable', authLimiter, requireAuth, (req, res) => {
    const parsed = z.object({ code: z.string().length(6) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }
    const user = db
      .prepare('SELECT mfa_secret, mfa_pending_secret, mfa_last_used_step FROM users WHERE id = ?')
      .get(req.auth!.userId) as
      | { mfa_secret: string | null; mfa_pending_secret: string | null; mfa_last_used_step: number | null }
      | undefined;

    const storedCandidate = user?.mfa_pending_secret || user?.mfa_secret;
    const plainSecret = decryptMfaSecret(storedCandidate);
    if (!plainSecret) {
      return res.status(400).json({
        error: 'MFA_SETUP_NOT_STARTED',
        message: 'Generate a 2FA QR secret before verifying.',
      });
    }

    const stepRes = verifyTotpCodeWithStep(
      plainSecret,
      parsed.data.code,
      user?.mfa_pending_secret ? null : user?.mfa_last_used_step
    );
    if (stepRes.replayed) {
      return res.status(400).json({
        error: 'MFA_CODE_REPLAYED',
        message: 'That verification code was already used. Wait for the next code.',
      });
    }
    if (!stepRes.valid || stepRes.matchedStep === null) {
      return res.status(400).json({ error: 'INVALID_MFA_CODE', message: 'Invalid 6-digit MFA verification code' });
    }

    const encryptedActive = encryptMfaSecret(plainSecret);
    const recoveryCodes = generateMfaRecoveryCodes(10);
    const hashedCodes = hashMfaRecoveryCodes(recoveryCodes);

    db.transaction(() => {
      db.prepare(
        `UPDATE users
         SET mfa_enabled = 1, mfa_secret = ?, mfa_pending_secret = NULL,
             mfa_last_used_step = ?, mfa_recovery_codes_json = ?, updated_at = datetime('now')
         WHERE id = ?`
      ).run(encryptedActive, stepRes.matchedStep, JSON.stringify(hashedCodes), req.auth!.userId);

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'MFA_ENABLED',
        entityType: 'user',
        entityId: req.auth!.userId,
        natureOfChange: 'Enabled encrypted TOTP Two-Factor Authentication with single-use recovery codes',
        ipAddress: req.ip,
      });
    })();

    return res.json({
      mfaEnabled: true,
      mfaSetupRequired: false,
      recoveryCodes,
      recoveryCodesRemaining: recoveryCodes.length,
    });
  });

  router.post('/mfa/recovery-codes/regenerate', authLimiter, requireAuth, (req, res) => {
    const parsed = z
      .object({
        currentPassword: z.string().min(1).optional(),
        code: z.string().length(6).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }

    const user = db
      .prepare('SELECT password_hash, mfa_enabled, mfa_secret, mfa_last_used_step FROM users WHERE id = ?')
      .get(req.auth!.userId) as
      | {
          password_hash: string | null;
          mfa_enabled: number;
          mfa_secret: string | null;
          mfa_last_used_step: number | null;
        }
      | undefined;

    if (!user || !user.mfa_enabled || !user.mfa_secret) {
      return res.status(400).json({
        error: 'MFA_NOT_ENABLED',
        message: 'Enable 2FA before regenerating recovery codes.',
      });
    }

    let verified = false;
    let nextStep: number | null = null;
    if (parsed.data.code) {
      const plain = decryptMfaSecret(user.mfa_secret);
      const resStep = plain
        ? verifyTotpCodeWithStep(plain, parsed.data.code, user.mfa_last_used_step)
        : { valid: false, matchedStep: null };
      if (resStep.replayed) {
        return res.status(401).json({ error: 'MFA_CODE_REPLAYED', message: 'This 6-digit code was already used.' });
      }
      if (!resStep.valid || resStep.matchedStep === null) {
        return res.status(401).json({ error: 'INVALID_MFA_CODE', message: 'Invalid 6-digit authenticator code.' });
      }
      verified = true;
      nextStep = resStep.matchedStep;
    } else if (parsed.data.currentPassword && user.password_hash) {
      if (!verifyPassword(parsed.data.currentPassword, user.password_hash)) {
        return res.status(401).json({ error: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect.' });
      }
      verified = true;
    } else if (req.auth!.sessionId) {
      const sess = db
        .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
        .get(req.auth!.sessionId) as { webauthn_verified_at: string | null } | undefined;
      const stepUpMs = parseSqliteUtcMs(sess?.webauthn_verified_at);
      verified = Number.isFinite(stepUpMs) && Date.now() - stepUpMs <= 15 * 60 * 1000;
    }

    if (!verified) {
      return res.status(403).json({
        error: 'STEP_UP_VERIFICATION_REQUIRED',
        message:
          'Confirm your current password, active 6-digit authenticator code, or biometric passkey to regenerate recovery codes.',
      });
    }

    const recoveryCodes = generateMfaRecoveryCodes(10);
    const hashedCodes = hashMfaRecoveryCodes(recoveryCodes);

    db.transaction(() => {
      db.prepare(
        `UPDATE users
         SET mfa_recovery_codes_json = ?,
             mfa_last_used_step = COALESCE(?, mfa_last_used_step),
             updated_at = datetime('now')
         WHERE id = ?`
      ).run(JSON.stringify(hashedCodes), nextStep, req.auth!.userId);

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'MFA_RECOVERY_CODES_REGENERATED',
        entityType: 'user',
        entityId: req.auth!.userId,
        natureOfChange: 'Regenerated 10 single-use 2FA recovery codes (invalidated prior batch)',
        ipAddress: req.ip,
      });
    })();

    return res.json({ recoveryCodes, recoveryCodesRemaining: recoveryCodes.length });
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
        currentPassword: z.string().min(1).optional(),
        code: z.string().min(6).max(32).optional(),
        recoveryCode: z.string().min(6).max(32).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }

    const user = db
      .prepare(
        'SELECT password_hash, mfa_enabled, mfa_secret, mfa_last_used_step, mfa_recovery_codes_json FROM users WHERE id = ?'
      )
      .get(req.auth!.userId) as
      | {
          password_hash: string | null;
          mfa_enabled: number;
          mfa_secret: string | null;
          mfa_last_used_step: number | null;
          mfa_recovery_codes_json: string | null;
        }
      | undefined;

    if (!user) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User account not found.' });
    }

    if (user.password_hash) {
      if (!parsed.data.currentPassword || !verifyPassword(parsed.data.currentPassword, user.password_hash)) {
        return res.status(401).json({ error: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect.' });
      }
    } else if (!user.mfa_enabled || !user.mfa_secret) {
      let stepUpVerified = false;
      if (req.auth!.sessionId) {
        const sess = db
          .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
          .get(req.auth!.sessionId) as { webauthn_verified_at: string | null } | undefined;
        const verifiedMs = parseSqliteUtcMs(sess?.webauthn_verified_at);
        stepUpVerified = Number.isFinite(verifiedMs) && Date.now() - verifiedMs <= 15 * 60 * 1000;
      }
      if (!stepUpVerified) {
        return res.status(403).json({
          error: 'STEP_UP_VERIFICATION_REQUIRED',
          message: 'Set a password or complete biometric passkey verification before modifying MFA.',
        });
      }
    }

    if (user.mfa_enabled && user.mfa_secret) {
      const candidateRecovery =
        parsed.data.recoveryCode?.trim() ||
        (isLikelyRecoveryCode(parsed.data.code) ? parsed.data.code?.trim() : '');
      const candidateTotp = !candidateRecovery ? parsed.data.code?.trim() || '' : '';

      if (candidateRecovery) {
        const recRes = consumeMfaRecoveryCode(user.mfa_recovery_codes_json, candidateRecovery);
        if (!recRes.valid) {
          return res.status(400).json({
            error: 'INVALID_RECOVERY_CODE',
            message: 'Invalid or already used MFA recovery code.',
          });
        }
      } else {
        const plainSecret = decryptMfaSecret(user.mfa_secret);
        const stepCheck =
          plainSecret && candidateTotp
            ? verifyTotpCodeWithStep(plainSecret, candidateTotp, user.mfa_last_used_step)
            : { valid: false, matchedStep: null };
        if (stepCheck.replayed) {
          return res.status(400).json({
            error: 'MFA_CODE_REPLAYED',
            message: 'This 6-digit code was already used. Wait for the next code.',
          });
        }
        if (!stepCheck.valid) {
          return res.status(400).json({
            error: 'INVALID_MFA_CODE',
            message: 'Valid 6-digit MFA code or recovery code required to disable MFA.',
          });
        }
      }
    }

    db.prepare(
      `UPDATE users
       SET mfa_enabled = 0, mfa_secret = NULL, mfa_pending_secret = NULL,
           mfa_last_used_step = NULL, mfa_recovery_codes_json = NULL, updated_at = datetime('now')
       WHERE id = ?`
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

    return res.json({ mfaEnabled: false, recoveryCodesRemaining: 0 });
  });

  // Verifies Pi SDK user access token via official Pi /v2/me endpoint
  router.post('/pi-verify', requireAuth, async (req, res) => {
    const parsed = z.object({ accessToken: z.string().min(10) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }
    try {
      const piUser = await piClient.verifyUserAccessToken(parsed.data.accessToken);
      const conflictUser = db
        .prepare('SELECT id FROM users WHERE pi_uid = ? AND id != ?')
        .get(piUser.uid, req.auth!.userId) as { id: string } | undefined;

      if (conflictUser) {
        return res.status(409).json({
          error: 'PI_IDENTITY_ALREADY_LINKED',
          message: 'This Pi Network identity is already linked to another account.',
        });
      }

      const walletAddress = piUser.wallet_address?.trim() || null;
      db.prepare(
        `UPDATE users
         SET pi_uid = ?, pi_username = ?, pi_wallet_address = COALESCE(?, pi_wallet_address),
             pi_linked_at = COALESCE(pi_linked_at, datetime('now')), updated_at = datetime('now')
         WHERE id = ?`
      ).run(piUser.uid, piUser.username, walletAddress, req.auth!.userId);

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
        piWalletAddress: walletAddress,
        mode: piClient.getMode(),
      });
    } catch (err) {
      return res.status(400).json({
        error: 'PI_VERIFICATION_FAILED',
        message: err instanceof Error ? err.message : 'Unable to verify Pi token',
      });
    }
  });

  router.post('/pi-unlink', authLimiter, requireAuth, (req, res) => {
    const parsed = z
      .object({
        currentPassword: z.string().min(1).optional(),
        mfaCode: z.string().max(32).optional(),
        recoveryCode: z.string().max(32).optional(),
      })
      .safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }

    const user = db
      .prepare(
        'SELECT id, role, password_hash, mfa_enabled, mfa_secret, mfa_last_used_step, mfa_recovery_codes_json, pi_uid, pi_username FROM users WHERE id = ?'
      )
      .get(req.auth!.userId) as
      | {
          id: string;
          role: string;
          password_hash: string | null;
          mfa_enabled: number;
          mfa_secret: string | null;
          mfa_last_used_step: number | null;
          mfa_recovery_codes_json: string | null;
          pi_uid: string | null;
          pi_username: string | null;
        }
      | undefined;

    if (!user) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User account not found.' });
    }
    if (!user.pi_uid) {
      return res.status(400).json({ error: 'PI_NOT_LINKED', message: 'No Pi account is currently linked.' });
    }

    const passkeyRow = db
      .prepare('SELECT COUNT(*) as c FROM webauthn_credentials WHERE user_id = ?')
      .get(req.auth!.userId) as { c: number } | undefined;
    const hasPassword = Boolean(user.password_hash);
    const hasPasskey = Number(passkeyRow?.c || 0) > 0;
    if (!hasPassword && !hasPasskey) {
      return res.status(400).json({
        error: 'CANNOT_UNLINK_LAST_AUTH_METHOD',
        message:
          'Set an account password or register a biometric passkey before unlinking your Pi identity so you are never locked out.',
      });
    }

    let reauthOk = false;
    let nextStep: number | null = null;
    let updatedRecoveryJson: string | null = null;

    if (parsed.data.currentPassword && user.password_hash) {
      if (!verifyPassword(parsed.data.currentPassword, user.password_hash)) {
        return res.status(401).json({ error: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect.' });
      }
      reauthOk = true;
    } else if ((parsed.data.mfaCode || parsed.data.recoveryCode) && user.mfa_enabled && user.mfa_secret) {
      const candidateRecovery =
        parsed.data.recoveryCode?.trim() ||
        (isLikelyRecoveryCode(parsed.data.mfaCode) ? parsed.data.mfaCode?.trim() : '');
      if (candidateRecovery) {
        const rec = consumeMfaRecoveryCode(user.mfa_recovery_codes_json, candidateRecovery);
        if (!rec.valid || !rec.updatedJson) {
          return res.status(401).json({ error: 'INVALID_RECOVERY_CODE', message: 'Invalid or used recovery code.' });
        }
        updatedRecoveryJson = rec.updatedJson;
        reauthOk = true;
      } else if (parsed.data.mfaCode) {
        const plain = decryptMfaSecret(user.mfa_secret);
        const stepRes = plain
          ? verifyTotpCodeWithStep(plain, parsed.data.mfaCode, user.mfa_last_used_step)
          : { valid: false, matchedStep: null };
        if (!stepRes.valid || stepRes.matchedStep === null) {
          return res.status(401).json({ error: 'INVALID_MFA_CODE', message: 'Invalid 6-digit authenticator code.' });
        }
        nextStep = stepRes.matchedStep;
        reauthOk = true;
      }
    } else if (req.auth!.sessionId) {
      const sess = db
        .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
        .get(req.auth!.sessionId) as { webauthn_verified_at: string | null } | undefined;
      const stepUpMs = parseSqliteUtcMs(sess?.webauthn_verified_at);
      reauthOk = Number.isFinite(stepUpMs) && Date.now() - stepUpMs <= 15 * 60 * 1000;
    }

    if (!reauthOk) {
      return res.status(403).json({
        error: 'STEP_UP_VERIFICATION_REQUIRED',
        message: 'Confirm your password, authenticator code, or biometric passkey to unlink your Pi identity.',
      });
    }

    db.transaction(() => {
      db.prepare(
        `UPDATE users
         SET pi_uid = NULL, pi_username = NULL, pi_wallet_address = NULL, pi_linked_at = NULL,
             mfa_last_used_step = COALESCE(?, mfa_last_used_step),
             mfa_recovery_codes_json = COALESCE(?, mfa_recovery_codes_json),
             updated_at = datetime('now')
         WHERE id = ?`
      ).run(nextStep, updatedRecoveryJson, req.auth!.userId);

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'PI_ACCOUNT_UNLINKED',
        entityType: 'user',
        entityId: req.auth!.userId,
        natureOfChange: `Unlinked Pi Network identity ${user.pi_username ? `@${user.pi_username}` : user.pi_uid}`,
        ipAddress: req.ip,
      });
    })();

    return res.json({ unlinked: true });
  });

  return router;
}
