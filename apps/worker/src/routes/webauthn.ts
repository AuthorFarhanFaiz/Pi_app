import { Hono } from 'hono';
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
import { normalizePublicEmail, UserRole } from '../../../../packages/shared/src/types.ts';
import {
  base64ToUint8Array,
  generateId,
  generateOpaqueToken,
  sha256HexAsync,
  uint8ArrayToBase64,
} from '../crypto.ts';
import {
  buildAuditInsertStatement,
  createRateLimiter,
  generateSessionCsrfTokenAsync,
  getClientIp,
  requireAuth,
  setSessionCookie,
  writeAuditLog,
} from '../security.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';

function resolveWebAuthnContext(
  headers: Headers,
  url: string,
  env: Partial<WorkerEnv>,
  runtimeCfg: { webauthnOrigin: string | null; webauthnRpId: string | null }
): { rpName: string; rpID: string; expectedOrigin: string } {
  const rpName = 'PI TRADE CONNECT';
  const originHeader = headers.get('origin') || '';
  const forwardedProto = headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || '';
  const forwardedHost = headers.get('x-forwarded-host')?.split(',')[0]?.trim() || '';
  const parsedReqUrl = (() => {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  })();
  const host = forwardedHost || headers.get('host') || parsedReqUrl?.host || 'localhost:3000';
  const proto = forwardedProto || (parsedReqUrl?.protocol.replace(':', '') || 'https');

  const hasExplicitConfig = Boolean(
    (typeof env.WEBAUTHN_ORIGIN === 'string' && env.WEBAUTHN_ORIGIN.trim()) ||
      (typeof env.APP_URL === 'string' && env.APP_URL.trim())
  );

  const expectedOrigin =
    (typeof env.WEBAUTHN_ORIGIN === 'string' && env.WEBAUTHN_ORIGIN.trim()) ||
    (hasExplicitConfig && runtimeCfg.webauthnOrigin ? runtimeCfg.webauthnOrigin : '') ||
    originHeader ||
    `${proto}://${host}`;

  let rpID =
    (typeof env.WEBAUTHN_RP_ID === 'string' && env.WEBAUTHN_RP_ID.trim()) ||
    (hasExplicitConfig && runtimeCfg.webauthnRpId ? runtimeCfg.webauthnRpId : '') ||
    '';

  if (!rpID) {
    try {
      rpID = new URL(expectedOrigin).hostname;
    } catch {
      rpID = host.split(':')[0] || 'localhost';
    }
  }

  return { rpName, rpID, expectedOrigin };
}

export function createWebAuthnRoutes() {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();
  const webauthnLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxRequests: 60, keyPrefix: 'webauthn' });

  app.get('/credentials', requireAuth, async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const credsRes = await db
      .prepare(
        `SELECT id, credential_id, device_label, device_type, backed_up, created_at, last_used_at
         FROM webauthn_credentials
         WHERE user_id = ?
         ORDER BY created_at DESC`
      )
      .bind(auth.userId)
      .all<Record<string, unknown>>();

    let stepUpActive = false;
    let stepUpValidUntil: string | null = null;
    if (auth.sessionId) {
      const sess = await db
        .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
        .bind(auth.sessionId)
        .first<{ webauthn_verified_at: string | null }>();
      if (sess?.webauthn_verified_at) {
        const verifiedMs = new Date(sess.webauthn_verified_at.replace(' ', 'T') + 'Z').getTime();
        const validUntilMs = verifiedMs + 15 * 60 * 1000;
        if (Number.isFinite(verifiedMs) && validUntilMs > Date.now()) {
          stepUpActive = true;
          stepUpValidUntil = new Date(validUntilMs).toISOString();
        }
      }
    }

    return c.json({
      credentials: (credsRes.results || []).map((cr) => ({
        id: cr.id,
        credentialId: cr.credential_id,
        deviceLabel: cr.device_label,
        deviceType: cr.device_type,
        backedUp: Boolean(cr.backed_up),
        createdAt: cr.created_at,
        lastUsedAt: cr.last_used_at,
      })),
      stepUpActive,
      stepUpValidUntil,
    });
  });

  app.delete('/credentials/:id', requireAuth, async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const credId = c.req.param('id');

    const info = await db
      .prepare('DELETE FROM webauthn_credentials WHERE id = ? AND user_id = ?')
      .bind(credId, auth.userId)
      .run();

    if ((info.meta.changes || 0) === 0) {
      return c.json({ error: 'CREDENTIAL_NOT_FOUND' }, 404);
    }

    await writeAuditLog(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'WEBAUTHN_CREDENTIAL_REMOVED',
      entityType: 'webauthn_credential',
      entityId: credId,
      natureOfChange: 'Removed biometric hardware passkey credential from account',
      ipAddress: getClientIp(c.req.raw.headers),
    });

    return c.json({ deleted: true });
  });

  app.post('/register/options', webauthnLimiter, requireAuth, async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const existingRes = await db
      .prepare('SELECT credential_id, transports_json FROM webauthn_credentials WHERE user_id = ?')
      .bind(auth.userId)
      .all<{ credential_id: string; transports_json: string }>();

    const { rpName, rpID, expectedOrigin } = resolveWebAuthnContext(
      c.req.raw.headers,
      c.req.url,
      c.env,
      c.get('runtimeConfig')
    );

    const userIdBytes = new TextEncoder().encode(auth.userId);
    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      userName: auth.email || (auth.piUsername ? `@${auth.piUsername}` : auth.userId),
      userID: new Uint8Array(userIdBytes.buffer.slice(userIdBytes.byteOffset, userIdBytes.byteOffset + userIdBytes.byteLength)) as Uint8Array<ArrayBuffer>,
      userDisplayName: auth.fullName,
      attestationType: 'none',
      excludeCredentials: (existingRes.results || []).map((cr) => ({
        id: cr.credential_id,
        transports: JSON.parse(cr.transports_json || '[]') as AuthenticatorTransport[],
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
    });

    const challengeId = generateId('wac');
    await db
      .prepare(
        `INSERT INTO webauthn_challenges (id, user_id, challenge, flow_type, rp_id, expected_origin, expires_at)
         VALUES (?, ?, ?, 'REGISTRATION', ?, ?, datetime('now', '+5 minutes'))`
      )
      .bind(challengeId, auth.userId, options.challenge, rpID, expectedOrigin)
      .run();

    return c.json({ challengeId, options });
  });

  app.post('/register/verify', webauthnLimiter, requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const schema = z.object({
      challengeId: z.string().min(6),
      deviceLabel: z.string().trim().min(2).max(80).default('Biometric Passkey (TouchID / FaceID)'),
      response: z.record(z.string(), z.unknown()),
    });
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const db = c.env.DB;
    const auth = c.get('auth')!;

    const chal = await db
      .prepare(
        `SELECT * FROM webauthn_challenges
         WHERE id = ? AND user_id = ? AND flow_type = 'REGISTRATION' AND datetime(expires_at) > datetime('now')`
      )
      .bind(parsed.data.challengeId, auth.userId)
      .first<{ id: string; challenge: string; rp_id: string; expected_origin: string }>();

    if (!chal) {
      return c.json(
        { error: 'CHALLENGE_EXPIRED_OR_INVALID', message: 'Biometric registration challenge expired.' },
        400
      );
    }

    await db.prepare('DELETE FROM webauthn_challenges WHERE id = ?').bind(chal.id).run();

    try {
      const verification = await verifyRegistrationResponse({
        response: parsed.data.response as unknown as RegistrationResponseJSON,
        expectedChallenge: chal.challenge,
        expectedOrigin: chal.expected_origin,
        expectedRPID: chal.rp_id,
        requireUserVerification: true,
      });

      if (!verification.verified || !verification.registrationInfo) {
        return c.json({ error: 'WEBAUTHN_VERIFICATION_FAILED' }, 400);
      }

      const { credential, aaguid, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
      const credDbId = generateId('wak');

      const statements: D1PreparedStatement[] = [
        db
          .prepare(
            `INSERT INTO webauthn_credentials
               (id, user_id, credential_id, public_key_b64, counter, transports_json, device_label, aaguid, device_type, backed_up, last_used_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
          )
          .bind(
            credDbId,
            auth.userId,
            credential.id,
            uint8ArrayToBase64(credential.publicKey),
            credential.counter,
            JSON.stringify(credential.transports || []),
            parsed.data.deviceLabel,
            aaguid || '',
            credentialDeviceType,
            credentialBackedUp ? 1 : 0
          ),
      ];

      if (auth.sessionId) {
        statements.push(
          db.prepare("UPDATE sessions SET webauthn_verified_at = datetime('now') WHERE id = ?").bind(auth.sessionId)
        );
      }

      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'WEBAUTHN_CREDENTIAL_REGISTERED',
        entityType: 'webauthn_credential',
        entityId: credDbId,
        natureOfChange: `Enrolled biometric WebAuthn hardware passkey (${parsed.data.deviceLabel})`,
        metadata: { deviceLabel: parsed.data.deviceLabel, deviceType: credentialDeviceType, backedUp: credentialBackedUp },
        ipAddress: getClientIp(c.req.raw.headers),
      });
      statements.push(auditStmt.statement);

      await db.batch(statements);

      return c.json(
        {
          verified: true,
          credential: {
            id: credDbId,
            credentialId: credential.id,
            deviceLabel: parsed.data.deviceLabel,
            deviceType: credentialDeviceType,
          },
        },
        201
      );
    } catch (err) {
      return c.json(
        {
          error: 'WEBAUTHN_REGISTRATION_ERROR',
          message: err instanceof Error ? err.message : 'Unable to verify WebAuthn passkey registration',
        },
        400
      );
    }
  });

  app.post('/login/options', webauthnLimiter, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z.object({ email: z.string().email().optional().or(z.literal('')) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const { rpID, expectedOrigin } = resolveWebAuthnContext(
      c.req.raw.headers,
      c.req.url,
      c.env,
      c.get('runtimeConfig')
    );

    let userId: string | null = null;
    let allowCredentials: Array<{ id: string; transports?: AuthenticatorTransport[] }> | undefined;

    if (parsed.data.email) {
      const user = await db
        .prepare('SELECT id, status FROM users WHERE email = ?')
        .bind(parsed.data.email.trim().toLowerCase())
        .first<{ id: string; status: string }>();

      if (!user || user.status !== 'ACTIVE') {
        return c.json({ error: 'USER_NOT_FOUND', message: 'No active account found for that email.' }, 404);
      }

      const credsRes = await db
        .prepare('SELECT credential_id, transports_json FROM webauthn_credentials WHERE user_id = ?')
        .bind(user.id)
        .all<{ credential_id: string; transports_json: string }>();
      const creds = credsRes.results || [];

      if (creds.length === 0) {
        return c.json(
          {
            error: 'NO_WEBAUTHN_CREDENTIALS',
            message: 'This account has no enrolled biometric passkeys yet. Sign in with password first and enroll a passkey.',
          },
          400
        );
      }

      userId = user.id;
      allowCredentials = creds.map((cr) => ({
        id: cr.credential_id,
        transports: JSON.parse(cr.transports_json || '[]') as AuthenticatorTransport[],
      }));
    }

    const options = await generateAuthenticationOptions({
      rpID,
      allowCredentials,
      userVerification: 'required',
    });

    const challengeId = generateId('wac');
    await db
      .prepare(
        `INSERT INTO webauthn_challenges (id, user_id, challenge, flow_type, rp_id, expected_origin, expires_at)
         VALUES (?, ?, ?, 'SESSION_AUTH', ?, ?, datetime('now', '+5 minutes'))`
      )
      .bind(challengeId, userId, options.challenge, rpID, expectedOrigin)
      .run();

    return c.json({ challengeId, options });
  });

  app.post('/login/verify', webauthnLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        challengeId: z.string().min(6),
        response: z.record(z.string(), z.unknown()),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const chal = await db
      .prepare(
        `SELECT * FROM webauthn_challenges
         WHERE id = ? AND flow_type = 'SESSION_AUTH' AND datetime(expires_at) > datetime('now')`
      )
      .bind(parsed.data.challengeId)
      .first<{ id: string; user_id: string | null; challenge: string; rp_id: string; expected_origin: string }>();

    if (!chal) {
      return c.json({ error: 'CHALLENGE_EXPIRED_OR_INVALID' }, 400);
    }
    await db.prepare('DELETE FROM webauthn_challenges WHERE id = ?').bind(chal.id).run();

    const authResp = parsed.data.response as unknown as AuthenticationResponseJSON;
    const credRow = await db
      .prepare(
        `SELECT wc.*, u.email, u.full_name, u.role, u.status, u.email_verified, u.mfa_enabled,
                u.pi_uid, u.pi_username, u.pi_wallet_address, (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                m.id as merchant_id
         FROM webauthn_credentials wc
         JOIN users u ON u.id = wc.user_id
         LEFT JOIN merchants m ON m.user_id = u.id
         WHERE wc.credential_id = ?`
      )
      .bind(authResp.id)
      .first<{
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
      }>();

    if (!credRow || credRow.status !== 'ACTIVE' || (chal.user_id && chal.user_id !== credRow.user_id)) {
      return c.json({ error: 'INVALID_WEBAUTHN_CREDENTIAL' }, 401);
    }

    try {
      const pubBytes = base64ToUint8Array(credRow.public_key_b64);
      const verification = await verifyAuthenticationResponse({
        response: authResp,
        expectedChallenge: chal.challenge,
        expectedOrigin: chal.expected_origin,
        expectedRPID: chal.rp_id,
        requireUserVerification: true,
        credential: {
          id: credRow.credential_id,
          publicKey: new Uint8Array(pubBytes.buffer.slice(pubBytes.byteOffset, pubBytes.byteOffset + pubBytes.byteLength)) as Uint8Array<ArrayBuffer>,
          counter: credRow.counter,
          transports: JSON.parse(credRow.transports_json || '[]') as AuthenticatorTransport[],
        },
      });

      if (!verification.verified) {
        return c.json({ error: 'WEBAUTHN_AUTH_FAILED' }, 401);
      }

      const cfg = c.get('runtimeConfig');
      const sessionToken = generateOpaqueToken(32);
      const sessionId = generateId('ses');
      const csrfToken = await generateSessionCsrfTokenAsync(sessionId, cfg.sessionSecret);
      const tokenHash = await sha256HexAsync(sessionToken);
      const ip = getClientIp(c.req.raw.headers);

      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: credRow.user_id,
        actorRole: credRow.role,
        action: 'WEBAUTHN_LOGIN_SUCCEEDED',
        entityType: 'user',
        entityId: credRow.user_id,
        natureOfChange: 'Authenticated user session via WebAuthn biometric hardware passkey',
        metadata: { credentialId: credRow.id },
        ipAddress: ip,
      });

      await db.batch([
        db
          .prepare("UPDATE webauthn_credentials SET counter = ?, last_used_at = datetime('now') WHERE id = ?")
          .bind(verification.authenticationInfo.newCounter, credRow.id),
        db
          .prepare(
            `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, webauthn_verified_at, last_activity_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), datetime('now', '+7 days'))`
          )
          .bind(sessionId, credRow.user_id, tokenHash, csrfToken, ip, c.req.header('user-agent') || null),
        auditStmt.statement,
      ]);

      setSessionCookie(c, sessionToken, cfg.isProduction);

      return c.json({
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
      return c.json(
        {
          error: 'WEBAUTHN_AUTH_ERROR',
          message: err instanceof Error ? err.message : 'Biometric authentication failed',
        },
        401
      );
    }
  });

  app.post('/step-up/options', webauthnLimiter, requireAuth, async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth')!;
    const credsRes = await db
      .prepare('SELECT credential_id, transports_json FROM webauthn_credentials WHERE user_id = ?')
      .bind(auth.userId)
      .all<{ credential_id: string; transports_json: string }>();

    const creds = credsRes.results || [];
    if (creds.length === 0) {
      return c.json(
        {
          error: 'NO_WEBAUTHN_CREDENTIALS',
          message: 'Enroll a biometric TouchID / FaceID / hardware passkey first in Security settings.',
        },
        400
      );
    }

    const { rpID, expectedOrigin } = resolveWebAuthnContext(
      c.req.raw.headers,
      c.req.url,
      c.env,
      c.get('runtimeConfig')
    );

    const options = await generateAuthenticationOptions({
      rpID,
      allowCredentials: creds.map((cr) => ({
        id: cr.credential_id,
        transports: JSON.parse(cr.transports_json || '[]') as AuthenticatorTransport[],
      })),
      userVerification: 'required',
    });

    const challengeId = generateId('wac');
    await db
      .prepare(
        `INSERT INTO webauthn_challenges (id, user_id, challenge, flow_type, rp_id, expected_origin, expires_at)
         VALUES (?, ?, ?, 'STEP_UP', ?, ?, datetime('now', '+5 minutes'))`
      )
      .bind(challengeId, auth.userId, options.challenge, rpID, expectedOrigin)
      .run();

    return c.json({ challengeId, options });
  });

  app.post('/step-up/verify', webauthnLimiter, requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        challengeId: z.string().min(6),
        response: z.record(z.string(), z.unknown()),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;

    const chal = await db
      .prepare(
        `SELECT * FROM webauthn_challenges
         WHERE id = ? AND user_id = ? AND flow_type = 'STEP_UP' AND datetime(expires_at) > datetime('now')`
      )
      .bind(parsed.data.challengeId, auth.userId)
      .first<{ id: string; challenge: string; rp_id: string; expected_origin: string }>();

    if (!chal) {
      return c.json({ error: 'CHALLENGE_EXPIRED_OR_INVALID' }, 400);
    }
    await db.prepare('DELETE FROM webauthn_challenges WHERE id = ?').bind(chal.id).run();

    const authResp = parsed.data.response as unknown as AuthenticationResponseJSON;
    const credRow = await db
      .prepare('SELECT * FROM webauthn_credentials WHERE credential_id = ? AND user_id = ?')
      .bind(authResp.id, auth.userId)
      .first<{
        id: string;
        credential_id: string;
        public_key_b64: string;
        counter: number;
        transports_json: string;
      }>();

    if (!credRow) {
      return c.json({ error: 'CREDENTIAL_NOT_OWNED' }, 403);
    }

    try {
      const pubBytes = base64ToUint8Array(credRow.public_key_b64);
      const verification = await verifyAuthenticationResponse({
        response: authResp,
        expectedChallenge: chal.challenge,
        expectedOrigin: chal.expected_origin,
        expectedRPID: chal.rp_id,
        requireUserVerification: true,
        credential: {
          id: credRow.credential_id,
          publicKey: new Uint8Array(pubBytes.buffer.slice(pubBytes.byteOffset, pubBytes.byteOffset + pubBytes.byteLength)) as Uint8Array<ArrayBuffer>,
          counter: credRow.counter,
          transports: JSON.parse(credRow.transports_json || '[]') as AuthenticatorTransport[],
        },
      });

      if (!verification.verified) {
        return c.json({ error: 'STEP_UP_VERIFICATION_FAILED' }, 401);
      }

      const statements: D1PreparedStatement[] = [
        db
          .prepare("UPDATE webauthn_credentials SET counter = ?, last_used_at = datetime('now') WHERE id = ?")
          .bind(verification.authenticationInfo.newCounter, credRow.id),
      ];
      if (auth.sessionId) {
        statements.push(
          db.prepare("UPDATE sessions SET webauthn_verified_at = datetime('now') WHERE id = ?").bind(auth.sessionId)
        );
      }
      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'WEBAUTHN_STEP_UP_VERIFIED',
        entityType: 'session',
        entityId: auth.sessionId || auth.userId,
        natureOfChange: 'Biometric WebAuthn step-up verification completed for high-value transaction window (15m)',
        metadata: { credentialId: credRow.id },
        ipAddress: getClientIp(c.req.raw.headers),
      });
      statements.push(auditStmt.statement);

      await db.batch(statements);

      return c.json({
        stepUpVerified: true,
        validUntil: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        validMinutes: 15,
      });
    } catch (err) {
      return c.json(
        {
          error: 'WEBAUTHN_STEP_UP_ERROR',
          message: err instanceof Error ? err.message : 'Biometric step-up verification failed',
        },
        401
      );
    }
  });

  return app;
}
