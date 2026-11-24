import { Router, type Request } from 'express';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { generateOpaqueToken, sha256Hex } from '../../../../packages/security/src/crypto.ts';
import { normalizePublicEmail, UserRole } from '../../../../packages/shared/src/types.ts';
import { createRateLimiter, generateSessionCsrfToken, requireAuth, writeAuditLog } from '../middleware/security.ts';
import { loadRuntimeConfig } from '../config/env.ts';

function resolveWebAuthnContext(req: Request): { rpName: string; rpID: string; expectedOrigin: string } {
  const rpName = 'PI TRADE CONNECT';
  const cfg = loadRuntimeConfig();
  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  const forwardedProto = typeof req.headers['x-forwarded-proto'] === 'string' ? req.headers['x-forwarded-proto'].split(',')[0].trim() : '';
  const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0].trim() : '';
  const host = forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host : 'localhost:3000');
  const proto = forwardedProto || (req.secure ? 'https' : 'http');

  const hasExplicitConfig = Boolean(process.env.WEBAUTHN_ORIGIN?.trim() || process.env.APP_URL?.trim());
  const expectedOrigin =
    process.env.WEBAUTHN_ORIGIN?.trim() ||
    (hasExplicitConfig && cfg.webauthnOrigin ? cfg.webauthnOrigin : '') ||
    originHeader ||
    `${proto}://${host}`;

  let rpID = process.env.WEBAUTHN_RP_ID?.trim() || (hasExplicitConfig && cfg.webauthnRpId ? cfg.webauthnRpId : '') || '';
  if (!rpID) {
    try {
      rpID = new URL(expectedOrigin).hostname;
    } catch {
      rpID = host.split(':')[0] || 'localhost';
    }
  }
  return { rpName, rpID, expectedOrigin };
}

export function createWebAuthnRouter(db: Database.Database): Router {
  const router = Router();
  const webauthnLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxRequests: 60, keyPrefix: 'webauthn' });

  router.get('/credentials', requireAuth, (req, res) => {
    const creds = db
      .prepare(
        `SELECT id, credential_id, device_label, device_type, backed_up, created_at, last_used_at
         FROM webauthn_credentials
         WHERE user_id = ?
         ORDER BY created_at DESC`
      )
      .all(req.auth!.userId) as Array<Record<string, unknown>>;

    let stepUpActive = false;
    let stepUpValidUntil: string | null = null;
    if (req.auth!.sessionId) {
      const sess = db
        .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
        .get(req.auth!.sessionId) as { webauthn_verified_at: string | null } | undefined;
      if (sess?.webauthn_verified_at) {
        const verifiedMs = new Date(sess.webauthn_verified_at.replace(' ', 'T') + 'Z').getTime();
        const validUntilMs = verifiedMs + 15 * 60 * 1000;
        if (Number.isFinite(verifiedMs) && validUntilMs > Date.now()) {
          stepUpActive = true;
          stepUpValidUntil = new Date(validUntilMs).toISOString();
        }
      }
    }

    return res.json({
      credentials: creds.map((c) => ({
        id: c.id,
        credentialId: c.credential_id,
        deviceLabel: c.device_label,
        deviceType: c.device_type,
        backedUp: Boolean(c.backed_up),
        createdAt: c.created_at,
        lastUsedAt: c.last_used_at,
      })),
      stepUpActive,
      stepUpValidUntil,
    });
  });

  router.delete('/credentials/:id', requireAuth, (req, res) => {
    const info = db
      .prepare('DELETE FROM webauthn_credentials WHERE id = ? AND user_id = ?')
      .run(req.params.id, req.auth!.userId);

    if (info.changes === 0) {
      return res.status(404).json({ error: 'CREDENTIAL_NOT_FOUND' });
    }

    writeAuditLog(db, {
      actorUserId: req.auth!.userId,
      actorRole: req.auth!.role,
      action: 'WEBAUTHN_CREDENTIAL_REMOVED',
      entityType: 'webauthn_credential',
      entityId: req.params.id,
      natureOfChange: 'Removed biometric hardware passkey credential from account',
      ipAddress: req.ip,
    });

    return res.json({ deleted: true });
  });

  router.post('/register/options', webauthnLimiter, requireAuth, async (req, res) => {
    const existing = db
      .prepare('SELECT credential_id, transports_json FROM webauthn_credentials WHERE user_id = ?')
      .all(req.auth!.userId) as Array<{ credential_id: string; transports_json: string }>;

    const { rpName, rpID, expectedOrigin } = resolveWebAuthnContext(req);
    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      userName: req.auth!.email || (req.auth!.piUsername ? `@${req.auth!.piUsername}` : req.auth!.userId),
      userID: new Uint8Array(Buffer.from(req.auth!.userId, 'utf8')),
      userDisplayName: req.auth!.fullName,
      attestationType: 'none',
      excludeCredentials: existing.map((c) => ({
        id: c.credential_id,
        transports: JSON.parse(c.transports_json || '[]') as AuthenticatorTransport[],
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
    });

    const challengeId = `wac_${crypto.randomUUID().replace(/-/g, '')}`;
    db.prepare(
      `INSERT INTO webauthn_challenges (id, user_id, challenge, flow_type, rp_id, expected_origin, expires_at)
       VALUES (?, ?, ?, 'REGISTRATION', ?, ?, datetime('now', '+5 minutes'))`
    ).run(challengeId, req.auth!.userId, options.challenge, rpID, expectedOrigin);

    return res.json({ challengeId, options });
  });

  router.post('/register/verify', webauthnLimiter, requireAuth, async (req, res) => {
    const schema = z.object({
      challengeId: z.string().min(6),
      deviceLabel: z.string().trim().min(2).max(80).default('Biometric Passkey (TouchID / FaceID)'),
      response: z.record(z.string(), z.unknown()),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }

    const chal = db
      .prepare(
        `SELECT * FROM webauthn_challenges
         WHERE id = ? AND user_id = ? AND flow_type = 'REGISTRATION' AND datetime(expires_at) > datetime('now')`
      )
      .get(parsed.data.challengeId, req.auth!.userId) as
      | { id: string; challenge: string; rp_id: string; expected_origin: string }
      | undefined;

    if (!chal) {
      return res.status(400).json({ error: 'CHALLENGE_EXPIRED_OR_INVALID', message: 'Biometric registration challenge expired.' });
    }

    db.prepare('DELETE FROM webauthn_challenges WHERE id = ?').run(chal.id);

    try {
      const verification = await verifyRegistrationResponse({
        response: parsed.data.response as unknown as RegistrationResponseJSON,
        expectedChallenge: chal.challenge,
        expectedOrigin: chal.expected_origin,
        expectedRPID: chal.rp_id,
        requireUserVerification: true,
      });

      if (!verification.verified || !verification.registrationInfo) {
        return res.status(400).json({ error: 'WEBAUTHN_VERIFICATION_FAILED' });
      }

      const { credential, aaguid, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
      const credDbId = `wak_${crypto.randomUUID().replace(/-/g, '')}`;

      db.prepare(
        `INSERT INTO webauthn_credentials
           (id, user_id, credential_id, public_key_b64, counter, transports_json, device_label, aaguid, device_type, backed_up, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      ).run(
        credDbId,
        req.auth!.userId,
        credential.id,
        Buffer.from(credential.publicKey).toString('base64'),
        credential.counter,
        JSON.stringify(credential.transports || []),
        parsed.data.deviceLabel,
        aaguid || '',
        credentialDeviceType,
        credentialBackedUp ? 1 : 0
      );

      if (req.auth!.sessionId) {
        db.prepare("UPDATE sessions SET webauthn_verified_at = datetime('now') WHERE id = ?").run(req.auth!.sessionId);
      }

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'WEBAUTHN_CREDENTIAL_REGISTERED',
        entityType: 'webauthn_credential',
        entityId: credDbId,
        natureOfChange: `Enrolled biometric WebAuthn hardware passkey (${parsed.data.deviceLabel})`,
        metadata: { deviceLabel: parsed.data.deviceLabel, deviceType: credentialDeviceType, backedUp: credentialBackedUp },
        ipAddress: req.ip,
      });

      return res.status(201).json({
        verified: true,
        credential: {
          id: credDbId,
          credentialId: credential.id,
          deviceLabel: parsed.data.deviceLabel,
          deviceType: credentialDeviceType,
        },
      });
    } catch (err) {
      return res.status(400).json({
        error: 'WEBAUTHN_REGISTRATION_ERROR',
        message: err instanceof Error ? err.message : 'Unable to verify WebAuthn passkey registration',
      });
    }
  });

  router.post('/login/options', webauthnLimiter, async (req, res) => {
    const schema = z.object({ email: z.string().email().optional().or(z.literal('')) });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const { rpID, expectedOrigin } = resolveWebAuthnContext(req);
    let userId: string | null = null;
    let allowCredentials: Array<{ id: string; transports?: AuthenticatorTransport[] }> | undefined;

    if (parsed.data.email) {
      const user = db
        .prepare('SELECT id, status FROM users WHERE email = ?')
        .get(parsed.data.email.trim().toLowerCase()) as { id: string; status: string } | undefined;

      if (!user || user.status !== 'ACTIVE') {
        return res.status(404).json({ error: 'USER_NOT_FOUND', message: 'No active account found for that email.' });
      }
      const creds = db
        .prepare('SELECT credential_id, transports_json FROM webauthn_credentials WHERE user_id = ?')
        .all(user.id) as Array<{ credential_id: string; transports_json: string }>;

      if (creds.length === 0) {
        return res.status(400).json({
          error: 'NO_WEBAUTHN_CREDENTIALS',
          message: 'This account has no enrolled biometric passkeys yet. Sign in with password first and enroll a passkey.',
        });
      }
      userId = user.id;
      allowCredentials = creds.map((c) => ({
        id: c.credential_id,
        transports: JSON.parse(c.transports_json || '[]') as AuthenticatorTransport[],
      }));
    }

    const options = await generateAuthenticationOptions({
      rpID,
      allowCredentials,
      userVerification: 'required',
    });

    const challengeId = `wac_${crypto.randomUUID().replace(/-/g, '')}`;
    db.prepare(
      `INSERT INTO webauthn_challenges (id, user_id, challenge, flow_type, rp_id, expected_origin, expires_at)
       VALUES (?, ?, ?, 'SESSION_AUTH', ?, ?, datetime('now', '+5 minutes'))`
    ).run(challengeId, userId, options.challenge, rpID, expectedOrigin);

    return res.json({ challengeId, options });
  });

  router.post('/login/verify', webauthnLimiter, async (req, res) => {
    const schema = z.object({
      challengeId: z.string().min(6),
      response: z.record(z.string(), z.unknown()),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const chal = db
      .prepare(
        `SELECT * FROM webauthn_challenges
         WHERE id = ? AND flow_type = 'SESSION_AUTH' AND datetime(expires_at) > datetime('now')`
      )
      .get(parsed.data.challengeId) as
      | { id: string; user_id: string | null; challenge: string; rp_id: string; expected_origin: string }
      | undefined;

    if (!chal) {
      return res.status(400).json({ error: 'CHALLENGE_EXPIRED_OR_INVALID' });
    }
    db.prepare('DELETE FROM webauthn_challenges WHERE id = ?').run(chal.id);

    const authResp = parsed.data.response as unknown as AuthenticationResponseJSON;
    const credRow = db
      .prepare(
        `SELECT wc.*, u.email, u.full_name, u.role, u.status, u.email_verified, u.mfa_enabled,
                u.pi_uid, u.pi_username, u.pi_wallet_address, (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                m.id as merchant_id
         FROM webauthn_credentials wc
         JOIN users u ON u.id = wc.user_id
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE wc.credential_id = ?`
      )
      .get(authResp.id) as
      | {
          id: string;
          user_id: string;
          credential_id: string;
          public_key_b64: string;
          counter: number;
          transports_json: string;
          email: string | null;
          full_name: string;
          role: UserRole;
          status: string;
          email_verified: number;
          mfa_enabled: number;
          pi_uid: string | null;
          pi_username: string | null;
          pi_wallet_address: string | null;
          has_password: number;
          merchant_id: string | null;
        }
      | undefined;

    if (!credRow || credRow.status !== 'ACTIVE' || (chal.user_id && chal.user_id !== credRow.user_id)) {
      return res.status(401).json({ error: 'INVALID_WEBAUTHN_CREDENTIAL' });
    }

    try {
      const verification = await verifyAuthenticationResponse({
        response: authResp,
        expectedChallenge: chal.challenge,
        expectedOrigin: chal.expected_origin,
        expectedRPID: chal.rp_id,
        requireUserVerification: true,
        credential: {
          id: credRow.credential_id,
          publicKey: new Uint8Array(Buffer.from(credRow.public_key_b64, 'base64')),
          counter: credRow.counter,
          transports: JSON.parse(credRow.transports_json || '[]') as AuthenticatorTransport[],
        },
      });

      if (!verification.verified) {
        return res.status(401).json({ error: 'WEBAUTHN_AUTH_FAILED' });
      }

      const sessionToken = generateOpaqueToken(32);
      const sessionId = `ses_${crypto.randomUUID().replace(/-/g, '')}`;
      const csrfToken = generateSessionCsrfToken(sessionId);

      db.transaction(() => {
        db.prepare(
          "UPDATE webauthn_credentials SET counter = ?, last_used_at = datetime('now') WHERE id = ?"
        ).run(verification.authenticationInfo.newCounter, credRow.id);

        db.prepare(
          `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, webauthn_verified_at, last_activity_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), datetime('now', '+7 days'))`
        ).run(
          sessionId,
          credRow.user_id,
          sha256Hex(sessionToken),
          csrfToken,
          req.ip || null,
          req.headers['user-agent'] || null
        );

        writeAuditLog(db, {
          actorUserId: credRow.user_id,
          actorRole: credRow.role,
          action: 'WEBAUTHN_LOGIN_SUCCEEDED',
          entityType: 'user',
          entityId: credRow.user_id,
          natureOfChange: 'Authenticated user session via WebAuthn biometric hardware passkey',
          metadata: { credentialId: credRow.id },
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
        verified: true,
        user: {
          id: credRow.user_id,
          email: normalizePublicEmail(credRow.email),
          fullName: credRow.full_name,
          role: credRow.role,
          emailVerified: Boolean(credRow.email_verified),
          mfaEnabled: Boolean(credRow.mfa_enabled),
          mfaSetupRequired: credRow.role === UserRole.MERCHANT && !credRow.mfa_enabled,
          hasPassword: Boolean(credRow.has_password),
          piUid: credRow.pi_uid,
          piUsername: credRow.pi_username,
          piWalletAddress: credRow.pi_wallet_address,
          merchantId: credRow.merchant_id || undefined,
        },
        csrfToken,
      });
    } catch (err) {
      return res.status(401).json({
        error: 'WEBAUTHN_AUTH_ERROR',
        message: err instanceof Error ? err.message : 'Biometric authentication failed',
      });
    }
  });

  router.post('/step-up/options', webauthnLimiter, requireAuth, async (req, res) => {
    const creds = db
      .prepare('SELECT credential_id, transports_json FROM webauthn_credentials WHERE user_id = ?')
      .all(req.auth!.userId) as Array<{ credential_id: string; transports_json: string }>;

    if (creds.length === 0) {
      return res.status(400).json({
        error: 'NO_WEBAUTHN_CREDENTIALS',
        message: 'Enroll a biometric TouchID / FaceID / hardware passkey first in Security settings.',
      });
    }

    const { rpID, expectedOrigin } = resolveWebAuthnContext(req);
    const options = await generateAuthenticationOptions({
      rpID,
      allowCredentials: creds.map((c) => ({
        id: c.credential_id,
        transports: JSON.parse(c.transports_json || '[]') as AuthenticatorTransport[],
      })),
      userVerification: 'required',
    });

    const challengeId = `wac_${crypto.randomUUID().replace(/-/g, '')}`;
    db.prepare(
      `INSERT INTO webauthn_challenges (id, user_id, challenge, flow_type, rp_id, expected_origin, expires_at)
       VALUES (?, ?, ?, 'STEP_UP', ?, ?, datetime('now', '+5 minutes'))`
    ).run(challengeId, req.auth!.userId, options.challenge, rpID, expectedOrigin);

    return res.json({ challengeId, options });
  });

  router.post('/step-up/verify', webauthnLimiter, requireAuth, async (req, res) => {
    const schema = z.object({
      challengeId: z.string().min(6),
      response: z.record(z.string(), z.unknown()),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const chal = db
      .prepare(
        `SELECT * FROM webauthn_challenges
         WHERE id = ? AND user_id = ? AND flow_type = 'STEP_UP' AND datetime(expires_at) > datetime('now')`
      )
      .get(parsed.data.challengeId, req.auth!.userId) as
      | { id: string; challenge: string; rp_id: string; expected_origin: string }
      | undefined;

    if (!chal) {
      return res.status(400).json({ error: 'CHALLENGE_EXPIRED_OR_INVALID' });
    }
    db.prepare('DELETE FROM webauthn_challenges WHERE id = ?').run(chal.id);

    const authResp = parsed.data.response as unknown as AuthenticationResponseJSON;
    const credRow = db
      .prepare('SELECT * FROM webauthn_credentials WHERE credential_id = ? AND user_id = ?')
      .get(authResp.id, req.auth!.userId) as
      | {
          id: string;
          credential_id: string;
          public_key_b64: string;
          counter: number;
          transports_json: string;
        }
      | undefined;

    if (!credRow) {
      return res.status(403).json({ error: 'CREDENTIAL_NOT_OWNED' });
    }

    try {
      const verification = await verifyAuthenticationResponse({
        response: authResp,
        expectedChallenge: chal.challenge,
        expectedOrigin: chal.expected_origin,
        expectedRPID: chal.rp_id,
        requireUserVerification: true,
        credential: {
          id: credRow.credential_id,
          publicKey: new Uint8Array(Buffer.from(credRow.public_key_b64, 'base64')),
          counter: credRow.counter,
          transports: JSON.parse(credRow.transports_json || '[]') as AuthenticatorTransport[],
        },
      });

      if (!verification.verified) {
        return res.status(401).json({ error: 'STEP_UP_VERIFICATION_FAILED' });
      }

      db.prepare(
        "UPDATE webauthn_credentials SET counter = ?, last_used_at = datetime('now') WHERE id = ?"
      ).run(verification.authenticationInfo.newCounter, credRow.id);

      if (req.auth!.sessionId) {
        db.prepare("UPDATE sessions SET webauthn_verified_at = datetime('now') WHERE id = ?").run(req.auth!.sessionId);
      }

      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'WEBAUTHN_STEP_UP_VERIFIED',
        entityType: 'session',
        entityId: req.auth!.sessionId || req.auth!.userId,
        natureOfChange: 'Biometric WebAuthn step-up verification completed for high-value transaction window (15m)',
        metadata: { credentialId: credRow.id },
        ipAddress: req.ip,
      });

      return res.json({
        stepUpVerified: true,
        validUntil: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        validMinutes: 15,
      });
    } catch (err) {
      return res.status(401).json({
        error: 'WEBAUTHN_STEP_UP_ERROR',
        message: err instanceof Error ? err.message : 'Biometric step-up verification failed',
      });
    }
  });

  return router;
}
